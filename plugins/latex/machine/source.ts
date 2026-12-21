import { constants } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { posix } from 'node:path';
import { fileStamp } from '../../../backend/machine/sys/file-stamp.ts';
import { openNoLinksAsync } from '../../../backend/machine/sys/fs.ts';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { texName, graphicName, MAX_SOURCE } from '../shared/contract.ts';

/** Only paths beneath the selected root, never through a nested link.
 * The root itself may have a system alias (such as /tmp on Darwin). */
async function readInput(root: string, name: string, signal: AbortSignal, pinned: boolean, max: number) {
  try {
    signal.throwIfAborted();
    const dir = await realpath(root);
    if (pinned && dir !== root) throw new Fail('denied', 403);
    const path = posix.join(dir, name);
    if (posix.relative(dir, path) !== name || (await realpath(path)) !== path) throw new Fail('denied', 403);
    signal.throwIfAborted();
    const file = await openNoLinksAsync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      signal.throwIfAborted();
      const st = await file.stat();
      if (!st.isFile() || st.nlink !== 1) throw new Fail('denied', 403);
      if (st.size > max) throw new Fail('too_large', 413);
      const data = Buffer.alloc(st.size);
      for (let i = 0; i < data.length;) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(data, i, data.length - i, i);
        if (!bytesRead) throw new Fail('failed', 409);
        i += bytesRead;
      }
      const end = await file.stat();
      if (end.size !== st.size || end.mtimeMs !== st.mtimeMs || end.ctimeMs !== st.ctimeMs) throw new Fail('failed', 409);
      return {
        data,
        mtime: Math.floor(st.mtimeMs),
        size: st.size,
        stamp: fileStamp(st),
      };
    } finally {
      await file.close();
    }
  } catch (error) {
    if (signal.aborted) throw new Fail('cancelled', 499);
    if (error instanceof Fail) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Fail('not_found', 404);
    throw new Fail('denied', 403);
  }
}

export async function source(root: string, name: string, signal: AbortSignal, pinned = false) {
  if (!texName(name)) throw new Fail('denied', 403);
  const { data, ...version } = await readInput(root, name, signal, pinned, MAX_SOURCE);
  if (data.includes(0)) throw new Fail('bad_request', 400);
  try {
    return { ...version, text: new TextDecoder('utf8', { fatal: true }).decode(data) };
  } catch {
    throw new Fail('bad_request', 400);
  }
}

export async function readGraphic(root: string, name: string, signal: AbortSignal, pinned: boolean, remaining: number) {
  if (!graphicName(name)) throw new Fail('denied', 403);
  const file = await readInput(root, name, signal, pinned, remaining);
  const prefix = /[.]png$/i.test(name) ? '89504e470d0a1a0a' : /[.]pdf$/i.test(name) ? '255044462d' : 'ffd8ff';
  if (file.data.toString('hex', 0, prefix.length / 2) !== prefix) throw new Fail('bad_request', 400);
  return file;
}
