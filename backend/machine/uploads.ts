import type { UploadLeaseInfo } from '../../packages/hub-contract/src/machine.ts';
// @state upload-operations | Node and upload ID | new transfer, cancellation or commit | resume from the verified offset or reject a mismatch | release the staging descriptor and active claim | Live transfer and persisted lease
// @state-input upload-leases | An expired or replaced stage cannot be resumed
// Op.FsWrite and files.upload receive into the same private 0600 staging
// file. A normal commit only renames it. Hard links, foreign owners and
// read-only parents require an in-place write under the editor's inode lock.
// Pending notes bound staging across disconnects and process restarts.
import { createHash, randomBytes } from 'node:crypto';
import {
  close,
  constants,
  fchmod,
  fchmodSync,
  fdatasync,
  fstat,
  fstatSync,
  fsync,
  ftruncate,
  futimes,
  renameSync,
  write,
  type Stats,
} from 'node:fs';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { Fail } from '#shared/lib/fail.ts';
import { EOFError } from '#shared/lib/streamio.ts';
import { discard, type Logger } from '#shared/lib/log.ts';
import { classifySystemError } from '#shared/lib/syserr.ts';
import { ChunkReader } from '#shared/proto/agentproto/index.ts';
import { codeOf, errCode } from './guard.ts';
import {
  claimUpload,
  DEFAULT_UPLOAD_LEASE_MS,
  MAX_STAGED_UPLOAD_BYTES,
  UPLOAD_ID_RE,
  UPLOAD_TEMP_PREFIX,
  STAGING_DIR,
  ownsUploadTemp,
  pendingUpload,
  uploadTemp,
  notePending,
  readLeaseNote,
  removeLeaseNote,
  sweepPending,
  writeLeaseNote,
  type LeaseNote,
} from './pending.ts';
import { isOwnPath, notRegular, removeOwn, withFileWrite } from './sys/file-identity.ts';
import { fileStamp } from './sys/file-stamp.ts';
import { requireNativeAddon, rethrowSysError } from './sys/libc.ts';
import type { MuxStream } from '#shared/proto/mux.ts';
import { openNoLinks, renameNoReplace, tryLock } from './sys/fs.ts';

const { basename, dirname, join } = posix;
const writeAsync = promisify(write);
const syncAsync = promisify(fsync);
const dataSyncAsync = promisify(fdatasync);
const fstatAsync = promisify(fstat);
const fchmodAsync = promisify(fchmod);
const truncateAsync = promisify(ftruncate);
const futimesAsync = promisify(futimes);
const closeAsync = promisify(close);

/** How often a long leased upload refreshes its on-disk note (8 MiB). */
const LEASE_SYNC_INTERVAL_BYTES = 8 << 20;

interface UploadLeaseState extends UploadLeaseInfo {
  readonly prefixSha256?: string;
}

export interface UploadSource {
  readonly size: number;
  readonly fd: number;
}

export type UploadFill = (fd: number, src: UploadSource) => Promise<void>;

export const copyUploadSource: UploadFill = async (fd, src) => {
  try {
    await requireNativeAddon().ioCopyDescriptors(src.fd, fd, src.size);
  } catch (error) {
    rethrowSysError(error, 'copy');
  }
};

