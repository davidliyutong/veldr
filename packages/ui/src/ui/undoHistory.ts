// The window's undo history: every Undo the app offers is an entry here,
// the newest first, whether its toast still shows or not. The offers are
// undoToast's (ui/toast.ts: removals, moves, bulk actions, resets) and the
// closings' (closedPanes.ts notifyUndoClose), so nothing offers an Undo
// that the history does not hold, and a feature has nothing to register.
//
// An entry can be undone for as long as its offer stands: its toast's time
// (which stops while the pointer or the keyboard is on the toasts, as the
// offer's own clock does), and while what it would put back is still there
// (a closing's terminals have not ended: `live`). Then it stays, greyed,
// saying why it cannot be undone (undone already, its time is over, undo
// failed and why), so the list tells what happened to each. Rejected:
// keeping entries undoable after their offer ends, since an undo run later
// would put back an old state over what changed since (a setting reset,
// then set again); and a history without the done ones, which would not
// say why ⌘Z skipped them.
//
// Undo (app.undo) undoes the newest that can be undone, one per press;
// older ones stay for the next. Each window has its own (a module: the
// detached tab's window too). At most MAX_UNDO_ENTRIES are kept, the oldest
// dropped first, and nothing outlives the page.
import { useSyncExternalStore } from 'react';
import { t } from '../i18n/kit';

/** What became of an entry: it can be undone, is being undone, was undone,
 * its offer ended, or undoing it failed. */
export type UndoState = 'ready' | 'running' | 'undone' | 'expired' | 'failed';

/** An entry of the history, as the list shows it. */
export interface UndoEntry {
  readonly id: number;
  /** What was done, as its toast says it ("Tab closed."). */
  readonly label: string;
  /** When it was done (Date.now()). */
  readonly at: number;
  readonly state: UndoState;
  /** Why undoing it failed, when the error said. */
  readonly error?: string;
  /** The toast that offers it (while it shows). */
  readonly toast?: number;
}

/** An Undo the app offers. */
export interface UndoOffer {
  label: string;
  /** Puts back what was done; a throw or a rejection is a failure. */
  undo(): unknown;
  /** How long it can be undone, in milliseconds: its toast's time. */
  ttl: number;
  /** False once what it puts back is gone for a reason of its own. */
  live?(): boolean;
  /** Runs once when an unused offer expires, including eviction. */
  onExpire?(): void;
}

/** The offerer's hold on its entry. */
export interface UndoHandle {
  readonly id: number;
  /** The toast that offers it. */
  setToast(toast: number | undefined): void;
  /** Its time stops (the toasts' clocks are stopped) or runs again with
   * leftMs to go (store.ts pauseToasts). */
  hold(paused: boolean, leftMs: number): void;
  /** Undoes it (its toast's button, Undo, the list); false when it could
   * not be undone any more or failed. */
  run(): Promise<boolean>;
  /** It was undone another way (Undo Close took its closing), or its offer
   * ended (its terminals ended). */
  settle(state: 'undone' | 'expired'): void;
}

/** The most entries a window keeps. */
export const MAX_UNDO_ENTRIES = 50;

interface Item {
  id: number;
  label: string;
  at: number;
  state: UndoState;
  error?: string;
  toast?: number;
  /** When its time is over (Date.now()); undefined while it is stopped. */
  due?: number;
  /** What is left of its time while it is stopped. */
  left: number;
  live?: () => boolean;
  onExpire?: () => void;
  undo: () => unknown;
}

let items: Item[] = [];
let seq = 0;
let snapshot: readonly UndoEntry[] = [];
const watchers = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
let dismiss: ((toast: number) => void) | undefined;
let failed: ((text: string) => void) | undefined;

/** Names what takes a toast away once its entry is undone another way, and
 * what says that an undo failed (the page's toasts; none in tests). */
export function configureUndoHistory(opts: { dismissToast?: (toast: number) => void; failed?: (text: string) => void }) {
  dismiss = opts.dismissToast;
  failed = opts.failed;
}

/** Whether an entry can be undone now: ready, its time running or
 * stopped, and what it puts back still there. */
function ready(it: Item, now = Date.now()): boolean {
  return it.state === 'ready' && (it.due === undefined || it.due > now) && (it.live?.() ?? true);
}

function endOffer(it: Item) {
  it.state = 'expired';
  // Expiry may be observed during a render or while publishing another
  // entry. Let that transition finish before the owner updates its state.
  if (it.onExpire) queueMicrotask(it.onExpire);
  it.onExpire = undefined;
}

/** Marks the entries whose offer ended; true when one changed. */
function expire(now = Date.now()): boolean {
  let changed = false;
  for (const it of items) {
    if (it.state === 'ready' && !ready(it, now)) {
      endOffer(it);
      changed = true;
    }
  }
  return changed;
}

