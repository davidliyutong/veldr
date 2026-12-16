// Toasts from the kit: a short result, an Undo for what the app can put
// back, and a copy that says it copied. The kit keeps no toasts itself: the
// page that draws them registers how they are shown (the web UI's store does
// on load, state/store.ts) and draws them in the window's notification area
// (NotificationRegion, ui/notifications.tsx), so the kit keeps no dependency
// on the store and a page without toasts (one that registered nothing, the
// Mobile PWA) simply shows none.
import { t } from '../i18n/kit';
import { configureUndoHistory, recordUndo } from './undoHistory';
import { keepOutOfHistory } from './notifyHistory';

export interface KitToastAction {
  label: string;
  run(): void;
  /** Milliseconds the toast stays (the page's default for a toast with an
   * action otherwise). */
  ttl?: number;
  /** Told when the toast's time stops and runs again, with the time it has
   * left (what its action puts back waits with it). */
  hold?(paused: boolean, leftMs: number): void;
}

/** What a toast says, which its icon and bar show: something done (info,
 * the plain one; success, a result the user waited for), a warning, a
 * failure, or something done that its action takes back (undo). */
export type KitToastKind = 'info' | 'success' | 'warning' | 'error' | 'undo';

/** A toast as the notification area draws it. */
export interface KitToast {
  id: number;
  msg: string;
  kind?: KitToastKind;
  action?: { label: string; run(): void };
}

/** Shows a toast and returns its id. */
export type ToastSink = (msg: string, action?: KitToastAction, ttl?: number, kind?: KitToastKind) => number;

let sink: ToastSink | undefined;

/** Names what shows the kit's toasts (undefined: nothing does). */
export function setToastSink(s: ToastSink | undefined) {
  sink = s;
}

/** Shows a toast; undefined when the page shows none. */
export function showToast(msg: string, kind?: KitToastKind, action?: KitToastAction, ttl?: number): number | undefined {
  return sink?.(msg, action, ttl, kind);
}

let dismisser: ((id: number) => void) | undefined;

/** Names what takes a toast away before its time (the page's store). */
export function setToastDismiss(fn: ((id: number) => void) | undefined) {
  dismisser = fn;
}

export function dismissToast(id: number) {
  dismisser?.(id);
}

// An Undo taken another way (Undo, the undo history) takes its toast away;
// one that fails says so.
configureUndoHistory({
  dismissToast,
  failed: (text) => void showToast(text, 'error'),
});

/** How long an Undo is offered when the caller names no time. */
export const UNDO_TTL = 8000;

/** Says what was done, with Undo: for an action that ran at once because
 * the app can put things back (docs/features/52-ui-components.md, the
 * guards). `undo` puts them back; when it fails (it throws or rejects) a
 * toast says so, with the reason when the error carries one. `label` names
 * the action when it is not "Undo" (Restore). The offer is an entry of the
 * window's undo history (undoHistory.ts) for as long as the toast's time,
 * so Undo (⌘Z) and the history's list take it back too. */
export function undoToast(
  msg: string,
  undo: () => unknown,
  opts: { ttl?: number; label?: string; onExpire?(): void } = {},
): number | undefined {
  const ttl = opts.ttl ?? UNDO_TTL;
  const entry = recordUndo({ label: msg, undo, ttl, onExpire: opts.onExpire });
  const id = showToast(msg, 'undo', {
    label: opts.label ?? t('ui.undo'),
    ttl,
    run: () => void entry.run(),
    hold: (paused, left) => entry.hold(paused, left),
  });
  entry.setToast(id);
  return id;
}

/** Copies a text and says so ("Copied", or `done`); a refusal (no
 * clipboard, no permission, a page without focus) is said too, never
 * swallowed. Resolves with whether it copied. An empty text copies
 * nothing. */
export async function copyWithFeedback(text: string, opts: { done?: string } = {}): Promise<boolean> {
  if (!text) return false;
  try {
    const clip = navigator.clipboard;
    if (!clip?.writeText) throw new Error('no clipboard');
    await clip.writeText(text);
  } catch {
    showToast(t('ui.copyFailed'), 'error');
    return false;
  }
  // An echo of what the user just did: not kept in the notification history.
  keepOutOfHistory(showToast(opts.done ?? t('ui.copied')));
  return true;
}
