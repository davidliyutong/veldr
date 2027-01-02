import { followWindows } from '@workspace/ui/window';
// @state git-status | One repository and machine per Git activation | Git changes, workspace events or reconnection | Revalidate status after mutations and watch changes | Release clocks on last unsubscribe, expire idle repositories and abort retired reads | Machine Git
// @state-input git-discovery | A directory lookup seeds the first repository details
// @state-input plugin-activation | A retired Git instance cannot publish to its replacement
// @state-input machine-list | Reconnect resubscribes the watched roots
import { readOwner } from '@host/listReader';
import { workingCopies } from '@host/documents';
import { dirtyGitIndexCopies } from './indexCopy';
import { MAX_PUSHED_REPOS } from '../shared/contract.ts';
import { useEffect } from 'react';
import { create } from 'zustand';
import { useWhenShown } from '@workspace/ui/PanelHeader';
import { conn } from '@host/connection';
import { onAgentActivity } from '@host/machine';
import { isPageVisible, onVisibilityChange } from '@workspace/ui/scheduler';
import { within } from '@host/paths';
import { createDiscovery, MAX_IDLE_REPOS, repoKey } from './discovery';
export { repoKey } from './discovery';
import * as L from '@host/layout';
import { t } from '@host/i18n';
import { useStore } from '@host/windowState';
import { actions } from '@host/workspace';
import { terms, useTerms } from '@host/terminals';
import { directoryOf, type TerminalRecord } from '@workspace/terminal/protocol';

import { FileDecorationsService, serviceRegistry, type PluginContext } from '@host/services';
import { errorText, gitApi, GitError, limitGitRead, type RepoInfo, type Status, type StatusFile, type Watch } from './api';
import { isRemoteGitAction, runRemoteWithAuth } from './auth';

const refreshDecorations = () => serviceRegistry.peek(FileDecorationsService)?.refresh();

/** How often a shown repository's watch token is read; ACTIVE_POLL_MS
 * while the repository is active. */
export const POLL_MS = 2000;
export const ACTIVE_POLL_MS = 1000;
/** The longest a shown repository's status goes unread (changes of the
 * working tree do not move the token); ACTIVE_REFRESH_MS while the
 * repository is active. */
export const REFRESH_MS = 10000;
export const ACTIVE_REFRESH_MS = 2000;
/** A repository is active for ACTIVE_MS after a change was seen in it (its
 * status or its token moved), the UI changed it, a command or an agent's
 * turn ended in a terminal there, the page was shown or focused, or keys
 * or the pointer were used in the page. */
export const ACTIVE_MS = 30_000;
/** A read keeps the polls' next one away for SLOW_FACTOR times as long as
 * it took (a slow status is not read most of the time). */
export const SLOW_FACTOR = 5;
/** How long after a terminal's command ended (or the page was focused) the
 * repository is looked at: what happens at once comes together. */
export const NUDGE_MS = 250;
/** The longest the polls wait after slow reads or timeouts. */
export const MAX_BACKOFF_MS = 5 * 60_000;
/** How long a directory whose repository could not be asked (offline,
 * busy, timeout) waits before it is asked again. */
export const RETRY_MS = REFRESH_MS;
/** Fallback working-tree status interval when .git is push-watched but the
 * working tree exceeded Linux's directory watch budget (degraded mode). */
export const DEGRADED_REFRESH_MS = 30_000;

export interface RepoState {
  info?: RepoInfo;
  status?: Status;
  error?: string;
  /** The watch's tokens last seen: of everything, of the refs, of the
   * configuration. */
  token?: string;
  refsToken?: string;
  configToken?: string;
  /** Last working-tree change revision pushed by git.watch. */
  worktreeRev?: number;
  /** Bumped when the index, HEAD or the refs changed (the watch's token
   * moved) and after a change the UI made: diffs and the editor's quick
   * diff read their sides again. */
  version: number;
  /** Bumped when HEAD, the refs or the stashes changed and after a change
   * the UI made: the history, the graph and the stashes read again. */
  refs: number;
  /** Unix milliseconds of the last read of the status. */
  readAt: number;
  /** A change running. */
  busy?: string;
}

export const useGit = create<{ repos: Record<string, RepoState> }>(() => ({ repos: {} }));

function patch(m: string, root: string, f: (s: RepoState) => Partial<RepoState>) {
  const k = repoKey(m, root);
  useGit.setState((st) => {
    const cur = st.repos[k] ?? { version: 0, refs: 0, readAt: 0 };
    return { repos: { ...st.repos, [k]: { ...cur, ...f(cur) } } };
  });
}

