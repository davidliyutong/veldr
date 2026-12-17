// @state followed-files | Machine and path in this window | Watch update, disconnect or last subscriber | Recheck unwatched paths and confirm changes in batches | Release only the retiring path's claim on the batch | Files on the machine
// @state-input plugin-activation | A provider cannot leave active subscriptions behind
// @state-input visible-scheduling | Only visible pages poll paths outside push coverage
// Push and poll observations converge here. A failed stat cannot establish
// deletion, and a rebuild may briefly remove a file before replacing it.
import { MAX_PUSHED, MAX_STAT } from '../shared/contract.ts';
import { fileRead, readCounts } from './reads';
import { useEffect } from 'react';
import { create } from 'zustand';
import { t } from '@host/i18n';
import { sameFileVersion } from '@host/files';
import { conn } from '@host/connection';
import { startVisiblePolling } from '@workspace/ui/scheduler';
import { useStore } from '@host/windowState';
import type { FileWatchApi, FileWatchOptions, FollowedFileState, PluginContext } from '@host/services';
import { filesApi, type Entry } from './api';

/** How often the paths not watched by the hub are checked. */
export const GONE_CHECK_MS = 5000;
/** How often the paths the hub watches are checked anyway. */
export const SAFETY_CHECK_MS = 60_000;
/** How long a change must hold before followFile's listeners hear of it. */
export const SETTLE_MS = 500;
/** How long a watched path must stay gone before it is marked gone. */
export const GONE_GRACE_MS = 1000;
export type FollowOptions = FileWatchOptions;
export type FileState = FollowedFileState;

const key = (m: string, path: string) => `${m}\n${path}`;
// A machine's id has no newline; a path may.
const split = (k: string): [string, string] => {
  const at = k.indexOf('\n');
  return [k.slice(0, at), k.slice(at + 1)];
};
const fileState = (e?: Entry): FileState | undefined =>
  !e || e.error || typeof e.exists !== 'boolean'
    ? undefined
    : { exists: e.exists, size: e.size, mtime: e.mtime, ...(e.stamp ? { stamp: e.stamp } : {}) };
const same = (a: FileState, b: FileState) =>
  a.exists === b.exists && (!a.exists || (sameFileVersion(a, b) && (a.rev === undefined || (b.rev !== undefined && a.rev === b.rev))));

/** The paths gone, by machine and path (key). */
export const useGoneFiles = create<{ gone: Record<string, true> }>(() => ({ gone: {} }));

/** Clears all gone-file markers when the files plugin deactivates. */
export function resetGoneFiles(): void {
  if (Object.keys(useGoneFiles.getState().gone).length) useGoneFiles.setState({ gone: {} });
}

interface ListenerEntry {
  fn: (s: FileState) => void;
  notifyGone: boolean;
  dir: boolean;
  immediateOnPoll: boolean;
}

type Check = { want: FileState; delay: number } & (
  { kind: 'waiting'; timer: ReturnType<typeof setTimeout> } | { kind: 'checking'; request: AbortController }
);
interface Followed {
  count: number;
  listeners: Set<ListenerEntry>;
  pushed: boolean;
  settled?: FileState;
  poll?: AbortController;
  pending?: Check;
}

const followed = new Map<string, Followed>();
const activityListeners = new Set<(m: string, path: string, exists: boolean) => void>();

/** Broadcasts a settled file or directory activity event to cross-plugin subscribers (Git, Search). */
export function notifyFileActivity(m: string, path: string, exists: boolean) {
  for (const fn of [...activityListeners]) if (activityListeners.has(fn)) fn(m, path, exists);
}

/** Subscribes to settled file or directory changes observed on any machine. */
export function onFileActivity(fn: (m: string, path: string, exists: boolean) => void): () => void {
  const notify: typeof fn = (...args) => fn(...args);
  activityListeners.add(notify);
  return () => {
    activityListeners.delete(notify);
  };
}
let polling: { ms: number; stop: () => void } | undefined;
let unwatchStore: (() => void) | undefined;
let lastSafety = 0;

function interval() {
  let safety = 0;
  for (const f of followed.values()) {
    if (!f.count) continue;
    if (!f.pushed) return GONE_CHECK_MS;
    safety = SAFETY_CHECK_MS;
  }
  return safety;
}

