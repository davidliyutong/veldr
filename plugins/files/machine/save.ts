// Editor saves rewrite the original inode to preserve permissions,
// extended attributes and hard links. Check the bytes on the descriptor
// that will be truncated, after earlier saves and uploads have finished.
import { close, fstat, type Stats } from 'node:fs';
import { lstat, readlink, realpath, stat } from 'node:fs/promises';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { codeOf, errCode, type Guard } from '../../../backend/machine/guard.ts';
import { sameFile, type FileId } from '../../../backend/shared/host/regular.ts';
import { isOwnPath, withFileWrite } from '../../../backend/machine/sys/file-identity.ts';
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
} from './stage.ts';
import { MAX_WRITE, type SaveParams } from '../protocol.ts';

const { basename, dirname, join } = posix;
const fstatAsync = promisify(fstat);
const closeAsync = promisify(close);

type Baseline = Extract<SaveParams, { mode: 'updateOrCreate' }>['expect'];
type Target = { path: string; parent: FileId; directory: string };
type SavePlan = Target & ({ kind: 'create' | 'recreate' } | { kind: 'rewrite'; baseline?: Baseline });

/** The failure of a save as the plugin answers it: partial_write with the
 * cause's code (no_space…) as its message, which the UIs show with it. */
export function saveErr(e: unknown): Fail {
  if (e instanceof PartialWriteError) return new Fail('partial_write', 500, codeOf(e.cause).code);
  return codeOf(e);
}

function expected(path: string, fi: Stats, baseline?: Baseline): void {
  if (baseline && (fi.size !== baseline.size || Math.floor(fi.mtimeMs) !== baseline.mtime)) throw conflict(path, fi);
}

/** Resolve the parent even for a missing file. On macOS resolving the
 * final name with realpath can substitute another hard link's name. */
async function target(p: string): Promise<Target & { file: Stats | null }> {
  const directory = dirname(p);
  const dir = await realpath(directory);
  const parent = await lstat(dir, { bigint: true });
  const path = join(dir, basename(p));
  if (!parent.isDirectory()) throw conflict(path, null);
  const file = await lstatOrNull(path);
  if (!file?.isSymbolicLink()) return { path, parent, directory, file };
  await stat(path); // Refuse dangling links and loops.
  const link = await readlink(path);
  // Resolve .. after directory links, without lexical normalization.
  return target(posix.isAbsolute(link) ? link : `${dir}/${link}`);
}

/** Decide before accepting the body. Once absent, the name may only be
 * acquired exclusively, even if a later occupant matches the baseline. */
export async function prepareSave(g: Guard, request: SaveParams): Promise<SavePlan> {
  try {
    const { file, ...resolved } = await target(g.resolveSave(request.path));
    const path = g.resolveSave(resolved.path);
    if (!file) return { ...resolved, kind: request.mode === 'create' ? 'create' : 'recreate' };
    if (!file.isFile()) throw new Fail('bad_params', 400, `${path} is not a regular file`);
    if (request.mode === 'create') throw conflict(path, file);
    const baseline = request.mode === 'updateOrCreate' ? request.expect : undefined;
    expected(path, file, baseline);
    return { ...resolved, kind: 'rewrite', baseline };
  } catch (e) {
    throw codeOf(e);
  }
}

export async function commitSave(g: Guard, plan: SavePlan, src: UploadSource, fill?: UploadFill): Promise<Stats> {
  const { path, parent, directory } = plan;
  g.resolveSave(path);
  // A path through a directory alias must still name the original parent.
  // Open only the canonical path, with links refused in every component.
  const dir = dirname(path);
  if (dir !== directory && !sameFile(await stat(directory, { bigint: true }), parent)) throw conflict(path, null);
  const checkParent = () => {
    if (!isOwnPath(dir, parent)) throw conflict(path, null);
  };
  const baseline = plan.kind === 'rewrite' ? plan.baseline : undefined;
  const digest = baseline?.sha256;
  const file = plan.kind === 'rewrite' ? await openWriteTarget(path, !!digest) : null;
  if (file === null) {
    // Only an explicitly new file inherits ordinary creation permissions.
    checkParent();
    try {
      return await createFile(path, src, { fill, mode: plan.kind === 'create' ? 0o666 : 0o600 });
    } catch (e) {
      if (errCode(e) === 'EEXIST' || errCode(e) === 'ELOOP') throw conflict(path, await lstatOrNull(path));
      throw e;
    }
  }
  try {
    return await withFileWrite(path, file, async () => {
      const fi = await fstatAsync(file);
      expected(path, fi, baseline);
      if (digest) {
        if (fi.size > MAX_WRITE) throw conflict(path, fi);
        const hash = await prefixSha256(file, fi.size).catch((e) => {
          if (e instanceof Fail && e.code === 'upload_mismatch') throw conflict(path, fi);
          throw e;
        });
        if (hash !== digest) throw conflict(path, fi);
        expected(path, await fstatAsync(file), baseline);
      }
      checkParent();
      return rewriteFile(path, file, src, { fill });
    });
  } finally {
    await closeAsync(file).catch(() => {});
  }
}
