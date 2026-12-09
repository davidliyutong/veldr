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
import { constants, type Stats } from 'node:fs';
import { lstat, open, stat } from 'node:fs/promises';
import { posix } from 'node:path';
import { RE2JS } from 're2js';
import { Fail } from '#shared/lib/fail.ts';
import { Pending } from '#shared/lib/wait.ts';
import { DirNames, kindOf, nextChunk, type DirEntry, type TypedFolder } from '#machine/sys/dirnames.ts';
import { MAX_FIND_LIMIT, type FindMatch, type FindResult } from '../protocol.ts';
import { DEFAULT_EXCLUDE } from '../settings.ts';

export const DEFAULT_FIND_LIMIT = 50;
export { MAX_FIND_LIMIT };
export const MAX_VISITED = 2000;
export const FIND_TIMEOUT_MS = 2000;
export const EXPLORER_MAX_VISITED = 50_000;
export const EXPLORER_TIMEOUT_MS = 5_000;
const MAX_HITS = 5_000;
const MAX_GITIGNORE = 128 << 10;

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

/** Compiles one files.exclude glob pattern into a linear-time RE2JS matcher
 * (*, ?, \c and character classes, [^...] or [!...] negated, as
 * web/src/plugins/files/tree.ts matches them). */
function excludeGlobRe(pattern: string): RE2JS | undefined {
  const p = pattern.replace(/^(\*\*\/)+/, '');
  if (!p) return undefined;
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!;
    if (c === '\\' && i + 1 < p.length) {
      re += p[++i]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    } else if (c === '*') {
      while (p[i + 1] === '*') i++;
      re += '.*';
    } else if (c === '?') {
      re += '.';
    } else if (c === '[') {
      let j = i + 1;
      let neg = false;
      if (j < p.length && (p[j] === '^' || p[j] === '!')) {
        neg = true;
        j++;
      }
      const classStart = j;
      let body = '';
      let closed = false;
      while (j < p.length) {
        const ch = p[j]!;
        if (ch === ']' && j > classStart) {
          closed = true;
          break;
        }
        if (ch === '\\' && j + 1 < p.length) {
          const esc = p[++j]!;
          body += esc === '\\' || esc === ']' || esc === '-' || esc === '^' ? `\\${esc}` : esc;
          j++;
        } else if (ch === '\\') {
          body += '\\\\';
          j++;
        } else if (ch === ']') {
          body += '\\]';
          j++;
        } else {
          body += ch;
          j++;
        }
      }
      if (!closed) {
        re += '\\[';
      } else {
        re += `[${neg ? '^' : ''}${body}]`;
        i = j;
      }
    } else {
      re += c.replace(/[.+^${}()|\\\]]/g, '\\$&');
    }
  }
  try {
    return RE2JS.compile(`^${re}$`);
  } catch {
    return undefined;
  }
}

function compileExclude(patterns: readonly string[]): (name: string) => boolean {
  const res = patterns.map(excludeGlobRe).filter((r): r is RE2JS => !!r);
  if (!res.length) return () => false;
  return (name: string) => res.some((r) => r.matcher(name).matches());
}

interface IgnoreRule {
  base: string;
  re: RE2JS;
  dirOnly: boolean;
  anchored: boolean;
}

/** Compiles a single .gitignore line into a linear-time RE2JS rule; null for
 * blank/comment/negation. */
function compileIgnore(raw: string, base: string): IgnoreRule | null {
  const line = raw.trim();
  if (!line || line.startsWith('#') || line.startsWith('!')) return null;
  const dirOnly = line.endsWith('/');
  let pat = dirOnly ? line.slice(0, -1) : line;
  if (!pat) return null;
  const anchored = pat.startsWith('/') || pat.includes('/');
  if (pat.startsWith('/')) pat = pat.slice(1);
  // Convert glob syntax (*, **, ?) to RE2 safely in linear time.
  let rx = '^';
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i]!;
    if (ch === '*' && pat[i + 1] === '*') {
      while (pat[i + 1] === '*') i++;
      if (pat[i + 1] === '/') {
        rx += '(?:.*/)?';
        i++;
      } else {
        rx += '.*';
      }
    } else if (ch === '*') {
      rx += '[^/]*';
    } else if (ch === '?') {
      rx += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      rx += '\\' + ch;
    } else {
      rx += ch;
    }
  }
  rx += '$';
  try {
    return { base, re: RE2JS.compile(rx), dirOnly, anchored };
  } catch {
    return null;
  }
}

/** The walk's calls: none is started once it stopped, which fails them
 * with Stopped. */
interface Calls {
  call<T>(start: () => Promise<T>): Promise<T>;
  stopped(): boolean;
  lstat(p: string): Promise<Stats>;
}

/** The walk stopped: its time ran out or the hub stopped waiting. */
class Stopped extends Error {}

/** dir/.gitignore's rules: a regular file, not through a link at its name,
 * its first MAX_GITIGNORE bytes; none when it cannot be read. */
