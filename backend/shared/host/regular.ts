// Safe, non-blocking regular-file opens and bounded reads (Layer 1, Node-only,
// cross-platform). Uses O_RDONLY | O_NONBLOCK | O_NOCTTY (and optional
// O_NOFOLLOW) so FIFOs and devices fail immediately instead of blocking a
// worker thread, and checks fstat() on the open descriptor to prevent TOCTOU.
//
// Never passes O_NOFOLLOW_ANY: macOS rejects O_NOFOLLOW | O_NOFOLLOW_ANY with
// EINVAL, and callers here legitimately resolve paths under symlinked roots
// such as /tmp -> /private/tmp or symlinked home/seed directories. Full-path
// no-symlink opens stay in #machine/sys/fs.ts (openNoFollow).
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type BigIntStats, type ReadStream, type Stats } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';

const WIN32 = process.platform === 'win32';

/** POSIX open flags for non-blocking regular-file reads (masked with ?? 0 for
 * Windows compatibility). */
export const READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0);

// Use the bigint stat APIs for identity. Numeric inodes can lose precision.
export type FileId = { readonly dev: bigint; readonly ino: bigint };

export function sameFile(a: FileId, b: FileId): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

export type NotRegularReason = 'dir' | 'not_regular' | 'uid';

/** Raised when an opened target is not an eligible regular file (directory,
 * FIFO, device, socket, or mismatched owner uid). Deliberately has no `.code`
 * property so callers inspecting errno codes treat it as a non-errno failure. */
export class NotRegular extends Error {
  readonly isDir: boolean;
  readonly reason: NotRegularReason;

  constructor(message = 'not a regular file', opts: { isDir?: boolean; reason?: NotRegularReason } = {}) {
    super(message);
    this.name = 'NotRegular';
    this.isDir = opts.isDir ?? opts.reason === 'dir';
    this.reason = opts.reason ?? (this.isDir ? 'dir' : 'not_regular');
  }
}

/** Raised when a regular file exceeds the caller's byte bound. Deliberately has
 * no `.code` property so callers inspecting errno codes treat it as a non-errno
 * failure. */
export class FileTooLarge extends Error {
  readonly max: number;

  constructor(max: number) {
    super(`larger than ${max} bytes`);
    this.name = 'FileTooLarge';
    this.max = max;
  }
}

export interface OpenRegularOptions {
  /** Refuse a symbolic link at the final path component (throws ELOOP/EMLINK). */
  noFollow?: boolean;
  /** On POSIX, require `stat.uid === uid` when `uid >= 0` (else NotRegular). */
  uid?: number;
  /** The handle also sets the file's times, which Windows allows only one
   * opened for writing. */
  setTimes?: boolean;
}

export interface ReadRegularStreamOptions extends OpenRegularOptions {
  highWaterMark?: number;
}

function openFlags(opts: OpenRegularOptions): number {
  const access = WIN32 && opts.setTimes ? constants.O_RDWR : 0;
  return READ_FLAGS | access | (opts.noFollow ? (constants.O_NOFOLLOW ?? 0) : 0);
}

function eloopError(path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`ELOOP: too many symbolic links encountered, open '${path}'`), { code: 'ELOOP' });
}

function assertRegular(st: Stats | BigIntStats, opts: OpenRegularOptions): void {
  if (st.isDirectory()) throw new NotRegular('not a regular file', { isDir: true, reason: 'dir' });
  if (!st.isFile()) throw new NotRegular('not a regular file', { reason: 'not_regular' });
  if (!WIN32 && opts.uid !== undefined && opts.uid >= 0 && Number(st.uid) !== opts.uid) {
    throw new NotRegular('not a regular file', { reason: 'uid' });
  }
}

/** Opens a regular file for reading without blocking on FIFOs/devices and
 * without taking a controlling terminal. Returns the open FileHandle and its
 * fstat Stats; closes the handle on any validation failure. */
