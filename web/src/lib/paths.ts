// Paths on machines (POSIX, absolute, or "~" for the home), as every control
// that shows, types or browses a folder of a machine spells them: the file
// explorer, the chat's file picker, the workspace, download and save
// dialogs, the search's scope, a folder's preview (components/PathBar.tsx,
// components/PathInput.tsx).
import { ApiError } from './api';
import { FileCode } from './files';

/** p without trailing slashes; "/" for the root. */
export function normalizeDir(p: string): string {
  return p.replace(/\/+$/, '') || '/';
}

export function join(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

/** The folder p is in; "/" for the root and for a name without a folder. */
export function parentOf(p: string): string {
  const clean = normalizeDir(p);
  const i = clean.lastIndexOf('/');
  return i > 0 ? clean.slice(0, i) : '/';
}

export function baseName(p: string): string {
  return p.slice(p.lastIndexOf('/') + 1) || p;
}

/** Whether p is dir or below it. */
export const within = (p: string, dir: string) => p === dir || p.startsWith(dir === '/' ? '/' : dir + '/');

/** p relative to root ("." for root itself), p itself outside it. */
export function relativePath(root: string | undefined, p: string): string {
  if (!root) return p;
  if (p === root) return '.';
  const pre = root === '/' ? '/' : root + '/';
  return p.startsWith(pre) ? p.slice(pre.length) : p;
}

/** p relative to the folder root, as a file picker labels what it
 * attaches; p itself outside root. */
export function relativePosix(root: string, p: string): string {
  return relativePath(normalizeDir(root), p);
}

/** The folders from the root, or from the home ("~") for a path below it,
 * to p: [path, name]. */
export function crumbs(p: string, home?: string): Array<[string, string]> {
  const clean = normalizeDir(p);
  const out: Array<[string, string]> = [];
  let start = 0;
  if (home && home !== '/' && within(clean, home)) {
    out.push([home, '~']);
    start = home.length;
  } else out.push(['/', '/']);
  for (const part of clean.slice(start).split('/')) {
    if (!part) continue;
    const prev = out[out.length - 1][0];
    out.push([join(prev, part), part]);
  }
  return out;
}

/** Splits a typed path into the directory to list and the name prefix to
 * match: "~/src/we" → ["~/src", "we"], "/opt/" → ["/opt", ""]. */
export function completionParts(value: string): [dir: string, prefix: string] {
  const i = value.lastIndexOf('/');
  if (i < 0) return [value === '~' ? '~' : '', value === '~' ? '' : value];
  return [value.slice(0, i) || '/', value.slice(i + 1)];
}

/** A path the way the machine's agent reads it: "~" and "~/x" from home,
 * a relative path below home, an absolute one as it is (without trailing
 * slashes). Used when the machine's answer carries no path. */
export function expandPath(path: string, home: string): string {
  const p = path.length > 1 ? path.replace(/\/+$/, '') || '/' : path;
  if (p.startsWith('/')) return p;
  const h = home.length > 1 ? home.replace(/\/+$/, '') : home;
  if (p === '~') return h;
  return `${h === '/' ? '' : h}/${p.startsWith('~/') ? p.slice(2) : p}`;
}

/** A path as typed: the home as "~". */
export function tildePath(p: string, home?: string): string {
  if (home && home !== '/' && within(p, home)) return '~' + p.slice(home.length);
  return p;
}

export type FolderProblem = 'missing' | 'file' | 'denied';

/** The problems of a typed folder by the code of its listing's failure
 * (lib/files.ts listDir). */
const FOLDER_PROBLEMS: Readonly<Record<string, FolderProblem>> = {
  [FileCode.NotFound]: 'missing',
  [FileCode.NotDir]: 'file',
  [FileCode.Denied]: 'denied',
  // The user's level does not allow it (the hub's).
  forbidden: 'denied',
};

/** What a failed listing of a typed folder says: the path is not there, it
 * is not a folder, the user may not read it, or the failure tells nothing
 * about the path (a lost connection). */
export function folderProblem(err: unknown): FolderProblem | undefined {
  return err instanceof ApiError ? FOLDER_PROBLEMS[err.code] : undefined;
}
