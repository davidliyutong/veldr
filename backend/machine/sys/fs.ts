// File system calls Node lacks: opening a path with no symbolic link
// anywhere on it, a directory relative to another, renaming without
// replacing, removing relative to a directory, taking a file's lock, and
// detecting local watchable filesystems. Backed by Rust `machine-sys`.
import { closeSync, constants, lstatSync, openSync, readdirSync, renameSync } from 'node:fs';
import { open, readlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import type { NativeWatchableFs } from '#shared/native/index.ts';
import { E, SysError, darwin, linux, requireNativeAddon, rethrowSysError } from './libc.ts';

/** unlinkat's flag for a directory. */
export const AT_REMOVEDIR = linux ? 0x200 : 0x80;
/** macOS 11: refuse a symbolic link anywhere on the path. */
const O_NOFOLLOW_ANY = 0x20000000;

/** Whether openNoLinks refuses links in every directory of a path on this
 * machine; false once the system lacked the means (Linux before 5.6, a
 * container that filters openat2, macOS before 11). */
export const linkGuard = { refusedEverywhere: linux || darwin };

/** Opens path as fs.openSync does, failing with ELOOP when a symbolic link
 * is anywhere on it: openat2(RESOLVE_NO_SYMLINKS) on Linux 5.6+ or
 * O_NOFOLLOW_ANY on macOS 11+ (with automatic fallback where unsupported). */
export function openNoLinks(path: string, flags: number, mode = 0o666): number {
  if (!linux && !darwin) return openSync(path, flags, mode);
  try {
    const res = requireNativeAddon().sysOpenNoLinks(path, flags, mode);
    if (!res.refusedEverywhere) linkGuard.refusedEverywhere = false;
    return res.fd;
  } catch (e) {
    rethrowSysError(e, 'open', path);
  }
}

/** Opens path to read, refusing a link anywhere on it without blocking the
 * event loop: macOS uses O_NOFOLLOW_ANY in the runtime's pool; Linux opens
 * with O_NOFOLLOW and verifies `/proc/self/fd/<fd>` equals `path`. */
export async function openNoLinksAsync(path: string, flags: number, mode = 0o666): Promise<FileHandle> {
  if (darwin) return open(path, (flags & ~constants.O_NOFOLLOW) | O_NOFOLLOW_ANY, mode);
  const fh = await open(path, linux ? flags | constants.O_NOFOLLOW : flags, mode);
  if (!linux) return fh;
  let real: string;
  try {
    real = await readlink(`/proc/self/fd/${fh.fd}`);
  } catch {
    // no /proc
    return fh;
  }
  if (real !== path) {
    await fh.close().catch(() => {});
    throw new SysError(E('ELOOP'), 'open', path);
  }
  return fh;
}

/** Opens name in the directory open as dir (whose path, with no link on
 * it, is dirPath) without following a link at name, and without blocking the
 * node's thread. */
export async function openAtAsync(dir: FileHandle, dirPath: string, name: string, flags: number): Promise<FileHandle> {
  if (name === '' || name === '.' || name === '..' || name.includes('/')) throw new SysError(E('EINVAL'), 'open', name);
  if (linux) {
    try {
      return await open(`/proc/self/fd/${dir.fd}/${name}`, flags | constants.O_NOFOLLOW);
    } catch (e) {
      // Without /proc, by the path.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || (await procMissing())) return openNoLinksAsync(join(dirPath, name), flags);
      throw e;
    }
  }
  return openNoLinksAsync(join(dirPath, name), flags | constants.O_NOFOLLOW);
}

async function procMissing(): Promise<boolean> {
  try {
    await readlink('/proc/self/exe');
    return false;
  } catch {
    return true;
  }
}

/** Opens child directory `name` relative to open parent descriptor `dir`
 * without following symlinks (`openat` with `O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC`). */
export function openDirAt(dir: number, dirPath: string, name: string): number {
  try {
    return requireNativeAddon().sysOpenDirAt(dir, dirPath, name);
  } catch (e) {
    rethrowSysError(e, 'openat', join(dirPath, name));
  }
}

/** The names in the directory open as fd, whose path is dirPath (Linux:
 * read through `/proc/self/fd` so a directory swapped at the path is ignored). */
export function readDirAt(fd: number, dirPath: string): string[] {
  if (linux) {
    try {
      return readdirSync(`/proc/self/fd/${fd}`);
    } catch {
      // no /proc
    }
  }
  return readdirSync(dirPath);
}

/** Removes name in the directory open as dir (flags: AT_REMOVEDIR for a
 * directory). */
export function unlinkAt(dir: number, name: string, flags: number, path = name): void {
  try {
    requireNativeAddon().sysUnlinkAt(dir, name, flags === AT_REMOVEDIR, path);
  } catch (e) {
    rethrowSysError(e, 'unlinkat', path);
  }
}

/** Renames from to to, failing with EEXIST when to exists (`renameat2`
 * `RENAME_NOREPLACE` on Linux, `renamex_np` `RENAME_EXCL` on macOS, with
 * `lstat`+`rename` fallback where unsupported). */
export function renameNoReplace(from: string, to: string): void {
  try {
    requireNativeAddon().sysRenameNoReplace(from, to);
  } catch (e) {
    rethrowSysError(e, 'rename', to);
  }
}

/** Renames after checking that to is free, for file systems that cannot
 * refuse to replace in the rename itself. */
export function renameChecked(from: string, to: string): void {
  try {
    lstatSync(to);
    throw new SysError(E('EEXIST'), 'rename', to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  renameSync(from, to);
}

/** Takes fd's lock without waiting (`flock`); false when another open file
 * description holds it. */
export function tryLock(fd: number, mode: 'shared' | 'exclusive' = 'exclusive'): boolean {
  try {
    return requireNativeAddon().sysFlock(fd, mode === 'shared', true);
  } catch (e) {
    rethrowSysError(e, 'flock');
  }
}

/** Releases fd's lock. */
export function unlock(fd: number): void {
  try {
    requireNativeAddon().sysFunlock(fd);
  } catch {
    // match best-effort flock(LOCK_UN)
  }
}

/** Closes fd, ignoring a descriptor already closed. */
export function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // closed
  }
}

/** Whether `path` resides on a local watchable filesystem (Linux 12 network/FUSE
 * magics; macOS `MNT_LOCAL` and 9 network/FUSE fstypes). Missing paths return true. */
export function isWatchableFs(path: string): boolean {
  try {
    return requireNativeAddon().sysIsWatchableFs(path);
  } catch (e) {
    rethrowSysError(e, 'statfs', path);
  }
}

/** isWatchableFs on a thread of its own, bounded for all callers, for at most
 * timeoutMs. */
export function probeWatchableFs(path: string, timeoutMs: number): Promise<NativeWatchableFs> {
  return requireNativeAddon().sysIsWatchableFsAsync(path, timeoutMs);
}

/** On macOS, whether path resides on a local non-FUSE file system. Missing
 * paths return true so DirWatches can wait for their creation. */
export function darwinIsWatchableFs(path: string): boolean {
  if (!darwin) return true;
  return requireNativeAddon().sysDarwinIsWatchableFs(path);
}
