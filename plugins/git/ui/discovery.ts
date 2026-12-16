// @state git-discovery | One machine directory in this Git activation | refresh or last reader leaves | retry while observed | drop stale replies and release timers | Git repository membership
// @state-input plugin-activation | Releasing Git cancels directory queries
import { useCallback, useSyncExternalStore } from 'react';
import { startVisiblePolling } from '@workspace/ui/scheduler';
import { within } from '@host/paths';
import { errorText, gitApi, limitGitRead, noRepo, type RepoInfo } from './api';

export const NOT_REPO_MS = 60_000;
export const MAX_IDLE_REPOS = 256;
export const repoKey = (m: string, root: string) => `${m}\u0000${root}`;

type Snapshot = { roots?: string[]; error?: string };
const unknown: Snapshot = {};
type State =
  | { kind: 'reading'; request: AbortController }
  | { kind: 'failed'; error: unknown; retry: () => void; snapshot: Snapshot }
  | { kind: 'outside'; until: number; snapshot: Snapshot }
  | { kind: 'found'; info: RepoInfo; snapshot: Snapshot };
type Entry = {
  m: string;
  dir: string;
  listeners: Set<() => void>;
  state: State;
};

function rootsOf(info: RepoInfo) {
  const worktrees = (info.worktrees ?? []).filter((w) => !w.bare).map((w) => w.path);
  return [...new Set([info.root, ...(info.parents ?? []), ...(info.nested ?? []), ...worktrees].filter(Boolean))];
}

function retire(state: State) {
  if (state.kind === 'reading') state.request.abort();
  if (state.kind === 'failed') state.retry();
}

function notify(entry: Entry) {
  for (const update of [...entry.listeners]) if (entry.listeners.has(update)) update();
}

// Chat, the Git panel and file services may all ask about the same folder.
// Retain completed lookups without keeping observers or background jobs alive.
export function createDiscovery(seed: (m: string, info: RepoInfo) => void, retryMs: number) {
  const entries = new Map<string, Entry>();
  const idle = new Set<string>();

  function fetch(entry: Entry) {
    const { m, dir, state } = entry;
    if (state.kind !== 'reading') return;
    const { signal } = state.request;
    void limitGitRead(m, () => gitApi.repo(m, dir, signal), signal).then(
      (info) => {
        if (signal.aborted) return;
        entry.state = { kind: 'found', info, snapshot: { roots: rootsOf(info) } };
        seed(m, info);
        notify(entry);
      },
      (error) => {
        if (signal.aborted) return;
        if (noRepo(error)) {
          entry.state = { kind: 'outside', until: Date.now() + NOT_REPO_MS, snapshot: { roots: [] } };
        } else {
          const retry = startVisiblePolling(retryMs, () => restart(entry), { runOnShow: false });
          entry.state = { kind: 'failed', error, retry, snapshot: { roots: [], error: errorText(error) } };
        }
        notify(entry);
      },
    );
  }

  function restart(entry: Entry) {
    const previous = entry.state;
    entry.state = { kind: 'reading', request: new AbortController() };
    retire(previous);
    fetch(entry);
    notify(entry);
  }

  function subscribe(m: string, dir: string, update: () => void) {
    const key = repoKey(m, dir);
    let entry = entries.get(key);
    idle.delete(key);
    if (!entry) {
      entry = { m, dir, listeners: new Set(), state: { kind: 'reading', request: new AbortController() } };
      entries.set(key, entry);
      fetch(entry);
    } else if (entry.state.kind === 'outside' && entry.state.until <= Date.now()) restart(entry);
    const listen = () => update();
    entry.listeners.add(listen);
    return () => {
      if (!entry.listeners.delete(listen) || entry.listeners.size || entries.get(key) !== entry) return;
      if (entry.state.kind === 'reading' || entry.state.kind === 'failed') {
        entries.delete(key);
        retire(entry.state);
      } else {
        idle.add(key);
        if (idle.size > MAX_IDLE_REPOS) {
          const oldest = idle.values().next().value!;
          idle.delete(oldest);
          entries.delete(oldest);
        }
      }
    };
  }

  function get(m: string, dir: string): Snapshot {
    const state = entries.get(repoKey(m, dir))?.state;
    return state && state.kind !== 'reading' ? state.snapshot : unknown;
  }

  function useReposOf(m: string | undefined, dir: string | undefined) {
    return useSyncExternalStore(
      useCallback((update: () => void) => (m && dir ? subscribe(m, dir, update) : () => {}), [m, dir]),
      () => (m && dir ? get(m, dir) : unknown),
      () => unknown,
    );
  }

  function read(m: string, dir: string, signal?: AbortSignal) {
    return new Promise<RepoInfo | undefined>((resolve, reject) => {
      signal?.throwIfAborted();
      const cancel = () => {
        stop();
        reject(signal?.reason);
      };
      const check = () => {
        const state = entries.get(repoKey(m, dir))?.state;
        if (state?.kind === 'reading') return;
        signal?.removeEventListener('abort', cancel);
        stop();
        if (!state) reject(new DOMException('Aborted', 'AbortError'));
        else if (state.kind === 'failed') reject(state.error);
        else resolve(state.kind === 'found' ? state.info : undefined);
      };
      const stop = subscribe(m, dir, check);
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
      else check();
    });
  }

  function invalidate(mode: 'all' | 'outside' | 'dispose', m?: string, path?: string) {
    for (const [key, entry] of [...entries]) {
      if (entries.get(key) !== entry) continue;
      if (mode === 'outside' && entry.state.kind !== 'outside') continue;
      if (m && (entry.m !== m || (path && !within(path, entry.dir) && !within(entry.dir, path)))) continue;
      if (mode !== 'dispose' && entry.listeners.size) restart(entry);
      else {
        entries.delete(key);
        idle.delete(key);
        retire(entry.state);
        notify(entry);
        entry.listeners.clear();
      }
    }
  }
  function membership(m: string, dir: string) {
    const state = entries.get(repoKey(m, dir))?.state;
    return state?.kind === 'outside' || state?.kind === 'found' ? state : undefined;
  }

  function recheck(m: string, dir: string) {
    const entry = entries.get(repoKey(m, dir));
    if (entry?.state.kind === 'outside' && entry.listeners.size) restart(entry);
  }
  return { subscribe, read, get, useReposOf, invalidate, membership, recheck };
}