function syncPolling() {
  const ms = interval();
  if (ms === (polling?.ms ?? 0)) return;
  polling?.stop();
  polling = undefined;
  if (!ms) return;
  if (!lastSafety) lastSafety = Date.now();
  polling = {
    ms,
    stop: startVisiblePolling(ms, () => recheckGone(true), { maxBackoffMs: SAFETY_CHECK_MS, runOnShow: ms === GONE_CHECK_MS }),
  };
}

function cancelPoll(f: Followed) {
  const poll = f.poll;
  f.poll = undefined;
  poll?.abort();
}

function cancelConfirmation(f: Followed) {
  const pending = f.pending;
  f.pending = undefined;
  if (pending?.kind === 'waiting') clearTimeout(pending.timer);
  else pending?.request.abort();
}

function disconnect(f: Followed) {
  cancelPoll(f);
  cancelConfirmation(f);
}

// The transport stays alive until the final path in the batch retires.
async function statBatch(m: string, paths: Map<string, AbortController>, kind: 'poll' | 'confirmation') {
  const active = [...paths].filter(([, owner]) => !owner.signal.aborted);
  if (!active.length) return [];
  const controller = new AbortController();
  let remaining = active.length;
  const release = () => {
    if (--remaining === 0) controller.abort();
  };
  for (const [, owner] of active) owner.signal.addEventListener('abort', release, { once: true });
  try {
    return await fileRead(kind, controller.signal, () =>
      filesApi.stat(
        m,
        active.map(([path]) => path),
        controller.signal,
      ),
    );
  } catch (error) {
    if (controller.signal.aborted) return [];
    throw error;
  } finally {
    for (const [, owner] of active) owner.signal.removeEventListener('abort', release);
  }
}

function mark(k: string, exists: boolean) {
  const { gone } = useGoneFiles.getState();
  if (!exists === !!gone[k]) return;
  const next = { ...gone };
  if (exists) delete next[k];
  else next[k] = true;
  useGoneFiles.setState({ gone: next });
}

/** A load or save supersedes an earlier stat. Keep a pending change for
 * other readers, but obtain a fresh confirmation if its read already began. */
export function noteFile(m: string, path: string, exists: boolean) {
  const k = key(m, path);
  const f = followed.get(k);
  if (f) {
    cancelPoll(f);
    const pending = f.pending;
    if (!exists && pending?.want.exists === false) return;
    if (pending && pending.want.exists !== exists) cancelConfirmation(f);
    else if (pending?.kind === 'checking') wait(m, path, f, pending.want, SETTLE_MS);
    if (exists && f.settled?.exists === false) f.settled = undefined;
  }
  // Only mark actively followed paths gone so unfollowed reads cannot leave
  // orphan markers without a release path.
  if (exists || (f && f.count > 0)) mark(k, exists);
}

/** A state of path seen by a poll or told by the hub: the gone mark, and
 * the change for the path's listeners once it settled. */
function seen(m: string, path: string, s: FileState, pushed: boolean) {
  const k = key(m, path);
  const f = followed.get(k);
  if (!f || f.count <= 0) return;
  cancelPoll(f);
  // One confirmation owns both the title mark and the notification. A
  // concurrent poll cannot shorten the grace period announced by a watch.
  if (!s.exists && !useGoneFiles.getState().gone[k]) {
    if (f.pending?.want.exists === false) return;
    if (pushed) return wait(m, path, f, s, GONE_GRACE_MS);
  }
  if (s.exists && f.pending?.want.exists === false) cancelConfirmation(f);
  mark(k, s.exists);
  if (!f.listeners.size) return;
  // A poll has no directory revision. It can agree with both the last
  // delivered state and a newer change that still needs confirmation.
  if (f.pending && same(s, f.pending.want)) return;
  if (f.settled && same(s, f.settled)) {
    cancelConfirmation(f);
    return;
  }
  const immediate = pushed
    ? !f.settled && s.exists && s.rev === 0 && [...f.listeners].every((l) => l.dir)
    : [...f.listeners].every((l) => l.immediateOnPoll);
  if (immediate) return settle(m, path, f, s);
  // Only an unstable confirmation increases the delay during a burst.
  wait(m, path, f, s, f.pending?.delay ?? SETTLE_MS);
}

