// Bounded recursive file & directory finder on a machine:
// - match: "fuzzy" (default, for @ path completion): read-only BFS walk (never
//   follows symlinks), .gitignore-aware, capped at MAX_VISITED entries and
//   FIND_TIMEOUT_MS so huge repositories stay snappy.
// - match: "name" (for the File Explorer's whole-project filename filter):
//   read-only BFS walk (never follows symlinks), honoring the explorer's hidden
//   and exclude settings, optional regular expressions (RE2's syntax, matched
//   in linear time: a pattern from the client cannot stall the node by
//   backtracking, which no deadline between entries would stop), higher
//   visit/time caps,
//   and two-priority traversal so project files are searched before heavy
//   dependency/build directories when not explicitly excluded.
// Either reads a folder's names in batches (#machine/sys/dirnames.ts, a
// reader of the walk's own) and no more of them than it may still visit,
// plus one that says there is more: a folder within that is read whole and
// taken in name order, a larger one in such chunks, each in name order. Once
// stopped (its time, or the hub stopped waiting) it starts no call; a call
// that does not return (a dead mount) holds a thread, not the walk, which
// answers in time without it, and Pending counts the calls until they
// return, for the walks' bound (machine.ts) to include them.
import { Stopped } from '../../../backend/machine/sys/ignore.ts';
import { walkCalls, walkProject } from '../../../backend/machine/sys/project.ts';
import { walkDir } from '../../../backend/machine/io.ts';
import type { Stats } from 'node:fs';
import { stat } from 'node:fs/promises';
import { posix } from 'node:path';
import { RE2JS } from '../../../backend/shared/vendor/re2.ts';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { Pending } from '../../../backend/shared/lib/wait.ts';
import type { TypedFolder } from '../../../backend/machine/sys/dirnames.ts';
import { MAX_FIND_LIMIT, type FindMatch, type FindResult } from '../protocol.ts';
import { DEFAULT_EXCLUDE, compileExclude } from '../shared/contract.ts';

export const DEFAULT_FIND_LIMIT = 50;
export { MAX_FIND_LIMIT };
export const MAX_VISITED = 2000;
export const FIND_TIMEOUT_MS = 2000;
export const EXPLORER_MAX_VISITED = 50_000;
export const EXPLORER_TIMEOUT_MS = 5_000;
const MAX_HITS = 5_000;

const DEFAULT_SKIP = new Set([
  '.git',
  'node_modules',
  '.hg',
  '.svn',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.cache',
  'target',
  '__pycache__',
  '.venv',
  'venv',
]);

/** Heavy dependency/cache directories searched only after regular project
 * directories in explorer filename search (unless already excluded). */
const DEFERRED_DIRS = new Set(['node_modules', 'target', '__pycache__', '.venv', 'venv', '.next', '.nuxt', '.cache']);

/** Scores how well rel/name matches query (lower is better; -1 = no match). */
function scoreMatch(rel: string, name: string, q: string): number {
  if (!q) return 0;
  const lr = rel.toLowerCase();
  const ln = name.toLowerCase();
  if (ln === q) return 0;
  if (ln.startsWith(q)) return 1;
  if (lr.startsWith(q)) return 2;
  const ni = ln.indexOf(q);
  if (ni >= 0) return 3 + Math.min(ni, 50) * 0.01;
  const ri = lr.indexOf(q);
  if (ri >= 0) return 4 + Math.min(ri, 100) * 0.005;
  // Subsequence fuzzy match across rel.
  let qi = 0;
  let gaps = 0;
  let last = -1;
  for (let i = 0; i < lr.length && qi < q.length; i++) {
    if (lr[i] === q[qi]) {
      if (last >= 0 && i > last + 1) gaps++;
      last = i;
      qi++;
    }
  }
  if (qi < q.length) return -1;
  return 5 + Math.min(gaps, 50) * 0.02;
}

export interface FindOptions {
  dir: string;
  query?: string;
  limit?: number;
  match?: 'fuzzy' | 'name';
  regex?: boolean;
  noIgnore?: boolean;
  hidden?: boolean;
  exclude?: readonly string[];
  maxVisited?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Counts the calls the walk starts until they return (default: its own). */
  pending?: Pending;
  /** The system calls (tests replace them); a folder's entries come in
   * batches (default: a DirNames of the walk's own, ended with it), the
   * starting folder's through a link at its name. */
  stat?: (p: string) => Promise<Stats>;
  lstat?: (p: string) => Promise<Stats>;
  opendir?: (p: string, follow: boolean) => Promise<TypedFolder>;
}

