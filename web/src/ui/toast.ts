// Toasts from the kit: a short result, an Undo for what the app can put
// back, and a copy that says it copied. The kit shows nothing itself: the
// page that draws toasts registers how (the web UI's store does on load,
// state/store.ts), so the kit keeps no dependency on it and a page without
// toasts (one that registered nothing) simply shows none.
import { t } from '../i18n';

export interface KitToastAction {
  label: string;
  run(): void;
  /** Milliseconds the toast stays (the page's default for a toast with an
   * action otherwise). */
  ttl?: number;
}

export type KitToastKind = 'info' | 'warning' | 'error';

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

/** How long an Undo is offered when the caller names no time. */
export const UNDO_TTL = 8000;

/** Says what was done, with Undo: for an action that ran at once because
 * the app can put things back (docs/features/52-ui-components.md, the
 * guards). `undo` puts them back; when it fails (it throws or rejects) a
 * toast says so, with the reason when the error carries one. */
export function undoToast(msg: string, undo: () => unknown, opts: { ttl?: number; label?: string } = {}): number | undefined {
  return showToast(msg, undefined, {
    label: opts.label ?? t('ui.undo'),
    ttl: opts.ttl ?? UNDO_TTL,
    run: () => {
      void (async () => {
        try {
          await undo();
        } catch (e) {
          const reason = e instanceof Error && e.message ? e.message : '';
          showToast(reason ? t('ui.undoFailedWhy', { reason }) : t('ui.undoFailed'), 'error');
        }
      })();
    },
  });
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
  showToast(opts.done ?? t('ui.copied'));
  return true;
}
