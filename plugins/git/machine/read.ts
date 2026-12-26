// The Git feature's reads: the repository a directory is in (with the
// repositories it is nested in and those inside it), the status, the log,
// a commit's or a compare's changes, a file's contents at a side, the
// branches, tags and stashes, the lines changed per path, and the token the
// panel polls. The hub passes the results on to the page: an optional
// member is left out when empty, which the page reads as empty, and a list
// the page always reads is a list, also an empty one.
import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, readlink, realpath, stat } from 'node:fs/promises';
import { isUtf8 } from 'node:buffer';
import { posix } from 'node:path';
import type { Writable } from 'node:stream';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { DirNames, folders } from '../../../backend/machine/sys/dirnames.ts';
import { fileStamp } from '../../../backend/machine/sys/file-stamp.ts';
import { MAX_IGNORED, MAX_STATUS, badParams, cleanPath, literal, remoteURLs } from './check.ts';
import { MAX_OUTPUT } from './run.ts';
import type { RawResult } from '../protocol.ts';
import { Repo, gitDirs, progress, readSmall, text, type GitContext } from './repo.ts';
import { MAX_SCAN_DIRS, SKIPPED_DIRS, folderEntries } from './repos.ts';

/** Bounds a file's contents the diff pane gets. */
export const MAX_BLOB = 8 << 20;
/** The commits of a page of the log by default, and at most. */
export const PAGE_SIZE = 300;
export const MAX_PAGE = 1000;
/** Bounds the branches with an upstream whose ahead and behind branches
 * reads: each takes a walk of history. */
export const MAX_TRACKED = 300;
/** Bounds the search for repositories inside one (with MAX_SCAN_DIRS). */
export const MAX_NESTED_DEPTH = 8;
export const MAX_NESTED_REPOS = 256;
/** Bounds the entries of refs/ a watch looks at. */
export const MAX_WATCHED = 4000;

/** A worktree reported by `git worktree list --porcelain`. */
export interface WorktreeInfo {
  path: string;
  branch?: string;
  head?: string;
  bare?: boolean;
  main?: boolean;
}

type Obj = Record<string, unknown>;

/** What a nested repository's .git is: a directory of its own (repo), a
 * linked worktree of another repository's, or a submodule's in its
 * parent's .git/modules. */
export type NestedKind = 'repo' | 'worktree' | 'submodule';

/** v without the members of keys that are empty ("", 0, false, an empty
 * list or object, none). */
export function omitEmpty<T extends Obj>(v: T, keys: readonly (keyof T)[]): T {
  for (const k of keys) {
    const x = v[k];
    if (
      x === undefined ||
      x === null ||
      x === '' ||
      x === 0 ||
      x === false ||
      (Array.isArray(x) && x.length === 0) ||
      (typeof x === 'object' && !Array.isArray(x) && Object.keys(x as Obj).length === 0)
    )
      delete v[k];
  }
  return v;
}

const int = (s: string | undefined): number => {
  const n = Number.parseInt(s ?? '', 10);
  return Number.isFinite(n) ? n : 0;
};
const fields = (s: string): string[] => s.split(/\s+/).filter(Boolean);
const millis = (ms: number): number => Math.floor(ms);

// ---- the repository ----

/** The top level of the repository dir is in, "" for none, as dir spells
 * it: git answers the physical path, the explorer and editors show the
 * path through a link to a directory (logical). */
export async function toplevel(ctx: GitContext, dir: string): Promise<string> {
  const res = await ctx.run(dir, true, { args: ['rev-parse', '--show-toplevel', '--show-prefix'], ok: [128] });
  if (res.code !== 0) return '';
  const lines = text(res.out).split('\n');
  return await logical(dir, lines[0], lines[1] ?? '');
}

/** The top level top as dir spells it: dir without prefix (its path below
 * the top level, as git gave it) when that is the same directory as top;
 * else top. */
export async function logical(dir: string, top: string, prefix: string): Promise<string> {
  let cand = posix.normalize(dir);
  prefix = prefix.replace(/\/$/, '');
  if (prefix !== '') {
    const below = '/' + prefix;
    if (!cand.endsWith(below)) return top;
    cand = cand.slice(0, -below.length) || '/';
  }
  if (cand === top) return top;
  try {
    return (await realpath(cand)) === (await realpath(top)) ? cand : top;
  } catch {
    return top;
  }
}

/** The repository dir is in. */
export async function repoInfo(ctx: GitContext, dir: string | undefined): Promise<Obj> {
  if (!dir || dir.includes('\0')) throw badParams('no directory');
  let abs: string;
  try {
    abs = ctx.expand(dir);
  } catch (e) {
    throw badParams((e as Error).message);
  }
  let isDir = false;
  try {
    isDir = (await stat(abs)).isDirectory();
  } catch {
    // not there
  }
  if (!isDir) throw new Fail('not_found', 404, `${abs} is not a directory`);
  const root = await toplevel(ctx, abs);
  if (root === '') throw new Fail('not_a_repo', 400, `${abs} is not in a repository`);
  const repo = new Repo(ctx, root, true);
  const walkParents = async (start: string): Promise<string[]> => {
    const parents: string[] = [];
    let cur = start;
    for (let up = posix.dirname(cur), i = 0; up !== cur && i < 8; i++) {
      let outer: string;
      try {
        outer = await toplevel(ctx, up);
      } catch {
        break;
      }
      if (outer === '') break;
      parents.push(outer);
      cur = outer;
      up = posix.dirname(outer);
    }
    return parents;
  };
  // Run nestedRepos (pure fs) beside infoOf's first 4 git spawns, then run
  // walkParents and listWorktrees beside infoOf's second batch so combined
  // concurrent git spawns stay <= 4 (well below MAX_RUNS = 8).
  const nestedP = nestedRepos(root);
  const { info, parents, worktrees } = await infoOf(repo, () => Promise.all([walkParents(root), listWorktrees(repo)]));
  const nested = await nestedP;
  info.parents = parents;
  info.nested = nested.repos;
  info.nestedKinds = nested.kinds;
  info.nestedTruncated = nested.truncated;
  info.worktrees = worktrees;
  return omitEmpty(info, ['parents', 'nested', 'nestedKinds', 'nestedTruncated', 'worktrees']);
}

const ZERO_OID = /^0+$/;

/** Parses `git worktree list --porcelain` output into worktree records. The
 * first stanza is always the main worktree per git-worktree(1). */
export function parseWorktrees(out: string): Array<WorktreeInfo & { prunable?: boolean }> {
  const list: Array<WorktreeInfo & { prunable?: boolean }> = [];
  let cur: (WorktreeInfo & { prunable?: boolean }) | null = null;
  const flush = () => {
    if (!cur?.path) return;
    if (list.length === 0) cur.main = true;
    list.push(cur);
    cur = null;
  };
  for (const raw of out.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line === '') {
      flush();
      continue;
    }
    if (line.startsWith('worktree ')) {
      flush();
      cur = { path: line.slice('worktree '.length) };
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('HEAD ')) {
      const sha = line.slice('HEAD '.length).trim();
      if (sha && !ZERO_OID.test(sha)) cur.head = sha;
    } else if (line.startsWith('branch ')) {
      const ref = line.slice('branch '.length).trim();
      if (ref) cur.branch = ref.replace(/^refs\/heads\//, '');
    } else if (line === 'bare') {
      cur.bare = true;
    } else if (line === 'prunable' || line.startsWith('prunable ')) {
      cur.prunable = true;
    }
  }
  flush();
  return list;
}

