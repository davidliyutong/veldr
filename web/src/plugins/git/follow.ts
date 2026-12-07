// What the Git plugin follows besides its own panel and panes: the
// repositories of the directories the file explorer shows (so its rows are
// colored by their changes, as in VS Code, with the Git panel closed) and of
// the files editors show, whose gutters compare the text with the index's
// (the editor's quick diff). A repository a shown directory is in is
// watched; one the explorer shows only as a collapsed row (or inside one),
// nested in a repository or below a folder in none (~/Projects), has its
// changes counted every so often instead (summaries.ts). Leases watch only
// while the plugin is on.

import { t } from '../../i18n';
import { baseName, parentOf, relativePath } from '../../lib/paths';
import { useSettings } from '../../settings';
import {
  FileDecorationsService,
  QuickDiffService,
  serviceRegistry,
  subscribeSuspendedPlugins,
  type FileDecorationsApi,
  type QuickDiffApi,
} from '../platform';
import { isPluginOn, usePluginList } from '../registry';
import { gitApi, isAbortError, limitGitRead, noRepo, unknownAction } from './api';
import { openDiff } from './ops';
import { onForgetRepos, repoKey, RETRY_MS, seedRepoInfo, useGit, watchRepo } from './state';
import {
  followSummaries,
  nudgeSummariesPath,
  onSummariesUnsupported,
  refreshSummaries,
  summariesSupported,
  UNSUPPORTED_MS,
} from './summaries';

/** How long a directory known not to be in a repository is not asked again. */
export const NOT_REPO_MS = 60_000;
/** The most texts of the index kept for editors. */
const MAX_ORIGINALS = 32;

const dirname = (p: string) => (p.lastIndexOf('/') > 0 ? p.slice(0, p.lastIndexOf('/')) : '/');
const inside = (p: string, root: string) => p === root || p.startsWith(root === '/' ? '/' : root + '/');

interface PendingRepo {
  promise: Promise<string | undefined>;
  waiters: number;
  ac: AbortController;
}

const known = new Map<string, { root?: string; nested?: string[]; nestedTruncated?: boolean; at: number; pending?: PendingRepo }>();
onForgetRepos(() => {
  for (const c of known.values()) c.pending?.ac.abort();
  known.clear();
});

function awaitRepo(key: string, pending: PendingRepo, signal?: AbortSignal): Promise<string | undefined> {
  if (!signal) {
    pending.waiters++;
    return pending.promise;
  }
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  pending.waiters++;
  let done = false;
  const drop = () => {
    if (done) return;
    done = true;
    pending.waiters--;
    if (pending.waiters <= 0) {
      if (known.get(key)?.pending === pending) known.delete(key);
      pending.ac.abort();
    }
  };
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      drop();
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    pending.promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        done = true;
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        done = true;
        reject(e);
      },
    );
  });
}

/** The root of the repository a directory of m is in, undefined when it
 * is in none (remembered for NOT_REPO_MS). A failure that says nothing
 * about the directory (offline, busy, timeout) rejects and is not
 * remembered. */
export function repoOf(m: string, dir: string, signal?: AbortSignal): Promise<string | undefined> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  const key = `${m}\u0000${dir}`;
  const c = known.get(key);
  if (c?.pending) return awaitRepo(key, c.pending, signal);
  if (c && (c.root || Date.now() - c.at < NOT_REPO_MS)) return Promise.resolve(c.root);
  const ac = new AbortController();
  const pending: PendingRepo = {
    promise: undefined as unknown as Promise<string | undefined>,
    waiters: 0,
    ac,
  };
  pending.promise = limitGitRead(m, () => gitApi.repo(m, dir, ac.signal), ac.signal).then(
    (info) => {
      if (known.get(key)?.pending === pending && !ac.signal.aborted) {
        known.set(key, { root: info.root, nested: info.nested, nestedTruncated: info.nestedTruncated, at: Date.now() });
        seedRepoInfo(m, info);
      }
      return info.root as string | undefined;
    },
    (e: unknown) => {
      if (!noRepo(e)) {
        if (known.get(key)?.pending === pending) known.delete(key);
        throw e;
      }
      if (known.get(key)?.pending === pending && !ac.signal.aborted) {
        known.set(key, { at: Date.now() });
      }
      return undefined;
    },
  );
  pending.promise.catch(() => {});
  known.set(key, { at: Date.now(), pending });
  return awaitRepo(key, pending, signal);
}

