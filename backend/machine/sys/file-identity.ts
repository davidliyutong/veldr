import { fstatSync, lstatSync, unlinkSync, type BigIntStats } from 'node:fs';
import { sameFile, type FileId } from '#shared/host/regular.ts';
import { tryLock, unlock } from './fs.ts';
import { Fail } from '#shared/lib/fail.ts';

export const notRegular = (path: string) => new Fail('bad_params', 400, `${path} is not a regular file`);

// A persisted upload note and a SQLite page can outlive the open descriptor.
// Include creation time where available to distinguish inode reuse.
export const fileIdentity = (st: BigIntStats) => `${st.dev}:${st.ino}:${st.birthtimeNs}`;

// An editor save and a replacing upload can reach the same file through
// different hard links. Check preconditions only after prior writers finish.
const writes = new Map<string, Promise<unknown>>();

export async function withFileWrite<T>(path: string, fd: number, work: () => Promise<T>): Promise<T> {
  const file = fstatSync(fd, { bigint: true });
  if (!file.isFile()) throw notRegular(path);
  const key = `${file.dev}:${file.ino}`;
  const prior = writes.get(key) ?? Promise.resolve();
  const run = async () => {
    // Native uploads in this node and a draining predecessor share flock.
    if (!tryLock(fd)) throw new Fail('busy', 409, 'another writer holds the file');
    try {
      return await work();
    } finally {
      unlock(fd);
    }
  };
  const current = prior.then(run, run);
  writes.set(key, current);
  try {
    return await current;
  } finally {
    if (writes.get(key) === current) writes.delete(key);
  }
}

export function isOwnPath(path: string, file: number | FileId): boolean {
  try {
    const id = typeof file === 'number' ? fstatSync(file, { bigint: true }) : file;
    return sameFile(id, lstatSync(path, { bigint: true }));
  } catch {
    return false;
  }
}

/** Keep the descriptor open through cleanup. Never unlink a replacement. */
export function removeOwn(path: string, file: number | FileId): boolean {
  try {
    if (!isOwnPath(path, file)) return false;
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}
