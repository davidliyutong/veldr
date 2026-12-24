// Pure node:* replacement for #machine/sys/fs.ts used only inside the
// standalone ESM chat-host.mjs bundle (compatible with Node >= 22.13.0 and Bun >= 1.4.0).
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readlinkSync, renameSync, rmSync } from 'node:fs';
import { open, readlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { E, SysError, darwin, linux } from './sys-libc.ts';

export const AT_REMOVEDIR = linux ? 0x200 : 0x80;
/** macOS 11+: refuse a symbolic link anywhere on the path. */
const O_NOFOLLOW_ANY = 0x20000000;

export const linkGuard = { refusedEverywhere: linux || darwin };

function wrapHandleForLockRelease(fh: FileHandle): FileHandle {
  const fd = fh.fd;
  let released = false;
  const origClose = fh.close.bind(fh);
  fh.close = async () => {
    if (!released) {
      released = true;
      unlock(fd);
    }
    return origClose();
  };
  return fh;
}

export function openNoLinks(path: string, flags: number, mode = 0o666): number {
  if (darwin) {
    try {
      return openSync(path, (flags & ~constants.O_NOFOLLOW) | O_NOFOLLOW_ANY, mode);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EINVAL') throw e;
      linkGuard.refusedEverywhere = false;
      return openSync(path, flags, mode);
    }
  }
  const fd = openSync(path, flags | constants.O_NOFOLLOW, mode);
  if (!linux) return fd;
  let real: string;
  try {
    real = readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    return fd;
  }
  if (real !== path) {
    closeQuietly(fd);
    throw new SysError(E('ELOOP'), 'open', path);
  }
  return fd;
}

export async function openNoLinksAsync(path: string, flags: number, mode = 0o666): Promise<FileHandle> {
  if (darwin) {
    try {
      return wrapHandleForLockRelease(await open(path, (flags & ~constants.O_NOFOLLOW) | O_NOFOLLOW_ANY, mode));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EINVAL') throw e;
      linkGuard.refusedEverywhere = false;
      return wrapHandleForLockRelease(await open(path, flags, mode));
    }
  }
  const fh = await open(path, linux ? flags | constants.O_NOFOLLOW : flags, mode);
  if (!linux) return wrapHandleForLockRelease(fh);
  let real: string;
  try {
    real = await readlink(`/proc/self/fd/${fh.fd}`);
  } catch {
    return wrapHandleForLockRelease(fh);
  }
  if (real !== path) {
    await fh.close().catch(() => {});
    throw new SysError(E('ELOOP'), 'open', path);
  }
  return wrapHandleForLockRelease(fh);
}

async function procMissing(): Promise<boolean> {
  try {
    await readlink('/proc/self/exe');
    return false;
  } catch {
    return true;
  }
}

export async function openAtAsync(dir: FileHandle, dirPath: string, name: string, flags: number): Promise<FileHandle> {
  if (name === '' || name === '.' || name === '..' || name.includes('/')) throw new SysError(E('EINVAL'), 'open', name);
  if (linux) {
    try {
      return wrapHandleForLockRelease(await open(`/proc/self/fd/${dir.fd}/${name}`, flags | constants.O_NOFOLLOW));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || (await procMissing())) return openNoLinksAsync(join(dirPath, name), flags);
      throw e;
    }
  }
  return openNoLinksAsync(join(dirPath, name), flags | constants.O_NOFOLLOW);
}

export function openDirAt(_dir: number, dirPath: string, name: string): number {
  return openNoLinks(join(dirPath, name), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
}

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

export function unlinkAt(_dir: number, _name: string, flags: number, path = _name): void {
  rmSync(path, { recursive: (flags & AT_REMOVEDIR) !== 0, force: false });
}

export function renameChecked(from: string, to: string): void {
  try {
    lstatSync(to);
    throw new SysError(E('EEXIST'), 'rename', to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  renameSync(from, to);
}

export const renameNoReplace = renameChecked;

// In-process fd lock registry (standalone chat-host.mjs has no flock FFI;
// listenHostSocket also acquires a cross-process atomic lockfile in <run>).
const heldByFd = new Map<number, string>();
const heldKeys = new Set<string>();

export function tryLock(fd: number, _mode: 'shared' | 'exclusive' = 'exclusive'): boolean {
  let key: string;
  try {
    const st = fstatSync(fd, { bigint: true });
    key = `${st.dev}:${st.ino}`;
  } catch {
    return false;
  }
  // Prune stale entries for closed or OS-reused numeric descriptors before checking.
  for (const [otherFd, otherKey] of [...heldByFd]) {
    if (otherFd === fd) {
      if (otherKey === key) return true;
      heldByFd.delete(otherFd);
      heldKeys.delete(otherKey);
      continue;
    }
    try {
      const ost = fstatSync(otherFd, { bigint: true });
      if (`${ost.dev}:${ost.ino}` !== otherKey) {
        heldByFd.delete(otherFd);
        heldKeys.delete(otherKey);
      }
    } catch {
      heldByFd.delete(otherFd);
      heldKeys.delete(otherKey);
    }
  }
  if (heldKeys.has(key)) return false;
  heldKeys.add(key);
  heldByFd.set(fd, key);
  return true;
}

export function unlock(fd: number): void {
  const key = heldByFd.get(fd);
  if (key !== undefined) {
    heldByFd.delete(fd);
    heldKeys.delete(key);
  }
}

export function closeQuietly(fd: number): void {
  unlock(fd);
  try {
    closeSync(fd);
  } catch {
    // closed
  }
}

export function darwinIsWatchableFs(): boolean {
  return true;
}

export function isWatchableFs(_path: string): boolean {
  return true;
}

export async function isWatchableFsAsync(_path: string): Promise<boolean> {
  return true;
}
