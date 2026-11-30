// Browser WSS (system-trusted TLS certificate) L0 Transport adapter (PLAN.md §8.4).
//
// Strictly requires `wss://` (rejects plaintext `ws://` and credentialed URLs).
// Single-pipe Transport (`control === events === bulk`) with binary ArrayBuffer
// frames and `bufferedAmount` backpressure/drain handling.

import { MIN_MAX_MESSAGE, MobileTransportError, type Lane, type Transport } from './transport.ts';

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

function defaultWebSocketFactory(url: string): BrowserWebSocketLike {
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
    let opened = false;
    let closed = false;
    let paused = false;
    let drainTimer: ReturnType<typeof setInterval> | null = null;
    let receiver: ((msg: Uint8Array) => void) | null = null;
    const preQueue: Uint8Array[] = [];
    const drainListeners = new Set<() => void>();
    const closeListeners = new Set<(reason: string) => void>();

    let ws: BrowserWebSocketLike;
    try {
      ws = factory(validatedUrl);
      ws.binaryType = 'arraybuffer';
    } catch (err) {
      reject(new MobileTransportError('connect_failed', err instanceof Error ? err.message : String(err)));
      return;
    }

    const handshakeTimer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (!opened && !closed) {
              closed = true;
              try {
                ws.close(1000, 'handshake_timeout');
              } catch {
                // ignore
              }
              reject(new MobileTransportError('handshake_timeout', `WSS connection timed out after ${timeoutMs}ms`));
            }
          }, timeoutMs)
        : null;

    const clearTimers = () => {
      if (handshakeTimer !== null) clearTimeout(handshakeTimer);
      if (drainTimer !== null) {
        clearInterval(drainTimer);
        drainTimer = null;
      }
    };

    const finishClose = (reason: string) => {
      if (closed) return;
      closed = true;
      clearTimers();
      preQueue.length = 0;
      drainListeners.clear();
      try {
        if (ws.readyState === WS_OPEN) ws.close(1000, reason.slice(0, 120));
      } catch {
        // ignore
      }
      if (!opened) {
        reject(new MobileTransportError('connect_failed', `WSS connection closed before open: ${reason}`));
        return;
      }
      const list = [...closeListeners];
      closeListeners.clear();
      for (const fn of list) fn(reason);
    };

    const pollDrain = () => {
      if (closed || !paused) return;
      if (ws.bufferedAmount <= lowWater) {
        paused = false;
        if (drainTimer !== null) {
          clearInterval(drainTimer);
          drainTimer = null;
        }
        for (const fn of [...drainListeners]) fn();
      }
    };

    const lane: Lane = {
      send(msg: Uint8Array): boolean {
        if (closed || ws.readyState !== WS_OPEN) return false;
        if (msg.byteLength > maxMessage) {
          throw new MobileTransportError('message_too_large', `Message ${msg.byteLength} exceeds maxMessage ${maxMessage}`);
        }
        ws.send(msg);
        if (ws.bufferedAmount >= highWater) {
          paused = true;
          if (drainTimer === null) {
            drainTimer = setInterval(pollDrain, 16);
          }
          return false;
        }
        return true;
      },
      onDrain(fn: () => void): void {
        drainListeners.add(fn);
      },
      onMessage(fn: (msg: Uint8Array) => void): void {
        receiver = fn;
        while (!closed && preQueue.length > 0 && receiver) {
          receiver(preQueue.shift()!);
        }
      },
    };

    const transport: Transport = {
      kind: 'wss',
      maxMessage,
      lanes: { control: lane, events: lane, bulk: lane },
      close(reason = 'closed') {
        finishClose(reason);
      },
      onClose(fn) {
        if (closed) {
          queueMicrotask(() => fn('closed'));
          return;
        }
        closeListeners.add(fn);
      },
    };

    ws.onopen = () => {
      if (closed) return;
      opened = true;
      if (handshakeTimer !== null) clearTimeout(handshakeTimer);
      resolve(transport);
    };

    ws.onmessage = (ev) => {
      if (closed) return;
      let bytes: Uint8Array | null = null;
      if (ev.data instanceof ArrayBuffer) {
        bytes = new Uint8Array(ev.data);
      } else if (ArrayBuffer.isView(ev.data)) {
        bytes = new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength).slice();
      } else {
        // Non-binary frames are protocol violations on hublink WSS.
        finishClose('unexpected_text_frame');
        return;
      }
      if (bytes.byteLength > maxMessage) {
        finishClose('message_too_large');
        return;
      }
      if (receiver) receiver(bytes);
      else preQueue.push(bytes);
    };

    ws.onerror = () => {
      if (!opened) finishClose('tls_or_network_error');
    };

    ws.onclose = (ev) => {
      finishClose(ev?.reason || `ws_close_${ev?.code ?? 1006}`);
    };
  });
}