/** How long the repositories found below a directory in none are kept. */
export const REPOS_MS = NOT_REPO_MS;
/** The directories whose repositories below are kept at most. */
const MAX_BELOW = 256;

interface Below {
  repos: readonly string[];
  truncated: boolean;
  at: number;
}
const NONE_BELOW: Below = { repos: [], truncated: false, at: 0 };
/** The repositories below directories in none, by machine, directory and
 * whether dot directories were searched. */
const belowCache = new Map<string, Below>();
/** Machines whose agent cannot search (an earlier release), since when. */
const noRepos = new Map<string, number>();
onForgetRepos(() => {
  belowCache.clear();
  noRepos.clear();
});

/** The repositories below dir of m, a directory in none (hidden: also
 * below dot directories), kept for REPOS_MS: none when the directory is
 * gone or the machine's agent cannot search (an earlier release,
 * remembered for UNSUPPORTED_MS). Other failures (offline, busy) reject
 * and are not remembered. */
export async function reposBelow(m: string, dir: string, hidden: boolean, signal?: AbortSignal): Promise<Below> {
  const key = `${m}\u0000${dir}\u0000${hidden ? 1 : 0}`;
  const c = belowCache.get(key);
  if (c && Date.now() - c.at < REPOS_MS) return c;
  const since = noRepos.get(m);
  if (since !== undefined && Date.now() - since < UNSUPPORTED_MS) return NONE_BELOW;
  const remember = (b: Below) => {
    belowCache.delete(key);
    belowCache.set(key, b);
    while (belowCache.size > MAX_BELOW) belowCache.delete(belowCache.keys().next().value!);
    return b;
  };
  try {
    const r = await limitGitRead(m, () => gitApi.repos(m, dir, { hidden, signal }), signal);
    return remember({ repos: Array.isArray(r?.repos) ? r.repos : [], truncated: !!r?.truncated, at: Date.now() });
  } catch (e) {
    if (isAbortError(e) || signal?.aborted) throw e;
    if (unknownAction(e)) {
      noRepos.set(m, Date.now());
      return NONE_BELOW;
    }
    if (noRepo(e)) return remember({ ...NONE_BELOW, at: Date.now() });
    throw e;
  }
}

/** What a lease found: the repository its directory is in (watched) with
 * those nested in it, or those below it when it is in none; a search that
 * stopped at its bounds, where and with how many found. */
interface Found {
  root?: string;
  below: readonly string[];
  truncated?: { at: string; n: number };
}

/** A lease on a directory's repository: watched while the lease is held
 * and the plugin is on; a directory that could not be asked is asked
 * again after RETRY_MS. An explorer's lease also finds the repositories
 * below its directory (plan), and asks again every NOT_REPO_MS while its
 * directory is in none. */
interface Lease {
  m: string;
  dir: string;
  explorer: boolean;
  /** Bumped when the lease starts or stops: answers for an earlier start
   * are dropped. */
  gen: number;
  ac?: AbortController;
  stop?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  found?: Found;
}
const leases = new Set<Lease>();
/** Whether the plugin is on, as the leases last saw it (sync). */
let on = false;

function begin(l: Lease) {
  const gen = ++l.gen;
  l.ac?.abort();
  clearTimeout(l.timer);
  const ac = new AbortController();
  l.ac = ac;
  const again = (ms: number) => {
    if (l.gen === gen && !ac.signal.aborted) l.timer = setTimeout(() => l.gen === gen && begin(l), ms);
  };
  const found = (f: Found | undefined) => {
    l.found = f;
    replan();
  };
  repoOf(l.m, l.dir, ac.signal).then(
    (root) => {
      if (l.gen !== gen) return;
      if (root) {
        if (!l.stop || l.found?.root !== root) {
          l.stop?.();
          l.stop = watchRepo(l.m, root);
        }
        const c = known.get(`${l.m}\u0000${l.dir}`);
        const nested = c?.nested ?? [];
        return found({ root, below: nested, truncated: c?.nestedTruncated ? { at: root, n: nested.length } : undefined });
      }
      l.stop?.();
      l.stop = undefined;
      if (!l.explorer) return found(undefined);
      const hidden = !!serviceRegistry.peek(FileDecorationsService)?.getTreeOptions?.().hidden;
      reposBelow(l.m, l.dir, hidden, ac.signal).then(
        (b) => {
          if (l.gen !== gen) return;
          found({ below: b.repos, truncated: b.truncated ? { at: l.dir, n: b.repos.length } : undefined });
          again(NOT_REPO_MS);
        },
        () => again(RETRY_MS),
      );
    },
    () => again(RETRY_MS),
  );
}