function publish() {
  snapshot = [...items].reverse().map(({ id, label, at, state, error, toast }) => ({
    id,
    label,
    at,
    state,
    ...(error !== undefined && { error }),
    ...(toast !== undefined && { toast }),
  }));
  for (const fn of [...watchers]) fn();
}

/** Wakes when the next entry's time is over, so the list greys it then. */
function arm() {
  clearTimeout(timer);
  timer = undefined;
  const now = Date.now();
  const next = Math.min(...items.filter((it) => it.state === 'ready' && it.due !== undefined).map((it) => it.due!));
  if (!Number.isFinite(next)) return;
  timer = setTimeout(
    () => {
      timer = undefined;
      if (expire()) publish();
      arm();
    },
    Math.max(0, next - now) + 1,
  );
}

function changed() {
  expire();
  publish();
  arm();
}

/** Records an Undo offered now; the offerer keeps the handle. */
export function recordUndo(offer: UndoOffer, now = Date.now()): UndoHandle {
  const it: Item = {
    id: ++seq,
    label: offer.label,
    at: now,
    state: 'ready',
    due: now + Math.max(0, offer.ttl),
    left: Math.max(0, offer.ttl),
    live: offer.live,
    onExpire: offer.onExpire,
    undo: offer.undo,
  };
  items.push(it);
  if (items.length > MAX_UNDO_ENTRIES) {
    const oldest = items.shift()!;
    if (oldest.state === 'ready') {
      endOffer(oldest);
      if (oldest.toast !== undefined) dismiss?.(oldest.toast);
    }
  }
  changed();
  return {
    id: it.id,
    setToast(toast) {
      it.toast = toast;
      publish();
    },
    hold(paused, leftMs) {
      if (it.state !== 'ready') return;
      if (paused) {
        it.left = Math.max(0, leftMs);
        it.due = undefined;
      } else it.due = Date.now() + Math.max(0, leftMs);
      changed();
    },
    run: () => runItem(it),
    settle(state) {
      if (it.state !== 'ready' && it.state !== 'running') return;
      if (state === 'expired' && it.state === 'ready') endOffer(it);
      else it.state = state;
      changed();
    },
  };
}

async function runItem(it: Item): Promise<boolean> {
  if (!ready(it)) {
    if (expire()) publish();
    return false;
  }
  it.state = 'running';
  it.onExpire = undefined;
  publish();
  const toast = it.toast;
  if (toast !== undefined) dismiss?.(toast);
  try {
    await it.undo();
    // A settle meanwhile (the closing taken) said the same.
    if (it.state === 'running') it.state = 'undone';
    changed();
    return true;
  } catch (e) {
    const reason = e instanceof Error && e.message ? e.message : '';
    it.state = 'failed';
    if (reason) it.error = reason;
    changed();
    failed?.(reason ? t('ui.undoFailedWhy', { reason }) : t('ui.undoFailed'));
    return false;
  }
}

/** Whether an entry can be undone now. */
export function canUndo(): boolean {
  const now = Date.now();
  return items.some((it) => ready(it, now));
}

/** Undoes the newest entry that can be undone; false when none could. */
export async function undoLatest(): Promise<boolean> {
  const now = Date.now();
  const it = [...items].reverse().find((x) => ready(x, now));
  return it ? runItem(it) : false;
}

/** Undoes an entry of the list; false when it cannot be undone. */
export function undoEntry(id: number): Promise<boolean> {
  const it = items.find((x) => x.id === id);
  return it ? runItem(it) : Promise.resolve(false);
}

/** The entry a toast offers (the notification history's link to it). */
export function undoEntryOfToast(toast: number): UndoEntry | undefined {
  return snapshot.find((e) => e.toast === toast);
}

/** The history, newest first. */
export function undoEntries(): readonly UndoEntry[] {
  if (expire()) publish();
  return snapshot;
}

/** Calls fn whenever the history changes; returns the stop. */
export function watchUndoHistory(fn: () => void): () => void {
  watchers.add(fn);
  return () => void watchers.delete(fn);
}

const current = () => snapshot;

/** The history, newest first, kept current (an entry greys when its time
 * is over: the history wakes then). */
export function useUndoHistory(): readonly UndoEntry[] {
  return useSyncExternalStore(watchUndoHistory, current, current);
}

/** Why an entry cannot be undone, in words; undefined while it can. */
export function undoStateText(e: UndoEntry): string | undefined {
  switch (e.state) {
    case 'ready':
    case 'running':
      return undefined;
    case 'undone':
      return t('undo.state.undone');
    case 'expired':
      return t('undo.state.expired');
    case 'failed':
      return e.error ? t('ui.undoFailedWhy', { reason: e.error }) : t('ui.undoFailed');
  }
}

/** Forgets every entry (tests). */
export function resetUndoHistory() {
  clearTimeout(timer);
  timer = undefined;
  items = [];
  publish();
}