/** Seeds a repository's already-fetched info so an immediate watchRepo/refresh
 * does not issue a redundant gitApi.repo call for the same root. */
function seedRepoInfo(m: string, info: RepoInfo) {
  patch(m, info.root, (s) => (s.info ? {} : { info }));
  rememberIdle(repoKey(m, info.root));
}

/** Status pacing and the serial queue for writes to this index. */
interface Track {
  failures: number;
  /** No automatic read before (unix milliseconds). */
  nextAt: number;
  /** When a change was last seen or made (unix milliseconds). */
  activeAt: number;
  /** The status last read, to see whether the next one differs. */
  seen?: string;
  /** Monotonic counter bumped when a UI mutation starts, so an earlier
   * in-flight status read never overwrites an optimistic update. */
  gen: number;
  /** Only writes to the same index wait for one another. The last write
   * reconciles the strongest change made by the whole batch. */
  writes?: { count: number; tail: Promise<void>; scope: 'index' | 'full' };
}
const tracks = new Map<string, Track>();
const idle = new Set<string>();

function rememberIdle(key: string) {
  if (!reads.enabled() || watchers.has(key) || tracks.get(key)?.writes || reads.current(key)) return;
  idle.delete(key);
  idle.add(key);
  if (idle.size <= MAX_IDLE_REPOS) return;
  const oldest = idle.values().next().value!;
  idle.delete(oldest);
  tracks.delete(oldest);
  useGit.setState(({ repos }) => {
    const next = { ...repos };
    delete next[oldest];
    return { repos: next };
  });
}
const track = (k: string): Track => {
  let tr = tracks.get(k);
  if (!tr)
    tracks.set(
      k,
      (tr = {
        failures: 0,
        nextAt: 0,
        activeAt: 0,
        gen: 0,
      }),
    );
  return tr;
};

/** Fast working-tree/index actions applied optimistically in place without
 * toggling the panel's busy banner or disabling unrelated controls. */
const INLINE_ACTIONS = new Set(['stage', 'unstage', 'discard']);

/** Applies an optimistic stage, unstage or discard to status so rows move
 * immediately while the machine runs git; the follow-up status read reconciles
 * any nuance (renames, filters, failures). */
export function applyOptimisticStatus(status: Status, action: string, params: Record<string, unknown>): Status {
  if (action === 'stage') {
    const all = !!params.all;
    const tracked = !!params.tracked;
    const paths = new Set(Array.isArray(params.paths) ? params.paths.map(String) : []);
    if (!all && !paths.size) return status;
    const files: StatusFile[] = [];
    for (const f of status.files) {
      if (f.kind === 'ignored') {
        files.push(f);
        continue;
      }
      const hit = all ? !tracked || f.kind !== 'untracked' : paths.has(f.path);
      if (!hit) {
        files.push(f);
        continue;
      }
      if (f.kind === 'untracked') {
        files.push({ path: f.path, x: 'A', y: '.', kind: 'changed', ...(f.submodule ? { submodule: true } : {}) });
      } else if (f.kind === 'unmerged') {
        if (!(f.x === 'D' && f.y === 'D')) {
          files.push({ path: f.path, x: 'M', y: '.', kind: 'changed', ...(f.submodule ? { submodule: true } : {}) });
        }
      } else if (f.y === '.') {
        files.push(f);
      } else if (f.x === 'A' && f.y === 'D') {
        // Added in the index and deleted in the working tree: staging removes it.
      } else {
        const nextX = f.x === '.' ? f.y : f.y === 'D' ? 'D' : f.x;
        files.push({
          path: f.path,
          ...(f.orig ? { orig: f.orig } : {}),
          x: nextX,
          y: '.',
          kind: f.kind,
          ...(f.submodule ? { submodule: true } : {}),
        });
      }
    }
    return { ...status, files };
  }
  if (action === 'unstage') {
    const all = !!params.all;
    const paths = new Set(Array.isArray(params.paths) ? params.paths.map(String) : []);
    if (!all && !paths.size) return status;
    const raw: StatusFile[] = [];
    for (const f of status.files) {
      if (f.kind === 'ignored' || f.kind === 'untracked') {
        raw.push(f);
        continue;
      }
      const hit = all ? f.x !== '.' || f.kind === 'unmerged' : paths.has(f.path) || (!!f.orig && paths.has(f.orig));
      if (!hit || f.kind === 'unmerged' || f.x === '.') {
        raw.push(f);
        continue;
      }
      if (f.kind === 'renamed') {
        if (f.y !== 'D') {
          raw.push({ path: f.path, x: '?', y: '?', kind: 'untracked', ...(f.submodule ? { submodule: true } : {}) });
        }
        if (f.orig) raw.push({ path: f.orig, x: '.', y: 'D', kind: 'changed' });
      } else if (f.x === 'A') {
        if (f.y !== 'D') {
          raw.push({ path: f.path, x: '?', y: '?', kind: 'untracked', ...(f.submodule ? { submodule: true } : {}) });
        }
      } else {
        const nextY = f.y === '.' ? f.x : f.y;
        raw.push({
          path: f.path,
          x: '.',
          y: nextY,
          kind: 'changed',
          ...(f.submodule ? { submodule: true } : {}),
          ...(f.mtime !== undefined ? { mtime: f.mtime } : {}),
          ...(f.size !== undefined ? { size: f.size } : {}),
        });
      }
    }
    const seen = new Set<string>();
    const files: StatusFile[] = [];
    for (const f of raw) {
      if (seen.has(f.path)) continue;
      seen.add(f.path);
      files.push(f);
    }
    return { ...status, files };
  }
  if (action === 'discard') {
    const tracked = new Set(Array.isArray(params.paths) ? params.paths.map(String) : []);
    const untracked = new Set(Array.isArray(params.untracked) ? params.untracked.map(String) : []);
    if (!tracked.size && !untracked.size) return status;
    const files: StatusFile[] = [];
    for (const f of status.files) {
      if (f.kind === 'untracked') {
        if (!untracked.has(f.path)) files.push(f);
      } else if (f.kind === 'ignored') {
        files.push(f);
      } else if (tracked.has(f.path) && f.kind !== 'unmerged') {
        if (f.x !== '.') {
          files.push({
            path: f.path,
            ...(f.orig ? { orig: f.orig } : {}),
            x: f.x,
            y: '.',
            kind: f.kind,
            ...(f.submodule ? { submodule: true } : {}),
          });
        }
      } else {
        files.push(f);
      }
    }
    return { ...status, files };
  }
  return status;
}