interface ReceiveUploadOptions {
  /** Target absolute POSIX path (guard-checked by caller). */
  readonly path: string;
  /** Create parent directories if missing (used by Op.FsWrite). */
  readonly mkdirs?: boolean;
  /** Conflict handling: 'rename' (default: free name), 'overwrite' (replace), 'skip', or 'fail'. */
  readonly mode?: LeaseNote['mode'];
  /** Explicit chmod mode on newly created files (e.g. 0o755 for exec or 0o644); omitted uses umask-filtered 0o666. */
  readonly fileMode?: number;
  /** Optional preservation mtime in Unix ms. */
  readonly mtimeMs?: number;
  /** Incoming framed byte chunks. */
  readonly chunks: ChunkReader;
  readonly sendFile?: MuxStream['sendFile'];
  /** Maximum permitted total file size in bytes. */
  readonly limit: number;
  /** Resumable upload token; when present, staged bytes are kept under a lease on disconnect. */
  readonly uploadId?: string;
  /** Client's expected starting byte offset when resuming (must match staged file size). */
  readonly offset?: number;
  /** Declared total file size in bytes (validated against final size when set). */
  readonly totalBytes?: number;
  /** Client-computed source fingerprint validated across resume attempts. */
  readonly sourceFingerprint?: string;
  /** Request a digest of the open staging descriptor, cancellable on disconnect. */
  readonly verifyPrefix?: MuxStream;
  /** Editor saves commit the same stage under their own inode preconditions. */
  readonly save?: (src: UploadSource) => Promise<Stats>;
  /** When true (hub supports concurrent reply reading), stop reading chunks immediately on error. */
  readonly earlyReply?: boolean;
  /** Host dir holding `pending/` notes (defaults to store's hostDir). */
  readonly pending?: string;
  /** Called right after staging/resume is prepared and before reading chunks. */
  readonly onReady?: (lease?: UploadLeaseState) => Promise<void>;
  /** Re-validates the resolved parent target path against Guard after realpath. */
  readonly checkDir?: (realTarget: string) => void;
  /** Non-replacing rename (injectable for tests). */
  readonly rename?: (from: string, to: string) => void;
  /** In-place fill callback (injectable for tests). */
  readonly fill?: UploadFill;
  /** Target opener for overwrite commits (injectable for tests). */
  readonly openTarget?: (path: string) => Promise<number | null>;
}

interface UploadCommitResult {
  readonly path: string;
  readonly stat: Stats;
  readonly skipped?: boolean;
}

interface LeasedUploadStoreOptions {
  readonly hostDir?: string;
  readonly baseDir?: string;
  readonly leaseMs?: number;
  readonly maxStagedBytes?: number;
  readonly now?: () => number;
  readonly logger?: Logger;
}

const defaultFileMode = (): number => 0o666 & ~process.umask();

export const lstatOrNull = async (p: string): Promise<Stats | null> => {
  try {
    return await lstat(p);
  } catch {
    return null;
  }
};

/** Positional reads leave the descriptor ready for the actual transfer. */
export async function prefixSha256(fd: number, length: number, stream?: MuxStream): Promise<string> {
  if (length === 0) return createHash('sha256').digest('hex');
  const native = requireNativeAddon();
  const token = new native.NativeCancelToken();
  const cancel = () => token.cancel();
  if (stream?.destroyed) cancel();
  stream?.once('close', cancel);
  try {
    // Transfer proofs cover every byte, even above the log reader's
    // threshold for sampled prefixes.
    const proof = await native.ioComputeFilePrefixFd(fd, length, { maxFullPrefixBytes: length }, token);
    if (proof?.mode !== 'full') throw new Fail('upload_mismatch', 409, 'file shortened during prefix verification');
    return proof.sha256;
  } catch (e) {
    if (stream?.destroyed) throw new Fail('cancelled', 499, 'prefix verification cancelled');
    if (e instanceof Fail) throw e;
    rethrowSysError(e, 'pread');
  } finally {
    stream?.off('close', cancel);
  }
}

/** p for i 0, else p with -i before its extension (.env keeps -i at end). */
function numberedPath(p: string, i: number): string {
  if (i === 0) return p;
  const dir = dirname(p);
  const base = basename(p);
  let ext = posix.extname(base);
  if (ext === base) ext = '';
  return join(dir, `${base.slice(0, base.length - ext.length)}-${i}${ext}`);
}

/** Maps a write or OS error to a structured Fail using classifySystemError / codeOf. */
export function uploadErrorOf(e: unknown): Fail {
  if (e instanceof Fail) return e;
  const sys = classifySystemError(e);
  if (sys) return new Fail(sys.code, sys.httpStatus, sys.rawMessage || sys.code);
  return codeOf(e);
}

