// The files the page follows on their machines: whether each is gone
// (deleted, or moved away) for the mark on the panes' titles (the editor's
// useGone, PaneViewDef.useGone, struck through in their headers and tabs as
// VS Code marks the editors of deleted files), and what changes in them
// for the panes that show them (followFile: a preview of an image or a PDF
// loads it again when a build writes it, an editor when another program
// saves its file).
//
// The hub follows the paths for the page through a watch on each
// machine's node (files.watch on the page channel; the hub's
// features/files/watch.ts), which tells a change within a fraction of a
// second and costs no request while nothing changes. A path the hub does
// not follow (a node of an earlier release, a network file system, a
// limit, a machine not connected) is checked by polling, as before: the
// paths of every machine together, one request per machine, every
// GONE_CHECK_MS while the page is visible (poller.ts, with backoff after
// failures); followed ones too, every SAFETY_CHECK_MS, for what a watch
// does not see (a network volume on macOS, a link's target).
//
// A change reaches followFile's listeners once it settled, as VS Code's
// watchers coalesce events and LaTeX Workshop waits for a PDF to stop
// changing: seen once, the path is checked again SETTLE_MS later (one stat,
// batched with others), and told only when it is the same then; while it
// keeps changing the wait doubles up to GONE_CHECK_MS. A path a watch says
// is gone is marked so only if it stays gone for GONE_GRACE_MS (a compiler
// removes its output before writing it again), as VS Code checks a deleted
// file again before it calls its editor orphaned. A path whose state is not
// known (a stat that failed) keeps its mark and its state.

import { useEffect } from 'react';
import { create } from 'zustand';
import { t } from '../../i18n';
import { conn } from '../../lib/conn';
import { startVisiblePolling } from '../../lib/scheduler';
import { useStore } from '../../state/store';
import type { FileWatchApi } from '../platform';
import { filesApi, type Entry } from './api';
import { startPolling } from './poller';

/** How often the paths not watched by the hub are checked. */
export const GONE_CHECK_MS = 5000;
/** How often the paths the hub watches are checked anyway. */
export const SAFETY_CHECK_MS = 60_000;
/** How long a change must hold before followFile's listeners hear of it. */
export const SETTLE_MS = 500;
/** How long a watched path must stay gone before it is marked gone. */
export const GONE_GRACE_MS = 1000;
/** The paths of one machine checked in one request (the hub's limit). */
const MAX_PATHS = 200;
/** The paths of one machine the page asks the hub to watch (the hub's
 * MAX_PAGE_WATCHES); the rest are polled. */
export const MAX_PUSHED = 256;

/** Options controlling how followFile delivers state changes. */
export interface FollowOptions {
  /** Also invoke listener when a previously-existing path disappears (for directories). */
  notifyGone?: boolean;
  /** Directory watch: lower priority than open panes, higher than passive tab titles,
   * and skips redundant initial 500ms stat confirmation on rev=0 snapshot. */
  dir?: boolean;
  /** Deliver unpushed fallback poll stat changes without an extra SETTLE_MS delay (for text editors). */
  immediateOnPoll?: boolean;
}

/** A file's state on its machine: there or not, its size and modification
 * time (Unix ms), which make its version (the hub's ETag). */
export interface FileState {
  exists: boolean;
  size: number;
  mtime: number;
  /** A directory the hub watches: changes seen inside it. */
  rev?: number;
}

const key = (m: string, path: string) => `${m}\n${path}`;
// A machine's id has no newline; a path may.
const split = (k: string): [string, string] => {
  const at = k.indexOf('\n');
  return [k.slice(0, at), k.slice(at + 1)];
};
const same = (a: FileState, b: FileState) =>
  a.exists === b.exists &&
  (!a.exists || (a.size === b.size && a.mtime === b.mtime && (a.rev === undefined || (b.rev !== undefined && a.rev === b.rev))));

