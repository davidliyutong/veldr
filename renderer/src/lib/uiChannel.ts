// Shared UI-side WebSocket channel (/api/ui/ws): delivers UI-owned live
// events (ui.settings, keybindings, webApps, etc.) consistently across both
// the main window and detached tab windows without duplicating reconnect loops.

import { SocketCycle } from '@workspace/client-core/retry';
import { ChannelListeners, eventMessage } from './channelListeners';
import { openChannel } from '../host/transport';

export type UiEventListener = (msg: Record<string, unknown>) => void;

const DEFAULT_RECONNECT_MS = 2000;
const listeners = new ChannelListeners('uiChannel');

/** Subscribes to /api/ui/ws messages whose `t` field equals `type`; returns an unsubscribe function. */
export function onUiEvent(type: string, fn: UiEventListener): () => void {
  return listeners.subscribe(type, fn);
}

export function dispatchUiEvent(msg: Record<string, unknown>): void {
  listeners.dispatch(msg);
}

/** Connects /api/ui/ws and keeps reconnecting until the returned cleanup function is called. */
export function startUiChannel(opts: { reconnectMs?: number; connection?(open: boolean): void } = {}): () => void {
  const channel = new SocketCycle(
    () => openChannel('/api/ui/ws'),
    (attempt) => {
      attempt.socket.onopen = () => {
        if (attempt.opened()) opts.connection?.(true);
      };
      attempt.socket.onclose = () => {
        if (attempt.dropped()) opts.connection?.(false);
      };
      attempt.socket.onmessage = (event) => {
        if (!attempt.current()) return;
        const message = eventMessage(event);
        if (message) dispatchUiEvent(message);
      };
    },
    opts.reconnectMs ?? DEFAULT_RECONNECT_MS,
  );
  channel.start();
  return () => channel.close();
}