/** When keys or the pointer were last used in the page. */
let inputAt = 0;

/** Forgets when the page was last used (tests). */
export function forgetInput() {
  inputAt = 0;
}

/** Whether something happened in the repository (or the page) lately. */
const active = (tr: Track) => Date.now() - Math.max(tr.activeAt, inputAt) < ACTIVE_MS;

interface ReadRequest {
  m: string;
  root: string;
  tr: Track;
  gen: number;
  done?: Promise<void>;
  kind: 'branch' | 'status' | 'details';
}

// A failed status or index write identifies only this repository. Nested
// repositories can still exist, and a timeout says nothing about either.
export function noteMissingRepository(m: string, root: string, error: unknown) {
  if (error instanceof GitError && error.code === 'not_a_repo') {
    for (const copy of dirtyGitIndexCopies(m, root)) workingCopies.orphan(copy);
  }
}

const reads = readOwner(
  (request: ReadRequest, signal) => {
    const { m, root, tr, kind } = request;
    request.gen = tr.gen;
    return limitGitRead(
      m,
      async () => {
        const start = Date.now();
        if (kind === 'branch') return { kind, info: await gitApi.repo(m, root, signal) } as const;
        // Bound both commands by one per-machine slot. A metadata failure
        // does not prevent the working tree from being shown.
        const needInfo = kind === 'details' || !useGit.getState().repos[repoKey(m, root)]?.info;
        const info = needInfo ? await gitApi.repo(m, root, signal).catch(() => undefined) : undefined;
        signal.throwIfAborted();
        const status = await gitApi.status(m, root, signal);
        return { kind, info, status, took: Date.now() - start } as const;
      },
      signal,
    );
  },
  (result, { m, root, tr, gen }) => {
    if (tr.writes || tr.gen !== gen) return;
    if (result.kind === 'branch') {
      const { info } = result;
      patch(m, root, (s) => ({
        info,
        ...(s.status && (s.status.branch !== info.branch || s.status.head !== info.head)
          ? { status: { ...s.status, branch: info.branch, head: info.head } }
          : {}),
      }));
      return;
    }
    const { info, status, took } = result;
    tr.failures = 0;
    tr.nextAt = took > 0 ? Date.now() + Math.min(MAX_BACKOFF_MS, took * SLOW_FACTOR) : 0;
    const seen = JSON.stringify(status);
    if (tr.seen !== undefined && tr.seen !== seen) tr.activeAt = Date.now();
    tr.seen = seen;
    let kept = false;
    patch(m, root, (s) => {
      const moved = !!s.status && (s.status.head !== status.head || s.status.branch !== status.branch);
      // Compare with the optimistic status too, so a failed edit rolls back.
      kept = !!s.status && JSON.stringify(s.status) === seen;
      return {
        ...(info ? { info } : {}),
        status: kept ? s.status : status,
        error: undefined,
        readAt: Date.now(),
        version: moved ? s.version + 1 : s.version,
        refs: moved ? s.refs + 1 : s.refs,
      };
    });
    if (!kept) refreshDecorations();
  },
  (error, { m, root, tr, gen, kind }) => {
    if (kind === 'branch' || tr.writes || tr.gen !== gen) return;
    noteMissingRepository(m, root, error);
    if (error instanceof GitError && (error.code === 'timeout' || error.code === 'busy')) {
      tr.nextAt = Date.now() + Math.min(MAX_BACKOFF_MS, REFRESH_MS * 2 ** ++tr.failures);
    }
    patch(m, root, () => ({ error: errorText(error), readAt: Date.now() }));
  },
);

