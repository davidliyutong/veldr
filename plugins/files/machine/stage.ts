// A conditional save has no lease. Unlink before receiving a byte so a
// lost stream or a dead extension cannot leave the editor's data behind.
import { createHash, randomBytes } from 'node:crypto';
import { close, constants, fstat, fsync, ftruncate, type Stats } from 'node:fs';
import { open, lstat, unlink } from 'node:fs/promises';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { ChunkReader } from '../../../backend/shared/proto/agentproto/index.ts';
import type { ActionStream } from '../../../backend/machine/feature.ts';
import { codeOf, errCode } from '../../../backend/machine/guard.ts';
import { isOwnPath, notRegular, removeOwn, withFileWrite } from '../../../backend/machine/sys/file-identity.ts';
import { fileStamp } from '../../../backend/machine/sys/file-stamp.ts';
import { requireNativeAddon, rethrowSysError } from '../../../backend/machine/sys/libc.ts';
import { openNoLinks } from '../../../backend/machine/sys/fs.ts';

const syncAsync = promisify(fsync);
const truncateAsync = promisify(ftruncate);
const fstatAsync = promisify(fstat);
const closeAsync = promisify(close);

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

export const lstatOrNull = async (p: string): Promise<Stats | null> => {
  try {
    return await lstat(p);
  } catch (e) {
    if (errCode(e) === 'ENOENT') return null;
    throw e;
  }
};

export async function prefixSha256(fd: number, length: number): Promise<string> {
  if (length === 0) return createHash('sha256').digest('hex');
  const native = requireNativeAddon();
  try {
    const proof = await native.ioComputeFilePrefixFd(fd, length, { maxFullPrefixBytes: length }, new native.NativeCancelToken());
    if (proof?.mode !== 'full') throw new Fail('upload_mismatch', 409, 'file changed during save');
    return proof.sha256;
  } catch (e) {
    if (e instanceof Fail) throw e;
    rethrowSysError(e, 'pread');
  }
}

export async function receiveSave(
  run: string,
  s: ActionStream,
  limit: number,
  ready: () => Promise<void>,
  save: (src: UploadSource) => Promise<Stats>,
): Promise<Stats> {
  const path = posix.join(run, '.save-' + randomBytes(12).toString('hex'));
  const file = await open(path, 'wx+', 0o600);
  try {
    await unlink(path);
    s.stream.sendFile?.(file.fd, { offset: 0, limit });
    s.stream.growWindow?.(4 << 20);
    await ready();
    let size = 0;
    if (s.stream.sendFile) {
      for (;;) {
        const next = JSON.parse(await s.reader.line(1024));
        if (!Number.isSafeInteger(next.size) || next.size < size || next.size > limit) throw new Fail('bad_params', 400);
        size = next.size;
        if (next.error) throw new Fail(next.error, next.error === 'no_space' ? 507 : 409);
        if (next.done) break;
      }
    } else {
      const chunks = new ChunkReader(s.reader);
      for await (const bytes of chunks) {
        if (bytes.length > limit - size) throw new Fail('too_large', 413);
        await file.writeFile(bytes);
        size += bytes.length;
      }
    }
    if ((await file.stat()).size !== size) throw new Fail('incomplete', 409);
    return await save({ fd: file.fd, size });
  } finally {
    await file.close().catch(() => {});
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

type WriteOptions = { fill?: UploadFill };

async function fillFile(fd: number, src: UploadSource, opts: WriteOptions): Promise<Stats> {
  await (opts.fill ?? copyUploadSource)(fd, src);
  await syncAsync(fd);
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

/** Exclusive creation for editor saves. Never
 * reopen the name to write it or remove a replacement on failure. */
export async function createFile(path: string, src: UploadSource, opts: WriteOptions & { mode: number }): Promise<Stats> {
  const fd = openNoLinks(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NOCTTY,
    opts.mode,
  );
  try {
    return await withFileWrite(path, fd, async () => {
      try {
        const stat = await fillFile(fd, src, opts);
        if (!isOwnPath(path, fd)) throw conflictFail(path, await lstatOrNull(path));
        return stat;
      } catch (e) {
        removeOwn(path, fd);
        throw e;
      }
    });
  } finally {
    await closeAsync(fd).catch(() => {});
  }
}
