// What the AI assistant's helpers did in this page, for its statistics:
// events queue here and go to the hub in batches (POST /api/p/ai/events)
// every 10 s, at 32 queued, and when the page is hidden or left (a beacon,
// which outlives the page). At most 256 wait; a batch the hub refuses (an
// older hub without the route, the plugin off, a viewer) is dropped
// quietly, one that did not get through is kept for the next. A viewer's
// page sends none.
import { jsonInit } from '../../lib/pluginApi';
import { useStore } from '../../state/store';

export type AiClientEvent = {
  type:
    | 'dictation.insert'
    | 'dictation.undo'
    | 'dictation.polish'
    | 'complete.shown'
    | 'complete.accepted'
    | 'complete.partial'
    | 'complete.rejected'
    | 'complete.ignored';
  id?: string;
  chars?: number;
  surface?: 'chat' | 'terminal' | 'editor';
};

export const AI_EVENTS_URL = '/api/p/ai/events';
export const AI_EVENTS_FLUSH_MS = 10_000;
export const AI_EVENTS_BATCH = 32;
export const AI_EVENTS_MAX_QUEUED = 256;

let queue: AiClientEvent[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;
let sending = false;
let listening = false;

function clearTimer() {
  if (timer !== undefined) {
    clearTimeout(timer);
    timer = undefined;
  }
}

function keep(events: AiClientEvent[]) {
  queue = [...events, ...queue];
  if (queue.length > AI_EVENTS_MAX_QUEUED) queue = queue.slice(queue.length - AI_EVENTS_MAX_QUEUED);
}

/** Sends what waits now (one batch at a time). */
export async function flushAiEvents(): Promise<void> {
  clearTimer();
  if (sending || !queue.length) return;
  const events = queue.slice(0, AI_EVENTS_MAX_QUEUED);
  queue = queue.slice(events.length);
  sending = true;
  try {
    const r = await fetch(AI_EVENTS_URL, jsonInit('POST', { events }));
    // Refused (no such route, the plugin off, not allowed, malformed): dropped.
    if (!r.ok && r.status >= 500) keep(events);
  } catch {
    keep(events);
  } finally {
    sending = false;
  }
  if (queue.length >= AI_EVENTS_BATCH) void flushAiEvents();
  else if (queue.length) schedule();
}

function schedule() {
  if (timer === undefined) timer = setTimeout(() => void flushAiEvents(), AI_EVENTS_FLUSH_MS);
}

/** Sends what waits as the page goes away: a beacon, else a request kept
 * alive past the page. */
function flushOnHide() {
  clearTimer();
  if (!queue.length) return;
  const events = queue;
  queue = [];
  const body = JSON.stringify({ events });
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      if (navigator.sendBeacon(AI_EVENTS_URL, new Blob([body], { type: 'application/json' }))) return;
    }
  } catch {
    // Fall through to a request kept alive.
  }
  void fetch(AI_EVENTS_URL, { ...jsonInit('POST', { events }), keepalive: true }).catch(() => {});
}

const onVisibility = () => {
  if (document.visibilityState === 'hidden') flushOnHide();
};

function listen() {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  window.addEventListener('pagehide', flushOnHide);
  document.addEventListener('visibilitychange', onVisibility);
}

/** Records an event (dropped on a viewer's page). */
export function recordAiEvent(e: AiClientEvent): void {
  if (useStore.getState().viewOnly) return;
  listen();
  queue.push(e);
  if (queue.length > AI_EVENTS_MAX_QUEUED) queue = queue.slice(queue.length - AI_EVENTS_MAX_QUEUED);
  if (queue.length >= AI_EVENTS_BATCH) void flushAiEvents();
  else schedule();
}

/** What waits (tests). */
export function pendingAiEvents(): readonly AiClientEvent[] {
  return queue;
}

/** Forgets what waits and stops listening (tests). */
export function resetAiEvents(): void {
  clearTimer();
  queue = [];
  sending = false;
  if (listening) {
    window.removeEventListener('pagehide', flushOnHide);
    document.removeEventListener('visibilitychange', onVisibility);
    listening = false;
  }
}