/** A full read supersedes a branch-only one. A change during an existing
 * read owes one trailing refresh with the strongest requested scope. */
function load(m: string, root: string, kind: ReadRequest['kind'], fresh: boolean) {
  if (!reads.enabled()) return Promise.resolve();
  const k = repoKey(m, root);
  idle.delete(k);
  const current = reads.current(k);
  const promote = current?.kind === 'branch' && kind !== 'branch';
  const request: ReadRequest = current && !promote ? current : { m, root, tr: track(k), gen: 0, kind };
  if (kind === 'details' || (kind === 'branch' && request.kind !== 'branch')) request.kind = 'details';
  const result = reads.load(k, request, promote ? 'replace' : fresh ? 'refresh' : 'join');
  const settled = () => {
    if (tracks.get(k) === request.tr) rememberIdle(k);
  };
  return (request.done ??= result.then(settled, settled));
}

export function refresh(m: string, root: string, want: { info?: boolean; fresh?: boolean } = {}): Promise<void> {
  return load(m, root, want.info ? 'details' : 'status', !!want.fresh || !!want.info);
}

/** The tokens of a watch's answer (an agent without refs and config
 * tokens moves them with the whole one). */
const tokensOf = (w: Watch) => ({ token: w.token, refsToken: w.refs ?? w.token, configToken: w.config ?? w.token });

/**
 * After a change: marks the repository changed and reads it with a read
 * that starts now. Diffs read their sides again; the history and graph
 * only when the watch's refs token moved, the repository's info when its
 * configuration did (or both with all, as Refresh asks). The tokens seen
 * become the polls' own, so they do not count the change again.
 */
export async function changed(m: string, root: string, o: { all?: boolean; indexOnly?: boolean } = {}) {
  const valid = reads.capture();
  if (!valid()) return;
  const k = repoKey(m, root);
  idle.delete(k);
  const tr = track(k);
  const checked = tr.gen;
  const token = useGit.getState().repos[k]?.token;
  let w: Watch | undefined;
  try {
    w = await gitApi.watch(m, root);
  } catch {
    // Without a token everything may have moved.
  }
  if (!valid() || tracks.get(k) !== tr) return;
  if (tr.gen !== checked || token !== useGit.getState().repos[k]?.token) w = undefined;
  let info = !o.indexOnly;
  tr.activeAt = Date.now();
  patch(m, root, (s) => {
    if (!w) return { version: s.version + 1, refs: o.indexOnly ? s.refs : s.refs + 1 };
    const tk = tokensOf(w);
    const refsMoved = !!o.all || (!(o.indexOnly && s.refsToken === undefined) && tk.refsToken !== s.refsToken);
    info = !!o.all || (!(o.indexOnly && s.configToken === undefined) && tk.configToken !== s.configToken);
    return { ...tk, version: s.version + 1, refs: refsMoved ? s.refs + 1 : s.refs };
  });
  return refresh(m, root, { fresh: true, info });
}

type Interest = 'branch' | 'status';
type Clock =
  | { kind: 'idle' }
  | { kind: 'scheduled'; timer: ReturnType<typeof setTimeout>; at: number }
  | { kind: 'polling'; controller: AbortController };

interface Watcher {
  m: string;
  root: string;
  status: number;
  branch: number;
  push: 'poll' | 'watching' | 'degraded';
  due: 'none' | 'refresh' | 'details';
  clock: Clock;
}
const watchers = new Map<string, Watcher>();
const interest = (w: Watcher) => (w.status ? 'status' : w.branch ? 'branch' : 'none');

function stopClock(w: Watcher) {
  const prev = w.clock;
  w.clock = { kind: 'idle' };
  if (prev.kind === 'scheduled') clearTimeout(prev.timer);
  if (prev.kind === 'polling') prev.controller.abort();
}

