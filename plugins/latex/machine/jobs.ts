// @state latex-build | Node and leased directory | completion or owner exit | validate directory and marker before cleanup | reclaim only verified idle jobs | Current build owner
// A build holds its marker locked even across node takeover. A directory
// name or timestamp alone cannot establish that it belongs to this feature.
import { closeSync, constants, fstatSync, lstatSync, openSync, rmdirSync } from 'node:fs';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { posix } from 'node:path';
import { renameNoReplace, tryLock } from '../../../backend/machine/sys/fs.ts';

const PREFIX = 'latex-job-';
const RETENTION = 60 * 60_000;

function directoryId(root: string) {
  const dir = lstatSync(root, { bigint: true });
  if (!dir.isDirectory() || Number(dir.uid) !== process.getuid!() || dir.mode & 0o077n) throw new Error('unowned staging directory');
  return `.lease-v1-${dir.dev}-${dir.ino}`;
}

function acquire(root: string, create: boolean) {
  const marker = directoryId(root);
  const flags = constants.O_RDWR | constants.O_NONBLOCK | constants.O_NOFOLLOW;
  const fd = openSync(posix.join(root, marker), create ? flags | constants.O_CREAT | constants.O_EXCL : flags, 0o600);
  let closed = false;
  try {
    const file = fstatSync(fd, { bigint: true });
    if (
      !file.isFile() ||
      file.size !== 0n ||
      file.nlink !== 1n ||
      file.mode & 0o077n ||
      Number(file.uid) !== process.getuid!() ||
      !tryLock(fd)
    )
      throw new Error('unavailable staging lease');
    const verify = (path = root) => {
      if (closed || directoryId(path) !== marker) throw new Error('staging directory changed');
      const now = lstatSync(posix.join(path, marker), { bigint: true });
      if (now.dev !== file.dev || now.ino !== file.ino || now.nlink !== 1n || now.size !== 0n) throw new Error('staging lease changed');
    };
    verify();
    return {
      root,
      verify,
      async remove() {
        verify();
        // Claim the tree before recursive removal so a new occupant of
        // the original path is never part of this cleanup.
        const trash = posix.join(posix.dirname(root), 'latex-reap-' + posix.basename(root).slice(-6));
        if (root !== trash) renameNoReplace(root, trash);
        verify(trash);
        await rm(trash, { recursive: true, force: true });
      },
      close() {
        if (!closed) closeSync(fd);
        closed = true;
      },
    };
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

export async function newJob(dir: string) {
  const root = await mkdtemp(posix.join(await realpath(dir), PREFIX));
  try {
    return acquire(root, true);
  } catch (e) {
    // Never remove a tree when ownership could not be established.
    try {
      rmdirSync(root);
    } catch {
      /* nonempty or gone */
    }
    throw e;
  }
}

export async function reapJobs(dir: string, now = Date.now(), signal?: AbortSignal) {
  for (const file of await readdir(dir, { withFileTypes: true })) {
    if (signal?.aborted) return;
    if (!file.isDirectory() || !/^latex-(job|reap)-[A-Za-z0-9]{6}$/.test(file.name)) continue;
    const path = posix.join(dir, file.name);
    try {
      if (lstatSync(path).mtimeMs >= now - RETENTION) continue;
      const lease = acquire(path, false);
      try {
        await lease.remove();
      } finally {
        lease.close();
      }
    } catch {
      /* busy, replaced, or ownership unknown */
    }
  }
}
