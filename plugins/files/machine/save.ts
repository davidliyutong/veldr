// Editor saves rewrite the original inode to preserve permissions,
// extended attributes and hard links. Check the bytes on the descriptor
// that will be truncated, after earlier saves and uploads have finished.
import { close, fstat, type Stats } from 'node:fs';
import { lstat, readlink, realpath, stat } from 'node:fs/promises';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { codeOf, errCode } from '../../../backend/machine/guard.ts';
import { withFileWrite } from '../../../backend/machine/sys/file-identity.ts';
import {
  PartialWriteError,
  conflictFail as conflict,
  createFile,
  lstatOrNull,
  openWriteTarget,
  prefixSha256,
  rewriteFile,
  type UploadFill,
  type UploadSource,
} from '../../../backend/machine/uploads.ts';
import { MAX_WRITE, type Entry } from '../protocol.ts';
import { entryOf } from './stat.ts';

const { basename, dirname, join } = posix;
const fstatAsync = promisify(fstat);
const closeAsync = promisify(close);

/** What a save expects: the file as the editor loaded it (expect; none:
 * the file must not exist), unless force. */
interface Expect {
  expect?: Entry;
  force?: boolean;
}

/** The failure of a save as the plugin answers it: partial_write with the
 * cause's code (no_space…) as its message, which the UIs show with it. */
export function saveErr(e: unknown): Fail {
  if (e instanceof PartialWriteError) return new Fail('partial_write', 500, codeOf(e.cause).code);
  return codeOf(e);
}

/** Checks that the file p, which is there as fi, is what a save expects. */
function expected(p: string, fi: Stats, w: Expect): void {
  if (w.force) return;
  if (!w.expect?.exists) throw conflict(p, fi); // a new file was expected
  if (fi.size !== w.expect.size || Math.floor(fi.mtimeMs) !== w.expect.mtime) throw conflict(p, fi);
}

/** Checks the file at p before the text is received; the save checks it
 * again on the file it opens. */
export async function precondition(p: string, w: Expect): Promise<void> {
  if (w.force) return;
  let fi: Stats;
  try {
    fi = await stat(p);
  } catch (e) {
    if (errCode(e) !== 'ENOENT') throw codeOf(e);
    if (w.expect?.exists) throw conflict(p, null);
    return;
  }
  if (fi.isDirectory()) throw new Fail('bad_params', 400, `${p} is a directory`);
  expected(p, fi, w);
}

/** Resolves directories and symbolic links while preserving the final name.
 * On macOS realpath on a file can give another hard link's name. */
export async function target(p: string): Promise<string> {
  let real: string;
  let entry: Stats;
  try {
    real = join(await realpath(dirname(p)), basename(p));
    entry = await lstat(real);
  } catch (e) {
    if (errCode(e) === 'ENOENT') return p; // a new file
    throw codeOf(e);
  }
  if (!entry.isSymbolicLink()) return real;
  try {
    await stat(real); // Refuse dangling links and loops before resolving the target.
    const link = await readlink(real);
    // Leave `..` in the link text for the filesystem to resolve after directory links.
    return target(posix.isAbsolute(link) ? link : `${dirname(real)}/${link}`);
  } catch (e) {
    throw codeOf(e);
  }
}

export async function writeFile(path: string, src: UploadSource, w: Expect, fill?: UploadFill): Promise<Entry> {
  const digest = w.force ? undefined : w.expect?.sha256;
  let fd = await openWriteTarget(path, !!digest);
  if (fd === null) {
    if (!w.force && w.expect?.exists) throw conflict(path, null);
    const real = join(await realpath(dirname(path)), basename(path));
    try {
      return entryOf(path, await createFile(real, src, { fill }));
    } catch (e) {
      // Another creator won. A forced save can try that file once.
      if (errCode(e) === 'EEXIST' && w.force) fd = await openWriteTarget(real);
      else if (errCode(e) !== 'EEXIST' && errCode(e) !== 'ELOOP') throw codeOf(e);
      if (fd === null) throw conflict(path, await lstatOrNull(real));
    }
  }
  const file = fd;
  try {
    return await withFileWrite(path, file, async () => {
      const fi = await fstatAsync(file);
      expected(path, fi, w);
      if (digest) {
        if (fi.size > MAX_WRITE) throw conflict(path, fi);
        const hash = await prefixSha256(file, fi.size, () => false).catch((e) => {
          if (e instanceof Fail && e.code === 'upload_mismatch') throw conflict(path, fi);
          throw e;
        });
        if (hash !== digest) throw conflict(path, fi);
        expected(path, await fstatAsync(file), w);
      }
      return entryOf(path, await rewriteFile(path, file, src, { fill }));
    });
  } finally {
    await closeAsync(file).catch(() => {});
  }
}
