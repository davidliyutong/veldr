// Temporary files the node writes outside its own directories: an
// upload's, streamed beside the file it becomes (files/machine/save.ts
// uploadFile, fsops.ts writeUpload) and removed or renamed into place when
// the upload ends. One that a node ending while it wrote it left (killed,
// its machine restarted) would stay in the user's directory for good, so
// each is noted in the host's directory while it exists
// (<host>/pending/<random>.json: its path and the process that writes it),
// and housekeeping (at the node's start, then daily) removes what a
// process that is gone left: the file, while it is still a regular file of
// this user with the name such files have, and then the note.
import { randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { posix } from 'node:path';
import { SLUG } from '#shared/lib/brand.ts';
import type { Logger } from '#shared/lib/log.ts';
import { startToken } from './sys/proc.ts';

/** The notes' directory below the host's directory. */
export const PENDING_DIR = 'pending';
/** The name of an upload's temporary file starts so. */
export const UPLOAD_TEMP_PREFIX = `.${SLUG}-upload-`;
/** A note that cannot be read goes after this long. */
const BAD_NOTE_MS = 24 * 60 * 60_000;
/** The most notes one sweep reads. */
const MAX_NOTES = 4096;

interface Note {
  path: string;
  pid: number;
  start: string | null;
}

/** Notes path, a temporary file this process just created, in the host
 * directory host's notes; the function returned removes the note, once the
 * file is gone or renamed into place. Without host, or when the note cannot
 * be written, nothing is noted: the upload goes on. */
export async function notePending(host: string | undefined, path: string): Promise<() => Promise<void>> {
  const none = async () => {};
  if (!host) return none;
  const dir = posix.join(host, PENDING_DIR);
  const file = posix.join(dir, `${randomBytes(8).toString('hex')}.json`);
  try {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const note: Note = { path, pid: process.pid, start: startToken(process.pid) };
    await fsp.writeFile(file, JSON.stringify(note), { mode: 0o600, flag: 'wx' });
  } catch {
    return none;
  }
  return () => fsp.rm(file, { force: true }).catch(() => {});
}

/** Whether the process a note names may still run: the same number,
 * started when the note says (a note that could not say: any process of
 * that number, and the file stays). */
function running(n: Note): boolean {
  if (!(n.pid > 0)) return false;
  if (n.start !== null) return startToken(n.pid) === n.start;
  try {
    process.kill(n.pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Removes the temporary files whose writers are gone, and their notes. */
export async function sweepPending(host: string, logger: Logger, now = Date.now()): Promise<void> {
  const dir = posix.join(host, PENDING_DIR);
  let names: string[];
  try {
    names = (await fsp.readdir(dir)).slice(0, MAX_NOTES);
  } catch {
    return;
  }
  const uid = process.getuid?.() ?? -1;
  for (const name of names) {
    const file = posix.join(dir, name);
    try {
      const st = await fsp.lstat(file);
      if (!st.isFile()) continue;
      let n: Note | null = null;
      try {
        const v = JSON.parse(await fsp.readFile(file, 'utf8')) as Partial<Note>;
        if (typeof v.path === 'string' && typeof v.pid === 'number' && (typeof v.start === 'string' || v.start === null))
          n = { path: v.path, pid: v.pid, start: v.start };
      } catch {
        // written in part
      }
      if (!n) {
        if (now - st.mtimeMs > BAD_NOTE_MS) await fsp.rm(file, { force: true });
        continue;
      }
      if (running(n)) continue;
      const fi = await fsp.lstat(n.path).catch(() => null);
      if (
        fi?.isFile() &&
        (uid < 0 || fi.uid === uid) &&
        posix.isAbsolute(n.path) &&
        posix.basename(n.path).startsWith(UPLOAD_TEMP_PREFIX)
      ) {
        await fsp.rm(n.path, { force: true });
        logger(`removed ${n.path}, an upload's temporary file a process that ended left`);
      }
      await fsp.rm(file, { force: true });
    } catch (e) {
      logger(`pending ${name}: ${(e as Error).message}`);
    }
  }
}
