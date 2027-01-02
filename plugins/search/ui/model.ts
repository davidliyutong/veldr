// What Project Search's panel draws of a result, without React: the rows
// (a file, then its matching lines while it is expanded), the names and
// folders of the files, the paths they open at, and the summary line.
import type { SearchFile, SearchMatch, SearchParams, SearchResult } from './api';

export type Row =
  | { kind: 'file'; id: string; file: SearchFile; open: boolean }
  | { kind: 'match'; id: string; file: SearchFile; match: SearchMatch; index: number };

/** The id of a file's row, and of its index-th matching line's. */
export const fileId = (f: SearchFile) => `f:${f.path}`;
export const matchId = (f: SearchFile, index: number) => `m:${index}:${f.path}`;

/** The rows of a result: each file (in the result's order), then its
 * lines unless it is collapsed. */
export function resultRows(r: SearchResult | undefined, collapsed: Readonly<Record<string, boolean>>): Row[] {
  const out: Row[] = [];
  for (const file of r?.files ?? []) {
    const open = !collapsed[file.path];
    out.push({ kind: 'file', id: fileId(file), file, open });
    if (open) file.matches.forEach((match, index) => out.push({ kind: 'match', id: matchId(file, index), file, match, index }));
  }
  return out;
}

/** The matches of a file (several on a line count each). */
export const matchesOf = (f: SearchFile) => f.matches.reduce((n, m) => n + Math.max(1, m.ranges.length), 0);

/** A relative path's name and the folder it is in ("" at the top). */
export function splitPath(rel: string): { name: string; folder: string } {
  const i = rel.lastIndexOf('/');
  return i < 0 ? { name: rel, folder: '' } : { name: rel.slice(i + 1), folder: rel.slice(0, i) };
}

/** The absolute path of a file of the result. */
export const joinPath = (dir: string, rel: string) => (dir.endsWith('/') ? dir + rel : `${dir}/${rel}`);

/** Every result as text (Copy All Results): each file's path, then its
 * lines, each with its number, as VS Code copies them; files apart by an
 * empty line. */
export function allResultsText(r: SearchResult): string {
  return r.files.map((f) => [f.path, ...f.matches.map((m) => `  ${m.line}: ${m.preview}`)].join('\n')).join('\n\n');
}

/** The row the arrows move to from id: step rows on, staying in bounds. */
export function stepRow(rows: readonly Row[], id: string | undefined, step: number): string | undefined {
  if (!rows.length) return undefined;
  const i = id ? rows.findIndex((r) => r.id === id) : -1;
  if (i < 0) return rows[step > 0 ? 0 : rows.length - 1].id;
  return rows[Math.min(rows.length - 1, Math.max(0, i + step))].id;
}

/** A search's identity: the same one is not run again. */
export const paramsKey = (m: string, p: SearchParams) =>
  JSON.stringify([m, p.dir, p.query, !!p.regex, !!p.caseSensitive, !!p.wholeWord, !!p.noIgnore, p.include ?? '', p.exclude ?? '']);

/** Appends a subsequent page to the accumulated result, merging a split
 * boundary file without duplicating lines and accumulating match and
 * skipped-long-line counts. */
export function appendSearchPage(prev: SearchResult, page: SearchResult): SearchResult {
  const files = prev.files.slice();
  let duplicateMatches = 0;
  for (const incoming of page.files) {
    const last = files[files.length - 1];
    if (last && last.path === incoming.path) {
      const seen = new Set(last.matches.map((m) => m.line));
      const added: SearchMatch[] = [];
      for (const m of incoming.matches) {
        if (seen.has(m.line)) duplicateMatches += Math.max(1, m.ranges.length);
        else added.push(m);
      }
      if (added.length) files[files.length - 1] = { ...last, matches: [...last.matches, ...added] };
    } else if (files.some((f) => f.path === incoming.path)) {
      duplicateMatches += matchesOf(incoming);
    } else {
      files.push(incoming);
    }
  }
  const skippedLongLines = (prev.skippedLongLines ?? 0) + (page.skippedLongLines ?? 0);
  const hasMore = !!page.nextCursor;
  const stopReason = page.reason && page.reason !== 'max_results' && page.reason !== 'long_line' ? page.reason : undefined;
  const reason = stopReason ?? (hasMore ? 'max_results' : skippedLongLines > 0 ? 'long_line' : undefined);
  const truncated = !!(stopReason || hasMore || skippedLongLines > 0);
  return {
    engine: page.engine,
    dir: prev.dir,
    files,
    matchCount: prev.matchCount + Math.max(0, page.matchCount - duplicateMatches),
    ...(truncated ? { truncated: true } : {}),
    ...(reason ? { reason } : {}),
    ...(skippedLongLines > 0 ? { skippedLongLines } : {}),
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
  };
}

/** A directory as the panel shows it: the home directory as "~". */
export function shortDir(dir: string, home: string | undefined): string {
  if (!home || home === '/') return dir;
  if (dir === home) return '~';
  return dir.startsWith(home + '/') ? '~' + dir.slice(home.length) : dir;
}
