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