/** The paths gone, by machine and path (key). */
export const useGoneFiles = create<{ gone: Record<string, true> }>(() => ({ gone: {} }));

interface ListenerEntry {
  fn: (s: FileState) => void;
  notifyGone: boolean;
  dir: boolean;
  immediateOnPoll: boolean;
}

interface Followed {
  /** Titles and panes that follow it. */
  count: number;
  listeners: Map<(s: FileState) => void, ListenerEntry>;
  /** The hub watches it for the page. */
  pushed: boolean;
  /** The settled state its listeners heard last. */
  settled?: FileState;
  /** A change seen, being confirmed. */
  pending?: { want: FileState; delay: number; timer?: ReturnType<typeof setTimeout> };
  goneTimer?: ReturnType<typeof setTimeout>;
}

const followed = new Map<string, Followed>();
const pushListeners = new Set<() => void>();
const activityListeners = new Set<(m: string, path: string, exists: boolean) => void>();

/** Broadcasts a settled file or directory activity event to cross-plugin subscribers (Git, Search). */
export function notifyFileActivity(m: string, path: string, exists: boolean) {
  for (const fn of [...activityListeners]) fn(m, path, exists);
}

/** Subscribes to settled file or directory changes observed on any machine. */
export function onFileActivity(fn: (m: string, path: string, exists: boolean) => void): () => void {
  activityListeners.add(fn);
  return () => {
    activityListeners.delete(fn);
  };
}
let stopPolling: (() => void) | undefined;
let pollingMs = 0;
let unwatchStore: (() => void) | undefined;
let lastSafety = 0;

function notifyPushChange() {
  for (const fn of [...pushListeners]) fn();
}

/** Subscribes to changes in whether followed paths are push-watched by the hub. */
export function onPushChange(fn: () => void): () => void {
  pushListeners.add(fn);
  return () => {
    pushListeners.delete(fn);
  };
}

/** Whether any actively followed path is not currently push-watched by the hub. */
export function hasUnpushed(): boolean {
  for (const f of followed.values()) if (f.count > 0 && !f.pushed) return true;
  return false;
}

/** Keeps the fallback poller matched to what is actually unpushed: 5s while
 * any followed path lacks a hub watch, 60s safety check when everything is
 * push-watched, and stopped completely when nothing is followed (or hidden). */
function syncPolling() {
  let active = false;
  let unpushed = false;
  for (const f of followed.values()) {
    if (f.count <= 0) continue;
    active = true;
    if (!f.pushed) {
      unpushed = true;
      break;
    }
  }
  const wantMs = !active ? 0 : unpushed ? GONE_CHECK_MS : SAFETY_CHECK_MS;
  if (wantMs === pollingMs) return;
  stopPolling?.();
  stopPolling = undefined;
  pollingMs = wantMs;
  if (!wantMs) return;
  if (lastSafety === 0) lastSafety = Date.now();
  stopPolling =
    wantMs === GONE_CHECK_MS
      ? startPolling(GONE_CHECK_MS, () => recheckGone(true))
      : startVisiblePolling(SAFETY_CHECK_MS, () => recheckGone(true), {
          maxBackoffMs: SAFETY_CHECK_MS,
          immediate: false,
          runOnShow: false,
        });
}

/** Records whether path is on machine m now. */
export function noteFile(m: string, path: string, exists: boolean) {
  const k = key(m, path);
  const f = followed.get(k);
  if (f?.goneTimer && exists) {
    clearTimeout(f.goneTimer);
    f.goneTimer = undefined;
  }
  const { gone } = useGoneFiles.getState();
  if (!exists === !!gone[k]) return;
  const next = { ...gone };
  if (exists) delete next[k];
  else next[k] = true;
  useGoneFiles.setState({ gone: next });
}

/** A state of path seen by a poll or told by the hub: the gone mark, and
 * the change for the path's listeners once it settled. */
