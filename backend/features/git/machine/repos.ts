// The Git feature's reads for folders of many repositories (the file
// explorer's ~/Projects): the repositories below a directory that is in
// none, found by their .git entry without running git, and their changes
// counted in one read, a status per repository without what git ignores.
// Both are bounded: the search by its depth, the directories it looks at
// and the repositories it returns (truncated says it stopped early), the
// counting by the repositories of a read, the runs of git at once and the
// time the whole read may take. A search reads a folder's names no further
// than the directories it may still look at (folderEntries).
import { lstat, stat } from 'node:fs/promises';
import { posix } from 'node:path';
import { Fail } from '#shared/lib/fail.ts';
import { DirNames, kindOf, nextChunk, type DirEntry, type Reader } from '#machine/sys/dirnames.ts';
import { badParams } from './check.ts';
import { openRepo, text, type GitContext } from './repo.ts';

/** How deep repos searches by default, and at most. */
export const REPOS_DEPTH = 3;
export const MAX_REPOS_DEPTH = 4;
/** The repositories repos returns by default, and at most. */
export const REPOS_LIMIT = 256;
export const MAX_REPOS_LIMIT = 512;
/** Bounds the directories a search for repositories looks at (repos, and
 * the nested repositories of repo). */
export const MAX_SCAN_DIRS = 4000;
/** Directories no search for repositories enters: build outputs, package
 * and tool caches, virtual environments, git directories. */
export const SKIPPED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  'target',
  'dist',
  'build',
  '.cache',
  '__pycache__',
  'Pods',
  'DerivedData',
]);
/** The repositories a summaries read counts at most, and at once. */
export const MAX_SUMMARIES = 64;
export const SUMMARY_RUNS = 3;
/** Bounds what one repository's status prints for a summary: past it the
 * counts are of what it printed (git is stopped there). */
export const MAX_SUMMARY_OUTPUT = 4 << 20;

type Obj = Record<string, unknown>;

/** Hands each entry of dir to each in name order until it returns false,
 * then false. The names are read a chunk at a time with reader, at most
 * need() of them (one more than the directories the search may still look
 * at: #machine/sys/dirnames.ts, as Bun's readdir holds a whole folder); a
 * folder within that is taken whole. A link at dir's last name is
 * followed only with follow (the search's own directory); a folder that
 * cannot be read, or fails midway, ends with what was read of it. */
export async function folderEntries(
  reader: Pick<Reader, 'open'>,
  dir: string,
  follow: boolean,
  need: () => number,
  each: (e: DirEntry) => Promise<boolean>,
): Promise<boolean> {
  let f;
  try {
    f = await reader.open(dir, follow);
  } catch {
    return true;
  }
  try {
    for (;;) {
      let chunk;
      try {
        chunk = await nextChunk((n) => f.entries(n), need());
      } catch {
        return true;
      }
      if (!chunk) return true;
      for (const e of chunk) {
        let kind = e.kind;
        // A file system that does not say what it is (DT_UNKNOWN).
        if (kind === 'unknown') kind = await lstat(posix.join(dir, e.name)).then(kindOf, () => 'other' as const);
        if (!(await each({ name: e.name, kind }))) return false;
      }
    }
  } finally {
    f.close();
  }
}

/** Whether dir has a .git directory or file (a repository, a linked
 * worktree, a submodule), not a link. */
async function hasDotGit(dir: string): Promise<boolean> {
  try {
    const st = await lstat(posix.join(dir, '.git'));
    return st.isDirectory() || st.isFile();
  } catch {
    return false;
  }
}

/** The directory of a read's parameter, made absolute: bad_params when it
 * is none, not_found when it is not a directory (as repo). */
