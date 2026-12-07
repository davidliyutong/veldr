// The logs of the node and of the programs the node starts in sessions of
// their own (Xvfb, code-server, the display keeper): their output goes
// straight to a file of the host's directory, which they append to
// (O_APPEND) for as long as they run, weeks for a node. A bound applied
// only when one starts is no bound, so the agent checks them every
// LOG_CHECK_MS: past LOG_MAX bytes, the last LOG_MAX bytes of a file go to
// <name>.old.log and the file is emptied in place (ftruncate), where every
// process that appends to it goes on writing at its start. What is written
// between the copy and the truncation is lost.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { posix } from 'node:path';
import type { Logger } from '#shared/lib/log.ts';

/** A log's bound, and its old file's. */
export const LOG_MAX = 1 << 20;
/** How often the agent looks at its logs. */
export const LOG_CHECK_MS = 60_000;

/** The file the end of log path moves to: node.log -> node.old.log. */
export const oldLog = (path: string): string => `${path.replace(/\.log$/, '')}.old.log`;

/** Moves the end of the log at path (at most max bytes, from the start of
 * a line) to its old file and empties it, when it is a regular file larger
 * than max; whether it did. A link is not followed. */
export async function boundLog(path: string, max = LOG_MAX): Promise<boolean> {
  let f;
  try {
    f = await open(path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return false; // none yet, or a link
  }
  try {
    const st = await f.stat();
    if (!st.isFile() || st.size <= max) return false;
    const b = Buffer.alloc(max);
    let n = 0;
    while (n < max) {
      const { bytesRead } = await f.read(b, n, max - n, st.size - max + n);
      if (bytesRead === 0) break;
      n += bytesRead;
    }
    // A line cut at the start goes.
    const nl = b.subarray(0, n).indexOf(10);
    const keep = b.subarray(nl >= 0 ? nl + 1 : 0, n);
    const old = await open(oldLog(path), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
    try {
      await old.write(keep);
    } finally {
      await old.close();
    }
    await f.truncate(0);
    return true;
  } finally {
    await f.close();
  }
}

/** Bounds the logs paths names every everyMs until signal ends. */
export async function boundLogs(o: {
  paths: () => readonly string[];
  signal: AbortSignal;
  logger: Logger;
  max?: number;
  everyMs?: number;
}): Promise<void> {
  const max = o.max ?? LOG_MAX;
  while (!o.signal.aborted) {
    for (const p of o.paths())
      try {
        if (await boundLog(p, max)) o.logger(`${posix.basename(p)} passed ${max} bytes: its end moved to ${posix.basename(oldLog(p))}`);
      } catch (e) {
        o.logger(`${posix.basename(p)}: ${(e as Error).message}`);
      }
    await new Promise<void>((r) => {
      if (o.signal.aborted) return r();
      const t = setTimeout(done, o.everyMs ?? LOG_CHECK_MS);
      function done() {
        clearTimeout(t);
        o.signal.removeEventListener('abort', done);
        r();
      }
      o.signal.addEventListener('abort', done, { once: true });
    });
  }
}