function delay(w: Watcher, tr: Track) {
  if (!w.status) return w.due !== 'none' ? NUDGE_MS : w.push === 'poll' ? REFRESH_MS : undefined;
  const wait = tr.nextAt - Date.now();
  if (w.push === 'poll') {
    const period = active(tr) ? ACTIVE_POLL_MS : POLL_MS;
    return w.due === 'none' ? period : Math.min(period, Math.max(NUDGE_MS, wait));
  }
  if (w.due !== 'none') return Math.max(NUDGE_MS, wait);
  if (w.push === 'degraded') return Math.max(DEGRADED_REFRESH_MS, wait);
}

function plan(w: Watcher, nudge = false) {
  if (w.clock.kind === 'polling') return;
  const k = repoKey(w.m, w.root);
  if (watchers.get(k) !== w) return;
  const tr = track(k);
  const ms = isPageVisible() ? (nudge ? Math.max(NUDGE_MS, w.status ? tr.nextAt - Date.now() : 0) : delay(w, tr)) : undefined;
  if (nudge && ms !== undefined && w.clock.kind === 'scheduled' && w.clock.at <= Date.now() + ms) return;
  stopClock(w);
  if (ms !== undefined) w.clock = { kind: 'scheduled', at: Date.now() + ms, timer: setTimeout(() => void tick(w), ms) };
}

function requestRefresh(w: Watcher, details = false) {
  if (w.status) track(repoKey(w.m, w.root)).activeAt = Date.now();
  if (details || w.due === 'details') w.due = 'details';
  else w.due = 'refresh';
  plan(w, true);
}

export function nudge(m: string, root: string) {
  const w = watchers.get(repoKey(m, root));
  if (w) requestRefresh(w);
}

function observed(w: Watcher, token: Watch, worktreeRev?: number) {
  const { m, root } = w;
  const s = useGit.getState().repos[repoKey(m, root)];
  const next = { ...tokensOf(token), ...(worktreeRev === undefined ? {} : { worktreeRev }) };
  if (s?.token === undefined) {
    patch(m, root, () => next);
    return;
  }
  const index = next.token !== s.token;
  const refs = next.refsToken !== s.refsToken;
  const config = next.configToken !== s.configToken;
  if (!index && !refs && !config && (worktreeRev === undefined || worktreeRev === s.worktreeRev)) return;
  patch(m, root, (c) => ({
    ...next,
    version: index ? c.version + 1 : c.version,
    refs: refs ? c.refs + 1 : c.refs,
  }));
  if (w.status || refs || config) requestRefresh(w, config);
}

async function tick(w: Watcher) {
  const { m, root } = w;
  const k = repoKey(m, root);
  if (watchers.get(k) !== w) return;
  const controller = new AbortController();
  const { signal } = controller;
  w.clock = { kind: 'polling', controller };
  try {
    if (!isPageVisible()) return;
    const tr = track(k);
    if (tr.writes) return;
    if (w.push === 'poll') {
      const token = useGit.getState().repos[k]?.token;
      const gen = tr.gen;
      const sample = await gitApi.watch(m, root, signal).catch(() => undefined);
      if (signal.aborted || gen !== tr.gen) return;
      if (sample && w.push === 'poll' && token === useGit.getState().repos[k]?.token) observed(w, sample);
    }
    if (signal.aborted || !isPageVisible()) return;
    if (!w.status) {
      if (w.due !== 'none') {
        w.due = 'none';
        await load(m, root, 'branch', true);
      }
      return;
    }
    if (Date.now() < tr.nextAt) return;
    const s = useGit.getState().repos[k];
    const interval = w.push === 'degraded' ? DEGRADED_REFRESH_MS : active(tr) ? ACTIVE_REFRESH_MS : REFRESH_MS;
    if (w.due !== 'none' || (w.push !== 'watching' && (!s || Date.now() - s.readAt >= interval))) {
      const want = { fresh: w.due !== 'none', info: w.due === 'details' };
      w.due = 'none';
      await refresh(m, root, want);
    }
  } finally {
    if (!signal.aborted) {
      w.clock = { kind: 'idle' };
      plan(w);
    }
  }
}

const externalActivityListeners = new Set<(m: string, path?: string) => void>();

/** Subscribes to external Git/file mutation signals received by state.ts. */
export function onGitExternalActivity(fn: (m: string, path?: string) => void): () => void {
  externalActivityListeners.add(fn);
  return () => {
    externalActivityListeners.delete(fn);
  };
}

function emitExternalActivity(m: string, path?: string) {
  for (const fn of [...externalActivityListeners]) fn(m, path);
}