function seen(m: string, path: string, s: FileState, pushed: boolean) {
  const k = key(m, path);
  const f = followed.get(k);
  if (!f || f.count <= 0) return;
  if (s.exists || !pushed) noteFile(m, path, s.exists);
  else if (!f.goneTimer && !useGoneFiles.getState().gone[k]) {
    f.goneTimer = setTimeout(() => {
      f.goneTimer = undefined;
      if (followed.get(k) === f) {
        noteFile(m, path, false);
        deliverGone(m, path, f);
      }
    }, GONE_GRACE_MS);
  }
  if (!f.listeners.size) return;
  // The first state known is confirmed as a change is: it may be a file
  // being written.
  if (f.settled && same(s, f.settled)) {
    if (f.pending) clearTimeout(f.pending.timer);
    f.pending = undefined;
    return;
  }
  // Initial rev=0 snapshot for a directory watch needs no extra 500ms stat round-trip.
  if (pushed && !f.settled && s.exists && s.rev === 0 && [...f.listeners.values()].every((l) => l.dir)) {
    if (f.pending) clearTimeout(f.pending.timer);
    f.pending = undefined;
    settle(m, path, f, s, false);
    return;
  }
  // Unpushed fallback poll for text editors / directories with immediateOnPoll:
  // deliver immediately without an extra SETTLE_MS round-trip when every listener opts in.
  if (!pushed && [...f.listeners.values()].every((l) => l.immediateOnPoll)) {
    if (f.pending) clearTimeout(f.pending.timer);
    f.pending = undefined;
    if (s.exists || !f.settled?.exists) settle(m, path, f, s, f.settled !== undefined);
    else deliverGone(m, path, f);
    return;
  }
  if (f.pending && same(f.pending.want, s)) return;
  // Another state while one waits: the wait starts again (VS Code's
  // watchers coalesce a burst so); a confirmation that finds it changed
  // again doubles it (confirm).
  wait(m, path, f, s, f.pending?.delay ?? SETTLE_MS);
}

function wait(m: string, path: string, f: Followed, want: FileState, delay: number) {
  if (f.pending) clearTimeout(f.pending.timer);
  const pending: NonNullable<Followed['pending']> = { want, delay };
  f.pending = pending;
  pending.timer = setTimeout(() => {
    pending.timer = undefined;
    void confirm(m, path, f, pending);
  }, delay);
}

function settle(m: string, path: string, f: Followed, s: FileState, emitActivity = true) {
  const hadSettled = f.settled !== undefined;
  f.settled = s;
  f.pending = undefined;
  for (const entry of [...f.listeners.values()]) entry.fn(s);
  if (emitActivity && hadSettled) notifyFileActivity(m, path, s.exists);
}

function deliverGone(m: string, path: string, f: Followed) {
  if (f.settled && !f.settled.exists) return;
  const s: FileState = { exists: false, size: 0, mtime: 0 };
  const wasExisting = !!f.settled?.exists;
  f.settled = s;
  f.pending = undefined;
  for (const entry of [...f.listeners.values()]) {
    if (entry.notifyGone || !wasExisting) entry.fn(s);
  }
  if (wasExisting) notifyFileActivity(m, path, false);
}

/** Checks a pending change again: told when it held, else waited for. */
async function confirm(m: string, path: string, f: Followed, pending: NonNullable<Followed['pending']>) {
  let e: Entry | undefined;
  try {
    e = await statSoon(m, path);
  } catch {
    // Not known: tried again after the same wait.
  }
  if (f.pending !== pending || followed.get(key(m, path)) !== f) return;
  if (!e || e.error) {
    pending.timer = setTimeout(() => {
      pending.timer = undefined;
      void confirm(m, path, f, pending);
    }, pending.delay);
    return;
  }
  const s: FileState = { exists: e.exists, size: e.size, mtime: e.mtime };
  if (same(s, pending.want)) {
    noteFile(m, path, s.exists);
    // What the watch counted of a directory stays with its state.
    if (s.exists || !f.settled?.exists) settle(m, path, f, pending.want);
    else deliverGone(m, path, f);
  } else {
    // Still changing: waited for longer, preserving any watched directory rev.
    noteFile(m, path, s.exists);
    const nextWant: FileState = s.exists && pending.want.rev !== undefined ? { ...s, rev: pending.want.rev } : s;
    wait(m, path, f, nextWant, Math.min(pending.delay * 2, GONE_CHECK_MS));
  }
}