function end(l: Lease) {
  l.gen++;
  l.ac?.abort();
  l.ac = undefined;
  clearTimeout(l.timer);
  l.stop?.();
  l.stop = undefined;
  if (l.found) {
    l.found = undefined;
    replan();
  }
}

function lease(m: string, dir: string, explorer = false): () => void {
  const l: Lease = { m, dir, explorer, gen: 0 };
  leases.add(l);
  if (on) begin(l);
  return () => {
    if (!leases.delete(l)) return;
    end(l);
  };
}

/** Turning the plugin off stops the leases' watches, on starts them
 * again. */
function sync() {
  const now = isPluginOn('git');
  if (now === on) return;
  on = now;
  for (const l of leases) {
    if (on) begin(l);
    else end(l);
  }
}
useSettings.subscribe(sync);
usePluginList.subscribe(sync);
subscribeSuspendedPlugins(sync);
sync();

/** The number of leases and of those watching (tests). */
export function leaseCount(): { held: number; watching: number } {
  let watching = 0;
  for (const l of leases) if (l.stop) watching++;
  return { held: leases.size, watching };
}

/** Repositories watched in place of summaries, on a machine whose agent
 * cannot count them (an earlier release). */
const stand = new Map<string, () => void>();
let planned = false;
/** Plans the explorer's repositories again, once what changed settled. */
function replan() {
  if (planned) return;
  planned = true;
  queueMicrotask(plan);
}

/**
 * The explorer's repositories. Each repository a shown directory is in is
 * watched (the directory's lease). One found below a shown directory (a
 * nested repository, or one below a directory in none) that no shown
 * directory is in shows as a collapsed row or inside one: its changes are
 * counted (summaries.ts), or it is watched where the machine cannot count.
 * The shallowest search that stopped at its bounds is said under the
 * rows.
 */
function plan() {
  planned = false;
  const dec = serviceRegistry.peek(FileDecorationsService);
  const m = dec?.useShownDirs.getState().m;
  const tree = dec?.getTreeOptions?.() ?? { hidden: false, exclude: [] };
  const dirs = new Set<string>();
  const watched = new Set<string>();
  const found = new Set<string>();
  let cut: Found['truncated'];
  for (const l of leases) {
    if (!l.explorer || l.m !== m) continue;
    dirs.add(l.dir);
    if (!l.found) continue;
    if (l.found.root) watched.add(l.found.root);
    for (const r of l.found.below) found.add(r);
    const t = l.found.truncated;
    if (t && (!cut || t.at.length < cut.at.length)) cut = t;
  }
  const collapsed: string[] = [];
  for (const r of found) {
    if (dirs.has(r) || watched.has(r)) continue;
    // The innermost shown directory it is below, and its row there.
    let d = parentOf(r);
    while (!dirs.has(d) && d !== '/') d = parentOf(d);
    if (!dirs.has(d)) continue;
    const row = relativePath(d, r).split('/')[0];
    if ((!tree.hidden && row.startsWith('.')) || (dec?.isExcluded(tree.exclude, row) ?? false)) continue;
    collapsed.push(r);
  }
  collapsed.sort();
  const count = !m || summariesSupported(m);
  followSummaries(m, count ? collapsed : []);
  const standing = new Set(m && !count ? collapsed.map((r) => repoKey(m, r)) : []);
  for (const [k, stop] of stand) if (!standing.has(k)) (stop(), stand.delete(k));
  if (m && !count) for (const r of collapsed) if (!stand.has(repoKey(m, r))) stand.set(repoKey(m, r), watchRepo(m, r));
  dec?.setTreeNote('git', m && cut ? t('git.explorer.reposTruncated', { n: cut.n, folder: baseName(cut.at) }) : undefined);
}
onSummariesUnsupported(replan);

// The explorer's directories: a lease per directory shown.
const shown = new Map<string, () => void>();
function syncShownDirs(m: string | undefined, dirs: readonly string[]) {
  const want = new Set(m ? dirs.map((d) => `${m}\u0000${d}`) : []);
  for (const [k, stop] of shown) if (!want.has(k)) (stop(), shown.delete(k));
  for (const k of want) {
    if (shown.has(k)) continue;
    const [mm, d] = k.split('\u0000');
    shown.set(k, lease(mm, d, true));
  }
  replan();
}

