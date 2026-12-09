// Polls of the file explorer (the tree's directories, an editor's file)
// that do not pile up: the next one is planned when the last one ends, so
// a machine slow to answer is never asked twice at once, and after a
// failure the wait doubles (up to MAX_BACKOFF_MS) until one succeeds.
// Nothing runs while the page is hidden.

import { startVisiblePolling } from '../../lib/scheduler';

/** The longest wait between polls after failures. */
export const MAX_BACKOFF_MS = 60_000;

/** Runs poll every ms (more after failures, a rejected promise) while the
 * page is visible, one run at a time; returns the function that stops it. */
export function startPolling(ms: number, poll: () => Promise<unknown>): () => void {
  return startVisiblePolling(ms, poll, { maxBackoffMs: MAX_BACKOFF_MS, immediate: false, runOnShow: true });
}