const gitToSync = new Set<string>();
let gitSyncTimer: ReturnType<typeof setTimeout> | undefined;
const toldGit = new Map<string, string>();
let unwatchGitStore: (() => void) | undefined;

function syncGitPush(m: string) {
  unwatchGitStore ??= useStore.subscribe((st, prev) => {
    if (st.connected !== prev.connected) {
      toldGit.clear();
      for (const w of watchers.values()) {
        w.push = 'poll';
        if (st.connected) {
          syncGitPush(w.m);
          requestRefresh(w);
        } else plan(w);
      }
    }
    if (st.machines !== prev.machines) {
      for (const w of watchers.values()) {
        if (st.machines[w.m]?.status === 'ready' && prev.machines[w.m]?.status !== 'ready') requestRefresh(w);
      }
    }
  });
  gitToSync.add(m);
  gitSyncTimer ??= setTimeout(() => {
    gitSyncTimer = undefined;
    for (const id of gitToSync) {
      // Prefer full status subscribers when the machine's watch budget is exhausted.
      const full: string[] = [],
        branch: string[] = [];
      for (const w of watchers.values()) if (w.m === id) (w.status ? full : branch).push(w.root);
      const list = full.concat(branch).slice(0, MAX_PUSHED_REPOS);
      const text = JSON.stringify(list);
      if (toldGit.get(id) === text) continue;
      if (list.length) toldGit.set(id, text);
      else toldGit.delete(id);
      conn.send?.({ t: 'git.watch', m: id, repos: list });
    }
    gitToSync.clear();
    if (!watchers.size) {
      unwatchGitStore?.();
      unwatchGitStore = undefined;
    }
  }, 0);
}

export function gitWatchMessage(m: string, data: unknown) {
  if (typeof data !== 'object' || data === null) return;
  const d = data as Record<string, unknown>;
  if (d.t === 'files_mutated' && Array.isArray(d.paths)) {
    for (const p of d.paths) {
      if (typeof p === 'string' && p) {
        handlePathActivity(m, p);
        emitExternalActivity(m, p);
      }
    }
    return;
  }
  if (typeof d.repo !== 'string' || !d.repo) return;
  const k = repoKey(m, d.repo);
  const w = watchers.get(k);
  if (d.t === 'mutated') {
    if (w && !track(k).writes) requestRefresh(w);
    emitExternalActivity(m, d.repo);
    return;
  }
  if (!w) return;
  if (d.t === 'watch') {
    const push = d.state === 'watching' ? (d.degraded ? 'degraded' : 'watching') : 'poll';
    if (push !== w.push) {
      w.push = push;
      plan(w);
    }
  } else if (d.t === 'change' && typeof d.token === 'string') {
    if (w.push !== 'poll' && typeof d.degraded === 'boolean') {
      w.push = d.degraded ? 'degraded' : 'watching';
      plan(w);
    }
    observed(
      w,
      {
        token: d.token,
        refs: typeof d.refs === 'string' ? d.refs : undefined,
        config: typeof d.config === 'string' ? d.config : undefined,
      },
      typeof d.worktreeRev === 'number' ? d.worktreeRev : undefined,
    );
  }
}

/** Each repository has one push subscription and one clock. Opening a panel
 * promotes a branch hint to a status watch until the last full viewer leaves. */
function follow(m: string, root: string, kind: Interest) {
  if (!reads.enabled()) return () => {};
  const k = repoKey(m, root);
  const w: Watcher = watchers.get(k) ?? { m, root, status: 0, branch: 0, push: 'poll', due: 'none', clock: { kind: 'idle' } };
  watchers.set(k, w);
  function update(delta: 1 | -1) {
    const prev = interest(w);
    w[kind] += delta;
    const next = interest(w);
    if (prev === next) return;
    stopClock(w);
    if (next === 'none') watchers.delete(k);
    syncGitPush(m);
    if (next === 'none') {
      reads.reset((r) => r.m === m && r.root === root);
      rememberIdle(k);
      return;
    }
    idle.delete(k);
    const cur = useGit.getState().repos[k];
    if (next === 'status') track(k).activeAt = Date.now();
    if (next === 'status' || (!cur?.info && !cur?.status)) {
      if (isPageVisible()) {
        const details = w.due === 'details';
        w.due = 'none';
        void load(m, root, next === 'branch' ? 'branch' : details ? 'details' : 'status', false);
      } else w.due = 'details';
    }
    plan(w);
  }
  update(1);
  let released = false;
  return () => {
    if (released || watchers.get(k) !== w) return;
    released = true;
    update(-1);
  };
}

