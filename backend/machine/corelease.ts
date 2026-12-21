// The node lock changes hands before the previous node's last session
// drains. A shared lease follows each node through that overlap.
import { closeSync, constants, openSync } from 'node:fs';
import { join } from 'node:path';
import { tryLock } from './sys/fs.ts';

function take(path: string, mode: 'shared' | 'exclusive'): number {
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    if (!tryLock(fd, mode)) throw new Error('terminal core transition busy');
    return fd;
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

export function holdNodeLease(run: string): number {
  return take(join(run, 'node.clients.lock'), 'shared');
}

/** Never request a takeover, disconnect a hub or wait on a busy service. */
export async function withDrainedNodes<T>(run: string, action: () => Promise<T>): Promise<T> {
  const locks: number[] = [];
  try {
    for (const name of ['node.lock', 'node.clients.lock', 'termcore.lock']) locks.push(take(join(run, name), 'exclusive'));
    return await action();
  } finally {
    for (const fd of locks.reverse()) closeSync(fd);
  }
}
