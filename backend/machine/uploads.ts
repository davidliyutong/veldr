// Unified leased resumable upload store on the machine side: serves both
// Op.FsWrite (fsops.ts) and files.upload (features/files/machine.ts) with one
// security-hardened, resumable staging implementation.
//
// Invariants:
//   - Every staged file is created 0600 with openNoLinks (O_NOFOLLOW_ANY on
//     macOS / openat2 RESOLVE_NO_SYMLINKS on Linux) beside the target so
//     same-filesystem commits need 1x disk I/O and never follow symlinks.
//   - Hard-linked or foreign-owned replace targets are rewritten in place so
//     their inode and links stay intact; read-only parent directories fall back
//     to private `<base>/staging` when replacing an existing writable file.
//   - Leased sessions (carrying `uploadId`) survive abrupt disconnects and
//     veldr node's 15s idle exit via `<host>/pending/upload-<uploadId>.json`
//     until committed, explicitly aborted, expired (24h TTL), or evicted by
//     the per-host staged byte cap (32 GiB).
//   - Non-leased one-shot uploads (no `uploadId`) retain the transient
//     contract: any error or disconnect deletes the temp file immediately.
//   - When `earlyReply` is declared by the hub, the receiver stops reading the
//     ChunkReader immediately on the first ENOSPC/limit/write error so the hub
//     can abort upstream HTTP reads within milliseconds; when absent (older
//     hub), remaining chunks are drained before returning the error so the
//     yamux stream never deadlocks.
import { createHash, randomBytes } from 'node:crypto';
import {
  close,
  constants,
  fchmod,
  fdatasync,
  fstat,
  fstatSync,
  fsync,
  ftruncate,
  futimes,
  lstatSync,
  read,
  unlinkSync,
  write,
  type Stats,
} from 'node:fs';
import { chmod, lstat, mkdir, open, realpath, rename as renameAsync, rm, stat, unlink, type FileHandle } from 'node:fs/promises';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { Fail } from '#shared/lib/fail.ts';
import { discard, type Logger } from '#shared/lib/log.ts';
import { classifySystemError } from '#shared/lib/syserr.ts';
import { ChunkReader } from '#shared/proto/agentproto/index.ts';
import { codeOf, errCode } from './guard.ts';
import {
  DEFAULT_UPLOAD_LEASE_MS,
  MAX_STAGED_UPLOAD_BYTES,
  UPLOAD_ID_RE,
  UPLOAD_TEMP_PREFIX,
  isOwnedUploadTemp,
  notePending,
  readLeaseNote,
  removeLeaseNote,
  sweepPending,
  writeLeaseNote,
  type PendingNote,
  type UploadConflictMode,
} from './pending.ts';
import { openNoLinks, renameNoReplace } from './sys/fs.ts';
import { startToken } from './sys/proc.ts';

const { basename, dirname, join } = posix;
const writeAsync = promisify(write);
const syncAsync = promisify(fsync);
const dataSyncAsync = promisify(fdatasync);
const readAsync = promisify(read);
const fstatAsync = promisify(fstat);
const fchmodAsync = promisify(fchmod);
const truncateAsync = promisify(ftruncate);
const futimesAsync = promisify(futimes);
const closeAsync = promisify(close);

/** How often a long leased upload refreshes its on-disk note (8 MiB). */
const LEASE_SYNC_INTERVAL_BYTES = 8 << 20;

export type UploadMode = UploadConflictMode;

export interface UploadSessionSpec {
  readonly uploadId?: string;
  readonly dir: string;
  readonly name: string;
  readonly totalBytes: number;
  readonly sourceFingerprint?: string;
  readonly mode?: UploadMode;
  readonly mtimeMs?: number;
}

export interface UploadLeaseState {
  readonly prefixSha256?: string;
  readonly uploadId: string;
  readonly offset: number;
  readonly totalBytes: number;
  readonly leaseExpiresAt: number;
}

export interface UploadSource {
  readonly size: number;
  read(buf: Buffer, pos: number): Promise<number>;
}

export type UploadFill = (fd: number, src: UploadSource) => Promise<void>;

