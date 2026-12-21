import { commandWindow } from '@workspace/ui/window';
// @state assistant-events | Window and assistant activation | flush, hide or retirement | retry transient failures within the activation | evict oldest queued events and abort retired sends | Local assistant interactions
// @state-input plugin-activation | A replacement must never resend its predecessor's queue
// Only counts and completion IDs leave the page. The waiting queue may be
// larger than the hub's per-request limit, especially while a POST is slow.
import { jsonInit } from '@host/http';
import { MAX_EVENTS, type AiClientEvent } from '../shared/contract.ts';

const AI_EVENTS_URL = '/api/p/ai/events';
export const AI_EVENTS_FLUSH_MS = 10_000;
export const AI_EVENTS_BATCH = 32;
export const AI_EVENTS_MAX_QUEUED = 256;

type Delivery = { kind: 'idle' | 'sending' } | { kind: 'waiting' | 'retry'; timer: ReturnType<typeof setTimeout> };

let active: { record(event: AiClientEvent): void; dispose(): void } | undefined;

export function recordAiEvent(event: AiClientEvent): void {
  active?.record(event);
}

/** Each plugin activation owns its queue, in-flight request and page listeners. */
export function bindAiEvents() {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const queue: AiClientEvent[] = [];
  let delivery: Delivery = { kind: 'idle' };

  function trim() {
    if (queue.length > AI_EVENTS_MAX_QUEUED) queue.splice(0, queue.length - AI_EVENTS_MAX_QUEUED);
  }

  function clearTimer() {
    if ('timer' in delivery) {
      clearTimeout(delivery.timer);
      delivery = { kind: 'idle' };
    }
  }

  function wait(kind: 'waiting' | 'retry') {
    delivery = { kind, timer: setTimeout(() => void send(), AI_EVENTS_FLUSH_MS) };
  }

  function record(event: AiClientEvent) {
    queue.push(event);
    trim();
    // More events may expedite a normal batch, never a failed one.
    if (delivery.kind === 'sending' || delivery.kind === 'retry') return;
    if (queue.length >= AI_EVENTS_BATCH) void send();
    else if (delivery.kind === 'idle') wait('waiting');
  }

  async function send() {
    clearTimer();
    delivery = { kind: 'sending' };
    do {
      const events = queue.splice(0, MAX_EVENTS);
      let retry: boolean;
      try {
        const response = await fetch(AI_EVENTS_URL, { ...jsonInit('POST', { events }), signal });
        // Missing route, disabled plugin and malformed input are final.
        retry = response.status >= 500;
      } catch {
        retry = true;
      }
      if (signal.aborted) return;
      if (retry) {
        queue.unshift(...events);
        trim();
        wait('retry');
        return;
      }
    } while (queue.length >= AI_EVENTS_BATCH);
    delivery = { kind: 'idle' };
    if (queue.length) wait('waiting');
  }

  function hide() {
    clearTimer();
    const pending = queue.splice(0);
    while (pending.length) sendOnLeave(pending.splice(0, MAX_EVENTS));
  }

  function dispose() {
    if (active?.dispose === dispose) active = undefined;
    clearTimer();
    queue.length = 0;
    lifetime.abort();
  }

  active?.dispose();
  active = { record, dispose };
  if (typeof commandWindow() !== 'undefined') {
    commandWindow().addEventListener('pagehide', hide, { signal });
    commandWindow()?.document.addEventListener(
      'visibilitychange',
      () => {
        if (commandWindow()?.document.visibilityState === 'hidden') hide();
      },
      { signal },
    );
  }
  return dispose;
}

/** A beacon can outlive the page. Fall back to keepalive if it was refused. */
function sendOnLeave(events: AiClientEvent[]) {
  const request = jsonInit('POST', { events });
  try {
    if (navigator.sendBeacon?.(AI_EVENTS_URL, new Blob([String(request.body)], { type: 'application/json' }))) return;
  } catch {
    // A browser may reject the beacon synchronously.
  }
  void fetch(AI_EVENTS_URL, { ...request, keepalive: true }).catch(() => {});
}