function wait(m: string, path: string, f: Followed, want: FileState, delay: number) {
  cancelConfirmation(f);
  const timer = setTimeout(() => {
    const check = { kind: 'checking' as const, want, delay, request: new AbortController() };
    f.pending = check;
    void confirm(m, path, f, check);
  }, delay);
  f.pending = { kind: 'waiting', want, delay, timer };
}

function settle(m: string, path: string, f: Followed, s: FileState) {
  const previous = f.settled;
  cancelConfirmation(f);
  if (previous && same(s, previous)) return;
  f.settled = s;
  for (const entry of [...f.listeners]) {
    if (f.settled !== s) return;
    if (f.listeners.has(entry) && (s.exists || !previous || entry.notifyGone)) entry.fn(s);
  }
  if (previous && f.settled === s) notifyFileActivity(m, path, s.exists);
}

async function confirm(m: string, path: string, f: Followed, pending: Extract<Check, { kind: 'checking' }>) {
  const { request, want, delay } = pending;
  const s = fileState(await statSoon(m, path, request));
  if (f.pending !== pending || followed.get(key(m, path)) !== f) return;
  const nextDelay = Math.min(delay * 2, GONE_CHECK_MS);
  if (!s) {
    if (delay >= GONE_CHECK_MS) cancelConfirmation(f);
    else wait(m, path, f, want, nextDelay);
    return;
  }
  if (s.exists || !want.exists) mark(key(m, path), s.exists);
  if (f.pending !== pending) return;
  if (same(s, want)) return settle(m, path, f, want);
  if (!f.listeners.size) return cancelConfirmation(f);
  // A stat does not include the directory revision from a push.
  const next = s.exists && want.rev !== undefined ? { ...s, rev: want.rev } : s;
  if (f.settled && same(next, f.settled)) return cancelConfirmation(f);
  wait(m, path, f, next, s.exists ? nextDelay : Math.max(nextDelay, GONE_GRACE_MS));
}

/** Stats asked for within one task, one request per machine. */
type Confirmation = { owner: AbortController; resolve: (entry?: Entry) => void };
const asking = new Map<string, Map<string, Confirmation>>();
let askQueued = false;
function statSoon(m: string, path: string, owner: AbortController): Promise<Entry | undefined> {
  return new Promise((resolve) => {
    let paths = asking.get(m);
    if (!paths) asking.set(m, (paths = new Map()));
    paths.get(path)?.resolve();
    paths.set(path, { owner, resolve });
    if (askQueued) return;
    askQueued = true;
    queueMicrotask(() => {
      askQueued = false;
      const batch = [...asking];
      asking.clear();
      for (const [machine, waiting] of batch) {
        const list = [...waiting];
        for (let i = 0; i < list.length; i += MAX_STAT) {
          const part = list.slice(i, i + MAX_STAT);
          const claims = new Map(part.map(([path, task]) => [path, task.owner]));
          void statBatch(machine, claims, 'confirmation').then(
            (entries) => {
              const byPath = new Map(entries.map((e) => [e.path, e]));
              for (const [path, task] of part) task.resolve(byPath.get(path));
            },
            () => {
              for (const [, task] of part) task.resolve();
            },
          );
        }
      }
    });
  });
}

/** Checks paths followed now: every one (the explorer changed files), or
 * with due the ones the hub does not watch, and all of them every
 * SAFETY_CHECK_MS. Skips machines known to be offline/disabled so they do
 * not back off checks for ready ones. */
export async function recheckGone(due = false): Promise<void> {
  const now = Date.now();
  const all = !due || now - lastSafety >= SAFETY_CHECK_MS;
  if (due && all) lastSafety = now;
  const machines = useStore.getState().machines;
  const byMachine = new Map<string, Array<[string, AbortController]>>();
  for (const [k, f] of followed) {
    if (f.count <= 0 || (!all && f.pushed)) continue;
    const [m, path] = split(k);
    const ms = machines[m]?.status;
    if (ms && ms !== 'ready') continue;
    cancelPoll(f);
    const owner = (f.poll = new AbortController());
    let paths = byMachine.get(m);
    if (!paths) byMachine.set(m, (paths = []));
    paths.push([path, owner]);
  }
  const asked = [...byMachine].flatMap(([m, paths]) => {
    const out: Array<Promise<void>> = [];
    for (let i = 0; i < paths.length; i += MAX_STAT) {
      const part = new Map(paths.slice(i, i + MAX_STAT));
      out.push(
        statBatch(m, part, 'poll')
          .then((entries) => {
            for (const e of entries) {
              const owner = part.get(e.path);
              const state = fileState(e);
              if (state && owner && followed.get(key(m, e.path))?.poll === owner) seen(m, e.path, state, false);
            }
          })
          .finally(() => {
            for (const [path, owner] of part) {
              const f = followed.get(key(m, path));
              if (f?.poll === owner) f.poll = undefined;
            }
          }),
      );
    }
    return out;
  });
  const failed = (await Promise.allSettled(asked)).find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
}

