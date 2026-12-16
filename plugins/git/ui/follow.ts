// @state git-file-leases | Git activation and file service provider | directory, service or editor replacement | acquire leases from current provider | release repository watches and index reads | Visible file explorer directories and editor paths
// @state-input plugin-activation | Suspending Git releases its file consumers
// What the Git plugin follows besides its own panel and panes: the
// repositories of the directories the file explorer shows (so its rows are
// colored by their changes, as in VS Code, with the Git panel closed) and of
// the files editors show, whose gutters compare the text with the index's
// (the editor's quick diff). A repository a shown directory is in is
// watched; one the explorer shows only as a collapsed row (or inside one),
// nested in a repository or below a folder in none (~/Projects), has its
// changes counted every so often instead (summaries.ts). Leases watch only
// while the plugin is on.

import { t } from '@host/i18n';
import { baseName, parentOf, relativePath, within } from '@host/paths';
import {
  FileDecorationsService,
  QuickDiffService,
  serviceRegistry,
  bindService,
  type PluginContext,
  type DisposableStore,
  type FileDecorationsApi,
} from '@host/services';
import { gitDecorations } from './decorations';
import { gitApi, isAbortError, limitGitRead, noRepo, unknownAction } from './api';
import { openDiff } from './ops';
import { discovery, handlePathActivity, onForgetRepos, repoKey, RETRY_MS, useGit, watchRepo } from './state';
import {
  followSummaryActivity,
  followSummaries,
  nudgeSummariesPath,
  onSummariesUnsupported,
  refreshSummaries,
  summariesSupported,
  UNSUPPORTED_MS,
} from './summaries';

import { NOT_REPO_MS } from './discovery';

const MAX_ORIGINALS = 32;