/** Scores a filename/path substring match for explorer search (-1 = no match). */
function scoreName(rel: string, name: string, q: string, matchPath: boolean): number {
  const ln = name.toLowerCase();
  if (!matchPath) {
    if (ln === q) return 0;
    if (ln.startsWith(q)) return 1;
    const ni = ln.indexOf(q);
    return ni >= 0 ? 2 + Math.min(ni, 50) * 0.01 : -1;
  }
  const lr = rel.toLowerCase();
  if (lr === q) return 0;
  if (lr.startsWith(q)) return 1;
  const ri = lr.indexOf(q);
  return ri >= 0 ? 2 + Math.min(ri, 100) * 0.005 : -1;
}

/** Scores a regular-expression match against name (or rel when pattern includes /). */
function scoreRegex(rel: string, name: string, re: RE2JS, matchPath: boolean): number {
  const m = re.matcher(name);
  if (m.find()) {
    if (m.start() === 0 && m.end() === name.length) return 0;
    if (m.start() === 0) return 1;
    return 2 + Math.min(m.start(), 50) * 0.01;
  }
  if (!matchPath) return -1;
  const rm = re.matcher(rel);
  if (!rm.find()) return -1;
  return 3 + Math.min(rm.start(), 100) * 0.005;
}

/** Walks dir breadth-first (without following symlinks), returning matching
 * files and directories ranked by relevance to query. */