export const watchRepo = (m: string, root: string) => follow(m, root, 'status');
export const watching = (m: string, root: string) => !!watchers.get(repoKey(m, root))?.status;

function stopFollowing() {
  clearTimeout(gitSyncTimer);
  gitSyncTimer = undefined;
  unwatchGitStore?.();
  unwatchGitStore = undefined;
  gitToSync.clear();
  for (const w of watchers.values()) stopClock(w);
  watchers.clear();
  for (const m of toldGit.keys()) conn.send?.({ t: 'git.watch', m, repos: [] });
  toldGit.clear();
  idle.clear();
  for (const [k, tr] of tracks) if (!tr.writes) tracks.delete(k);
  useGit.setState({ repos: {} });
}

function terminalActivity(m: string, dir?: string) {
  emitExternalActivity(m, dir);
  for (const w of watchers.values()) if (w.m === m && (!dir || within(dir, w.root))) requestRefresh(w);
}

export function followGitActivity(ctx: PluginContext) {
  reads.bind(ctx.signal, stopFollowing);
  ctx.onDeactivate(() => discovery.invalidate('dispose'));
  {
    const onVis = () => {
      for (const w of watchers.values()) {
        if (!isPageVisible()) stopClock(w);
        else if (w.status) requestRefresh(w);
        else plan(w);
      }
    };
    const onFocus = () => {
      if (!isPageVisible()) return;
      for (const w of watchers.values()) if (w.push === 'poll' || (w.status && w.push === 'degraded')) requestRefresh(w);
    };
    const input = () => {
      for (const w of watchers.values())
        if (w.status && w.push === 'poll') {
          inputAt = Date.now();
          return;
        }
    };
    ctx.onDeactivate(onVisibilityChange(onVis));
    ctx.onDeactivate(
      followWindows((owner) => {
        owner.addEventListener('focus', onFocus);
        owner.addEventListener('keydown', input, { capture: true, passive: true });
        owner.addEventListener('pointerdown', input, { capture: true, passive: true });
        return () => {
          owner.removeEventListener('focus', onFocus);
          owner.removeEventListener('keydown', input, true);
          owner.removeEventListener('pointerdown', input, true);
        };
      }),
    );
  }

  /** What of a terminal's record says a command or an agent's turn began or
   * ended: its foreground program, its state, the agent's status and turn,
   * the program's own status. */
  function moment(r: TerminalRecord): string {
    const fg = r.foreground as { pid?: unknown; name?: unknown } | null | undefined;
    const st = r.status as { state?: unknown } | null | undefined;
    return JSON.stringify([fg?.pid, fg?.name, r.state, r.agent_status, r.turn, st?.state]);
  }

  // A terminal's command ending (its foreground program changed), or an
  // agent's turn, in a directory of a repository followed: it is looked at.
  let moments = new Map<string, string>();
  ctx.onDeactivate(
    useTerms.subscribe((s, prev) => {
      if (s.machines === prev.machines) return;
      const next = new Map<string, string>();
      for (const [m, mt] of Object.entries(s.machines)) {
        for (const r of Object.values(mt.terminals ?? {})) {
          const key = `${m}\u0000${r.address}`;
          const now = moment(r);
          next.set(key, now);
          const was = moments.get(key);
          if (was === undefined || was === now) continue;
          const dir = directoryOf(r);
          if (!dir) continue;
          terminalActivity(m, dir);
        }
      }
      moments = next;
    }),
  );

  ctx.onDeactivate(
    onAgentActivity((m, ev) => {
      if (ev.agent_status !== 'done' && ev.agent_status !== 'blocked') return;
      const r = ev.terminal ? useTerms.getState().machines[m]?.terminals?.[ev.terminal] : undefined;
      const dir = r ? directoryOf(r) : undefined;
      terminalActivity(m, dir);
    }),
  );
}

const gitStore = useGit;
type RepoSlice = { key: string | undefined; value: RepoState | undefined };
const sameRepoSlice = (a: RepoSlice, b: RepoSlice) => a.key === b.key && a.value === b.value;

/** The state of a repository, followed while mounted and enabled. */
export function useRepo(m: string | undefined, root: string | undefined, enabled = true): RepoState | undefined {
  const key = m && root ? repoKey(m, root) : undefined;
  useEffect(() => {
    if (!key || !enabled) return;
    return watchRepo(m!, root!);
  }, [m, root, key, enabled]);
  const slice = useWhenShown(gitStore, (s) => ({ key, value: key ? s.repos[key] : undefined }), enabled && Boolean(key), sameRepoSlice);
  return key && slice.key === key ? slice.value : undefined;
}