/** Discovers the repository's worktrees (main + linked, including external /
 * sibling worktrees outside root) via `git worktree list --porcelain`. Returns
 * an empty list when there are no linked worktrees. */
async function listWorktrees(r: Repo): Promise<WorktreeInfo[]> {
  let out = '';
  try {
    const res = await r.git({ args: ['worktree', 'list', '--porcelain'], ok: [128] });
    if (res.code !== 0) return [];
    out = text(res.out);
  } catch {
    return [];
  }
  const parsed = parseWorktrees(out);
  if (parsed.length <= 1) return [];
  const rootReal = await realpath(r.root).catch(() => r.root);
  const worktrees: WorktreeInfo[] = [];
  for (const entry of parsed) {
    if (worktrees.length >= MAX_NESTED_REPOS) break;
    if (entry.prunable) continue;
    let p = entry.path;
    let entryReal = p;
    try {
      const st = await stat(p);
      if (!st.isDirectory()) continue;
      entryReal = await realpath(p).catch(() => p);
    } catch {
      continue;
    }
    if (entryReal === rootReal) p = r.root;
    const wt: WorktreeInfo = { path: p, branch: entry.branch, head: entry.head, bare: entry.bare, main: entry.main };
    worktrees.push(omitEmpty(wt as unknown as Obj, ['branch', 'head', 'bare', 'main']) as unknown as WorktreeInfo);
  }
  return worktrees.length > 1 ? worktrees : [];
}

/** The repository's branch, HEAD, upstream, operation in progress and
 * remotes. Runs `secondBatch` alongside its 2-spawn second batch so callers
 * can bound combined concurrent git spawns to <= 4. */
async function infoOf(
  r: Repo,
  secondBatch: () => Promise<[string[], WorktreeInfo[]]>,
): Promise<{ info: Obj; parents: string[]; worktrees: WorktreeInfo[] }> {
  const [dirsRes, sym, headLine, remoteRes] = await Promise.all([
    r.git({ args: ['rev-parse', '--absolute-git-dir', '--git-common-dir'] }),
    r.line(['symbolic-ref', '-q', 'HEAD'], [1]),
    r.line(['rev-parse', '-q', '--verify', 'HEAD'], [1, 128]),
    r.git({ args: ['remote'] }).catch(() => null),
  ]);
  const lines = text(dirsRes.out).trim().split('\n');
  let gitDir = '';
  let commonDir = '';
  if (lines.length >= 2) {
    gitDir = lines[0];
    commonDir = lines[1].startsWith('/') ? lines[1] : posix.join(r.root, lines[1]);
  }
  const branch = sym === null ? '' : sym.replace(/^refs\/heads\//, '');
  const head = headLine ?? '';
  const remotes: string[] = [];
  if (remoteRes) {
    for (const l of text(remoteRes.out).split('\n')) if (l.trim()) remotes.push(l.trim());
  }
  const [state, upstreamLine, remoteUrls, [parents, worktrees]] = await Promise.all([
    progress(gitDir),
    branch && head ? r.line(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], [128]) : Promise.resolve(null),
    remotes.length > 0
      ? r
          .git({ args: ['remote', '-v'] })
          .then((res) => remoteURLs(text(res.out)))
          .catch(() => undefined)
      : Promise.resolve(undefined),
    secondBatch(),
  ]);
  const upstream = upstreamLine ?? '';
  let ahead = 0;
  let behind = 0;
  if (upstream) {
    const counts = await r.line(['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'], [128]);
    if (counts !== null) [ahead, behind] = fields(counts).map(int);
  }
  return {
    info: omitEmpty(
      {
        root: r.root,
        gitDir,
        commonDir,
        branch,
        head,
        detached: sym === null,
        upstream,
        ahead: ahead || 0,
        behind: behind || 0,
        state,
        remotes,
        remoteUrls,
      },
      ['branch', 'head', 'detached', 'upstream', 'state', 'remoteUrls'],
    ),
    parents,
    worktrees,
  };
}

/** The repositories inside root (submodules and nested .git directories or
 * files), found breadth first within bounds (MAX_NESTED_DEPTH levels,
 * MAX_SCAN_DIRS directories, MAX_NESTED_REPOS repositories; truncated when
 * the last two stopped it with more to look at), never through a link nor
 * into SKIPPED_DIRS, so deep or huge trees and link loops neither hang the
 * search nor leave root; in lexical order, with what each one's .git is. */
export async function nestedRepos(root: string): Promise<{ repos: string[]; kinds: Record<string, NestedKind>; truncated: boolean }> {
  const out = new Map<string, NestedKind>();
  let truncated = false;
  /** Adds a repository (none when kind is undefined); false when it is one too many. */
  const add = (p: string, kind: NestedKind | undefined) => {
    if (!kind || out.has(p)) return true;
    if (out.size >= MAX_NESTED_REPOS) return !(truncated = true);
    out.set(p, kind);
    return true;
  };
  for (const p of await gitmodulesPaths(root)) {
    const cand = posix.join(root, p);
    if ((await noLinkOnPath(root, p)) && !add(cand, await gitRootKind(cand))) break;
  }
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  let scanned = 0;
  const reader = new DirNames();
  try {
    while (queue.length > 0 && !truncated) {
      const cur = queue.shift()!;
      const more = await folderEntries(
        reader,
        cur.dir,
        cur.depth === 0,
        () => MAX_SCAN_DIRS - scanned + 1,
        async (e) => {
          if (e.kind !== 'dir' || SKIPPED_DIRS.has(e.name)) return true;
          if (scanned >= MAX_SCAN_DIRS) return !(truncated = true);
          scanned++;
          const sub = posix.join(cur.dir, e.name);
          if (!add(sub, await gitRootKind(sub))) return false;
          if (cur.depth + 1 < MAX_NESTED_DEPTH) queue.push({ dir: sub, depth: cur.depth + 1 });
          return true;
        },
      );
      if (!more) break;
    }
  } finally {
    await reader.end();
  }
  const repos = [...out.keys()].sort();
  return { repos, kinds: Object.fromEntries(repos.map((r) => [r, out.get(r)!])), truncated };
}

/** The submodules' paths of root/.gitmodules, read without following a
 * link or running git. */