export const copyUploadSource: UploadFill = async (fd, src) => {
  const buf = Buffer.allocUnsafe(Math.min(1 << 20, Math.max(src.size, 1)));
  for (let pos = 0; pos < src.size;) {
    const n = await src.read(buf, pos);
    if (n <= 0) throw new Error('the upload ended early');
    for (let off = 0; off < n;) off += (await writeAsync(fd, buf, off, n - off, pos + off)).bytesWritten;
    pos += n;
  }
};

export interface ReceiveUploadOptions {
  /** Target absolute POSIX path (guard-checked by caller). */
  readonly path: string;
  /** Create parent directories if missing (used by Op.FsWrite). */
  readonly mkdirs?: boolean;
  /** Conflict handling: 'rename' (default: free name), 'overwrite' (replace), 'skip', or 'fail'. */
  readonly mode?: UploadMode;
  /** Explicit chmod mode on newly created files (e.g. 0o755 for exec or 0o644); omitted uses umask-filtered 0o666. */
  readonly fileMode?: number;
  /** Optional preservation mtime in Unix ms. */
  readonly mtimeMs?: number;
  /** Incoming framed byte chunks. */
  readonly chunks: ChunkReader;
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
  readonly prefixCheckCancelled?: () => boolean;
  /** When true (hub supports concurrent reply reading), stop reading chunks immediately on error. */
  readonly earlyReply?: boolean;
  /** Agent data dir used as fallback staging when replacing inside a read-only parent directory. */
  readonly base?: string;
  /** Host dir holding `pending/` notes (defaults to store's hostDir). */
  readonly pending?: string;
  /** Called right after staging/resume is prepared and before reading chunks. */
  readonly onReady?: (lease?: UploadLeaseState) => Promise<void>;
  /** Re-validates the resolved parent target path against Guard after realpath. */
  readonly checkDir?: (realTarget: string) => void;
  /** Fallback writer for read-only parent dir or EXDEV (provided by save.ts or default). */
  readonly fallbackWrite?: (targetPath: string, src: UploadSource) => Promise<{ path: string; stat: Stats }>;
  /** Fallback free-name writer on EXDEV / custom fill. */
  readonly fallbackCreateFree?: (targetPath: string, src: UploadSource) => Promise<{ path: string; stat: Stats }>;
  /** Non-replacing rename (injectable for tests). */
  readonly rename?: (from: string, to: string) => void;
  /** Atomic replacing rename (injectable for tests). */
  readonly replaceRename?: (from: string, to: string) => Promise<void> | void;
  /** Custom write-chunk hook (injectable for tests, e.g. simulating ENOSPC at a threshold). */
  readonly writeChunk?: (fd: number, chunk: Buffer, position: number) => Promise<void>;
  /** In-place fill callback (injectable for tests). */
  readonly fill?: UploadFill;
}

export interface UploadCommitResult {
  readonly path: string;
  readonly stat: Stats;
  readonly skipped?: boolean;
}

export interface LeasedUploadStoreOptions {
  readonly hostDir?: string;
  readonly baseDir?: string;
  readonly leaseMs?: number;
  readonly maxStagedBytes?: number;
  readonly now?: () => number;
  readonly logger?: Logger;
}

const defaultFileMode = (): number => 0o666 & ~process.umask();

const lstatOrNull = async (p: string): Promise<Stats | null> => {
  try {
    return await lstat(p);
  } catch {
    return null;
  }
};

const notRegular = (p: string) => new Fail('bad_params', 400, `${p} is not a regular file`);

function isOwnPath(p: string, fd: number): boolean {
  try {
    const o = fstatSync(fd, { bigint: true });
    const l = lstatSync(p, { bigint: true });
    return o.dev === l.dev && o.ino === l.ino;
  } catch {
    return false;
  }
}

function removeOwn(p: string, fd: number): void {
  try {
    if (isOwnPath(p, fd)) unlinkSync(p);
  } catch {
    // gone
  }
}

/** Positional reads leave the descriptor ready for the actual transfer. */
export async function prefixSha256(fd: number, length: number, cancelled: () => boolean): Promise<string> {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(256 << 10);
  for (let pos = 0; pos < length;) {
    if (cancelled()) throw new Fail('cancelled', 499, 'prefix verification cancelled');
    const { bytesRead } = await readAsync(fd, buf, 0, Math.min(buf.length, length - pos), pos);
    if (!bytesRead) throw new Fail('upload_mismatch', 409, 'file shortened during prefix verification');
    hash.update(buf.subarray(0, bytesRead));
    pos += bytesRead;
  }
  return hash.digest('hex');
}