/** What the hub tells of a path it watches for the page (the files
 * plugin's messages, plugin/files watch.ts WatchMessage). */
export function watchMessage(m: string, data: unknown) {
  if (typeof data !== 'object' || data === null) return;
  const d = data as Record<string, unknown>;
  if (typeof d.path !== 'string') return;
  const f = followed.get(key(m, d.path));
  if (!f || f.count <= 0) return;
  const status = useStore.getState().machines[m]?.status;
  if (conn.connected === false || (status && status !== 'ready') || told.get(m)?.includes(d.path) === false) return;
  if (d.t === 'watch') {
    if (d.state === 'offline') disconnect(f);
    const next = d.state === 'watching';
    if (f.pushed !== next) {
      f.pushed = next;
      syncPolling();
    }
  } else if (d.t === 'change' && typeof d.exists === 'boolean' && typeof d.size === 'number' && typeof d.mtime === 'number')
    seen(
      m,
      d.path,
      {
        exists: d.exists,
        size: d.size,
        mtime: d.mtime,
        ...(typeof d.stamp === 'string' ? { stamp: d.stamp } : {}),
        ...(typeof d.rev === 'number' ? { rev: d.rev } : {}),
      },
      true,
    );
}

/** Machines whose set of followed paths the hub is to be told, soon. */
const toSync = new Set<string>();
let syncTimer: ReturnType<typeof setTimeout> | undefined;
/** The paths the hub was told last, by machine. */
const told = new Map<string, string[]>();

function syncPush(m: string) {
  toSync.add(m);
  syncTimer ??= setTimeout(() => {
    syncTimer = undefined;
    const ids = [...toSync];
    toSync.clear();
    // Paths nobody follows any more go now: one followed again within the
    // same task (a pane drawn again) keeps its state and its watch.
    for (const [k, f] of followed) if (f.count <= 0 && ids.includes(split(k)[0])) followed.delete(k);
    for (const id of ids) sendSet(id);
    syncPolling();
    if (!followed.size) {
      lastSafety = 0;
      unwatchStore?.();
      unwatchStore = undefined;
    }
  }, 0);
}

function listenerPriority(f: Followed): number {
  if (f.listeners.size === 0) return 0; // passive title mark (useFileGone)
  for (const l of f.listeners.values()) if (!l.dir) return 2; // open editor/preview pane
  return 1; // expanded directory in explorer / folder browser
}

function sendSet(m: string) {
  if (!useStore.getState().connected) return;
  // Active panes first (priority 2), then watched directories (priority 1), then passive tab titles (priority 0).
  const mine = [...followed]
    .filter(([k, f]) => f.count > 0 && split(k)[0] === m)
    .sort(([, a], [, b]) => listenerPriority(b) - listenerPriority(a) || b.listeners.size - a.listeners.size);
  const paths = mine.slice(0, MAX_PUSHED).map(([k]) => split(k)[1]);
  const prior = told.get(m);
  if (paths.length === (prior?.length ?? 0) && paths.every((p, i) => p === prior?.[i])) return;
  // The hub drops omitted paths silently. Resume polling as soon as an
  // active pane or a directory displaces a previously watched title.
  for (const [, f] of mine.slice(MAX_PUSHED)) f.pushed = false;
  if (paths.length) told.set(m, paths);
  else told.delete(m);
  conn.send?.({ t: 'files.watch', m, paths });
}

/** Follows path of machine m while the returned function is not called;
 * with listener, it hears each settled state of the file (the first one
 * known too). */