async function directory(ctx: GitContext, dir: string | undefined): Promise<string> {
  if (!dir || dir.includes('\0')) throw badParams('no directory');
  let abs: string;
  try {
    abs = posix.normalize(ctx.expand(dir));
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
  return abs;
}

const bounded = (v: number | undefined, def: number, max: number) => (!v || v <= 0 ? def : Math.min(v, max));

/** The repositories below p.dir (it excluded), breadth first in lexical
 * order: a directory with a .git is one, and the search does not enter it
 * (repo finds the repositories inside one). It never follows a link,
 * enters no directory of SKIPPED_DIRS nor, without p.hidden, one whose
 * name starts with "."; it goes p.depth levels down, looks at
 * MAX_SCAN_DIRS directories and returns p.limit repositories at most,
 * truncated when the last two bounds stopped it with more to look at. */
export async function reposBelow(ctx: GitContext, p: { dir?: string; depth?: number; limit?: number; hidden?: boolean }): Promise<Obj> {
  const root = await directory(ctx, p.dir);
  const depth = bounded(p.depth, REPOS_DEPTH, MAX_REPOS_DEPTH);
  const limit = bounded(p.limit, REPOS_LIMIT, MAX_REPOS_LIMIT);
  const found: string[] = [];
  let truncated = false;
  let scanned = 0;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  const reader = new DirNames();
  try {
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const more = await folderEntries(
        reader,
        cur.dir,
        cur.depth === 0,
        () => MAX_SCAN_DIRS - scanned + 1,
        async (e) => {
          // A link to a directory is a link (it is not followed).
          if (e.kind !== 'dir' || SKIPPED_DIRS.has(e.name) || (!p.hidden && e.name.startsWith('.'))) return true;
          if (scanned >= MAX_SCAN_DIRS) return !(truncated = true);
          scanned++;
          const sub = posix.join(cur.dir, e.name);
          if (await hasDotGit(sub)) {
            if (found.length >= limit) return !(truncated = true);
            found.push(sub);
          } else if (cur.depth + 1 < depth) queue.push({ dir: sub, depth: cur.depth + 1 });
          return true;
        },
      );
      if (!more) break;
    }
  } finally {
    void reader.end();
  }
  const out: Obj = { repos: found.sort() };
  if (truncated) out.truncated = true;
  return out;
}

/** Counts git status --porcelain=v2 -z --branch: its branch, ahead and
 * behind, and files changed in the index, in the working tree, untracked
 * and in conflict. cut: the output stopped at its limit (its last record
 * may be partial; what is whole is counted). */
export function countStatus(out: Buffer, cut: boolean): Obj {
  const buf = cut ? out.subarray(0, out.lastIndexOf(0) + 1) : out;
  const recs = text(buf).split('\0');
  const c = { branch: '', ahead: 0, behind: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 };
  for (let i = 0; i < recs.length; i++) {
    const rec = recs[i];
    switch (rec[0]) {
      case '#': {
        const f = rec.split(' ');
        if (f[1] === 'branch.head' && f[2] && f[2] !== '(detached)') c.branch = f[2];
        else if (f[1] === 'branch.ab' && f.length >= 4) {
          c.ahead = Number.parseInt(f[2].replace(/^\+/, ''), 10) || 0;
          c.behind = Number.parseInt(f[3].replace(/^-/, ''), 10) || 0;
        }
        break;
      }
      case '1':
      case '2':
        // 1 XY …, 2 XY … (a rename, its original path the next record)
        if (rec[2] !== '.') c.staged++;
        if (rec[3] !== '.') c.unstaged++;
        if (rec[0] === '2') i++;
        break;
      case 'u':
        c.conflicted++;
        break;
      case '?':
        c.untracked++;
        break;
    }
  }
  return c;
}

/** What a summary's status runs: no ignored files, untracked directories
 * as one entry. */
const SUMMARY_ARGS = ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=normal'];

/** The code of a repository's failure in a summaries read: timeout once
 * the read's time is spent. */
const codeOf = (e: unknown, spent: boolean): string => (spent ? 'timeout' : e instanceof Fail ? e.code : 'failed');

/** The changes of each of repos counted (countStatus), in their order,
 * SUMMARY_RUNS at a time; a repository that cannot be counted (not one,
 * gone, busy, timeout) has the code in error and no counts, the others
 * theirs. signal ends the read: the repositories not counted by then fail
 * with timeout. */
export async function summaries(ctx: GitContext, repos: readonly string[] | undefined, signal: AbortSignal): Promise<Obj[]> {
  const list = repos ?? [];
  if (list.length > MAX_SUMMARIES) throw badParams(`at most ${MAX_SUMMARIES} repositories`);
  const out: Obj[] = list.map((repo) => ({ repo }));
  const one = async (i: number) => {
    const res = out[i];
    try {
      if (signal.aborted) throw new Fail('timeout', 504, 'no time left');
      const r = await openRepo(ctx, list[i], true);
      const run = await r.git({ args: SUMMARY_ARGS, keep: true, limit: MAX_SUMMARY_OUTPUT });
      const c = countStatus(run.out, run.cut);
      Object.assign(res, c);
      for (const k of ['branch', 'ahead', 'behind'] as const) if (!c[k]) delete res[k];
    } catch (e) {
      Object.assign(res, { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, error: codeOf(e, signal.aborted) });
    }
  };
  let next = 0;
  const worker = async () => {
    while (next < list.length) await one(next++);
  };
  await Promise.all(Array.from({ length: Math.min(SUMMARY_RUNS, list.length) }, worker));
  return out;
}
