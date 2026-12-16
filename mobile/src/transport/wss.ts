// Browser WSS (system-trusted TLS certificate) L0 Transport adapter (PLAN.md §8.4).
//
// Strictly requires `wss://` (rejects plaintext `ws://` and credentialed URLs).
// Single-pipe Transport (`control === events === bulk`) with binary ArrayBuffer
// frames and `bufferedAmount` backpressure/drain handling.

import { sliceUtf8Head } from '@workspace/client-core/bytes';
import { DEFAULT_PENDING_BYTES, LaneReceiver, MIN_MAX_MESSAGE, MobileTransportError, type Lane, type Transport } from './transport.ts';

export interface BrowserWebSocketLike {
  readonly readyState: number;
  readonly bufferedAmount: number;
  binaryType: string;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  send(data: ArrayBuffer | ArrayBufferView | string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => BrowserWebSocketLike;

export interface BrowserWssConnectOptions {
  readonly url: string;
  readonly signal?: AbortSignal;
  readonly maxMessage?: number;
  readonly handshakeTimeoutMs?: number;
  readonly highWaterMark?: number;
  readonly lowWaterMark?: number;
  readonly createWebSocket?: WebSocketFactory;
}

const DEFAULT_HIGH_WATER = 1 << 20; // 1 MiB
const DEFAULT_LOW_WATER = 256 << 10; // 256 KiB
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const WS_OPEN = 1;

/** Validates that a direct WSS endpoint uses `wss://` with no embedded credentials. */
export function validateBrowserWssUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new MobileTransportError('invalid_url', 'Malformed WSS endpoint URL');
  }
  if (parsed.protocol !== 'wss:') {
    throw new MobileTransportError('insecure_scheme', 'Browser WSS transport requires wss:// with a trusted TLS certificate');
  }
  if (parsed.username || parsed.password) {
    throw new MobileTransportError('invalid_url', 'WSS URL must not contain embedded credentials');
  }
  return parsed.toString();
}

export function closeBrowserSocket(ws: BrowserWebSocketLike, reason: string) {
  ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
  try {
    // The close frame has room for 123 UTF-8 bytes after the status code.
    if (ws.readyState <= WS_OPEN) ws.close(1000, sliceUtf8Head(reason, 120));
  } catch {
    // The socket may already be closing.
  }
}

export function binaryFrame(data: unknown) {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
  return null;
}

export function defaultWebSocketFactory(url: string): BrowserWebSocketLike {
  if (typeof WebSocket === 'undefined') {
    throw new MobileTransportError('ws_unavailable', 'Browser WebSocket API is unavailable');
  }
  return new WebSocket(url) as unknown as BrowserWebSocketLike;
}

/**
 * Connects a browser `wss://` L0 `Transport` (`kind: 'wss'`, single-pipe).
 * Browsers enforce system-trusted TLS certificate validation on `wss://`.
 */
export function connectBrowserWssTransport(opts: BrowserWssConnectOptions): Promise<Transport> {
  const validatedUrl = validateBrowserWssUrl(opts.url);
  const maxMessage = Math.max(MIN_MAX_MESSAGE, opts.maxMessage ?? MIN_MAX_MESSAGE);
  const highWater = Math.max(maxMessage, opts.highWaterMark ?? DEFAULT_HIGH_WATER);
  const lowWater = Math.min(highWater >> 1, opts.lowWaterMark ?? DEFAULT_LOW_WATER);
  const timeoutMs = opts.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const factory = opts.createWebSocket ?? defaultWebSocketFactory;

  return new Promise<Transport>((resolve, reject) => {
    opts.signal?.throwIfAborted();
    let phase: 'connecting' | 'open' | 'closed' = 'connecting';
    let drainTimer: ReturnType<typeof setInterval> | null = null;
    const inbox = new LaneReceiver(() => finishClose('pre_handler_overflow'), Math.max(maxMessage * 16, DEFAULT_PENDING_BYTES));
    const drainListeners = new Set<() => void>();
    const closeListeners = new Set<(reason: string) => void>();

    let socket: BrowserWebSocketLike | undefined;
    try {
      socket = factory(validatedUrl);
      socket.binaryType = 'arraybuffer';
    } catch (err) {
      if (socket) closeBrowserSocket(socket, 'connect_failed');
      reject(new MobileTransportError('connect_failed', err instanceof Error ? err.message : String(err)));
      return;
    }

    const ws = socket;
    let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => finishClose('aborted', opts.signal?.reason);
    const endHandshake = () => {
      clearTimeout(handshakeTimer);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    const stopPolling = () => {
      if (drainTimer !== null) clearInterval(drainTimer);
      drainTimer = null;
    };

    const finishClose = (reason: string, failure?: unknown) => {
      if (phase === 'closed') return;
      const opening = phase === 'connecting';
      phase = 'closed';
      if (opening) endHandshake();
      stopPolling();
      inbox.close();
      drainListeners.clear();
      closeBrowserSocket(ws, reason);
      if (opening) {
        reject(failure ?? new MobileTransportError('connect_failed', `WSS connection closed before open: ${reason}`));
        return;
      }
      const list = [...closeListeners];
      closeListeners.clear();
      for (const fn of list) fn(reason);
    };

    const pollDrain = () => {
      if (drainTimer !== null && ws.bufferedAmount <= lowWater) {
        stopPolling();
        for (const fn of [...drainListeners]) fn();
      }
    };

    const lane: Lane = {
      send(msg: Uint8Array): boolean {
        if (phase !== 'open' || ws.readyState !== WS_OPEN) return false;
        if (msg.byteLength > maxMessage) {
          throw new MobileTransportError('message_too_large', `Message ${msg.byteLength} exceeds maxMessage ${maxMessage}`);
        }
        ws.send(msg);
        if (ws.bufferedAmount >= highWater) {
          if (drainTimer === null) {
            drainTimer = setInterval(pollDrain, 16);
          }
          return false;
        }
        return true;
      },
      onDrain(fn: () => void): void {
        if (phase !== 'closed') drainListeners.add(fn);
      },
      onMessage: inbox.onMessage,
    };

    const transport: Transport = {
      kind: 'wss',
      maxMessage,
      lanes: { control: lane, events: lane, bulk: lane },
      close(reason = 'closed') {
        finishClose(reason);
      },
      onClose(fn) {
        if (phase === 'closed') {
          queueMicrotask(() => fn('closed'));
          return;
        }
        closeListeners.add(fn);
      },
    };

    ws.onopen = () => {
      if (phase !== 'connecting') return;
      phase = 'open';
      endHandshake();
      resolve(transport);
    };

    ws.onmessage = (ev) => {
      if (phase === 'closed') return;
      const bytes = binaryFrame(ev.data);
      if (!bytes) {
        // Non-binary frames are protocol violations on hublink WSS.
        finishClose('unexpected_text_frame');
        return;
      }
      if (bytes.byteLength > maxMessage) {
        finishClose('message_too_large');
        return;
      }
      inbox.push(bytes);
    };

    ws.onerror = () => {
      if (phase === 'connecting') finishClose('tls_or_network_error');
    };

    ws.onclose = (ev) => {
      finishClose(ev?.reason || `ws_close_${ev?.code ?? 1006}`);
    };

    if (opts.signal?.aborted) return onAbort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs > 0)
      handshakeTimer = setTimeout(
        () =>
          finishClose('handshake_timeout', new MobileTransportError('handshake_timeout', `WSS connection timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
  });
}