export function followFile(m: string, path: string, listener?: (s: FileState) => void, opts?: FollowOptions): () => void {
  const k = key(m, path);
  let f = followed.get(k);
  if (!f) {
    f = { count: 0, listeners: new Set(), pushed: false };
    followed.set(k, f);
  }
  const mine = f;
  mine.count++;
  let subscription: ListenerEntry | undefined;
  if (listener) {
    subscription = {
      fn: listener,
      notifyGone: !!opts?.notifyGone,
      dir: !!opts?.dir,
      immediateOnPoll: !!opts?.immediateOnPoll,
    };
    mine.listeners.add(subscription);
  }
  if (subscription || mine.count === 1) syncPush(m);
  syncPolling();
  unwatchStore ??= useStore.subscribe((st, prev) => {
    const channel = st.connected !== prev.connected;
    if (!channel && st.machines === prev.machines) return;
    const changed = (id: string) => (st.machines[id]?.status === 'ready') !== (prev.machines[id]?.status === 'ready');
    if (!channel && !Object.keys({ ...prev.machines, ...st.machines }).some(changed)) return;
    if (channel) told.clear();
    let recheck = false;
    for (const [k, f] of followed) {
      const [id] = split(k);
      if (!channel && !changed(id)) continue;
      disconnect(f);
      f.pushed = false;
      if (channel && st.connected) syncPush(id);
      if (st.machines[id]?.status === 'ready' && (!channel || st.connected)) recheck = true;
    }
    syncPolling();
    if (recheck) void recheckGone().catch(() => {});
  });
  let done = false;
  const off = () => {
    if (done) return;
    done = true;
    if (subscription) mine.listeners.delete(subscription);
    if (!mine.listeners.size) {
      if (mine.pending?.want.exists) cancelConfirmation(mine);
      mine.settled = undefined;
    }
    mine.count--;
    if (subscription || !mine.count) syncPush(m);
    if (mine.count > 0) return;
    disconnect(mine);
    syncPolling();
    mark(k, true);
  };
  try {
    if (listener && mine.settled && (mine.settled.exists || opts?.notifyGone)) listener(mine.settled);
    return off;
  } catch (error) {
    off();
    throw error;
  }
}

/** Follows path of machine m (for a title's mark) while the returned
 * function is not called. */
export const watchFile = (m: string, path: string): (() => void) => followFile(m, path);

/** Whether the hub watches path of machine m for the page now (the editor
 * then leaves its own checks to it). */
export const isPushed = (m: string, path: string): boolean => followed.get(key(m, path))?.pushed ?? false;

// A service can disappear before the consuming component unmounts.
// Both lifetimes release the same subscription, whichever ends first.
export function createFileWatchApi(ctx: PluginContext): FileWatchApi {
  const live = () => !ctx.signal.aborted && !ctx.disposables.isDisposed;
  if (live()) ctx.onDeactivate(resetGoneFiles);
  else resetGoneFiles();
  const own = (subscribe: () => () => void) => {
    if (!live()) return () => {};
    const subscription = ctx.onDeactivate(subscribe());
    return () => subscription.dispose();
  };
  function useScopedGone(m: string, path: string) {
    useEffect(() => (m && path ? own(() => watchFile(m, path)) : undefined), [m, path, own]);
    const gone = useGoneFiles((s) => !!path && !!s.gone[key(m, path)]);
    return live() && gone;
  }
  return {
    readCounts,
    followFile: (m, path, listener, opts) => own(() => followFile(m, path, listener, opts)),
    useFileGone: useScopedGone,
    useFileGoneLabel: (m, path) => (useScopedGone(m, path) ? t('files.gone') : undefined),
    getFileGoneLabel: (m, path) => (live() && path && useGoneFiles.getState().gone[key(m, path)] ? t('files.gone') : undefined),
    subscribeFileGone: (m, path, onChange) =>
      own(() => {
        if (!m || !path) return () => {};
        const k = key(m, path);
        const offWatch = watchFile(m, path);
        let was = !!useGoneFiles.getState().gone[k];
        const offStore = useGoneFiles.subscribe((s) => {
          const now = !!s.gone[k];
          if (now !== was) {
            was = now;
            onChange();
          }
        });
        return () => {
          offStore();
          offWatch();
        };
      }),
  };
}