/** Stats asked for within one task, one request per machine. */
const asking = new Map<string, Map<string, Array<{ ok: (e: Entry | undefined) => void; fail: (e: unknown) => void }>>>();
let askQueued = false;
function statSoon(m: string, path: string): Promise<Entry | undefined> {
  return new Promise((ok, fail) => {
    let paths = asking.get(m);
    if (!paths) asking.set(m, (paths = new Map()));
    paths.set(path, [...(paths.get(path) ?? []), { ok, fail }]);
    if (askQueued) return;
    askQueued = true;
    queueMicrotask(() => {
      askQueued = false;
      const batch = [...asking];
      asking.clear();
      for (const [machine, waiting] of batch) {
        const list = [...waiting.keys()];
        for (let i = 0; i < list.length; i += MAX_PATHS) {
          const part = list.slice(i, i + MAX_PATHS);
          filesApi.stat(machine, part).then(
            (entries) => {
              for (const p of part) for (const w of waiting.get(p) ?? []) w.ok(entries.find((x) => x.path === p));
            },
            (err) => {
              for (const p of part) for (const w of waiting.get(p) ?? []) w.fail(err);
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
  const byMachine = new Map<string, string[]>();
  for (const [k, f] of followed) {
    if (f.count <= 0 || (!all && f.pushed)) continue;
    const [m, path] = split(k);
    const ms = machines[m]?.status;
    if (ms && ms !== 'ready') continue;
    byMachine.set(m, [...(byMachine.get(m) ?? []), path]);
  }
  const asked = [...byMachine].flatMap(([m, paths]) => {
    const out: Array<Promise<void>> = [];
    for (let i = 0; i < paths.length; i += MAX_PATHS) {
      out.push(
        filesApi.stat(m, paths.slice(i, i + MAX_PATHS)).then((entries) => {
          for (const e of entries) {
            if (!e.error && followed.has(key(m, e.path))) seen(m, e.path, { exists: e.exists, size: e.size, mtime: e.mtime }, false);
          }
        }),
      );
    }
    return out;
  });
  const failed = (await Promise.allSettled(asked)).find((r) => r.status === 'rejected');
  // A machine that did not answer: the next check waits longer (poller.ts).
  if (failed) throw (failed as PromiseRejectedResult).reason;
}

/** What the hub tells of a path it watches for the page (the files
 * plugin's messages, plugin/files watch.ts WatchMessage). */
export function watchMessage(m: string, data: unknown) {
  if (typeof data !== 'object' || data === null) return;
  const d = data as Record<string, unknown>;
  if (typeof d.path !== 'string') return;
  const f = followed.get(key(m, d.path));
  if (!f || f.count <= 0) return;
  if (d.t === 'watch') {
    const next = d.state === 'watching';
    if (f.pushed !== next) {
      f.pushed = next;
      syncPolling();
      notifyPushChange();
    }
  } else if (d.t === 'change' && typeof d.exists === 'boolean' && typeof d.size === 'number' && typeof d.mtime === 'number')
    seen(m, d.path, { exists: d.exists, size: d.size, mtime: d.mtime, ...(typeof d.rev === 'number' ? { rev: d.rev } : {}) }, true);
}

/** Machines whose set of followed paths the hub is to be told, soon. */
const toSync = new Set<string>();
let syncTimer: ReturnType<typeof setTimeout> | undefined;
/** The paths the hub was told last, by machine. */
const told = new Map<string, string>();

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
  // Active panes first (priority 2), then watched directories (priority 1), then passive tab titles (priority 0).
  const mine = [...followed]
    .filter(([k, f]) => f.count > 0 && split(k)[0] === m)
    .sort(([, a], [, b]) => listenerPriority(b) - listenerPriority(a) || b.listeners.size - a.listeners.size);
  const paths = mine.slice(0, MAX_PUSHED).map(([k]) => split(k)[1]);
  const text = JSON.stringify(paths);
  if (told.get(m) === text) return;
  if (paths.length) told.set(m, text);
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
    f = { count: 0, listeners: new Map(), pushed: false };
    followed.set(k, f);
    syncPush(m);
  }
  const mine = f;
  mine.count++;
  if (listener) {
    const prevPrio = listenerPriority(mine);
    mine.listeners.set(listener, {
      fn: listener,
      notifyGone: !!opts?.notifyGone,
      dir: !!opts?.dir,
      immediateOnPoll: !!opts?.immediateOnPoll,
    });
    if (mine.settled && (mine.settled.exists || opts?.notifyGone)) listener(mine.settled);
    // Panes come first in what the hub watches.
    if (listenerPriority(mine) !== prevPrio) syncPush(m);
  }
  syncPolling();
  unwatchStore ??= useStore.subscribe((st, prev) => {
    if (st.connected !== prev.connected) {
      // The hub's watches end with the page's connection: polled meanwhile,
      // asked for again once connected.
      let changed = false;
      for (const x of followed.values()) {
        if (x.pushed) {
          x.pushed = false;
          changed = true;
        }
      }
      told.clear();
      if (changed) {
        syncPolling();
        notifyPushChange();
      }
      if (st.connected) for (const id of new Set([...followed.keys()].map((x) => split(x)[0]))) syncPush(id);
    }
    if (st.machines === prev.machines) return;
    for (const [id, info] of Object.entries(st.machines)) {
      if (info.status !== 'ready' || prev.machines[id]?.status === 'ready') continue;
      for (const wk of followed.keys()) {
        if (wk.startsWith(`${id}\n`)) {
          void recheckGone().catch(() => {});
          return;
        }
      }
    }
  });
  let done = false;
  return () => {
    if (done) return;
    done = true;
    if (listener) mine.listeners.delete(listener);
    if (!mine.listeners.size && mine.pending) {
      clearTimeout(mine.pending.timer);
      mine.pending = undefined;
    }
    if (!mine.listeners.size) mine.settled = undefined;
    mine.count--;
    if (mine.count > 0) return;
    clearTimeout(mine.goneTimer);
    mine.goneTimer = undefined;
    syncPolling();
    syncPush(m);
    const { gone } = useGoneFiles.getState();
    if (gone[k]) {
      const next = { ...gone };
      delete next[k];
      useGoneFiles.setState({ gone: next });
    }
  };
}

/** Follows path of machine m (for a title's mark) while the returned
 * function is not called. */
export const watchFile = (m: string, path: string): (() => void) => followFile(m, path);

/** Whether the hub watches path of machine m for the page now (the editor
 * then leaves its own checks to it). */
export const isPushed = (m: string, path: string): boolean => followed.get(key(m, path))?.pushed ?? false;

/** Whether the file at path of machine m is gone, following it while the
 * calling component is drawn. A React hook. */
export function useFileGone(m: string, path: string): boolean {
  useEffect(() => (m && path ? watchFile(m, path) : undefined), [m, path]);
  return useGoneFiles((s) => !!path && !!s.gone[key(m, path)]);
}

export const fileWatchApi: FileWatchApi = {
  followFile: (m, path, listener, opts) => followFile(m, path, listener, opts),
  useFileGone,
  useFileGoneLabel: (m, path) => (useFileGone(m, path) ? t('files.gone') : undefined),
  getFileGoneLabel: (m, path) => (path && useGoneFiles.getState().gone[key(m, path)] ? t('files.gone') : undefined),
  subscribeFileGone: (m, path, onChange) => {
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
  },
};