function fileSource(fd: number, size: number): UploadSource {
  return {
    size,
    read: async (buf, pos) => (await readAsync(fd, buf, 0, Math.min(buf.length, size - pos), pos)).bytesRead,
  };
}

/** p for i 0, else p with -i before its extension (.env keeps -i at end). */
export function numberedPath(p: string, i: number): string {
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
export function isStreamTruncatedError(e: unknown): boolean {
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

async function defaultWriteChunk(fd: number, b: Buffer, position: number): Promise<void> {
  for (let off = 0; off < b.length;) {
    off += (await writeAsync(fd, b, off, b.length - off, position + off)).bytesWritten;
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

/** Per-inode serializer for in-place hard-link/foreign-owner rewrites. */
const inodeWrites = new Map<string, Promise<unknown>>();
async function withInodeWrite<T>(path: string, fd: number, fn: () => Promise<T>): Promise<T> {
  const file = await fstatAsync(fd);
  if (!file.isFile()) throw notRegular(path);
  const key = `${file.dev}:${file.ino}`;
  const prev = inodeWrites.get(key);
  const run = (prev?.catch(() => {}) ?? Promise.resolve()).then(fn);
  inodeWrites.set(key, run);
  try {
    return await run;
  } finally {
    if (inodeWrites.get(key) === run) inodeWrites.delete(key);
  }
}

/** Error thrown when an in-place write fails after truncating the target file. */
export class PartialWriteError extends Error {
  readonly cause: unknown;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.cause = cause;
  }
}

function conflictFail(p: string, fi: Stats | null): Fail {
  const e = fi
    ? { path: p, exists: true, ...(fi.isDirectory() ? { is_dir: true } : {}), size: fi.size, mtime: Math.floor(fi.mtimeMs) }
    : { path: p, exists: false, size: 0, mtime: 0 };
  return new Fail('conflict', 409, JSON.stringify(e));
}

function offsetMismatchFail(actualOffset: number, requestedOffset: number): Fail {
  return new Fail('offset_mismatch', 409, `upload offset mismatch: staged ${actualOffset}, requested ${requestedOffset}`, {
    detail: String(actualOffset),
  });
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
  /** Upload IDs currently actively receiving bytes in this process. */
  private readonly active = new Map<string, { aborted: boolean }>();

  constructor(opts: LeasedUploadStoreOptions = {}) {
    this.hostDir = opts.hostDir;
    this.baseDir = opts.baseDir;
    this.leaseMs = opts.leaseMs ?? DEFAULT_UPLOAD_LEASE_MS;
    this.maxStagedBytes = opts.maxStagedBytes ?? MAX_STAGED_UPLOAD_BYTES;
    this.now = opts.now ?? Date.now;
    this.logger = opts.logger ?? discard;
  }

  /** Set of uploadIds actively streaming right now (passed to sweepPending). */
  activeIds(): ReadonlySet<string> {
    return new Set(this.active.keys());
  }

  /** Queries a leased upload's persisted offset on disk (even after node restart). */
  async query(uploadId: string, hostDir = this.hostDir): Promise<UploadLeaseState | null> {
    if (!hostDir || !UPLOAD_ID_RE.test(uploadId)) return null;
    const note = await readLeaseNote(hostDir, uploadId);
    if (!note || typeof note.leaseUntil !== 'number') return null;
    const now = this.now();
    if (now >= note.leaseUntil && !this.active.has(uploadId)) {
      await this.destroyLease(hostDir, note);
      return null;
    }
    const check = await isOwnedUploadTemp(note.path);
    if (!check.ok) {
      if (!this.active.has(uploadId)) await removeLeaseNote(hostDir, uploadId);
      return null;
    }
    return {
      uploadId,
      offset: check.size,
      totalBytes: note.totalBytes ?? 0,
      leaseExpiresAt: note.leaseUntil,
    };
  }

  /** Explicitly aborts and immediately deletes a leased upload's staged temp file and note. */
  async abort(uploadId: string, hostDir = this.hostDir): Promise<boolean> {
    if (!hostDir || !UPLOAD_ID_RE.test(uploadId)) return false;
    const live = this.active.get(uploadId);
    if (live) live.aborted = true;
    const note = await readLeaseNote(hostDir, uploadId);
    if (!note) return Boolean(live);
    await this.destroyLease(hostDir, note);
    return true;
  }

  private async destroyLease(hostDir: string, note: PendingNote): Promise<void> {
    const check = await isOwnedUploadTemp(note.path);
    if (check.ok) await rm(note.path, { force: true }).catch(() => {});
    if (note.uploadId) await removeLeaseNote(hostDir, note.uploadId);
  }

  /** Runs pending sweep respecting active uploads and configured quota. */
  async sweep(hostDir = this.hostDir): Promise<void> {
    if (!hostDir) return;
    await sweepPending(hostDir, this.logger, this.now(), {
      maxStagedBytes: this.maxStagedBytes,
      activeUploadIds: this.activeIds(),
    });
  }

  /** Unified upload receiver and atomic committer for Op.FsWrite and files.upload. */
  async receiveAndCommit(opts: ReceiveUploadOptions): Promise<UploadCommitResult> {
    const abs = opts.path;
    const mode: UploadMode = opts.mode ?? 'rename';
    const replace = mode === 'overwrite';
    const hostDir = opts.pending ?? this.hostDir;
    const baseDir = opts.base ?? this.baseDir;
    const renameNoRep = opts.rename ?? renameNoReplace;
    const replaceRename = opts.replaceRename ?? renameAsync;
    const fill = opts.fill ?? copyUploadSource;
    const writeChunk = opts.writeChunk ?? defaultWriteChunk;
    const hasLease = Boolean(opts.uploadId && hostDir);

    if (opts.uploadId !== undefined && !UPLOAD_ID_RE.test(opts.uploadId)) {
      throw new Fail('bad_params', 400, 'invalid uploadId');
    }
    if (opts.offset !== undefined && (!Number.isSafeInteger(opts.offset) || opts.offset < 0)) {
      throw new Fail('bad_params', 400, 'invalid offset');
    }
    if (opts.totalBytes !== undefined && (!Number.isSafeInteger(opts.totalBytes) || opts.totalBytes < 0 || opts.totalBytes > opts.limit)) {
      throw new Fail(
        opts.totalBytes !== undefined && opts.totalBytes > opts.limit ? 'too_large' : 'bad_params',
        opts.totalBytes !== undefined && opts.totalBytes > opts.limit ? 413 : 400,
        'invalid totalBytes',
      );
    }

    if (opts.mkdirs) {
      try {
        await mkdir(dirname(abs), { recursive: true, mode: 0o755 });
      } catch (e) {
        throw uploadErrorOf(e);
      }
    }

    if (replace) {
      const lfi = await lstatOrNull(abs);
      if (lfi && !lfi.isFile() && !lfi.isSymbolicLink()) throw notRegular(abs);
    }

    const activeToken = opts.uploadId ? { aborted: false } : null;
    if (opts.uploadId) {
      if (this.active.has(opts.uploadId)) {
        throw new Fail('busy', 409, `upload ${opts.uploadId} is already in progress`);
      }
      this.active.set(opts.uploadId, activeToken!);
    }

    let realDir = '';
    let tmpPath = '';
    let fd = -1;
    let size = 0;
    let leaseNote: (PendingNote & { uploadId: string; leaseUntil: number }) | null = null;
    let unnote: () => Promise<void> = async () => {};
    let committed = false;
    let keepForResume = false;

    try {
      // Resolve parent directory and re-check Guard.
      let tempErr: unknown;
      try {
        realDir = await realpath(dirname(abs));
        opts.checkDir?.(join(realDir, basename(abs)));
      } catch (e) {
        tempErr = e;
      }

      if (tempErr) {
        const code = errCode(tempErr);
        if (code === 'ELOOP') throw conflictFail(abs, await lstatOrNull(abs));
        throw uploadErrorOf(tempErr);
      }

      // Check existing lease if resuming an uploadId.
      if (hasLease && opts.uploadId && hostDir) {
        const existing = await readLeaseNote(hostDir, opts.uploadId);
        const now = this.now();
        if (existing && typeof existing.leaseUntil === 'number' && now < existing.leaseUntil) {
          const check = await isOwnedUploadTemp(existing.path);
          if (check.ok) {
            if (existing.targetPath && existing.targetPath !== abs) {
              throw new Fail('upload_mismatch', 409, 'upload target path mismatch');
            }
            if (existing.sourceFingerprint && opts.sourceFingerprint && existing.sourceFingerprint !== opts.sourceFingerprint) {
              throw new Fail('upload_mismatch', 409, 'upload source file changed');
            }
            if (existing.totalBytes !== undefined && opts.totalBytes !== undefined && existing.totalBytes !== opts.totalBytes) {
              throw new Fail('upload_mismatch', 409, 'upload total size changed');
            }
            try {
              fd = openNoLinks(existing.path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NOCTTY);
            } catch (e) {
              throw uploadErrorOf(e);
            }
            const fi = await fstatAsync(fd);
            if (!fi.isFile()) {
              await closeAsync(fd).catch(() => {});
              fd = -1;
              throw new Fail('upload_mismatch', 409, 'staged upload is not a regular file');
            }
            const reqOff = opts.offset ?? 0;
            if (reqOff !== fi.size) {
              await closeAsync(fd).catch(() => {});
              fd = -1;
              throw offsetMismatchFail(fi.size, reqOff);
            }
            tmpPath = existing.path;
            size = fi.size;
            leaseNote = {
              ...existing,
              pid: process.pid,
              start: startToken(process.pid),
              uploadId: opts.uploadId,
              leaseUntil: now + this.leaseMs,
              stagedBytes: size,
              ...(opts.sourceFingerprint ? { sourceFingerprint: opts.sourceFingerprint } : {}),
              ...(opts.totalBytes !== undefined ? { totalBytes: opts.totalBytes } : {}),
              ...(opts.mtimeMs !== undefined ? { mtimeMs: opts.mtimeMs } : {}),
              mode,
            };
            await writeLeaseNote(hostDir, leaseNote);
          } else {
            await removeLeaseNote(hostDir, opts.uploadId);
          }
        } else if (existing) {
          await this.destroyLease(hostDir, existing);
        }
      }

      // Starting fresh when no existing lease was opened.
      if (fd < 0) {
        if ((opts.offset ?? 0) > 0) {
          throw offsetMismatchFail(0, opts.offset!);
        }
        try {
          for (let i = 0; i < 100 && fd < 0; i++) {
            const candidate = join(realDir, `${UPLOAD_TEMP_PREFIX}${randomBytes(8).toString('hex')}`);
            try {
              fd = openNoLinks(
                candidate,
                constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NOCTTY,
                0o600,
              );
              tmpPath = candidate;
            } catch (e) {
              if (errCode(e) !== 'EEXIST') throw e;
            }
          }
          if (fd < 0) throw new Fail('exists', 409, `no free temp name in ${realDir}`);
        } catch (e) {
          const code = errCode(e);
          // Read-only parent dir with a writable file to replace: stage in `<base>/staging`.
          if (replace && baseDir && opts.fallbackWrite && (code === 'EACCES' || code === 'EPERM' || code === 'EROFS')) {
            await opts.onReady?.();
            return await this.receiveIntoPrivateStaging(
              baseDir,
              abs,
              opts.chunks,
              opts.limit,
              opts.earlyReply,
              writeChunk,
              opts.fallbackWrite,
            );
          }
          if (code === 'ELOOP') throw conflictFail(abs, await lstatOrNull(abs));
          throw uploadErrorOf(e);
        }

        if (hasLease && opts.uploadId && hostDir) {
          leaseNote = {
            path: tmpPath,
            pid: process.pid,
            start: startToken(process.pid),
            uploadId: opts.uploadId,
            leaseUntil: this.now() + this.leaseMs,
            stagedBytes: 0,
            targetPath: abs,
            ...(opts.totalBytes !== undefined ? { totalBytes: opts.totalBytes } : {}),
            ...(opts.sourceFingerprint ? { sourceFingerprint: opts.sourceFingerprint } : {}),
            mode,
            ...(opts.mtimeMs !== undefined ? { mtimeMs: opts.mtimeMs } : {}),
          };
          await writeLeaseNote(hostDir, leaseNote);
        } else {
          unnote = await notePending(hostDir, tmpPath);
        }
      }

      const leaseState: UploadLeaseState | undefined = leaseNote
        ? {
            ...(opts.prefixCheckCancelled && size > 0 ? { prefixSha256: await prefixSha256(fd, size, opts.prefixCheckCancelled) } : {}),
            uploadId: leaseNote.uploadId,
            offset: size,
            totalBytes: leaseNote.totalBytes ?? 0,
            leaseExpiresAt: leaseNote.leaseUntil,
          }
        : undefined;

      // Signal ready to hub before reading chunks.
      await opts.onReady?.(leaseState);

      let lastSyncedBytes = size;
      try {
        await receiveChunks(
          opts.chunks,
          opts.limit,
          async (b) => {
            if (activeToken?.aborted) throw new Fail('cancelled', 499, 'upload aborted');
            if (b.length === 0) return;
            await writeChunk(fd, b, size);
            size += b.length;
            if (leaseNote && hostDir && size - lastSyncedBytes >= LEASE_SYNC_INTERVAL_BYTES) {
              lastSyncedBytes = size;
              leaseNote.stagedBytes = size;
              leaseNote.leaseUntil = this.now() + this.leaseMs;
              await writeLeaseNote(hostDir, leaseNote).catch(() => {});
            }
          },
          { initialSize: size, earlyStop: Boolean(opts.earlyReply) },
        );
      } catch (e) {
        // For leased uploads, preserve staged bytes across disconnects or transient write failures
        // unless explicitly aborted or exceeding size limit.
        const wasAborted = Boolean(activeToken?.aborted);
        const isTooLarge = e instanceof Fail && e.code === 'too_large';
        if (leaseNote && hostDir && !wasAborted && !isTooLarge && (isStreamTruncatedError(e) || uploadErrorOf(e).code === 'no_space')) {
          await dataSyncAsync(fd).catch(() => syncAsync(fd).catch(() => {}));
          leaseNote.stagedBytes = size;
          leaseNote.leaseUntil = this.now() + this.leaseMs;
          await writeLeaseNote(hostDir, leaseNote).catch(() => {});
          keepForResume = true;
        }
        throw e;
      }

      if (activeToken?.aborted) {
        throw new Fail('cancelled', 499, 'upload aborted');
      }

      if (opts.totalBytes !== undefined && size !== opts.totalBytes) {
        if (leaseNote && hostDir && size < opts.totalBytes) {
          await dataSyncAsync(fd).catch(() => syncAsync(fd).catch(() => {}));
          leaseNote.stagedBytes = size;
          leaseNote.leaseUntil = this.now() + this.leaseMs;
          await writeLeaseNote(hostDir, leaseNote).catch(() => {});
          keepForResume = true;
        }
        throw new Fail('incomplete', 409, `upload incomplete: received ${size} of ${opts.totalBytes} bytes`);
      }

      await syncAsync(fd);
      if (opts.mtimeMs !== undefined) {
        const sec = opts.mtimeMs / 1000;
        await futimesAsync(fd, sec, sec).catch(() => {});
      }

      if (!isOwnPath(tmpPath, fd)) throw conflictFail(abs, await lstatOrNull(abs));

      const result = await this.commitStaged({
        abs,
        realDir,
        tmpPath,
        fd,
        size,
        mode,
        fileMode: opts.fileMode,
        renameNoRep,
        replaceRename,
        fill,
        fallbackWrite: opts.fallbackWrite,
        fallbackCreateFree: opts.fallbackCreateFree,
        onCommitted: () => {
          committed = true;
        },
      });
      if (leaseNote && hostDir) await removeLeaseNote(hostDir, leaseNote.uploadId);
      return result;
    } finally {
      if (!committed && !keepForResume && fd >= 0 && tmpPath) {
        removeOwn(tmpPath, fd);
      }
      if (fd >= 0) await closeAsync(fd).catch(() => {});
      if (!keepForResume) {
        await unnote();
        if (leaseNote && hostDir && !committed) {
          await removeLeaseNote(hostDir, leaseNote.uploadId);
        }
      }
      if (opts.uploadId && this.active.get(opts.uploadId) === activeToken) {
        this.active.delete(opts.uploadId);
      }
      if (keepForResume && hostDir) {
        // Enforce quota after closing fd and releasing active status so both
        // interrupted and incomplete staged uploads participate in LRU eviction.
        await this.sweep(hostDir).catch(() => {});
      }
    }
  }

  private async receiveIntoPrivateStaging(
    base: string,
    abs: string,
    chunks: ChunkReader,
    limit: number,
    earlyReply: boolean | undefined,
    writeChunk: (fd: number, b: Buffer, position: number) => Promise<void>,
    fallbackWrite: (targetPath: string, src: UploadSource) => Promise<{ path: string; stat: Stats }>,
  ): Promise<UploadCommitResult> {
    const d = join(base, 'staging');
    await mkdir(d, { recursive: true, mode: 0o700 });
    const fi = await lstat(d);
    if (!fi.isDirectory()) throw new Fail('failed', 500, `${d} is not a directory`);
    if ((fi.mode & 0o777) !== 0o700) await chmod(d, 0o700);
    let stagePath = '';
    let stagedFile: FileHandle | undefined;
    for (let i = 0; i < 100 && !stagedFile; i++) {
      stagePath = join(d, `upload-${randomBytes(4).toString('hex')}`);
      try {
        stagedFile = await open(stagePath, 'wx+', 0o600);
      } catch (e) {
        if (errCode(e) !== 'EEXIST') throw uploadErrorOf(e);
      }
    }
    if (!stagedFile) throw new Fail('exists', 409, `no free name in ${d}`);
    const fd = stagedFile.fd;
    try {
      let size = 0;
      await receiveChunks(
        chunks,
        limit,
        async (b) => {
          if (b.length === 0) return;
          await writeChunk(fd, b, size);
          size += b.length;
        },
        { earlyStop: Boolean(earlyReply) },
      );
      return await fallbackWrite(abs, fileSource(fd, size));
    } finally {
      await stagedFile.close().catch(() => {});
      await unlink(stagePath).catch(() => {});
    }
  }

  private async commitStaged(o: {
    abs: string;
    realDir: string;
    tmpPath: string;
    fd: number;
    size: number;
    mode: UploadMode;
    fileMode?: number;
    renameNoRep: (from: string, to: string) => void;
    replaceRename: (from: string, to: string) => Promise<void> | void;
    fill: UploadFill;
    fallbackWrite?: (targetPath: string, src: UploadSource) => Promise<{ path: string; stat: Stats }>;
    fallbackCreateFree?: (targetPath: string, src: UploadSource) => Promise<{ path: string; stat: Stats }>;
    onCommitted: () => void;
  }): Promise<UploadCommitResult> {
    const { abs, realDir, tmpPath, fd, size, mode, renameNoRep, replaceRename, fill, onCommitted } = o;
    const createMode = o.fileMode ?? defaultFileMode();
    const realBase = join(realDir, basename(abs));

    if (mode === 'skip' || mode === 'fail') {
      const existing = await lstatOrNull(realBase);
      if (existing) {
        if (mode === 'skip') return { path: abs, stat: existing, skipped: true };
        throw new Fail('exists', 409, `${abs} already exists`);
      }
      if (!isOwnPath(tmpPath, fd)) throw conflictFail(abs, await lstatOrNull(realBase));
      try {
        renameNoRep(tmpPath, realBase);
        onCommitted();
        await fchmodAsync(fd, createMode);
        return { path: abs, stat: await fstatAsync(fd) };
      } catch (e) {
        if (errCode(e) === 'EEXIST') {
          if (mode === 'skip') {
            const st = await lstatOrNull(realBase);
            if (st) return { path: abs, stat: st, skipped: true };
          }
          throw new Fail('exists', 409, `${abs} already exists`);
        }
        throw uploadErrorOf(e);
      }
    }

    if (mode === 'rename') {
      if (fill !== copyUploadSource && o.fallbackCreateFree) {
        return await o.fallbackCreateFree(abs, fileSource(fd, size));
      }
      for (let i = 0; i < 1000; i++) {
        const destReal = numberedPath(realBase, i);
        const destDisplay = numberedPath(abs, i);
        if (!isOwnPath(tmpPath, fd)) throw conflictFail(destDisplay, await lstatOrNull(destReal));
        try {
          renameNoRep(tmpPath, destReal);
          onCommitted();
        } catch (e) {
          const code = errCode(e);
          if (code === 'EEXIST') continue;
          if (code === 'EXDEV' && o.fallbackCreateFree) return await o.fallbackCreateFree(abs, fileSource(fd, size));
          throw uploadErrorOf(e);
        }
        await fchmodAsync(fd, createMode);
        return { path: destDisplay, stat: await fstatAsync(fd) };
      }
      throw new Fail('exists', 409, `no free name for ${abs}`);
    }

    // mode === 'overwrite'
    if (fill !== copyUploadSource && o.fallbackWrite) {
      return await o.fallbackWrite(abs, fileSource(fd, size));
    }

    const lfi = await lstatOrNull(realBase);
    if (lfi && !lfi.isFile() && !lfi.isSymbolicLink()) throw notRegular(abs);
    if (!lfi) {
      if (!isOwnPath(tmpPath, fd)) throw conflictFail(abs, await lstatOrNull(realBase));
      try {
        renameNoRep(tmpPath, realBase);
        onCommitted();
        await fchmodAsync(fd, createMode);
        return { path: abs, stat: await fstatAsync(fd) };
      } catch (e) {
        const code = errCode(e);
        if (code === 'EXDEV' && o.fallbackWrite) return await o.fallbackWrite(abs, fileSource(fd, size));
        if (code !== 'EEXIST') throw uploadErrorOf(e);
      }
    }

    let existingFd: number;
    try {
      existingFd = openNoLinks(realBase, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY);
    } catch (e) {
      switch (errCode(e)) {
        case 'ENOENT': {
          if (!isOwnPath(tmpPath, fd)) throw conflictFail(abs, await lstatOrNull(realBase));
          try {
            renameNoRep(tmpPath, realBase);
            onCommitted();
            await fchmodAsync(fd, createMode);
            return { path: abs, stat: await fstatAsync(fd) };
          } catch (re) {
            if ((errCode(re) === 'EEXIST' || errCode(re) === 'EXDEV') && o.fallbackWrite) {
              return await o.fallbackWrite(abs, fileSource(fd, size));
            }
            throw uploadErrorOf(re);
          }
        }
        case 'ELOOP':
          throw conflictFail(abs, await lstatOrNull(realBase));
        case 'EISDIR':
        case 'ENXIO':
          throw notRegular(abs);
      }
      throw uploadErrorOf(e);
    }

    try {
      return await withInodeWrite(abs, existingFd, async () => {
        const cur = await fstatAsync(existingFd);
        if (!cur.nlink) throw conflictFail(abs, await lstatOrNull(realBase));
        const own = await fstatAsync(fd);
        const sameOwner = process.geteuid === undefined || cur.uid === process.geteuid();
        if (cur.nlink === 1 && cur.dev === own.dev && sameOwner && isOwnPath(tmpPath, fd) && isOwnPath(realBase, existingFd)) {
          await fchmodAsync(fd, o.fileMode ?? cur.mode & 0o777);
          try {
            await replaceRename(tmpPath, realBase);
            onCommitted();
            return { path: abs, stat: await fstatAsync(fd) };
          } catch (e) {
            if (errCode(e) !== 'EXDEV') throw uploadErrorOf(e);
            await fchmodAsync(fd, 0o600).catch(() => {});
          }
        }
        try {
          await truncateAsync(existingFd, 0);
        } catch (e) {
          throw uploadErrorOf(e);
        }
        try {
          await fill(existingFd, fileSource(fd, size));
          await syncAsync(existingFd);
        } catch (e) {
          throw new PartialWriteError(e);
        }
        return { path: abs, stat: await fstatAsync(existingFd) };
      });
    } finally {
      await closeAsync(existingFd).catch(() => {});
    }
  }
}

/** Stat helper when caller needs stat of a committed file by path. */
export const statPath = (p: string) => stat(p);