export async function repoOf(m: string, dir: string, signal?: AbortSignal) {
  return (await discovery.read(m, dir, signal))?.root;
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
function forgetDiscovery() {
  belowCache.clear();
  noRepos.clear();
}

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
    signal?.throwIfAborted();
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

type Following =
  | { kind: 'idle' }
  | { kind: 'watching'; stop: () => void; found: Found }
  | { kind: 'searching'; request: AbortController }
  | { kind: 'waiting'; timer: ReturnType<typeof setTimeout>; found?: Found };

interface Lease {
  m: string;
  dir: string;
  explorer: boolean;
  state: Following;
}

const leases = new Set<Lease>();

function release(l: Lease) {
  const state = l.state;
  l.state = { kind: 'idle' };
  if (state.kind === 'watching') state.stop();
  if (state.kind === 'searching') state.request.abort();
  if (state.kind === 'waiting') clearTimeout(state.timer);
  if ('found' in state) replan();
}

// Only an explorer searches below a folder outside a repository. An
// editor, chat or Git panel can share the directory lookup without this work.
function followDirectory(l: Lease) {
  release(l);
  const { m, dir } = l;
  const membership = discovery.membership(m, dir);
  if (!membership || !leases.has(l)) return;
  if (membership.kind === 'found') {
    const { root, nested = [], nestedTruncated } = membership.info;
    const found = { root, below: nested, truncated: nestedTruncated ? { at: root, n: nested.length } : undefined };
    const stop = watchRepo(m, root);
    if (!leases.has(l) || membership !== discovery.membership(m, dir)) return stop();
    l.state = { kind: 'watching', stop, found };
    replan();
    return;
  }
  if (!l.explorer) return;
  const request = new AbortController();
  l.state = { kind: 'searching', request };
  const wait = (result?: Below) => {
    if (request.signal.aborted) return;
    const found = result && { below: result.repos, truncated: result.truncated ? { at: dir, n: result.repos.length } : undefined };
    const timer = setTimeout(() => discovery.recheck(m, dir), result ? NOT_REPO_MS : RETRY_MS);
    l.state = { kind: 'waiting', timer, found };
    replan();
  };
  const hidden = !!serviceRegistry.peek(FileDecorationsService)?.getTreeOptions?.().hidden;
  void reposBelow(m, dir, hidden, request.signal).then(wait, () => wait());
}

function lease(m: string, dir: string, explorer = false) {
  const l: Lease = { m, dir, explorer, state: { kind: 'idle' } };
  leases.add(l);
  const off = discovery.subscribe(m, dir, () => followDirectory(l));
  followDirectory(l);
  return () => {
    if (!leases.delete(l)) return;
    off();
    release(l);
  };
}

export function leaseCount() {
  return { held: leases.size, watching: [...leases].filter((l) => l.state.kind === 'watching').length };
}

/** Repositories watched in place of summaries, on a machine whose agent
 * cannot count them (an earlier release). */
const stand = new Map<string, () => void>();
let explorer: DisposableStore | undefined;
let planned: DisposableStore | undefined;
/** Plans the explorer's repositories again, once what changed settled. */
function replan() {
  const owner = explorer;
  if (!owner || owner.isDisposed || planned === owner) return;
  planned = owner;
  queueMicrotask(() => {
    if (planned !== owner || owner.isDisposed) return;
    planned = undefined;
    plan();
  });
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
    const result = 'found' in l.state ? l.state.found : undefined;
    if (!result) continue;
    if (result.root) watched.add(result.root);
    for (const r of result.below) found.add(r);
    const t = result.truncated;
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
  for (const l of leases) if (l.explorer && discovery.membership(l.m, l.dir)?.kind === 'outside') followDirectory(l);
}

function attachDecorationsService(dec: FileDecorationsApi, owned: DisposableStore) {
  explorer = owned;
  owned.addFn(() => {
    if (explorer !== owned) return;
    explorer = undefined;
    planned = undefined;
    syncShownDirs(undefined, []);
    followSummaries(undefined, []);
    for (const stop of stand.values()) stop();
    stand.clear();
    dec.setTreeNote('git', undefined);
  });
  owned.addFn(dec.registerProvider((m, dir) => (owned.isDisposed ? {} : gitDecorations(m, dir))));
  owned.addFn(
    dec.useShownDirs.subscribe(({ m, dirs }) => {
      if (!owned.isDisposed) syncShownDirs(m, dirs);
    }),
  );
  owned.addFn(
    dec.onExplorerRefresh(() => {
      if (owned.isDisposed) return;
      belowCache.clear();
      discovery.invalidate('outside');
      refreshSummaries();
    }),
  );
  if (dec.onFileActivity) {
    owned.addFn(
      dec.onFileActivity((m, path) => {
        if (owned.isDisposed) return;
        handlePathActivity(m, path);
        const prefix = `${m}\u0000`;
        for (const k of [...belowCache.keys()]) {
          if (!k.startsWith(prefix)) continue;
          const rest = k.slice(prefix.length);
          const sep = rest.lastIndexOf('\u0000');
          const dir = sep >= 0 ? rest.slice(0, sep) : rest;
          if (within(path, dir) || within(dir, path)) belowCache.delete(k);
        }
        nudgeSummariesPath(m, path);
      }),
    );
  }
  if (dec.onTreeOptionsChange) {
    owned.addFn(
      dec.onTreeOptionsChange((next, prev) => {
        if (owned.isDisposed) return;
        if (next.hidden !== prev.hidden) lookBelow();
        if (next.hidden !== prev.hidden || next.exclude !== prev.exclude) replan();
      }),
    );
  }
  if (owned.isDisposed) return;
  const cur = dec.useShownDirs.getState();
  syncShownDirs(cur.m, cur.dirs);
}
export function followFiles(ctx: PluginContext) {
  followSummaryActivity(ctx);
  ctx.onDeactivate(onForgetRepos(forgetDiscovery));
  ctx.onDeactivate(forgetDiscovery);
  ctx.onDeactivate(onSummariesUnsupported(replan));
  bindService(ctx, FileDecorationsService, attachDecorationsService);
  bindService(ctx, QuickDiffService, (qd, owned) => {
    const ac = new AbortController();
    owned.addFn(() => ac.abort());
    const originals = new Map<string, Promise<string | undefined>>();

    /** The index's text of a file, for the editor's quick diff; read again when
     * its repository's index or HEAD changed (its version). */
    async function original(m: string, path: string): Promise<string | undefined> {
      if (owned.isDisposed) return undefined;
      const root = await repoOf(m, parentOf(path), ac.signal).catch(() => undefined);
      if (owned.isDisposed || !root || !within(path, root) || path === root) return undefined;
      const rel = path.slice(root === '/' ? 1 : root.length + 1);
      const version = useGit.getState().repos[repoKey(m, root)]?.version ?? 0;
      const key = `${m}\u0000${root}\u0000${rel}\u0000${version}`;
      let p = originals.get(key);
      if (!p) {
        p = gitApi
          .blob(m, root, rel, 'index', undefined, ac.signal)
          .then((b) => (b.exists && !b.binary && !b.tooLarge ? b.text : undefined))
          .catch(() => {
            // Not remembered: asked again next time.
            if (originals.get(key) === p) originals.delete(key);
            return undefined;
          });
        originals.set(key, p);
        while (originals.size > MAX_ORIGINALS) originals.delete(originals.keys().next().value!);
      }
      const text = await p;
      return owned.isDisposed ? undefined : text;
    }

    owned.addFn(
      qd.registerProvider({
        follow: (m: string, path: string) => {
          if (owned.isDisposed) return () => {};
          const stop = owned.addFn(lease(m, parentOf(path)));
          return () => stop.dispose();
        },
        original,
        openChanges: (m: string, path: string) => {
          void repoOf(m, parentOf(path), ac.signal)
            .catch(() => undefined)
            .then((root) => {
              if (!owned.isDisposed && root && within(path, root))
                void openDiff(m, { repo: root, path: path.slice(root === '/' ? 1 : root.length + 1), mode: 'worktree' });
            });
        },
      }),
    );
    owned.addFn(() => originals.clear());
  });
}