/** Looks again below the explorer's directories in no repository. */
function lookBelow() {
  if (on) for (const l of leases) if (l.explorer && !l.found?.root) begin(l);
}

let offDecorationsService: Array<() => void> = [];
function attachDecorationsService(dec: FileDecorationsApi | undefined) {
  for (const off of offDecorationsService) off();
  offDecorationsService = [];
  if (!dec) {
    syncShownDirs(undefined, []);
    return;
  }
  offDecorationsService.push(
    dec.useShownDirs.subscribe(({ m, dirs }) => syncShownDirs(m, dirs)),
    dec.onExplorerRefresh(() => {
      belowCache.clear();
      for (const [k, c] of known) if (!c.root && !c.pending) known.delete(k);
      lookBelow();
      refreshSummaries();
    }),
  );
  if (dec.onFileActivity) {
    offDecorationsService.push(
      dec.onFileActivity((m, path) => {
        const prefix = `${m}\u0000`;
        for (const [k, c] of known) {
          if (!k.startsWith(prefix) || c.root || c.pending) continue;
          const dir = k.slice(prefix.length);
          if (inside(path, dir) || inside(dir, path)) known.delete(k);
        }
        for (const k of [...belowCache.keys()]) {
          if (!k.startsWith(prefix)) continue;
          const rest = k.slice(prefix.length);
          const sep = rest.lastIndexOf('\u0000');
          const dir = sep >= 0 ? rest.slice(0, sep) : rest;
          if (inside(path, dir) || inside(dir, path)) belowCache.delete(k);
        }
        if (on) {
          for (const l of leases) {
            if (l.m !== m || l.found?.root) continue;
            if (inside(path, l.dir) || inside(l.dir, path)) {
              clearTimeout(l.timer);
              const gen = l.gen;
              l.timer = setTimeout(() => {
                if (l.gen === gen && on) begin(l);
              }, 250);
            }
          }
        }
        nudgeSummariesPath(m, path);
      }),
    );
  }
  if (dec.onTreeOptionsChange) {
    offDecorationsService.push(
      dec.onTreeOptionsChange((next, prev) => {
        if (next.hidden !== prev.hidden) lookBelow();
        if (next.hidden !== prev.hidden || next.exclude !== prev.exclude) replan();
      }),
    );
  }
  const cur = dec.useShownDirs.getState();
  syncShownDirs(cur.m, cur.dirs);
}
serviceRegistry.subscribe(FileDecorationsService, attachDecorationsService);
attachDecorationsService(serviceRegistry.peek(FileDecorationsService));

const originals = new Map<string, Promise<string | undefined>>();

/** The index's text of a file, for the editor's quick diff; read again when
 * its repository's index or HEAD changed (its version). */
async function original(m: string, path: string): Promise<string | undefined> {
  if (!isPluginOn('git')) return undefined;
  const root = await repoOf(m, dirname(path)).catch(() => undefined);
  if (!root || !inside(path, root) || path === root) return undefined;
  const rel = path.slice(root === '/' ? 1 : root.length + 1);
  const version = useGit.getState().repos[repoKey(m, root)]?.version ?? 0;
  const key = `${m}\u0000${root}\u0000${rel}\u0000${version}`;
  let p = originals.get(key);
  if (!p) {
    p = gitApi
      .blob(m, root, rel, 'index')
      .then((b) => (b.exists && !b.binary && !b.tooLarge ? b.text : undefined))
      .catch(() => {
        // Not remembered: asked again next time.
        originals.delete(key);
        return undefined;
      });
    originals.set(key, p);
    while (originals.size > MAX_ORIGINALS) originals.delete(originals.keys().next().value!);
  }
  return p;
}

const quickDiffProvider = {
  follow: (m: string, path: string) => lease(m, dirname(path)),
  original,
  openChanges: (m: string, path: string) => {
    void repoOf(m, dirname(path))
      .catch(() => undefined)
      .then((root) => {
        if (root && inside(path, root))
          void openDiff(m, { repo: root, path: path.slice(root === '/' ? 1 : root.length + 1), mode: 'worktree' });
      });
  },
};

let offQuickDiff: (() => void) | undefined;
function attachQuickDiffService(qd: QuickDiffApi | undefined) {
  offQuickDiff?.();
  offQuickDiff = undefined;
  if (qd) offQuickDiff = qd.registerProvider(quickDiffProvider);
}
serviceRegistry.subscribe(QuickDiffService, attachQuickDiffService);
attachQuickDiffService(serviceRegistry.peek(QuickDiffService));
