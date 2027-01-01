// Recursive file & directory finders on a machine:
// - findFiles (for @ path completion): read-only BFS walk (never follows
//   symlinks), .gitignore-aware, ranked, capped at MAX_VISITED entries and
//   FIND_TIMEOUT_MS so huge repositories stay snappy.
// - filterFiles (for the File Explorer's whole-project filename filter): the
//   same walk without a bound on what it visits or finds, told in batches as
//   it goes and kept nowhere, honoring the explorer's hidden and exclude
//   settings and optional regular expressions (RE2's syntax, matched in
//   linear time: a pattern from the client cannot stall the node by
//   backtracking). Heavy dependency/build directories come after the
//   project's own files. FILTER_TIMEOUT_MS only ends a walk nobody would
//   wait for (a dead mount, a file system without an end).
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
import {
  FILTER_BATCH,
  MAX_FILTER_BYTES,
  MAX_FIND_LIMIT,
  type FilterEnd,
  type FilterMatch,
  type FindMatch,
  type FindResult,
} from '../protocol.ts';
import { DEFAULT_EXCLUDE, compileExclude } from '../shared/contract.ts';

export const DEFAULT_FIND_LIMIT = 50;
export { MAX_FIND_LIMIT };
export const MAX_VISITED = 2000;
export const FIND_TIMEOUT_MS = 2000;
export const FILTER_TIMEOUT_MS = 2 * 60_000;
/** What a folder that waits for its turn takes (its paths, its rules). */
const WAITING_BYTES = 400;
/** How long found matches wait for more before they are told. */
const FILTER_FLUSH_MS = 100;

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
 * directories by the explorer's filter (unless already excluded). */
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