export async function findFiles(o: FindOptions): Promise<FindResult> {
  if (!o.dir || o.dir.includes('\0')) throw new Fail('bad_params', 400, 'dir required');
  const mode = o.match ?? 'fuzzy';
  const isNameMode = mode === 'name';
  const respectGitignore = !isNameMode || !o.noIgnore;
  const signal = o.signal ?? new AbortController().signal;
  const timeoutMs = o.timeoutMs ?? (isNameMode ? EXPLORER_TIMEOUT_MS : FIND_TIMEOUT_MS);
  const deadline = Date.now() + timeoutMs;
  const stop = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const stopped = () => stop.aborted || Date.now() >= deadline;
  const pending = o.pending ?? new Pending();
  const w = walkCalls(stop, stopped, pending, o.lstat);
  // Nobody waits for an answer: no call.
  if (stopped()) return { matches: [], truncated: true };
  let isDir: boolean;
  try {
    isDir = (await w.call(() => (o.stat ?? stat)(o.dir))).isDirectory();
  } catch (e) {
    if (e instanceof Stopped) return { matches: [], truncated: true };
    const code = (e as NodeJS.ErrnoException).code;
    const msg = `${o.dir}: ${(e as Error).message}`;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new Fail('not_found', 404, msg);
    if (code === 'EACCES' || code === 'EPERM') throw new Fail('denied', 403, msg);
    throw new Fail('failed', 400, msg);
  }
  if (!isDir) throw new Fail('not_dir', 400, `${o.dir} is not a directory`);

  const useRegex = o.regex === true;
  const rawInput = o.query ?? '';
  if (Buffer.byteLength(rawInput) > 256 || /[\0\r\n]/.test(rawInput)) throw new Fail('bad_params', 400, 'invalid query');
  const rawQuery = useRegex ? rawInput : rawInput.trim();
  const q = useRegex ? rawQuery : rawQuery.replace(/^\.\//, '').toLowerCase();

  let regex: RE2JS | undefined;
  if (useRegex && rawQuery !== '') {
    try {
      regex = RE2JS.compile(rawQuery, RE2JS.CASE_INSENSITIVE);
    } catch (e) {
      throw new Fail('bad_regex', 400, (e as Error).message, { detail: (e as Error).message });
    }
  }

  if (isNameMode && !q) return { matches: [] };

  const limit = Math.max(1, Math.min(o.limit ?? DEFAULT_FIND_LIMIT, MAX_FIND_LIMIT));
  const maxVisited = o.maxVisited ?? (isNameMode ? EXPLORER_MAX_VISITED : MAX_VISITED);
  const matchPath = q.includes('/');
  const firstSeg = q.split('/')[0] ?? '';
  const allowHidden = o.hidden ?? (!isNameMode && (q.startsWith('.') || q.includes('/.')));
  const hits: Array<{ match: FindMatch; score: number }> = [];
  let truncated = false;
  if (!o.stat && !o.lstat && !o.opendir) {
    const remainingMs = Math.max(1, deadline - Date.now());
    const skipDirs = !isNameMode ? [...DEFAULT_SKIP].filter((name) => firstSeg !== name.toLowerCase()) : [];
    const deferDirs = isNameMode ? [...DEFERRED_DIRS] : [];
    const excludeGlobs = isNameMode ? [...(o.exclude ?? DEFAULT_EXCLUDE)] : o.exclude ? [...o.exclude] : [];
    const allowNames = !isNameMode ? ['.env.example'] : [];
    const walked = await walkDir({
      dir: o.dir,
      mode: 'bfs',
      respectGitignore,
      includeHidden: allowHidden,
      allowNames,
      skipDirs,
      deferDirs,
      excludeGlobs,
      maxEntries: maxVisited,
      timeoutMs: remainingMs,
      signal: stop,
      pending,
    });
    if (walked.truncated) truncated = true;
    for (const ent of walked.entries) {
      const score = regex
        ? scoreRegex(ent.rel, ent.name, regex, matchPath)
        : isNameMode
          ? scoreName(ent.rel, ent.name, q, matchPath)
          : scoreMatch(ent.rel, ent.name, q);
      if (score >= 0) {
        hits.push({
          score,
          match: {
            path: posix.join(o.dir, ent.rel),
            rel: ent.rel,
            name: ent.name,
            ...(ent.isDir ? { is_dir: true } : {}),
          },
        });
        if (hits.length >= MAX_HITS) {
          truncated = true;
          break;
        }
      }
      if (!q && hits.length >= limit * 2) break;
    }
  } else {
    const isExcluded = isNameMode ? compileExclude(o.exclude ?? DEFAULT_EXCLUDE) : o.exclude ? compileExclude(o.exclude) : () => false;
    const result = await walkProject({
      dir: o.dir,
      calls: w,
      pending,
      ignore: respectGitignore,
      maxEntries: maxVisited,
      opendir: o.opendir,
      initial: null,
      defer: (name) => isNameMode && DEFERRED_DIRS.has(name),
      accept({ name, directory }) {
        if (!isNameMode && directory && DEFAULT_SKIP.has(name) && firstSeg !== name.toLowerCase()) return false;
        if (name.startsWith('.') && !allowHidden && (isNameMode || name !== '.env.example')) return false;
        return !isExcluded(name);
      },
      visit({ name, rel, directory: entIsDir }) {
        const abs = posix.join(o.dir, rel);
        const score = regex
          ? scoreRegex(rel, name, regex, matchPath)
          : isNameMode
            ? scoreName(rel, name, q, matchPath)
            : scoreMatch(rel, name, q);
        if (score >= 0) {
          hits.push({
            score,
            match: {
              path: abs,
              rel,
              name,
              ...(entIsDir ? { is_dir: true } : {}),
            },
          });
          if (hits.length >= MAX_HITS) {
            truncated = true;
            return false;
          }
        }

        return !!q || hits.length < limit * 2;
      },
    });
    if (result !== 'done') truncated = true;
  }

  hits.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    // With no query, show directories before files at the same depth.
    if (!q) {
      const da = a.match.rel.split('/').length;
      const db = b.match.rel.split('/').length;
      if (da !== db) return da - db;
      if (!!a.match.is_dir !== !!b.match.is_dir) return a.match.is_dir ? -1 : 1;
    }
    if (a.match.rel.length !== b.match.rel.length) return a.match.rel.length - b.match.rel.length;
    return a.match.rel < b.match.rel ? -1 : a.match.rel > b.match.rel ? 1 : 0;
  });

  const more = truncated || hits.length > limit;
  return {
    matches: hits.slice(0, limit).map((h) => h.match),
    ...(more ? { truncated: true } : {}),
  };
}
