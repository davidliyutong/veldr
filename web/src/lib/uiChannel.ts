// Shared UI-side WebSocket channel (/api/ui/ws): delivers UI-owned live
// events (ui.settings, keybindings, webApps, etc.) consistently across both
// the main window and detached tab windows without duplicating reconnect loops.

import { openChannel } from './transport';

export type UiEventListener = (msg: Record<string, unknown>) => void;

const DEFAULT_RECONNECT_MS = 2000;
const listeners = new Map<string, Set<UiEventListener>>();

/** Subscribes to /api/ui/ws messages whose `t` field equals `type`; returns an unsubscribe function. */
export function onUiEvent(type: string, fn: UiEventListener): () => void {
  let set = listeners.get(type);
  if (!set) {
    set = new Set();
    listeners.set(type, set);
  }
  set.add(fn);
  return () => {
    set.delete(fn);
    if (set.size === 0) listeners.delete(type);
  };
}

/** Dispatches a parsed UI channel frame to subscribers of `msg.t`. */
export function dispatchUiEvent(msg: Record<string, unknown>): void {
  const type = typeof msg.t === 'string' ? msg.t : undefined;
  if (!type) return;
  const set = listeners.get(type);
  if (!set || set.size === 0) return;
  for (const fn of [...set]) {
    try {
      fn(msg);
    } catch (err) {
      console.warn(`uiChannel: listener for '${type}' threw`, err);
    }
  }
}

/** Connects /api/ui/ws and keeps reconnecting until the returned cleanup function is called. */
export function startUiChannel(opts: { reconnectMs?: number } = {}): () => void {
  const reconnectMs = opts.reconnectMs ?? DEFAULT_RECONNECT_MS;
  let ws: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const schedule = () => {
    if (closed || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      connect();
    }, reconnectMs);
  };

  const connect = () => {
    if (closed) return;
    try {
      const next = openChannel('/api/ui/ws');
      ws = next;
      next.onmessage = (ev) => {
        if (ws !== next || typeof ev.data !== 'string') return;
        try {
          const parsed = JSON.parse(ev.data) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            dispatchUiEvent(parsed as Record<string, unknown>);
          }
        } catch {
          // Ignore malformed UI channel frames.
        }
      };
      next.onclose = () => {
        if (ws === next) ws = undefined;
        schedule();
      };
    } catch {
      schedule();
    }
  };

  connect();

  return () => {
    closed = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    const cur = ws;
    ws = undefined;
    cur?.close();
  };
}