export async function openRegular(path: string, opts: OpenRegularOptions = {}): Promise<{ fh: FileHandle; stat: Stats }> {
  if (WIN32 && opts.noFollow) {
    const lst = await lstat(path);
    if (lst.isSymbolicLink()) throw eloopError(path);
  }
  let fh: FileHandle;
  try {
    fh = await open(path, openFlags(opts));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EISDIR') {
      throw new NotRegular('not a regular file', { isDir: true, reason: 'dir' });
    }
    throw e;
  }
  try {
    const stat = await fh.stat();
    assertRegular(stat, opts);
    return { fh, stat };
  } catch (e) {
    await fh.close().catch(() => {});
    throw e;
  }
}

/** Opens a regular file (openRegular) and returns a ReadStream that closes the
 * handle when it ends. */
export async function readRegularStream(path: string, opts: ReadRegularStreamOptions = {}): Promise<ReadStream> {
  const { fh } = await openRegular(path, opts);
  try {
    return fh.createReadStream({ highWaterMark: opts.highWaterMark ?? 256 << 10 });
  } catch (e) {
    await fh.close().catch(() => {});
    throw e;
  }
}

/** Reads up to max bytes from an open FileHandle; throws FileTooLarge if the
 * content exceeds max bytes. */
export async function readHandleMax(fh: FileHandle, max: number): Promise<Buffer> {
  if (max < 0) throw new FileTooLarge(max);
  const parts: Buffer[] = [];
  let total = 0;
  for (;;) {
    const want = Math.min(256 << 10, max + 1 - total);
    const chunk = Buffer.allocUnsafe(want);
    const { bytesRead } = await fh.read(chunk, 0, want, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > max) throw new FileTooLarge(max);
    parts.push(chunk.subarray(0, bytesRead));
  }
  return Buffer.concat(parts, total);
}

/** Reads a regular file up to max bytes without blocking on FIFOs/devices;
 * returns null when ENOENT, throws NotRegular for non-regular files, or
 * throws FileTooLarge when larger than max bytes. */
export async function readRegular(path: string, max: number, opts: OpenRegularOptions = {}): Promise<Buffer | null> {
  if (max < 0) throw new FileTooLarge(max);
  let fh: FileHandle;
  let stat: Stats;
  try {
    ({ fh, stat } = await openRegular(path, opts));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  try {
    if (stat.size > max) throw new FileTooLarge(max);
    return await readHandleMax(fh, max);
  } finally {
    await fh.close().catch(() => {});
  }
}

type Opened<S> = { fd: number; stat: S } | null;
export function openRegularSync(path: string, opts: OpenRegularOptions & { bigint: true }): Opened<BigIntStats>;
export function openRegularSync(path: string, opts?: OpenRegularOptions): Opened<Stats>;
export function openRegularSync(path: string, opts: OpenRegularOptions & { bigint?: boolean } = {}): Opened<Stats | BigIntStats> {
  if (WIN32 && opts.noFollow) {
    let lst: Stats;
    try {
      lst = lstatSync(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
    if (lst.isSymbolicLink()) throw eloopError(path);
  }
  let fd: number;
  try {
    fd = openSync(path, openFlags(opts));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'EISDIR') throw new NotRegular('not a regular file', { isDir: true, reason: 'dir' });
    throw e;
  }
  try {
    const st = opts.bigint ? fstatSync(fd, { bigint: true }) : fstatSync(fd);
    assertRegular(st, opts);
    return { fd, stat: st };
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

/** Synchronous counterpart to readRegular: non-blocking open, fstat regular
 * check, and bounded read capped at max bytes; returns null on ENOENT. */
export function readRegularSync(path: string, max: number, opts: OpenRegularOptions = {}): Buffer | null {
  if (max < 0) throw new FileTooLarge(max);
  const opened = openRegularSync(path, opts);
  if (!opened) return null;
  const { fd, stat } = opened;
  try {
    if (stat.size > max) throw new FileTooLarge(max);
    const parts: Buffer[] = [];
    let total = 0;
    for (;;) {
      const want = Math.min(256 << 10, max + 1 - total);
      const chunk = Buffer.allocUnsafe(want);
      const bytesRead = readSync(fd, chunk, 0, want, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > max) throw new FileTooLarge(max);
      parts.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(parts, total);
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
  }
}
