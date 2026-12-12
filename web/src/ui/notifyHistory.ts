// The window's notification history
// (docs/features/52-ui-components.md#feedback): what the notification area
// said and is gone from it, so a toast missed (a failure, an Undo whose time
// ran out, a result) or a request answered elsewhere or left to time out can
// be found again from the status bar (NotificationHistory.tsx). A module, as
// the overlay stack and the long tasks are: each window keeps its own, for as
// long as the page lives, and the kit depends on no store.
//
// - A toast is kept when it leaves (the page tells how it left: its time
//   ran out, the user dismissed it or took its action, or the app took it
//   away), except a mere echo of what the user just did (a copy's
//   "Copied", keepOutOfHistory). An action it had stays offered while it
//   can still be taken: an Undo is the undo history's entry
//   (undoHistory.ts), which says when its offer ended and why; any other
//   action (Show, Open Settings, Reload) stays.
// - A request (RequestCard with `history`) is kept when its card goes:
//   answered here (with the answer), or gone by itself, answered elsewhere
//   or withdrawn, or past its deadline.
// - What went without the user (a toast whose time ran out, a request
//   answered elsewhere or timed out) is unseen until the history is opened;
//   the status bar counts those.
// - At most MAX_HISTORY entries are kept, the oldest dropped first.
// - While the history shows, the toasts give way to it (setHistoryShown).
import { useSyncExternalStore } from 'react';
import type { KitToast, KitToastKind } from './toast';
import { undoEntryOfToast } from './undoHistory';

/** What an entry was: a toast of a kind, or a request. */
export type HistoryKind = KitToastKind | 'request';

/** How a toast left: its time ran out, the user dismissed it or took its
 * action, or the app took it away (its Undo taken another way). */
export type ToastLeft = 'expired' | 'dismissed' | 'acted' | 'withdrawn';

/** How a request went: answered here, gone by itself before its deadline
 * (answered elsewhere, withdrawn), or past it. */
export type RequestLeft = 'answered' | 'elsewhere' | 'timedOut';

export interface HistoryAction {
  label: string;
  run(): void;
}

export interface HistoryEntry {
  readonly id: number;
  readonly text: string;
  readonly kind: HistoryKind;
  /** When it was shown (Date.now()). */
  readonly at: number;
  /** When it went. */
  readonly left: number;
  readonly how: ToastLeft | RequestLeft;
  /** The answer a request was given here. */
  readonly answer?: string;
  /** Its action, offered from the history (not an Undo: `undo`). */
  readonly action?: HistoryAction;
  /** Its Undo: the undo history's entry (undoHistory.ts), and its label. */
  readonly undo?: { entry?: number; label: string };
  readonly seen: boolean;
}

/** The most entries a window keeps. */
export const MAX_HISTORY = 100;

let entries: HistoryEntry[] = [];
let seq = 0;
const watchers = new Set<() => void>();

function publish(next: HistoryEntry[]) {
  entries = next;
  for (const fn of [...watchers]) fn();
}

/** What left on its own goes unseen. */
const unseenHow: ReadonlySet<string> = new Set(['expired', 'elsewhere', 'timedOut']);

/** Keeps an entry, newest first; returns its id. */
export function recordNotification(e: Omit<HistoryEntry, 'id' | 'seen' | 'left'> & { left?: number }): number {
  const entry: HistoryEntry = { ...e, id: ++seq, left: e.left ?? Date.now(), seen: !unseenHow.has(e.how) };
  publish([entry, ...entries].slice(0, MAX_HISTORY));
  return entry.id;
}

// ---- toasts: the page tells how each left ----

const leaving = new Map<number, ToastLeft>();
const echoes = new Set<number>();
/** The most marks kept for toasts not seen leaving (a window that keeps no
 * history marks them all the same). */
const MAX_MARKS = 200;

const trim = (c: Map<number, unknown> | Set<number>) => {
  if (c.size > MAX_MARKS) c.delete(c.keys().next().value!);
};

/** The page says how a toast is about to leave (its clock, its dismiss
 * button, its action); the first word stands. */
export function markToastLeaving(id: number, how: ToastLeft) {
  if (leaving.has(id)) return;
  leaving.set(id, how);
  trim(leaving);
}

/** A toast that only echoes what the user just did ("Copied") is not
 * kept when it leaves. */
export function keepOutOfHistory(id: number | undefined) {
  if (id === undefined) return;
  echoes.add(id);
  trim(echoes);
}

/** A toast left the notification area: it is kept, said as it was, with
 * how it left (what the page marked, else the app took it away). */
export function toastLeft(toast: KitToast, shownAt = Date.now()) {
  const how = leaving.get(toast.id) ?? 'withdrawn';
  leaving.delete(toast.id);
  if (echoes.delete(toast.id)) return;
  const kind = toast.kind ?? 'info';
  const undoEntry = toast.action ? undoEntryOfToast(toast.id)?.id : undefined;
  const undo = toast.action && (undoEntry !== undefined || kind === 'undo') ? { entry: undoEntry, label: toast.action.label } : undefined;
  recordNotification({
    text: toast.msg,
    kind,
    at: shownAt,
    how,
    ...(undo ? { undo } : toast.action ? { action: { label: toast.action.label, run: toast.action.run } } : {}),
  });
}

// ---- the history shown ----

let shown = false;
const shownWatchers = new Set<() => void>();

/** The history opened or closed: while it shows, the notification area's
 * toasts give way to it (notifications.tsx), their time stopped, since it
 * opens where they are and a toast over it would hide its entries. */
export function setHistoryShown(open: boolean) {
  if (shown === open) return;
  shown = open;
  for (const fn of [...shownWatchers]) fn();
}

/** Whether the history shows, kept current. */
export function useHistoryShown(): boolean {
  return useSyncExternalStore(
    (fn) => {
      shownWatchers.add(fn);
      return () => void shownWatchers.delete(fn);
    },
    () => shown,
    () => false,
  );
}

// ---- reading and changing it ----

/** The history, newest first. */
export function historyEntries(): readonly HistoryEntry[] {
  return entries;
}

/** How many entries went unseen, and whether a failure is among them. */
export function unseenOf(list: readonly HistoryEntry[]): { count: number; error: boolean } {
  let count = 0;
  let error = false;
  for (const e of list) {
    if (e.seen) continue;
    count++;
    if (e.kind === 'error') error = true;
  }
  return { count, error };
}

/** Every entry seen (the history was opened). */
export function markHistorySeen() {
  if (entries.every((e) => e.seen)) return;
  publish(entries.map((e) => (e.seen ? e : { ...e, seen: true })));
}

/** Forgets one entry. */
export function clearHistoryEntry(id: number) {
  if (entries.some((e) => e.id === id)) publish(entries.filter((e) => e.id !== id));
}

/** Forgets them all. */
export function clearHistory() {
  if (entries.length) publish([]);
}

/** Calls fn whenever the history changes; returns the stop. */
export function watchNotificationHistory(fn: () => void): () => void {
  watchers.add(fn);
  return () => void watchers.delete(fn);
}

const current = () => entries;

/** The history, newest first, kept current. */
export function useNotificationHistory(): readonly HistoryEntry[] {
  return useSyncExternalStore(watchNotificationHistory, current, current);
}

/** Forgets everything (tests). */
export function resetNotificationHistory() {
  leaving.clear();
  echoes.clear();
  setHistoryShown(false);
  publish([]);
}