/** True when e indicates the transport/chunk stream broke off before the end marker. */
function isStreamTruncatedError(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const err = e as { name?: unknown; code?: unknown; message?: unknown };
  const msg = typeof err.message === 'string' ? err.message : '';
  return (
    err.name === 'EOFError' ||
    err.code === 'ECONNRESET' ||
    err.code === 'EPIPE' ||
    err.code === 'ESTREAMCLOSED' ||
    err.code === 'ESESSIONSHUTDOWN' ||
    msg.includes('unexpected EOF') ||
    msg.includes('EOF') ||
    msg === 'stream closed'
  );
}

async function writeChunk(fd: number, b: Buffer, position: number): Promise<void> {
  for (let off = 0; off < b.length;) {
    const { bytesWritten } = await writeAsync(fd, b, off, b.length - off, position + off);
    if (!bytesWritten) throw new Error('short write');
    off += bytesWritten;
  }
}

/** Reads a ChunkReader body (at most limit total bytes, starting at initialSize)
 * into sink. When `earlyStop` is true (new hub declaring earlyReply), throws
 * immediately on the first write or limit error without draining remaining
 * chunks; when false (older hub), drains until the end marker so yamux never
 * deadlocks. */
export async function receiveChunks(
  chunks: ChunkReader,
  limit: number,
  sink: (b: Buffer) => Promise<void> | void,
  opts: { initialSize?: number; earlyStop?: boolean } = {},
): Promise<number> {
  let n = opts.initialSize ?? 0;
  let err: unknown = null;
  for await (const b of chunks) {
    if (err) continue;
    n += b.length;
    if (n > limit) {
      err = new Fail('too_large', 413, `more than ${limit} bytes`);
      if (opts.earlyStop) throw err;
      continue;
    }
    try {
      await sink(b);
    } catch (e) {
      err = e;
      if (opts.earlyStop) throw err;
    }
  }
  if (err) throw err;
  return n;
}

/** Error thrown when an in-place write fails after truncating the target file. */
export class PartialWriteError extends Error {
  readonly cause: unknown;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.cause = cause;
  }
}

export function conflictFail(p: string, fi: Stats | null): Fail {
  const e = fi
    ? {
        path: p,
        exists: true,
        ...(fi.isDirectory() ? { is_dir: true } : { stamp: fileStamp(fi) }),
        size: fi.size,
        mtime: Math.floor(fi.mtimeMs),
      }
    : { path: p, exists: false, size: 0, mtime: 0 };
  return new Fail('conflict', 409, JSON.stringify(e));
}

function offsetMismatchFail(actualOffset: number, requestedOffset: number): Fail {
  return new Fail('offset_mismatch', 409, `upload offset mismatch: staged ${actualOffset}, requested ${requestedOffset}`, {
    detail: String(actualOffset),
  });
}