interface WalkOptions {
  dir: string;
  query?: string;
  hidden?: boolean;
  exclude?: readonly string[];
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

export interface FindOptions extends WalkOptions {
  limit?: number;
  maxVisited?: number;
}

export interface FilterOptions extends WalkOptions {
  regex?: boolean;
  noIgnore?: boolean;
  /** The most memory of the walk (default MAX_FILTER_BYTES). */
  maxBytes?: number;
  /** Called once the folder and the query are known to be good. */
  started?: () => Promise<void>;
  /** Takes the matches found since; the walk waits for it. */
  found: (matches: FilterMatch[]) => Promise<void>;
}

/** The walk's calls, once dir is known to be a folder; undefined when the
 * time or its caller stopped it before that. */
async function begin(o: WalkOptions, timeoutMs: number) {
  if (!o.dir || o.dir.includes('\0')) throw new Fail('bad_params', 400, 'dir required');
  if (Buffer.byteLength(o.query ?? '') > 256 || /[\0\r\n]/.test(o.query ?? '')) throw new Fail('bad_params', 400, 'invalid query');
  const deadline = Date.now() + (o.timeoutMs ?? timeoutMs);
  const stop = AbortSignal.any([...(o.signal ? [o.signal] : []), AbortSignal.timeout(o.timeoutMs ?? timeoutMs)]);
  const stopped = () => stop.aborted || Date.now() >= deadline;
  const pending = o.pending ?? new Pending();
  const calls = walkCalls(stop, stopped, pending, o.lstat);
  // Nobody waits for an answer: no call.
  if (stopped()) return undefined;
  let isDir: boolean;
  try {
    isDir = (await calls.call(() => (o.stat ?? stat)(o.dir))).isDirectory();
  } catch (e) {
    if (e instanceof Stopped) return undefined;
    const code = (e as NodeJS.ErrnoException).code;
    const msg = `${o.dir}: ${(e as Error).message}`;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new Fail('not_found', 404, msg);
    if (code === 'EACCES' || code === 'EPERM') throw new Fail('denied', 403, msg);
    throw new Fail('failed', 400, msg);
  }
  if (!isDir) throw new Fail('not_dir', 400, `${o.dir} is not a directory`);
  return { calls, deadline, stop, pending };
}

/** What tells whether the explorer's filter matches an entry: its name, or
 * its path when the query has a slash (a regular expression then either). */
function filterMatcher(query: string, regex: boolean): (rel: string, name: string) => boolean {
  if (!regex) {
    const q = query.trim().replace(/^\.\//, '').toLowerCase();
    return q.includes('/') ? (rel) => rel.toLowerCase().includes(q) : (_, name) => name.toLowerCase().includes(q);
  }
  let re: RE2JS;
  try {
    re = RE2JS.compile(query, RE2JS.CASE_INSENSITIVE);
  } catch (e) {
    throw new Fail('bad_regex', 400, (e as Error).message, { detail: (e as Error).message });
  }
  const path = query.includes('/');
  return (rel, name) => re.matcher(name).find() || (path && re.matcher(rel).find());
}

/** Tells every file and folder below dir that matches query, in batches as
 * they are found; resolves with why it ended. */
export async function filterFiles(o: FilterOptions): Promise<FilterEnd> {
  const matches = filterMatcher(o.query ?? '', o.regex === true);
  const w = await begin(o, FILTER_TIMEOUT_MS);
  if (!w) return 'timeout';
  await o.started?.();
  const isExcluded = compileExclude(o.exclude ?? DEFAULT_EXCLUDE);
  let batch: FilterMatch[] = [];
  let told = 0;
  const result = await walkProject({
    dir: o.dir,
    calls: w.calls,
    pending: w.pending,
    ignore: !o.noIgnore,
    maxEntries: Infinity,
    maxWaiting: Math.floor((o.maxBytes ?? MAX_FILTER_BYTES) / WAITING_BYTES),
    opendir: o.opendir,
    initial: null,
    defer: (name) => DEFERRED_DIRS.has(name),
    accept: ({ name }) => (o.hidden || !name.startsWith('.')) && !isExcluded(name),
    visit({ name, rel, directory }) {
      if (matches(rel, name)) batch.push({ path: posix.join(o.dir, rel), ...(directory ? { is_dir: true } : {}) });
      if (!batch.length || (batch.length < FILTER_BATCH && Date.now() - told < FILTER_FLUSH_MS)) return true;
      const full = batch;
      batch = [];
      return o.found(full).then(() => {
        told = Date.now();
        return true;
      });
    },
  });
  if (batch.length) await o.found(batch);
  return result === 'limit' ? 'memory' : result === 'stopped' ? 'timeout' : result;
}

/** Walks dir breadth-first (without following symlinks), returning matching
 * files and directories ranked by relevance to query. */
export async function findFiles(o: FindOptions): Promise<FindResult> {
  const w = await begin(o, FIND_TIMEOUT_MS);
  if (!w) return { matches: [], truncated: true };
  const q = (o.query ?? '').trim().replace(/^\.\//, '').toLowerCase();
  const limit = Math.max(1, Math.min(o.limit ?? DEFAULT_FIND_LIMIT, MAX_FIND_LIMIT));
  const maxVisited = o.maxVisited ?? MAX_VISITED;
  const firstSeg = q.split('/')[0] ?? '';
  const allowHidden = o.hidden ?? (q.startsWith('.') || q.includes('/.'));
  const hits: Array<{ match: FindMatch; score: number }> = [];
  let truncated = false;
  /** Takes an entry; false once enough are known. */
  const visit = (rel: string, name: string, isDir: boolean): boolean => {
    const score = scoreMatch(rel, name, q);
    if (score >= 0) hits.push({ score, match: { path: posix.join(o.dir, rel), rel, name, ...(isDir ? { is_dir: true } : {}) } });
    return !!q || hits.length < limit * 2;
  };
  if (!o.stat && !o.lstat && !o.opendir) {
    const walked = await walkDir({
      dir: o.dir,
      mode: 'bfs',
      respectGitignore: true,
      includeHidden: allowHidden,
      allowNames: ['.env.example'],
      skipDirs: [...DEFAULT_SKIP].filter((name) => firstSeg !== name.toLowerCase()),
      deferDirs: [],
      excludeGlobs: [...(o.exclude ?? [])],
      maxEntries: maxVisited,
      timeoutMs: Math.max(1, w.deadline - Date.now()),
      signal: w.stop,
      pending: w.pending,
    });
    if (walked.truncated) truncated = true;
    for (const ent of walked.entries) if (!visit(ent.rel, ent.name, ent.isDir)) break;
  } else {
    const isExcluded = o.exclude ? compileExclude(o.exclude) : () => false;
    const result = await walkProject({
      dir: o.dir,
      calls: w.calls,
      pending: w.pending,
      ignore: true,
      maxEntries: maxVisited,
      opendir: o.opendir,
      initial: null,
      accept({ name, directory }) {
        if (directory && DEFAULT_SKIP.has(name) && firstSeg !== name.toLowerCase()) return false;
        if (name.startsWith('.') && !allowHidden && name !== '.env.example') return false;
        return !isExcluded(name);
      },
      visit: ({ name, rel, directory }) => visit(rel, name, directory),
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