async function readGitignore(dir: string, relBase: string, w: Calls): Promise<IgnoreRule[]> {
  let text: string;
  const ignorePath = posix.join(dir, '.gitignore');
  try {
    if (!(await w.call(() => w.lstat(ignorePath))).isFile()) return [];
    // One call, which closes what it opened also when the walk stopped
    // waiting for it, and reads nothing once the walk stopped.
    text = await w.call(async () => {
      const f = await open(ignorePath, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
      try {
        if (w.stopped() || !(await f.stat()).isFile() || w.stopped()) return '';
        const buf = Buffer.alloc(MAX_GITIGNORE);
        const { bytesRead } = await f.read(buf, 0, buf.length, 0);
        return buf.subarray(0, bytesRead).toString('utf8');
      } finally {
        await f.close();
      }
    });
  } catch (e) {
    if (e instanceof Stopped) throw e;
    return [];
  }
  const rules: IgnoreRule[] = [];
  for (const line of text.split('\n')) {
    const r = compileIgnore(line, relBase);
    if (r) rules.push(r);
  }
  return rules;
}

function isIgnored(rel: string, name: string, isDir: boolean, rules: readonly IgnoreRule[]): boolean {
  for (const r of rules) {
    if (r.dirOnly && !isDir) continue;
    let target = rel;
    if (r.base !== '') {
      if (!rel.startsWith(r.base + '/')) continue;
      target = rel.slice(r.base.length + 1);
    }
    if (r.anchored) {
      if (r.re.matcher(target).matches()) return true;
    } else {
      if (r.re.matcher(name).matches() || r.re.matcher(target).matches()) return true;
    }
  }
  return false;
}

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
  const signal = o.signal ?? new AbortController().signal;
  const timeoutMs = o.timeoutMs ?? (isNameMode ? EXPLORER_TIMEOUT_MS : FIND_TIMEOUT_MS);
  const deadline = Date.now() + timeoutMs;
  const stop = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const stopped = () => stop.aborted || Date.now() >= deadline;
  const pending = o.pending ?? new Pending();
  const w: Calls = {
    stopped,
    lstat: o.lstat ?? ((p) => lstat(p)),
    call: (start) => {
      if (stopped()) return Promise.reject(new Stopped());
      return pending.run(start, stop).catch((e: unknown) => {
        throw stopped() ? new Stopped() : e;
      });
    },
  };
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
  const isExcluded = isNameMode ? compileExclude(o.exclude ?? DEFAULT_EXCLUDE) : o.exclude ? compileExclude(o.exclude) : () => false;
  let reader: DirNames | undefined;
  const opendir = o.opendir ?? ((p: string, follow: boolean) => (reader ??= new DirNames()).open(p, follow));

  interface QueueItem {
    abs: string;
    rel: string;
    rules: IgnoreRule[];
  }

  const hits: Array<{ match: FindMatch; score: number }> = [];
  let visited = 0;
  let truncated = false;
  /** Whether a query-less search has the shallow entries it shows. */
  const enough = () => !q && hits.length >= limit * 2;

  /** Looks at one entry of cur; false once the search ends. */
  const look = async (cur: QueueItem, ent: DirEntry, queue: QueueItem[], deferred: QueueItem[]): Promise<boolean> => {
    if (stopped()) {
      truncated = true;
      return false;
    }
    const name = ent.name;
    if (!name || name === '.' || name === '..') return true;
    const abs = posix.join(cur.abs, name);
    let kind = ent.kind;
    if (kind === 'unknown') {
      try {
        kind = kindOf(await w.call(() => w.lstat(abs)));
      } catch (e) {
        if (e instanceof Stopped) throw e;
        return true; // gone meanwhile
      }
    }
    if (kind === 'link') return true;
    const entIsDir = kind === 'dir';
    if (!entIsDir && kind !== 'file') return true;
    const rel = cur.rel ? `${cur.rel}/${name}` : name;

    if (isNameMode) {
      if ((!allowHidden && name.startsWith('.')) || isExcluded(name)) return true;
    } else {
      if (entIsDir && DEFAULT_SKIP.has(name) && firstSeg !== name.toLowerCase()) return true;
      if (name.startsWith('.') && !allowHidden && name !== '.env.example') return true;
      if (isExcluded(name)) return true;
      if (isIgnored(rel, name, entIsDir, cur.rules)) return true;
    }

    visited++;
    if (visited > maxVisited) {
      truncated = true;
      return false;
    }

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

    if (entIsDir) {
      if (isNameMode) {
        const item: QueueItem = { abs, rel, rules: cur.rules };
        if (DEFERRED_DIRS.has(name)) deferred.push(item);
        else queue.push(item);
      } else {
        const sub = await readGitignore(abs, rel, w);
        queue.push({ abs, rel, rules: sub.length ? [...cur.rules, ...sub] : cur.rules });
      }
    }

    // Without a query, stop once we have collected enough shallow entries.
    return !enough();
  };

  try {
    const root: QueueItem = { abs: o.dir, rel: '', rules: isNameMode ? [] : await readGitignore(o.dir, '', w) };
    const queue: QueueItem[] = [root];
    let qHead = 0;
    const deferred: QueueItem[] = [];
    let dHead = 0;

    walk: while (qHead < queue.length || dHead < deferred.length) {
      if (stopped()) {
        truncated = true;
        break;
      }
      let cur: QueueItem;
      if (qHead < queue.length) {
        cur = queue[qHead]!;
        queue[qHead++] = undefined as unknown as QueueItem;
      } else {
        cur = deferred[dHead]!;
        deferred[dHead++] = undefined as unknown as QueueItem;
      }
      let f: TypedFolder;
      try {
        // The starting folder as stat found it, through a link at its name.
        f = await w.call(() => opendir(cur.abs, cur === root));
      } catch (e) {
        if (e instanceof Stopped) throw e;
        continue;
      }
      try {
        for (;;) {
          // What may still be visited, and one more that says there is more.
          const chunk = await nextChunk((n) => w.call(() => f.entries(n)), maxVisited - visited + 1);
          if (!chunk) break;
          for (const ent of chunk) if (!(await look(cur, ent, queue, deferred))) break walk;
        }
      } catch (e) {
        if (e instanceof Stopped) throw e;
        // A folder that fails midway keeps what was found in it.
      } finally {
        f.close();
      }
    }
  } catch (e) {
    if (!(e instanceof Stopped)) throw e;
    truncated = true;
  } finally {
    // Its worker ends once a call it is in returns.
    if (reader) void pending.track(reader.end());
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