async function gitmodulesPaths(root: string): Promise<string[]> {
  const gm = posix.join(root, '.gitmodules');
  try {
    if (!(await lstat(gm)).isFile()) return [];
  } catch {
    return [];
  }
  const b = await readSmall(gm, 256 << 10);
  if (!b) return [];
  const paths: string[] = [];
  for (let line of text(b).split('\n')) {
    line = line.trim();
    if (!line.startsWith('path')) continue;
    const rest = line.slice(4).trim();
    if (!rest.startsWith('=')) continue;
    let val = rest.slice(1).trim();
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
      try {
        val = JSON.parse(val) as string;
      } catch {
        val = val.slice(1, -1);
      }
    }
    try {
      paths.push(cleanPath(val.replace(/\/$/, '')));
    } catch {
      // not a path inside the repository
    }
  }
  return paths;
}

/** Whether every element of rel below root is a directory, none a link. */
async function noLinkOnPath(root: string, rel: string): Promise<boolean> {
  let cur = root;
  for (const part of rel.split('/')) {
    cur = posix.join(cur, part);
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** What dir's .git is when dir is a repository's root (a .git directory,
 * not a link, with HEAD, or a gitdir file naming a git directory with
 * HEAD), else undefined. */
async function gitRootKind(dir: string): Promise<NestedKind | undefined> {
  const dot = posix.join(dir, '.git');
  let st;
  try {
    st = await lstat(dot);
  } catch {
    return undefined;
  }
  if (st.isSymbolicLink()) return undefined;
  const exists = async (p: string, follow: boolean) => {
    try {
      if (follow) await stat(p);
      else await lstat(p);
      return true;
    } catch {
      return false;
    }
  };
  if (st.isDirectory()) return (await exists(posix.join(dot, 'HEAD'), false)) ? 'repo' : undefined;
  if (!st.isFile()) return undefined;
  const { gitDir, common } = await gitDirs(dir);
  if (gitDir === '' || !(await exists(posix.join(gitDir, 'HEAD'), true))) return undefined;
  // A linked worktree's git directory names the common one; a submodule's
  // is in its parent's .git/modules; another .git file (git init
  // --separate-git-dir) is a repository of its own.
  if (common !== gitDir) return 'worktree';
  return gitDir.split('/').includes('modules') ? 'submodule' : 'repo';
}

// ---- status ----

/** The status's arguments: what changed, then what git ignores (matching:
 * an ignored directory is not walked). */
const STATUS_ARGS = ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all', '--ignored=matching'];

/** What the reads of a machine learned of its git. */
export interface GitState {
  /** git refused --ignored=matching (before git 2.16): statuses are read
   * without what it ignores. */
  noIgnoredMode: boolean;
}

/** Whether git's error refuses --ignored=matching: before 2.16 --ignored
 * took no value; a git that knows modes but not this one says "Invalid
 * ignored mode". */
const refusesIgnoredMode = (e: unknown): boolean => {
  const m = e instanceof Error ? e.message : String(e);
  return m.includes("ignored' takes no value") || m.includes('ignored mode');
};

export async function status(r: Repo, state: GitState): Promise<Obj> {
  const args = state.noIgnoredMode ? STATUS_ARGS.slice(0, -1) : STATUS_ARGS;
  let res;
  try {
    // git prints what it ignores last: output over the limit there keeps
    // the changes whole and cuts the ignored paths.
    res = await r.git({ args, keep: true });
  } catch (e) {
    if (!state.noIgnoredMode && refusesIgnoredMode(e)) {
      state.noIgnoredMode = true;
      return status(r, state);
    }
    throw e;
  }
  const { st, whole } = parseStatus(res.out, res.cut);
  if (!whole) throw new Fail('too_large', 400, `git status printed more than ${MAX_OUTPUT} bytes`);
  const { gitDir } = await gitDirs(r.root);
  if (gitDir !== '') st.state = await progress(gitDir);
  await stamp(r.root, st.files as Obj[]);
  return omitEmpty(st, ['branch', 'head', 'upstream', 'state', 'truncated', 'ignored', 'ignoredTruncated']);
}

/** Gives the files whose working tree side differs from the index the
 * modification time and size of that side (no contents are read). */
async function stamp(root: string, files: Obj[]): Promise<void> {
  const read = async (f: Obj) => {
    try {
      const st = await lstat(posix.join(root, (f.path as string).replace(/\/$/, '')));
      f.mtime = millis(st.mtimeMs);
      f.size = st.isDirectory() ? 0 : st.size;
      if (!st.isDirectory()) f.stamp = fileStamp(st);
    } catch {
      return;
    }
    omitEmpty(f, ['mtime', 'size', 'stamp']);
  };
  const pending: Promise<void>[] = [];
  for (const f of files) {
    if (f.y === '.' || f.y === 'D') continue;
    pending.push(read(f));
    if (pending.length === 16) {
      await Promise.all(pending);
      pending.length = 0;
    }
  }
  await Promise.all(pending);
}

const file = (v: Obj): Obj => omitEmpty(v, ['orig', 'submodule']);

/** Reads git status --porcelain=v2 -z --branch [--ignored]. cut: the output
 * stopped at its limit (its last record may be partial); whole: every
 * change is there (cut only among the ignored paths, which git prints
 * last). */
export function parseStatus(out: Buffer, cut: boolean): { st: Obj & { files: Obj[]; ignored: string[] }; whole: boolean } {
  const st = { ahead: 0, behind: 0, files: [] as Obj[], ignored: [] as string[] } as Obj & { files: Obj[]; ignored: string[] };
  // Up to the last whole record.
  const buf = cut ? out.subarray(0, out.lastIndexOf(0) + 1) : out;
  const recs = text(buf).split('\0');
  for (let i = 0; i < recs.length; i++) {
    const rec = recs[i];
    if (rec === '') continue;
    if (rec[0] === '!') {
      if (st.ignored.length >= MAX_IGNORED) {
        st.ignoredTruncated = true;
        break;
      }
      st.ignored.push(rec.slice(2));
      continue;
    }
    if (st.files.length >= MAX_STATUS) {
      st.truncated = true;
      break;
    }
    const sub = (f: string) => f.length > 0 && f[0] === 'S';
    switch (rec[0]) {
      case '#': {
        const f = fields(rec);
        if (f.length < 3) break;
        if (f[1] === 'branch.oid' && f[2] !== '(initial)') st.head = f[2];
        else if (f[1] === 'branch.head' && f[2] !== '(detached)') st.branch = f[2];
        else if (f[1] === 'branch.upstream') st.upstream = f[2];
        else if (f[1] === 'branch.ab' && f.length >= 4) {
          st.ahead = int(f[2].replace(/^\+/, ''));
          st.behind = int(f[3].replace(/^-/, ''));
        }
        break;
      }
      case '1': {
        // 1 XY sub mH mI mW hH hI path
        const f = splitN(rec, ' ', 9);
        if (f.length === 9)
          st.files.push(file({ path: f[8], x: f[1].slice(0, 1), y: f[1].slice(1), kind: 'changed', submodule: sub(f[2]) }));
        break;
      }
      case '2': {
        // 2 XY sub mH mI mW hH hI Xscore path, then the original path
        const f = splitN(rec, ' ', 10);
        if (f.length === 10 && i + 1 < recs.length) {
          i++;
          st.files.push(file({ path: f[9], orig: recs[i], x: f[1].slice(0, 1), y: f[1].slice(1), kind: 'renamed', submodule: sub(f[2]) }));
        }
        break;
      }
      case 'u': {
        // u XY sub m1 m2 m3 mW h1 h2 h3 path
        const f = splitN(rec, ' ', 11);
        if (f.length === 11)
          st.files.push(file({ path: f[10], x: f[1].slice(0, 1), y: f[1].slice(1), kind: 'unmerged', submodule: sub(f[2]) }));
        break;
      }
      case '?':
        st.files.push({ path: rec.slice(2), x: '?', y: '?', kind: 'untracked' });
        break;
    }
  }
  if (!cut) return { st, whole: true };
  // Cut among the ignored paths (or after the changes were cut short
  // anyway): the changes are whole.
  if (st.truncated || st.ignored.length > 0) {
    st.ignoredTruncated = true;
    return { st, whole: true };
  }
  return { st, whole: false };
}

/** s split at sep into at most n parts, the last with the rest. */
function splitN(s: string, sep: string, n: number): string[] {
  const out: string[] = [];
  let rest = s;
  while (out.length < n - 1) {
    const i = rest.indexOf(sep);
    if (i < 0) break;
    out.push(rest.slice(0, i));
    rest = rest.slice(i + sep.length);
  }
  out.push(rest);
  return out;
}

// ---- log ----

const LOG_FORMAT = '--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1e';

interface LogParams {
  skip?: number;
  limit?: number;
  branches?: string[];
  remotes?: boolean;
}

export async function log(r: Repo, p: LogParams): Promise<Obj> {
  let limit = p.limit ?? 0;
  if (limit <= 0) limit = PAGE_SIZE;
  limit = Math.min(limit, MAX_PAGE);
  const skip = p.skip ?? 0;
  if (skip < 0) throw badParams('negative skip');
  const head = (await r.line(['rev-parse', '-q', '--verify', 'HEAD'], [1, 128])) ?? '';
  const args = ['log', '--date-order', LOG_FORMAT, `--skip=${skip}`, `--max-count=${limit + 1}`];
  const branches = p.branches ?? [];
  if (branches.length > 0) {
    if (branches.length > 100) throw badParams('at most 100 branches');
    for (const b of branches) args.push(await r.rev(b));
  } else {
    args.push('--branches', '--tags');
    if (p.remotes) args.push('--remotes');
    if (head !== '') args.push('HEAD');
  }
  args.push('--');
  // On a branch without commits yet (HEAD names none) the other branches
  // still have theirs; with no refs at all the log is empty.
  let logOut: Buffer;
  let logRefs: Obj[] | undefined;
  let logStashes: Obj[] | undefined;
  let branch: string | undefined;
  if (skip === 0) {
    const [logRes, rs, ss, sym] = await Promise.all([
      r.git({ args }),
      refs(r),
      stashes(r),
      r.line(['symbolic-ref', '-q', '--short', 'HEAD'], [1]),
    ]);
    logOut = logRes.out;
    logRefs = rs;
    logStashes = ss;
    branch = sym ?? '';
  } else {
    logOut = (await r.git({ args })).out;
  }
  let commits = parseLog(text(logOut));
  let more = false;
  if (commits.length > limit) {
    commits = commits.slice(0, limit);
    more = true;
  }
  const out: Obj = { commits, more, head };
  if (skip === 0) {
    out.refs = logRefs;
    out.stashes = logStashes;
    out.branch = branch;
  }
  return omitEmpty(out, ['refs', 'stashes', 'head', 'branch']);
}

function parseLog(out: string): Obj[] {
  const cs: Obj[] = [];
  for (let rec of out.split('\x1e')) {
    rec = rec.replace(/^\n+/, '');
    if (rec === '') continue;
    const f = splitN(rec, '\x1f', 6);
    if (f.length < 6) continue;
    cs.push({ hash: f[0], parents: fields(f[1]), author: f[2], email: f[3], date: int(f[4]), subject: f[5] });
  }
  return cs;
}

/** The branches, remote branches and tags (peeled to their commits),
 * without the remotes' symbolic HEADs. */
async function refs(r: Repo): Promise<Obj[]> {
  const res = await r.git({
    args: ['for-each-ref', '--format=%(objectname)%00%(*objectname)%00%(refname)%00%(symref)', 'refs/heads', 'refs/remotes', 'refs/tags'],
  });
  const out: Obj[] = [];
  for (const l of text(res.out).split('\n')) {
    const f = l.split('\0');
    if (f.length < 4 || f[3] !== '') continue;
    out.push({ name: f[2], hash: f[1] !== '' ? f[1] : f[0] });
  }
  return out;
}

export async function stashes(r: Repo): Promise<Obj[]> {
  const res = await r.git({ args: ['stash', 'list', '--format=%H%x1f%P%x1f%at%x1f%gs%x1e'] });
  const out: Obj[] = [];
  for (let rec of text(res.out).split('\x1e')) {
    rec = rec.replace(/^\n+/, '');
    const f = splitN(rec, '\x1f', 4);
    if (f.length < 4) continue;
    out.push({ index: out.length, hash: f[0], base: fields(f[1])[0] ?? '', date: int(f[2]), message: f[3] });
  }
  return out;
}

// ---- show ----

interface ShowParams {
  rev?: string;
  rev2?: string;
  parent?: number;
  noFiles?: boolean;
}

/** A commit's changes against one of its parents, or the changes between
 * two commits (or metadata only when noFiles is set). */
export async function show(r: Repo, p: ShowParams): Promise<Obj> {
  const rev = await r.rev(p.rev);
  const out: Obj = { base: '', target: rev, files: [] };
  if (p.rev2) {
    out.base = rev;
    out.target = await r.rev(p.rev2);
  } else {
    const res = await r.git({ args: ['show', '-s', '--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%cn%x1f%ce%x1f%ct%x1f%B', rev, '--'] });
    const f = splitN(text(res.out), '\x1f', 9);
    if (f.length < 9) throw new Fail('failed', 500, 'unexpected output of git show');
    const message = f[8].replace(/\n+$/, '');
    const parents = fields(f[1]);
    out.commit = {
      hash: f[0],
      parents,
      author: f[2],
      email: f[3],
      date: int(f[4]),
      subject: message.split('\n')[0],
      committer: f[5],
      committerEmail: f[6],
      commitDate: int(f[7]),
      message,
    };
    out.target = f[0];
    if (p.noFiles) return out;
    const n = Math.max(p.parent ?? 0, 1);
    if (parents.length === 0) out.base = await emptyTree(r);
    else if (n > parents.length) throw badParams(`no parent ${n}`);
    else out.base = parents[n - 1];
  }
  out.files = await changes(r, out.base as string, out.target as string);
  return out;
}

/** The hash of the empty tree in the repository's object format. */
async function emptyTree(r: Repo): Promise<string> {
  return text((await r.git({ args: ['hash-object', '-t', 'tree', '/dev/null'] })).out).trim();
}

/** The files that differ between two commits (or trees), including gitlink
 * submodule commit pointers (mode 160000). */
async function changes(r: Repo, base: string, target: string): Promise<Obj[]> {
  const diff = ['diff', '--no-ext-diff', '--no-textconv', '-z', '-M'];
  const [raw, num] = await Promise.all([
    r.git({ args: [...diff, '--raw', '--no-abbrev', base, target, '--'] }),
    r.git({ args: [...diff, '--numstat', base, target, '--'] }),
  ]);
  const counts = parseNumstat(text(num.out));
  return parseRawDiff(text(raw.out)).map((c) => {
    const n = counts.get(c.path as string);
    if (n) Object.assign(c, { added: n.added, deleted: n.deleted, binary: n.binary });
    return omitEmpty(c, ['orig', 'binary', 'submodule', 'oldSha', 'newSha']);
  });
}

/** Reads diff --raw --no-abbrev -z: ":<oldmode> <newmode> <oldsha> <newsha> <status>\0path\0"
 * (and "\0orig\0path\0" for renames/copies). */
export function parseRawDiff(out: string): Obj[] {
  const f = out.split('\0');
  const files: Obj[] = [];
  for (let i = 0; i + 1 < f.length; i++) {
    const meta = f[i];
    if (meta === '' || !meta.startsWith(':')) continue;
    const parts = meta.slice(1).split(' ');
    if (parts.length < 5) continue;
    const [oldMode, newMode, oldSha, newSha, st] = parts;
    const status = st.slice(0, 1);
    const submodule = oldMode === '160000' || newMode === '160000';
    const c: Obj = {
      path: '',
      orig: '',
      status,
      added: 0,
      deleted: 0,
      binary: false,
      submodule,
      oldSha: oldMode === '160000' && !ZERO_OID.test(oldSha) ? oldSha : '',
      newSha: newMode === '160000' && !ZERO_OID.test(newSha) ? newSha : '',
    };
    if ((status === 'R' || status === 'C') && i + 2 < f.length) {
      c.orig = f[i + 1];
      c.path = f[i + 2];
      i += 2;
    } else {
      c.path = f[i + 1];
      i++;
    }
    files.push(c);
  }
  return files;
}

/** Reads diff --numstat -z: "a\td\tpath\0", "a\td\t\0orig\0path\0", and
 * "-\t-\t" for binary files. */
function parseNumstat(out: string): Map<string, { added: number; deleted: number; binary: boolean }> {
  const f = out.split('\0');
  const m = new Map<string, { added: number; deleted: number; binary: boolean }>();
  for (let i = 0; i < f.length; i++) {
    const rec = f[i];
    if (rec === '') continue;
    const parts = splitN(rec, '\t', 3);
    if (parts.length < 3) continue;
    let p = parts[2];
    if (p === '' && i + 2 < f.length) {
      p = f[i + 2];
      i += 2;
    }
    m.set(p, parts[0] === '-' ? { added: 0, deleted: 0, binary: true } : { added: int(parts[0]), deleted: int(parts[1]), binary: false });
  }
  return m;
}

// ---- blob ----

interface BlobParams {
  path?: string;
  source?: string;
  parent?: number;
  maxBytes?: number;
}

const blob = (v: Obj): Obj =>
  omitEmpty<Obj>({ exists: false, text: '', size: 0, ...v }, ['binary', 'tooLarge', 'mtime', 'stamp', 'digest', 'submodule', 'commit']);

/** Synthetic text representation for a submodule gitlink (mode 160000), matching
 * `git diff`'s `Subproject commit <sha>` format so DiffPane displays pointer updates. */
const submoduleBlob = (sha: string, dirty = false): Obj => {
  const body = `Subproject commit ${sha}${dirty ? '-dirty' : ''}\n`;
  return blob({ exists: true, text: body, size: Buffer.byteLength(body), submodule: true, commit: sha });
};

/** Index entry metadata from `git ls-files --stage -z`. */
interface IndexEntryInfo {
  stage0?: { mode: string; oid: string };
  hasConflict: boolean;
}

/** Reads stage metadata for rel in the index. */
async function indexEntryInfo(r: Repo, rel: string): Promise<IndexEntryInfo> {
  const res = await r.git({ args: ['ls-files', '--stage', '-z', '--', literal(rel)], ok: [128] });
  if (res.code !== 0) return { hasConflict: false };
  let stage0: { mode: string; oid: string } | undefined;
  let hasConflict = false;
  for (const rec of text(res.out).split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    if (rec.slice(tab + 1) !== rel) continue;
    const [mode, sha, stage] = rec.slice(0, tab).split(' ');
    if (!mode || !OID.test(sha ?? '')) continue;
    if (stage === '0') stage0 = { mode, oid: sha! };
    else if (stage === '1' || stage === '2' || stage === '3') hasConflict = true;
  }
  return { stage0, hasConflict };
}

/** Reads entry metadata for rel in a commit/tree via `git ls-tree -z`. */
async function treeEntryInfo(r: Repo, tree: string, rel: string): Promise<{ mode: string; type: string; oid: string } | null> {
  const res = await r.git({ args: ['ls-tree', '-z', tree, '--', literal(rel)], ok: [128] });
  if (res.code !== 0) return null;
  for (const rec of text(res.out).split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    if (rec.slice(tab + 1) !== rel) continue;
    const [mode, type, sha] = rec.slice(0, tab).split(' ');
    if (mode && type && OID.test(sha ?? '')) return { mode, type, oid: sha! };
  }
  return null;
}

/** Resolves a submodule gitlink SHA (mode 160000) in the index at stage 0 (or any stage
 * when anyStage is true), else null. */
async function gitlinkInIndex(r: Repo, rel: string, anyStage = false): Promise<string | null> {
  const res = await r.git({ args: ['ls-files', '--stage', '-z', '--', literal(rel)], ok: [128] });
  if (res.code !== 0) return null;
  for (const rec of text(res.out).split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const filePath = rec.slice(tab + 1);
    if (filePath !== rel) continue;
    const [mode, sha, stage] = rec.slice(0, tab).split(' ');
    if (mode === '160000' && OID.test(sha ?? '') && (anyStage || stage === '0')) return sha!;
  }
  return null;
}

/** Resolves a submodule gitlink SHA (mode 160000) in a commit/tree, else null. */
async function gitlinkInTree(r: Repo, tree: string, rel: string): Promise<string | null> {
  const entry = await treeEntryInfo(r, tree, rel);
  return entry && entry.mode === '160000' && entry.type === 'commit' ? entry.oid : null;
}

/** The name git reads the file rel of the index (stage 0), HEAD (no
 * source) or a revision (with parent: its parent's) by, and its tree spec
 * (null for the index). */
async function objectTarget(r: Repo, rel: string, p: BlobParams): Promise<{ obj: string; tree: string | null }> {
  switch (p.source ?? '') {
    case 'index':
      return { obj: `:0:${rel}`, tree: null };
    case 'head':
    case '':
      return { obj: `HEAD:${rel}`, tree: 'HEAD' };
    default: {
      let rev = await r.rev(p.source);
      if ((p.parent ?? 0) > 0) rev += `^${p.parent}`;
      return { obj: `${rev}:${rel}`, tree: rev };
    }
  }
}

/** The name git reads the file rel of the index (stage 0), HEAD (no
 * source) or a revision (with parent: its parent's) by. */
async function objectName(r: Repo, rel: string, p: BlobParams): Promise<string> {
  return (await objectTarget(r, rel, p)).obj;
}

/** Reads a known blob OID up to limit bytes and attaches extra metadata. */
async function readObjectBlob(r: Repo, obj: string, limit: number, meta?: Obj): Promise<Obj | null> {
  let res = await r.git({ args: ['cat-file', '-s', obj], ok: [128] });
  if (res.code !== 0) return null;
  const size = int(text(res.out).trim());
  if (size > limit) return blob({ exists: true, tooLarge: true, size, ...meta });
  res = await r.git({ args: ['cat-file', 'blob', obj], limit: limit + 1, ok: [128] });
  if (res.code !== 0) return null;
  if (res.out.length > limit) return blob({ exists: true, tooLarge: true, size: Math.max(size, res.out.length), ...meta });
  return { ...blobOf(res.out, size, 0), ...meta };
}

/** A file's contents in the working tree, the index or a commit; for a
 * submodule gitlink (160000), returns its commit pointer summary text.
 * For index and HEAD reads, also includes blob oid ('' when absent) and mode. */
export async function readBlob(r: Repo, p: BlobParams): Promise<Obj> {
  const rel = cleanPath(p.path ?? '');
  let limit = MAX_BLOB;
  if (p.maxBytes !== undefined) {
    if (!Number.isInteger(p.maxBytes) || p.maxBytes <= 0) throw badParams('maxBytes must be a positive integer');
    limit = Math.min(p.maxBytes, MAX_BLOB);
  }
  // A directory (an untracked repository inside this one).
  if (rel.endsWith('/')) return blob({});
  if (p.source === 'worktree') return await worktreeBlob(r, rel, limit);
  if (p.source === 'index') {
    const info = await indexEntryInfo(r, rel);
    if (info.stage0) {
      if (info.stage0.mode === '160000') return submoduleBlob(info.stage0.oid);
      const meta: Obj = { oid: info.stage0.oid, mode: info.stage0.mode };
      const out = await readObjectBlob(r, info.stage0.oid, limit, meta);
      return out ?? blob({ exists: false, oid: '' });
    }
    // Staged deletion (or absent from index): check HEAD to preserve the original executable mode.
    const headEntry = info.hasConflict ? null : await treeEntryInfo(r, 'HEAD', rel);
    const mode = headEntry && headEntry.mode !== '160000' ? headEntry.mode : undefined;
    return blob({ exists: false, oid: '', ...(mode ? { mode } : {}) });
  }
  if (p.source === 'head' || !p.source) {
    const headEntry = await treeEntryInfo(r, 'HEAD', rel);
    if (!headEntry) return blob({ exists: false, oid: '' });
    if (headEntry.mode === '160000' && headEntry.type === 'commit') return submoduleBlob(headEntry.oid);
    if (headEntry.type !== 'blob') return blob({ exists: false, oid: '' });
    const meta: Obj = { oid: headEntry.oid, mode: headEntry.mode };
    const out = await readObjectBlob(r, headEntry.oid, limit, meta);
    return out ?? blob({ exists: false, oid: '' });
  }
  const { obj, tree } = await objectTarget(r, rel, p);
  const out = await readObjectBlob(r, obj, limit);
  if (out) return out;
  const sha = tree === null ? await gitlinkInIndex(r, rel) : await gitlinkInTree(r, tree, rel);
  return sha ? submoduleBlob(sha) : blob({});
}

/** Reads the checked-out commit pointer (and dirty marker) for a tracked
 * submodule directory inside the working tree, else empty blob. */
async function worktreeSubmoduleBlob(r: Repo, full: string, rel: string): Promise<Obj> {
  // Only treat directories tracked as 160000 gitlinks in index or HEAD as submodules.
  const tracked = (await gitlinkInIndex(r, rel, true)) ?? (await gitlinkInTree(r, 'HEAD', rel));
  if (!tracked) return blob({});
  try {
    const dot = await lstat(posix.join(full, '.git'));
    if (!dot.isDirectory() && !dot.isFile()) return blob({});
  } catch {
    return blob({});
  }
  try {
    const headRes = await r.ctx.run(full, true, { args: ['rev-parse', '-q', '--verify', 'HEAD'], ok: [1, 128] });
    const sha = text(headRes.out).trim();
    if (headRes.code !== 0 || !OID.test(sha)) return blob({});
    let dirty = false;
    try {
      const stRes = await r.ctx.run(full, true, { args: ['status', '--porcelain'], limit: 64, keep: true, ok: [128] });
      dirty = stRes.code === 0 && stRes.out.length > 0;
    } catch {
      // keep clean flag on failure
    }
    return submoduleBlob(sha, dirty);
  } catch {
    return blob({});
  }
}

/** A file of the working tree. A link is shown as its target; a directory
 * on the way that is a link must lead into the repository, so a link to
 * "/" does not make the rest of the machine a part of it. The file is
 * opened without following a link put there meanwhile, without blocking on
 * a FIFO, and read up to limit (at most MAX_BLOB). */
async function worktreeBlob(r: Repo, rel: string, limit = MAX_BLOB): Promise<Obj> {
  const top = r.root;
  let root: string;
  let dir: string;
  try {
    root = await realpath(top);
    dir = await realpath(posix.dirname(posix.join(top, rel)));
  } catch {
    return blob({});
  }
  if (dir !== root && !dir.startsWith(root + '/')) return blob({});
  const full = posix.join(dir, posix.basename(rel));
  let st;
  try {
    st = await lstat(full);
  } catch {
    return blob({});
  }
  if (st.isDirectory()) return await worktreeSubmoduleBlob(r, full, rel);
  if (st.isSymbolicLink()) {
    try {
      const target = await readlink(full);
      const len = Buffer.byteLength(target);
      const stamp = fileStamp(st);
      if (len > limit) return blob({ exists: true, tooLarge: true, size: len, mtime: millis(st.mtimeMs), stamp });
      return blobOf(Buffer.from(target), len, millis(st.mtimeMs), stamp);
    } catch {
      return blob({});
    }
  }
  if (!st.isFile()) return blob({});
  let fh: import('node:fs/promises').FileHandle;
  try {
    fh = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ELOOP') return blob({});
    throw new Fail('denied', 403, (e as Error).message);
  }
  try {
    const fst = await fh.stat();
    if (!fst.isFile()) return blob({});
    const mtime = millis(fst.mtimeMs);
    const stamp = fileStamp(fst);
    if (fst.size > limit) return blob({ exists: true, tooLarge: true, size: fst.size, mtime, stamp });
    // Up to limit and one byte more: the file may grow while it is read.
    const parts: Buffer[] = [];
    let n = 0;
    try {
      for (let k = 1; k > 0 && n <= limit;) {
        const chunk = Buffer.allocUnsafe(Math.min(256 << 10, limit + 1 - n));
        k = (await fh.read(chunk, 0, chunk.length, null)).bytesRead;
        if (k > 0) parts.push(chunk.subarray(0, k));
        n += k;
      }
    } catch (e) {
      throw new Fail('denied', 403, (e as Error).message);
    }
    if (n > limit) return blob({ exists: true, tooLarge: true, size: n, mtime, stamp });
    return blobOf(Buffer.concat(parts, n), n, mtime, stamp);
  } finally {
    await fh.close();
  }
}

/** A blob of b: text unless it has a NUL in its first 8000 bytes or is not
 * UTF-8; a binary one with its digest. */
function blobOf(b: Buffer, size: number, mtime: number, stamp?: string): Obj {
  if (b.subarray(0, 8000).includes(0) || !isUtf8(b))
    return blob({ exists: true, binary: true, size, mtime, stamp, digest: createHash('sha256').update(b).digest('hex') });
  return blob({ exists: true, text: text(b), size, mtime, stamp });
}

// ---- raw ----

const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** The blob raw sends of a file of the index, HEAD or a revision: its
 * object id and size; not there for a directory, a submodule's commit or a
 * path the version does not have. */
export async function rawObject(r: Repo, p: BlobParams): Promise<RawResult> {
  const rel = cleanPath(p.path ?? '');
  if (p.source === 'worktree') throw badParams('raw reads the index, HEAD or a revision: the working tree is the file route');
  const none = { exists: false, size: 0 };
  if (rel.endsWith('/')) return none;
  const obj = await objectName(r, rel, p);
  let res = await r.git({ args: ['rev-parse', '--verify', '--quiet', obj], ok: [1, 128] });
  const oid = text(res.out).trim();
  if (res.code !== 0 || !OID.test(oid)) return none;
  // The id read from stdin: it is hex, unlike a path, which may hold a newline.
  res = await r.git({ args: ['cat-file', '--batch-check'], stdin: `${oid}\n` });
  const [id, type, n] = text(res.out).trim().split(' ');
  if (id !== oid || type !== 'blob') return none;
  const size = int(n);
  return { exists: true, oid, size };
}

/** Sends the bytes of blob oid (size bytes) to sink as git prints them,
 * within timeoutMs. */
export async function sendBlob(r: Repo, oid: string, size: number, sink: Writable, timeoutMs: number): Promise<void> {
  await r.git({ args: ['cat-file', 'blob', oid], limit: size, sink, timeoutMs });
}

// ---- refs ----

export async function branches(r: Repo): Promise<Obj[]> {
  const res = await r.git({
    args: [
      'for-each-ref',
      '--format=%(refname)%00%(objectname)%00%(upstream:short)%00%(HEAD)%00%(committerdate:raw)%00%(symref)%00%(contents:subject)',
      'refs/heads',
      'refs/remotes',
    ],
  });
  const out: Obj[] = [];
  let tracked = 0;
  for (const l of text(res.out).split('\n')) {
    const f = l.split('\0');
    if (f.length < 7 || f[5] !== '') continue;
    const remote = f[0].startsWith('refs/remotes/');
    const b: Obj = {
      name: remote ? f[0].slice('refs/remotes/'.length) : f[0].replace(/^refs\/heads\//, ''),
      full: f[0],
      hash: f[1],
      remote,
      current: f[3] === '*',
      upstream: f[2],
      ahead: 0,
      behind: 0,
      gone: false,
      date: int(fields(f[4] + ' 0')[0]),
      subject: f[6],
    };
    if (!remote && f[2] !== '') tracked++;
    out.push(b);
  }
  if (tracked > 0 && tracked <= MAX_TRACKED) {
    // Ahead, behind and gone upstreams of the local branches.
    const t = await r.git({ args: ['for-each-ref', '--format=%(refname)%00%(upstream:track,nobracket)', 'refs/heads'] });
    const track = new Map<string, string>();
    for (const l of text(t.out).split('\n')) {
      const i = l.indexOf('\0');
      if (i >= 0) track.set(l.slice(0, i), l.slice(i + 1));
    }
    for (const b of out) {
      if (b.remote || b.upstream === '') continue;
      for (let part of (track.get(b.full as string) ?? '').split(',')) {
        part = part.trim();
        if (part === 'gone') b.gone = true;
        else if (part.startsWith('ahead ')) b.ahead = int(part.slice(6));
        else if (part.startsWith('behind ')) b.behind = int(part.slice(7));
      }
    }
  }
  return out.map((b) => omitEmpty(b, ['remote', 'current', 'upstream', 'ahead', 'behind', 'gone']));
}

export async function tags(r: Repo): Promise<Obj[]> {
  const res = await r.git({
    args: [
      'for-each-ref',
      '--format=%(refname)%00%(objectname)%00%(*objectname)%00%(objecttype)%00%(creatordate:raw)%00%(contents:subject)',
      'refs/tags',
    ],
  });
  const out: Obj[] = [];
  for (const l of text(res.out).split('\n')) {
    const f = l.split('\0');
    if (f.length < 6) continue;
    const annotated = f[3] === 'tag';
    out.push(
      omitEmpty(
        {
          name: f[0].replace(/^refs\/tags\//, ''),
          hash: f[2] !== '' ? f[2] : f[1],
          annotated,
          date: int(fields(f[4] + ' 0')[0]),
          subject: annotated ? f[5] : '',
        },
        ['annotated', 'subject'],
      ),
    );
  }
  return out;
}

/** The lines added and deleted per path in the working tree (against the
 * index, skipped when stagedOnly is set) and in the index (against HEAD),
 * plus paths git diff --numstat marked binary. */
export async function diffStat(r: Repo, p: { stagedOnly?: boolean } = {}): Promise<Obj> {
  const side = async (cached: boolean) => {
    const res = await r.git({ args: ['diff', '--no-ext-diff', '--no-textconv', '-z', '--numstat', ...(cached ? ['--cached'] : []), '--'] });
    const m: Record<string, [number, number]> = {};
    const binary: string[] = [];
    for (const [path, c] of parseNumstat(text(res.out))) {
      m[path] = [c.added, c.deleted];
      if (c.binary) binary.push(path);
    }
    return { m, binary };
  };
  const [worktree, staged] = p.stagedOnly ? [{ m: {}, binary: [] }, await side(true)] : await Promise.all([side(false), side(true)]);
  return {
    worktree: worktree.m,
    staged: staged.m,
    ...(worktree.binary.length > 0 ? { worktreeBinary: worktree.binary } : {}),
    // Always include stagedBinary (even []) so callers can tell newer nodes
    // with explicit git binary detection apart from older nodes.
    stagedBinary: staged.binary,
  };
}

// ---- watch ----

/** Validates a symbolic ref target read from HEAD (must stay cleanly under refs/). */
function safeHeadRef(raw: string): string | null {
  const line = raw.split('\n')[0]?.trim() ?? '';
  if (!line.startsWith('ref:')) return null;
  const target = line.slice(4).trim();
  if (!target.startsWith('refs/') || target.includes('\0')) return null;
  const parts = target.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  return target;
}

type WatchHash = ReturnType<typeof createHash>;
const watchStampOf = (st: BigIntStats): string => `${st.dev} ${st.ino} ${st.mode} ${st.ctimeNs} ${st.mtimeNs} ${st.size}`;
const addWatchStat = async (h: WatchHash, p: string): Promise<void> => {
  try {
    h.update(`${p} ${watchStampOf(await stat(p, { bigint: true }))}\n`);
  } catch {
    h.update(`${p} -\n`);
  }
};

/** Formats the first 12 bytes of a SHA-256 digest as 24 hex characters. */
export const hex12 = (b: Buffer): string => b.subarray(0, 12).toString('hex');

/** Hashes HEAD, critical ref metadata, reftable tables.list, and a bounded
 * two-queue BFS of common/refs. */
export async function hashRefs(gitDir: string, common: string, maxWatched = MAX_WATCHED): Promise<Buffer> {
  const refsHash = createHash('sha256');
  const headPath = posix.join(gitDir, 'HEAD');
  await addWatchStat(refsHash, headPath);
  const headBuf = await readSmall(headPath, 4096);
  if (headBuf) {
    refsHash.update(`HEAD:${text(headBuf)}\n`);
    const headRef = safeHeadRef(text(headBuf));
    if (headRef) {
      const refPath = posix.join(common, headRef);
      await addWatchStat(refsHash, refPath);
      await addWatchStat(refsHash, posix.dirname(refPath));
      await addWatchStat(refsHash, posix.join(common, 'logs', headRef));
      if (gitDir !== common) {
        await addWatchStat(refsHash, posix.join(gitDir, headRef));
        await addWatchStat(refsHash, posix.join(gitDir, 'logs', headRef));
      }
    }
  }
  await addWatchStat(refsHash, posix.join(gitDir, 'logs/HEAD'));
  // Always watch packed-refs, stash ref/reflog, and top-level ref directories
  // before the capped scan so large monorepos never miss updates past MAX_WATCHED.
  for (const name of ['packed-refs', 'refs/stash', 'logs/refs/stash', 'refs', 'refs/heads', 'refs/remotes', 'refs/tags']) {
    await addWatchStat(refsHash, posix.join(common, name));
  }
  // Refs in reftable: every update writes a table and names it in
  // tables.list.
  for (const d of gitDir === common ? [gitDir] : [gitDir, common]) {
    const b = await readSmall(posix.join(d, 'reftable', 'tables.list'), 64 << 10);
    if (b) refsHash.update(`${d} ${createHash('sha256').update(b).digest('hex')}\n`);
  }
  // Two-queue BFS over common/refs: subdirectories are visited before leaf
  // files so every ref namespace directory's mtime is captured before the
  // entry budget is spent on loose ref files.
  let n = 0;
  const dirQueue: Array<{ path: string; isRoot: boolean }> = [{ path: posix.join(common, 'refs'), isRoot: true }];
  const fileQueue: string[] = [];
  while ((dirQueue.length > 0 || fileQueue.length > 0) && n < maxWatched) {
    const fromDir = dirQueue.length > 0;
    const cur = fromDir ? dirQueue.shift()! : { path: fileQueue.shift()!, isRoot: false };
    n++;
    let entries;
    try {
      const st = await lstat(cur.path, { bigint: true, throwIfNoEntry: false });
      if (!st) {
        if (!cur.isRoot) refsHash.update(`${cur.path} -\n`);
        continue;
      }
      if (st.isSymbolicLink()) await addWatchStat(refsHash, cur.path);
      else refsHash.update(`${cur.path} ${watchStampOf(st)}\n`);
      if (!st.isDirectory()) continue;
      // No more names than the entries left to look at (Bun's readdir
      // holds a whole folder: #machine/sys/dirnames.ts).
      const left = maxWatched - n + 1;
      if (left <= 0) continue;
      entries = await folders.list(cur.path, left);
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const child = posix.join(cur.path, e.name);
      if (e.kind === 'dir' || e.kind === 'unknown') {
        if (dirQueue.length < maxWatched) dirQueue.push({ path: child, isRoot: false });
      } else if (fileQueue.length < maxWatched) {
        fileQueue.push(child);
      }
    }
  }
  return refsHash.digest();
}

/** Hashes repository configuration, .gitmodules, and linked worktree entries. */
export async function hashConfig(root: string, gitDir: string, common: string): Promise<Buffer> {
  const configHash = createHash('sha256');
  await addWatchStat(configHash, posix.join(common, 'config'));
  await addWatchStat(configHash, posix.join(gitDir, 'config.worktree'));
  await addWatchStat(configHash, posix.join(root, '.gitmodules'));
  const worktreesDir = posix.join(common, 'worktrees');
  await addWatchStat(configHash, worktreesDir);
  try {
    const wtEntries = await folders.list(worktreesDir, 64);
    wtEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of wtEntries) await addWatchStat(configHash, posix.join(worktreesDir, e.name));
  } catch {
    // no linked worktrees directory
  }
  return configHash.digest();
}

/** Combines refs and config digests with index and in-progress operation markers. */
export async function hashIndexState(gitDir: string, common: string, refsSum: Buffer, configSum: Buffer): Promise<string> {
  const all = createHash('sha256').update(refsSum).update(configSum);
  for (const name of [
    'index',
    'ORIG_HEAD',
    'MERGE_HEAD',
    'REBASE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'FETCH_HEAD',
    'rebase-merge',
    'rebase-apply',
  ])
    await addWatchStat(all, posix.join(gitDir, name));
  if (common !== gitDir) await addWatchStat(all, posix.join(common, 'FETCH_HEAD'));
  return hex12(all.digest());
}

/** A token that changes when the repository's index, HEAD, refs,
 * configuration or an operation in progress change; the panel polls it and
 * reads the status again when it changed. refs changes only with HEAD, the
 * refs (also in reftable) and the stashes: what the history shows; config
 * with the configuration (remotes). Critical refs, the current branch ref,
 * and ref directory mtimes are always included so >MAX_WATCHED-ref monorepos
 * remain responsive past the walk cap. */
export async function watch(root: string, maxWatched = MAX_WATCHED): Promise<{ token: string; refs: string; config: string }> {
  const { gitDir, common } = await gitDirs(root);
  if (gitDir === '') throw new Fail('not_a_repo', 400, `${root} has no git directory`);
  const [refsSum, configSum] = await Promise.all([hashRefs(gitDir, common, maxWatched), hashConfig(root, gitDir, common)]);
  const token = await hashIndexState(gitDir, common, refsSum, configSum);
  return { token, refs: hex12(refsSum), config: hex12(configSum) };
}