/** Caller already resolved links. A later swap must fail even on a forced save. */
export async function openWriteTarget(path: string, readBack = false): Promise<number | null> {
  const file = await lstatOrNull(path);
  if (!file) return null;
  if (file.isSymbolicLink()) throw conflictFail(path, file);
  if (!file.isFile()) throw notRegular(path);
  try {
    return openNoLinks(
      path,
      (readBack ? constants.O_RDWR : constants.O_WRONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY,
    );
  } catch (e) {
    switch (errCode(e)) {
      case 'ENOENT':
        return null;
      case 'ELOOP':
        throw conflictFail(path, await lstatOrNull(path));
      case 'EISDIR':
      case 'ENXIO':
        throw notRegular(path);
    }
    throw codeOf(e);
  }
}

async function setMtime(fd: number, mtimeMs?: number): Promise<void> {
  if (mtimeMs === undefined) return;
  const sec = mtimeMs / 1000;
  await futimesAsync(fd, sec, sec).catch(() => {});
}

type WriteOptions = Pick<ReceiveUploadOptions, 'fill' | 'mtimeMs' | 'fileMode'>;

async function fillFile(fd: number, src: UploadSource, opts: WriteOptions): Promise<Stats> {
  await (opts.fill ?? copyUploadSource)(fd, src);
  await syncAsync(fd);
  await setMtime(fd, opts.mtimeMs);
  return fstatAsync(fd);
}

/** Already serialized by withFileWrite. Only failures after truncation are partial. */
export async function rewriteFile(path: string, fd: number, src: UploadSource, opts: WriteOptions): Promise<Stats> {
  if (!isOwnPath(path, fd)) throw conflictFail(path, await lstatOrNull(path));
  await truncateAsync(fd, 0);
  try {
    return await fillFile(fd, src, opts);
  } catch (e) {
    throw new PartialWriteError(e);
  }
}

/** Exclusive creation for editor saves and cross-device uploads. Never
 * reopen the name to write it or remove a replacement on failure. */
export async function createFile(path: string, src: UploadSource, opts: WriteOptions): Promise<Stats> {
  const fd = openNoLinks(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NOCTTY,
    0o666,
  );
  try {
    return await withFileWrite(path, fd, async () => {
      try {
        const stat = await fillFile(fd, src, opts);
        if (!isOwnPath(path, fd)) throw conflictFail(path, await lstatOrNull(path));
        if (opts.fileMode === undefined) return stat;
        await fchmodAsync(fd, opts.fileMode);
        return await fstatAsync(fd);
      } catch (e) {
        removeOwn(path, fd);
        throw e;
      }
    });
  } finally {
    await closeAsync(fd).catch(() => {});
  }
}

type Stage = { path: string; fd: number; private: boolean };

function newStage(dir: string, privateDir: boolean): Stage {
  for (let i = 0; i < 100; i++) {
    const path = join(dir, `${UPLOAD_TEMP_PREFIX}${randomBytes(8).toString('hex')}`);
    try {
      const fd = openNoLinks(
        path,
        constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NOCTTY,
        0o600,
      );
      return { path, fd, private: privateDir };
    } catch (e) {
      if (errCode(e) !== 'EEXIST') throw e;
    }
  }
  throw new Fail('exists', 409, `no free upload name in ${dir}`);
}

async function stageUpload(dir: string, base?: string): Promise<Stage> {
  try {
    return newStage(dir, false);
  } catch (e) {
    if (!base || !['EACCES', 'EPERM', 'EROFS'].includes(errCode(e) ?? '')) throw e;
    // The directory may not allow new entries even when its file is writable.
    const staging = join(base, STAGING_DIR);
    await mkdir(staging, { recursive: true, mode: 0o700 });
    const path = join(await realpath(base), STAGING_DIR);
    const fd = openNoLinks(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const st = await fstatAsync(fd);
      if ((st.mode & 0o777) !== 0o700) await fchmodAsync(fd, 0o700);
      if (!isOwnPath(path, fd)) throw new Fail('denied', 403, 'staging directory changed');
      return newStage(path, true);
    } finally {
      await closeAsync(fd).catch(() => {});
    }
  }
}

/** Commit the descriptor we received. No copy hook selects a commit strategy. */
async function commitStaged(
  stage: Stage,
  size: number,
  dir: string,
  opts: ReceiveUploadOptions,
  beginCommit: (destination: string) => Promise<void>,
): Promise<UploadCommitResult> {
  const { path: tmp, fd } = stage;
  const { path, mode = 'rename' } = opts;
  const target = join(dir, basename(path));
  const src = { fd, size };
  if (opts.save) {
    await beginCommit(path);
    return { path, stat: await opts.save(src) };
  }

  const create = async (dest: string): Promise<Stats> => {
    await beginCommit(dest);
    const staged = fstatSync(fd, { bigint: true });
    if (staged.nlink !== 1n || !isOwnPath(tmp, staged)) throw conflictFail(path, await lstatOrNull(dest));
    try {
      (opts.rename ?? renameNoReplace)(tmp, dest);
    } catch (e) {
      if (errCode(e) !== 'EXDEV') throw e;
      return createFile(dest, src, opts);
    }
    await fchmodAsync(fd, opts.fileMode ?? defaultFileMode());
    return fstatAsync(fd);
  };

  if (mode !== 'overwrite') {
    for (let i = 0; i < 1000; i++) {
      const dest = numberedPath(target, i);
      try {
        return { path: numberedPath(path, i), stat: await create(dest) };
      } catch (e) {
        if (errCode(e) !== 'EEXIST') throw uploadErrorOf(e);
        if (mode === 'rename') continue;
        if (mode === 'skip') {
          const stat = await lstatOrNull(dest);
          if (stat) return { path, stat, skipped: true };
        }
        throw new Fail('exists', 409, `${path} already exists`);
      }
    }
    throw new Fail('exists', 409, `no free name for ${path}`);
  }

  const openTarget = opts.openTarget ?? openWriteTarget;
  let opened = await openTarget(target);
  if (opened === null) {
    try {
      return { path, stat: await create(target) };
    } catch (e) {
      if (errCode(e) !== 'EEXIST') throw uploadErrorOf(e);
      opened = await openTarget(target);
      if (opened === null) throw conflictFail(path, null);
    }
  }
  const dest = opened;
  try {
    return await withFileWrite(path, dest, async () => {
      await beginCommit(target);
      const current = fstatSync(dest, { bigint: true });
      const staged = fstatSync(fd, { bigint: true });
      if (staged.nlink !== 1n || !isOwnPath(tmp, staged) || !isOwnPath(target, current))
        throw conflictFail(path, await lstatOrNull(target));
      // No await between checking both names and committing the rename.
      if (
        !stage.private &&
        current.nlink === 1n &&
        current.uid === staged.uid &&
        current.gid === staged.gid &&
        current.dev === staged.dev
      ) {
        fchmodSync(fd, opts.fileMode ?? Number(current.mode & 0o777n));
        try {
          renameSync(tmp, target);
          return { path, stat: await fstatAsync(fd) };
        } catch (e) {
          if (errCode(e) !== 'EXDEV') throw uploadErrorOf(e);
          fchmodSync(fd, 0o600);
        }
      }
      return { path, stat: await rewriteFile(target, dest, src, opts) };
    });
  } finally {
    await closeAsync(dest).catch(() => {});
  }
}

interface UploadOperation {
  phase: 'idle' | 'receiving' | 'cancelled' | 'committing';
  tail: Promise<unknown>;
}

/** Manages leased resumable uploads on a machine node. Durable state lives
 * in `<hostDir>/pending/upload-<uploadId>.json`, so leases survive node
 * restarts (including veldr node's 15s idle exit). */
export class LeasedUploadStore {
  readonly hostDir?: string;
  readonly baseDir?: string;
  readonly leaseMs: number;
  readonly maxStagedBytes: number;
  private readonly now: () => number;
  private readonly logger: Logger;
  private readonly active = new Map<string, UploadOperation>();
  readonly isActive = (uploadId: string): boolean => this.active.has(uploadId);

  constructor(opts: LeasedUploadStoreOptions = {}) {
    this.hostDir = opts.hostDir;
    this.baseDir = opts.baseDir;
    this.leaseMs = opts.leaseMs ?? DEFAULT_UPLOAD_LEASE_MS;
    this.maxStagedBytes = opts.maxStagedBytes ?? MAX_STAGED_UPLOAD_BYTES;
    this.now = opts.now ?? Date.now;
    this.logger = opts.logger ?? discard;
  }

  // Serialize handoffs and operations that can retire a note. Holding
  // this queue across the stream would prevent aborting a stalled sender.
  private async ordered<T>(id: string, work: (op: UploadOperation) => T | Promise<T>): Promise<T> {
    const op: UploadOperation = this.active.get(id) ?? { phase: 'idle', tail: Promise.resolve() };
    this.active.set(id, op);
    const run = () => work(op);
    const result = op.tail.then(run, run);
    op.tail = result;
    try {
      return await result;
    } finally {
      if (op.phase === 'idle' && op.tail === result) this.active.delete(id);
    }
  }

  async query(uploadId: string, hostDir = this.hostDir): Promise<UploadLeaseState | null> {
    if (!hostDir || !UPLOAD_ID_RE.test(uploadId)) return null;
    return this.ordered(uploadId, async (op) => {
      if (op.phase === 'cancelled' || op.phase === 'committing') return null;
      const release = op.phase === 'idle' ? claimUpload(hostDir, uploadId) : undefined;
      try {
        const note = await readLeaseNote(hostDir, uploadId);
        if (!note) return null;
        if (release && this.now() >= note.leaseUntil) {
          await this.destroyLease(hostDir, note);
          return null;
        }
        if (note.commit) {
          // Publication by rename can be proven even if the writer died
          // between rename and receipt. Never infer an in-place result by size.
          const { state, path } = note.commit;
          const stat = state === 'pending' ? await lstat(path, { bigint: true }).catch(() => null) : null;
          const published = state === 'committed' || (stat && ownsUploadTemp(note, stat) && stat.size === BigInt(note.stagedBytes));
          return {
            uploadId,
            offset: note.stagedBytes,
            totalBytes: note.stagedBytes,
            leaseExpiresAt: note.leaseUntil,
            commit: published ? { state: 'committed', path } : { state: 'unknown' },
          };
        }
        const file = await uploadTemp(note);
        if (!file) {
          if (release) await removeLeaseNote(hostDir, note);
          return null;
        }
        return {
          uploadId,
          offset: Number(file.size),
          totalBytes: note.totalBytes ?? 0,
          leaseExpiresAt: note.leaseUntil,
        };
      } finally {
        release?.();
      }
    });
  }

  async abort(uploadId: string, hostDir = this.hostDir): Promise<boolean> {
    if (!hostDir || !UPLOAD_ID_RE.test(uploadId)) return false;
    return this.ordered(uploadId, async (op) => {
      if (op.phase === 'committing') return false;
      const release = op.phase === 'idle' ? claimUpload(hostDir, uploadId) : undefined;
      if (op.phase === 'idle' && !release) throw new Fail('busy', 409, 'upload owned by another node');
      try {
        if (op.phase === 'receiving') op.phase = 'cancelled';
        const note = await readLeaseNote(hostDir, uploadId);
        if (!note) return op.phase === 'cancelled';
        if (note.commit) return false;
        await this.destroyLease(hostDir, note);
        return true;
      } finally {
        release?.();
      }
    });
  }

  private async destroyLease(hostDir: string, note: LeaseNote): Promise<void> {
    const file = await uploadTemp(note);
    if (file) removeOwn(note.path, file);
    await removeLeaseNote(hostDir, note);
  }

  /** Runs pending sweep respecting active uploads and configured quota. */
  async sweep(hostDir = this.hostDir): Promise<void> {
    if (!hostDir) return;
    await sweepPending(hostDir, this.logger, this.now(), {
      maxStagedBytes: this.maxStagedBytes,
      isUploadActive: this.isActive,
    });
  }

  /** Unified upload receiver and atomic committer for Op.FsWrite and files.upload. */
  async receiveAndCommit(opts: ReceiveUploadOptions): Promise<UploadCommitResult> {
    const { path, mode = 'rename', uploadId, offset = 0, totalBytes } = opts;
    const host = opts.pending ?? this.hostDir;
    if (uploadId !== undefined && !UPLOAD_ID_RE.test(uploadId)) throw new Fail('bad_params', 400, 'invalid uploadId');
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Fail('bad_params', 400, 'invalid offset');
    if (totalBytes !== undefined) {
      if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) throw new Fail('bad_params', 400, 'invalid totalBytes');
      if (totalBytes > opts.limit) throw new Fail('too_large', 413, 'invalid totalBytes');
    }

    let release: (() => void) | undefined;
    const operation = uploadId
      ? await this.ordered(uploadId, (op) => {
          if (op.phase !== 'idle') throw new Fail('busy', 409, `upload ${uploadId} is already in progress`);
          if (host) {
            release = claimUpload(host, uploadId);
            if (!release) throw new Fail('busy', 409, 'upload owned by another node');
          }
          op.phase = 'receiving';
          return op;
        })
      : undefined;
    const cancelled = () => operation?.phase === 'cancelled';
    const check = () => {
      if (cancelled()) throw new Fail('cancelled', 499, 'upload aborted');
    };

    let stage: Stage | undefined;
    let lease: LeaseNote | undefined;
    let unnote: (() => void) | undefined;
    let keep = false;
    try {
      check();
      if (opts.mkdirs)
        await mkdir(dirname(path), { recursive: true, mode: 0o755 }).catch((e) => {
          throw uploadErrorOf(e);
        });
      if (mode === 'overwrite') {
        const fi = await lstatOrNull(path);
        if (fi && !fi.isFile() && !fi.isSymbolicLink()) throw notRegular(path);
      }

      const dir = await realpath(dirname(path)).catch((e) => {
        throw uploadErrorOf(e);
      });
      opts.checkDir?.(join(dir, basename(path)));
      let existing: LeaseNote | null = null;
      if (host && uploadId) {
        existing = await readLeaseNote(host, uploadId, true);
        if (existing && this.now() >= existing.leaseUntil) {
          await this.destroyLease(host, existing);
          existing = null;
        }
        if (existing) {
          if (existing.commit) throw new Fail('upload_committed', 409, 'check the upload result');
          if (existing.targetPath !== path) throw new Fail('upload_mismatch', 409, 'upload target path mismatch');
          if (existing.mode !== mode) throw new Fail('upload_mismatch', 409, 'upload conflict mode mismatch');
          if ((existing.sourceFingerprint ?? '') !== (opts.sourceFingerprint ?? '')) {
            throw new Fail('upload_mismatch', 409, 'upload source file changed');
          }
          if (existing.totalBytes !== undefined && totalBytes !== undefined && existing.totalBytes !== totalBytes) {
            throw new Fail('upload_mismatch', 409, 'upload total size changed');
          }
          if (!(await uploadTemp(existing))) {
            await removeLeaseNote(host, existing);
            throw new Fail('upload_mismatch', 409, 'staged upload changed');
          }
          const fd = openNoLinks(existing.path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NOCTTY | constants.O_NONBLOCK);
          try {
            // The Rust writer holds the same open file description through
            // SCM_RIGHTS. No successor may resume while a write can still land.
            if (!tryLock(fd)) throw new Fail('busy', 409, 'upload still in progress');
            const fi = fstatSync(fd, { bigint: true });
            if (!ownsUploadTemp(existing, fi)) throw new Fail('upload_mismatch', 409, 'staged upload changed');
            if (offset !== Number(fi.size)) throw offsetMismatchFail(Number(fi.size), offset);
            stage = { path: existing.path, fd, private: !!existing.private };
          } catch (e) {
            await closeAsync(fd).catch(() => {});
            throw e;
          }
        }
      }
      if (!stage) {
        if (offset > 0) throw offsetMismatchFail(0, offset);
        try {
          stage = await stageUpload(dir, mode === 'overwrite' ? this.baseDir : undefined);
        } catch (e) {
          if (errCode(e) === 'ELOOP') throw conflictFail(path, await lstatOrNull(path));
          throw uploadErrorOf(e);
        }
      }

      check();
      const { fd } = stage;
      const note = pendingUpload(stage.path, fd);
      if (stage.private) note.private = true;
      const total = totalBytes ?? existing?.totalBytes;
      if (host && uploadId) {
        if (!existing && !tryLock(fd)) throw new Fail('busy', 409, 'upload still in progress');
        lease = {
          ...note,
          uploadId,
          leaseUntil: this.now() + this.leaseMs,
          stagedBytes: offset,
          targetPath: path,
          totalBytes: total,
          sourceFingerprint: opts.sourceFingerprint ?? existing?.sourceFingerprint,
          mode,
          mtimeMs: opts.mtimeMs ?? existing?.mtimeMs,
        };
        const initial = lease;
        await this.ordered(uploadId, () => {
          check();
          return writeLeaseNote(host, initial);
        });
      } else {
        unnote = await notePending(host, note);
      }

      let size = offset;
      if (lease) {
        const prefixSha256Hex = opts.verifyPrefix && size > 0 ? await prefixSha256(fd, size, opts.verifyPrefix) : undefined;
        check();
        opts.sendFile?.(fd, { offset, limit: opts.limit });
        await opts.onReady?.({
          uploadId: lease.uploadId,
          offset,
          totalBytes: total ?? 0,
          leaseExpiresAt: lease.leaseUntil,
          ...(prefixSha256Hex ? { prefixSha256: prefixSha256Hex } : {}),
        });
      } else {
        opts.sendFile?.(fd, { offset, limit: opts.limit });
        await opts.onReady?.();
      }
      check();

      const refresh = async () => {
        if (!lease || !host) return;
        lease.stagedBytes = size;
        lease.leaseUntil = this.now() + this.leaseMs;
        const current = lease;
        await this.ordered(current.uploadId, async () => {
          if (!cancelled()) await writeLeaseNote(host, current).catch(() => {});
        });
      };
      try {
        if (opts.sendFile) {
          for (;;) {
            const report = JSON.parse(await opts.chunks.r.line(1024));
            if (!Number.isSafeInteger(report.size) || report.size < size || report.size > opts.limit) throw new Fail('bad_params', 400);
            size = report.size;
            check();
            if (report.error === 'interrupted') throw new EOFError(true);
            if (report.error) throw new Fail(report.error, report.error === 'no_space' ? 507 : 409, 'upload interrupted');
            if (report.done) break;
            await refresh();
          }
        } else
          await receiveChunks(
            opts.chunks,
            opts.limit,
            async (b) => {
              check();
              await writeChunk(fd, b, size);
              size += b.length;
              if (lease && size - lease.stagedBytes >= LEASE_SYNC_INTERVAL_BYTES) await refresh();
            },
            { initialSize: size, earlyStop: opts.earlyReply },
          );
        check();
        if (total !== undefined && size !== total) {
          throw new Fail('incomplete', 409, `upload incomplete: received ${size} of ${total} bytes`);
        }
      } catch (e) {
        const short = e instanceof Fail && e.code === 'incomplete' && total !== undefined && size < total;
        if (lease && !cancelled() && (short || isStreamTruncatedError(e) || uploadErrorOf(e).code === 'no_space')) {
          await dataSyncAsync(fd).catch(() => syncAsync(fd).catch(() => {}));
          await refresh();
          keep = !cancelled() && isOwnPath(stage.path, fd);
        }
        throw e;
      }

      await syncAsync(fd);
      const mtimeMs = opts.mtimeMs ?? existing?.mtimeMs;
      await setMtime(fd, mtimeMs);
      check();
      if (!isOwnPath(stage.path, fd)) throw conflictFail(path, await lstatOrNull(path));
      const result = await commitStaged(stage, size, dir, { ...opts, mtimeMs }, async (destination) => {
        // A writer waiting for an inode may still be cancelled. Once a
        // rename or truncate can start, cancellation cannot roll it back.
        if (uploadId && operation?.phase !== 'committing')
          await this.ordered(uploadId, (op) => {
            check();
            op.phase = 'committing';
          });
        if (lease && host) {
          lease.stagedBytes = size;
          lease.leaseUntil = this.now() + this.leaseMs;
          lease.commit = { state: 'pending', path: destination };
          await writeLeaseNote(host, lease);
        }
      });
      if (lease && host) {
        lease.commit = { state: 'committed', path: result.path };
        await writeLeaseNote(host, lease);
      }
      return result;
    } finally {
      if (stage) {
        if (!keep) removeOwn(stage.path, stage.fd);
        await closeAsync(stage.fd).catch(() => {});
      }
      unnote?.();
      if (lease && host && !keep && !lease.commit) await removeLeaseNote(host, lease);
      if (uploadId)
        await this.ordered(uploadId, (op) => {
          release?.();
          op.phase = 'idle';
        });
      // Only after releasing active status can the interrupted file count for eviction.
      if (keep && host) await this.sweep(host).catch(() => {});
    }
  }
}
