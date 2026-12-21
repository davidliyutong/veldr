import type { Channel, ChannelHandlers } from './channel.ts';
/** RPC call sent from the hub to the desktop main process over the stdio
 * control channel (or over a hublink session in remote mode). */
export interface DesktopRpcRequest {
  id: string;
  method: string;
  params: Record<string, unknown>;
}

/** Reply sent from the desktop main process back to the hub for a DesktopRpcRequest. */
export interface DesktopRpcResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

/** Unsolicited event pushed from the desktop main process to the hub (e.g. user takeover). */
export interface DesktopRpcEvent {
  event: string;
  data: Record<string, unknown>;
}

/** Transport-agnostic hub<->desktop control channel for RPC requests, responses,
 * and unsolicited desktop events (implemented over local stdio mux or remote hublink). */
export interface DesktopControlChannel {
  readonly connected: boolean;
  readonly transportKind: 'stdio' | 'hublink';
  sendRpc(req: DesktopRpcRequest): void;
  onRpcResponse(fn: (res: DesktopRpcResponse) => void): () => void;
  onEvent(fn: (ev: DesktopRpcEvent) => void): () => void;
  onDisconnect(fn: () => void): () => void;
}

/** A paired desktop app's browser control channel over its hublink session
 * (`GET /api/p/collab/desktop`, docs/features/48): the hub's calls, the
 * app's answers and its takeover events, each a JSON text message. */
export type DesktopControlMessage =
  { t: 'rpc'; req: DesktopRpcRequest } | { t: 'rpc_res'; res: DesktopRpcResponse } | { t: 'rpc_event'; event: DesktopRpcEvent };

/** The largest message the hub takes on it: an answer with a screenshot
 * (2 MiB, base64) and its envelope. */
export const MAX_DESKTOP_CONTROL_MESSAGE = 4 * 1024 * 1024;

/** The hub's side of a paired desktop app's control channel ch: the
 * DesktopControlChannel the hub calls the app on (hublink), and the
 * channel's handlers, which pass the app's answers and events on. */
export function desktopControlOverChannel(ch: Channel): { control: DesktopControlChannel; handlers: ChannelHandlers } {
  const responses = new Set<(res: DesktopRpcResponse) => void>();
  const events = new Set<(ev: DesktopRpcEvent) => void>();
  const disconnects = new Set<() => void>();
  let connected = true;
  const control: DesktopControlChannel = {
    get connected() {
      return connected;
    },
    transportKind: 'hublink',
    sendRpc(req) {
      if (connected) ch.send(JSON.stringify({ t: 'rpc', req } satisfies DesktopControlMessage));
    },
    onRpcResponse(fn) {
      responses.add(fn);
      return () => responses.delete(fn);
    },
    onEvent(fn) {
      events.add(fn);
      return () => events.delete(fn);
    },
    onDisconnect(fn) {
      disconnects.add(fn);
      return () => disconnects.delete(fn);
    },
  };
  const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  return {
    control,
    handlers: {
      message(data) {
        if (typeof data !== 'string' || data.length > MAX_DESKTOP_CONTROL_MESSAGE) return;
        let msg: unknown;
        try {
          msg = JSON.parse(data);
        } catch {
          return;
        }
        if (!isRecord(msg)) return;
        if (msg.t === 'rpc_res' && isRecord(msg.res) && typeof msg.res.id === 'string') {
          for (const fn of [...responses]) fn(msg.res as unknown as DesktopRpcResponse);
        } else if (msg.t === 'rpc_event' && isRecord(msg.event)) {
          for (const fn of [...events]) fn(msg.event as unknown as DesktopRpcEvent);
        }
      },
      close() {
        if (!connected) return;
        connected = false;
        for (const fn of [...disconnects]) fn();
      },
    },
  };
}