/**
 * Runs a change and reads the repository again; a failure is a toast
 * (auth_required suggests a terminal). Resolves with whether it worked.
 * Fast index/working-tree actions (stage, unstage, discard) apply
 * optimistically right away, serialize per repository so rapid clicks never
 * race on git's index lock, and reconcile once the batch settles.
 */
export async function runGit(m: string, root: string, action: string, params: Record<string, unknown> = {}): Promise<boolean> {
  const valid = reads.capture();
  if (!valid()) return false;
  const k = repoKey(m, root);
  idle.delete(k);
  const tr = track(k);
  const inline = INLINE_ACTIONS.has(action);
  tr.gen++;
  const writes = (tr.writes ??= { count: 0, tail: Promise.resolve(), scope: 'index' });
  writes.count++;
  if (!inline) writes.scope = 'full';
  const prev = writes.tail;
  let release!: () => void;
  writes.tail = new Promise<void>((r) => (release = r));
  if (inline) {
    tr.seen = undefined;
    let applied = false;
    patch(m, root, (s) => {
      if (!s.status) return {};
      const next = applyOptimisticStatus(s.status, action, params);
      if (next === s.status) return {};
      applied = true;
      return { status: next };
    });
    if (applied) refreshDecorations();
  }
  await prev;
  try {
    if (!valid()) return false;
    if (!inline) patch(m, root, () => ({ busy: action }));
    if (isRemoteGitAction(action, params)) {
      await runRemoteWithAuth(m, root, action, params);
    } else {
      await gitApi.run(m, root, action, params);
    }
    return true;
  } catch (e) {
    if (!valid()) return false;
    const code = e instanceof GitError ? e.code : '';
    if (code === 'cancelled') return false;
    const toastAction =
      code === 'auth_required'
        ? {
            label: t('git.auth.openTerminal'),
            run: () => {
              void terms
                .run(m, { cwd: root }, (l, a) => L.openTerminal(l, a))
                .then((address) => {
                  if (address) actions.focusPane(m, address);
                })
                .catch(() => {});
            },
          }
        : undefined;
    useStore
      .getState()
      .toast(
        errorText(e),
        toastAction,
        code === 'auth_required' || code === 'conflicts' || code === 'git_failed' || code === 'diverged' ? 12000 : undefined,
        'error',
      );
    return false;
  } finally {
    const last = --writes.count === 0;
    if (last) delete tr.writes;
    release();
    if (valid()) {
      if (!inline) patch(m, root, () => ({ busy: undefined }));
      if (last || !inline) await changed(m, root, { indexOnly: writes.scope === 'index' });
    } else if (last) {
      if (!reads.enabled()) tracks.delete(k);
      else nudge(m, root);
    }
    if (last) rememberIdle(k);
  }
}

export const discovery = createDiscovery(seedRepoInfo, RETRY_MS);
export const { useReposOf, subscribe: watchReposOf, get: getReposOf } = discovery;

const forgetListeners = new Set<() => void>();

/** Registers a callback run when forgetRepos clears cached repositories. */
export function onForgetRepos(fn: () => void): () => void {
  forgetListeners.add(fn);
  return () => forgetListeners.delete(fn);
}

/** Forgets the repositories found for directories (to look again). */
export function forgetRepos() {
  for (const fn of forgetListeners) fn();
  discovery.invalidate('all');
}

/** Synchronous snapshot of displayed branch name (or 7-char HEAD sha). */
export function getRepoBranch(m: string, root: string): string | undefined {
  const r = useGit.getState().repos[repoKey(m, root)];
  const b = r?.status?.branch ?? r?.info?.branch;
  if (b) return b;
  const head = r?.status?.head ?? r?.info?.head;
  return head ? head.slice(0, 7) : undefined;
}

/** Invalidates cached non-repository directory entries affected by file activity
 * (e.g. an external `git init` inside an open folder) and nudges matching watchers. */
export function handlePathActivity(m: string, path: string) {
  for (const w of watchers.values()) {
    if (w.m === m && (within(path, w.root) || within(w.root, path))) nudge(m, w.root);
  }
  discovery.invalidate('outside', m, path);
}

/** Non-hook subscription watching a repository's branch name only. */
export function watchRepoBranch(m: string, root: string, onChange: () => void): () => void {
  let prev = getRepoBranch(m, root);
  const offStore = useGit.subscribe(() => {
    const next = getRepoBranch(m, root);
    if (next !== prev) {
      prev = next;
      onChange();
    }
  });
  const offWatch = follow(m, root, 'branch');
  return () => {
    offWatch();
    offStore();
  };
}
