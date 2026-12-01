// The phone's side of hublink's stream bridge: HTTP requests and WebSocket
// channels as L1 streams, in the wire format the Hub serves
// (`backend/kernel/hublink/bridge.ts`, which the desktop's client speaks too):
//
//   - OPEN payload (UTF-8 JSON): `{t: 'request', head: {method, url, headers, body}}`
//     on a `request` stream, `{t: 'channel', head: {url, headers}}` on a
//     `channel` stream;
//   - DATA frames tag their kind in `aux`: 0 a JSON control object
//     (`head`, `end`, `error`, `credit` of a request; `open`, `close`, `ack`,
//     `oversize` of a channel), 1 a text message, 2 a binary message, 3 a
//     chunk of an HTTP body.
//
// Bodies here are small JSON documents, buffered whole and bounded; a
// request's response chunks are credited one by one as they arrive (the Hub
// sends at most WINDOW unacknowledged ones), a channel's messages are
// acknowledged by size as the Hub's `Channel.buffered` expects.

import { CancelCode } from '../../../backend/shared/proto/hublink/frame.ts';
import type { MuxStream, Multiplexer } from '../../../backend/shared/proto/hublink/mux.ts';

export const AUX_JSON = 0;
export const AUX_TEXT = 1;
export const AUX_BYTES = 2;
export const AUX_CHUNK = 3;

/** The longest response body the phone buffers. */
export const MAX_RESPONSE_BYTES = 8 << 20;
/** The longest message a channel takes or sends. */
export const MAX_CHANNEL_MESSAGE = 4 << 20;
/** Acknowledge a channel's messages once this many bytes are unacknowledged
 * (else at the end of the task that received them). */
const ACK_BYTES = 64 << 10;
/** How long a closing channel waits for the Hub's close before ending. */
const CLOSE_WAIT_MS = 5_000;
/** The code of a channel that ended without a close (as a WebSocket's). */
export const ABNORMAL_CLOSE = 1006;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const json = (v: unknown): Uint8Array => encoder.encode(JSON.stringify(v));

function parseJson(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(decoder.decode(bytes));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The Hub's virtual host of a paired hub, as the desktop's remote windows
 * name it: the Hub's guard takes `.localhost` names on authenticated
 * hublink sessions. */
export function hubHost(hubId: string, slug: string): string {
  return `${hubId}.hub.${slug}.localhost`;
}

export interface HubRequest {
  readonly method: string;
  /** Path and query, starting with `/`. */
  readonly path: string;
  readonly headers?: ReadonlyArray<readonly [string, string]>;
  /** A JSON body (sent as application/json) or raw text. */
  readonly body?: unknown;
  readonly signal?: AbortSignal;
}

export interface HubResponse {
  readonly status: number;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly body: Uint8Array;
  text(): string;
  /** The body as JSON; null when it is not JSON. */
  json(): unknown;
}

export class BridgeError extends Error {
  /** `closed` when the stream or the session ended before the answer. */
  readonly code: 'closed' | 'too_large' | 'aborted' | 'hub_error';

  constructor(code: BridgeError['code'], message: string) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
  }
}

/** Performs an HTTP request over the session's multiplexer: the Hub answers
 * it as one of its routes, behind its guards. */
export function hublinkRequest(mux: Multiplexer, host: string, req: HubRequest): Promise<HubResponse> {
  let bodyBytes: Uint8Array | null = null;
  const headers: Array<[string, string]> = [['Host', host]];
  for (const [k, v] of req.headers ?? []) headers.push([k, v]);
  if (req.body !== undefined) {
    if (typeof req.body === 'string') {
      bodyBytes = encoder.encode(req.body);
    } else {
      bodyBytes = json(req.body);
      if (!headers.some(([k]) => k.toLowerCase() === 'content-type')) headers.push(['Content-Type', 'application/json']);
    }
  }
  const head = { method: req.method, url: `https://${host}${req.path}`, headers, body: bodyBytes !== null };
  if (req.signal?.aborted) return Promise.reject(new BridgeError('aborted', 'aborted'));
  let stream: MuxStream;
  try {
    stream = mux.openStream({ kind: 'request', payload: json({ t: 'request', head }) });
  } catch (e) {
    return Promise.reject(new BridgeError('closed', e instanceof Error ? e.message : String(e)));
  }

  return new Promise<HubResponse>((resolve, reject) => {
    let status = 0;
    let resHeaders: Array<[string, string]> = [];
    const chunks: Uint8Array[] = [];
    let size = 0;
    let done = false;
    const finish = (err: BridgeError | null) => {
      if (done) return;
      done = true;
      req.signal?.removeEventListener('abort', onAbort);
      if (err) {
        stream.cancel(CancelCode.CANCELLED, err.code);
        reject(err);
        return;
      }
      stream.end();
      const body = new Uint8Array(size);
      let off = 0;
      for (const c of chunks) {
        body.set(c, off);
        off += c.byteLength;
      }
      resolve({
        status,
        headers: resHeaders,
        body,
        text: () => decoder.decode(body),
        json: () => {
          try {
            return JSON.parse(decoder.decode(body)) as unknown;
          } catch {
            return null;
          }
        },
      });
    };
    const onAbort = () => {
      if (!done) stream.trySend(json({ t: 'abort' }), { aux: AUX_JSON });
      finish(new BridgeError('aborted', 'aborted'));
    };
    req.signal?.addEventListener('abort', onAbort, { once: true });

    stream.onMessage((payload, aux) => {
      if (done) return;
      if (aux === AUX_CHUNK) {
        size += payload.byteLength;
        if (size > MAX_RESPONSE_BYTES) {
          finish(new BridgeError('too_large', `response over ${MAX_RESPONSE_BYTES} bytes`));
          return;
        }
        chunks.push(payload.slice());
        // One chunk drawn: the Hub may send one more.
        stream.trySend(json({ t: 'credit', n: 1 }), { aux: AUX_JSON });
        return;
      }
      if (aux !== AUX_JSON) return;
      const m = parseJson(payload);
      if (!m) return;
      switch (m.t) {
        case 'head': {
          const h = m.head as { status?: unknown; headers?: unknown } | undefined;
          status = typeof h?.status === 'number' ? h.status : 0;
          resHeaders = Array.isArray(h?.headers)
            ? (h.headers as unknown[]).filter(
                (x): x is [string, string] => Array.isArray(x) && typeof x[0] === 'string' && typeof x[1] === 'string',
              )
            : [];
          // A HEAD or a body-less status ends with the head.
          if (req.method === 'HEAD' || [101, 103, 204, 205, 304].includes(status)) finish(null);
          return;
        }
        case 'end':
          finish(status ? null : new BridgeError('hub_error', 'response ended before its head'));
          return;
        case 'error':
          finish(new BridgeError('hub_error', typeof m.message === 'string' ? m.message : 'error'));
          return;
        default:
          // credit for a body this client sends whole
          return;
      }
    });
    stream.onEnd(() => finish(status ? null : new BridgeError('closed', 'stream ended before the answer')));
    stream.onCancel((_code, reason) => finish(new BridgeError('closed', reason || 'stream cancelled')));

    if (bodyBytes) {
      stream.trySend(bodyBytes, { aux: AUX_CHUNK });
      stream.trySend(json({ t: 'end' }), { aux: AUX_JSON });
    }
  });
}

export interface ChannelHandlers {
  open?(): void;
  message(data: string | Uint8Array): void;
  close?(code: number, reason: string): void;
}

export interface HublinkChannel {
  readonly state: 'connecting' | 'open' | 'closing' | 'closed';
  /** Sends a message; false when the channel is not open or the message is
   * too big. Messages go out in the order sent. */
  send(data: string | Uint8Array): boolean;
  close(code?: number, reason?: string): void;
}

/** Opens a WebSocket route of the Hub (`/api/v1/term`, `/api/p/chat/ws`,
 * `/ws`) as a channel stream. */
export function hublinkChannel(
  mux: Multiplexer,
  host: string,
  path: string,
  on: ChannelHandlers,
  headers: ReadonlyArray<readonly [string, string]> = [],
): HublinkChannel {
  let state: HublinkChannel['state'] = 'connecting';
  let unacked = 0;
  let ackScheduled = false;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  const head = { url: `https://${host}${path}`, headers: [['Host', host], ...headers.map(([k, v]) => [k, v])] };
  const stream = mux.openStream({ kind: 'channel', payload: json({ t: 'channel', head }) });

  const ack = () => {
    ackScheduled = false;
    if (unacked > 0 && state !== 'closed') stream.trySend(json({ t: 'ack', n: unacked }), { aux: AUX_JSON });
    unacked = 0;
  };
  const ended = (code: number, reason: string) => {
    if (state === 'closed') return;
    state = 'closed';
    if (closeTimer !== undefined) clearTimeout(closeTimer);
    stream.end();
    on.close?.(code, reason);
  };
  const received = (data: string | Uint8Array, size: number) => {
    unacked += size;
    if (unacked >= ACK_BYTES) ack();
    else if (!ackScheduled) {
      ackScheduled = true;
      queueMicrotask(ack);
    }
    on.message(data);
  };

  stream.onMessage((payload, aux) => {
    if (state === 'closed') return;
    if (aux === AUX_TEXT) {
      const text = decoder.decode(payload);
      received(text, text.length);
      return;
    }
    if (aux === AUX_BYTES) {
      received(payload.slice(), payload.byteLength);
      return;
    }
    if (aux !== AUX_JSON) return;
    const m = parseJson(payload);
    if (!m) return;
    if (m.t === 'open' && state === 'connecting') {
      state = 'open';
      on.open?.();
    } else if (m.t === 'close') {
      ended(typeof m.code === 'number' ? m.code : 1005, typeof m.reason === 'string' ? m.reason : '');
    }
  });
  stream.onEnd(() => ended(ABNORMAL_CLOSE, ''));
  stream.onCancel((_code, reason) => ended(ABNORMAL_CLOSE, reason));

  return {
    get state() {
      return state;
    },
    send(data) {
      if (state !== 'open') return false;
      if (typeof data === 'string') {
        const bytes = encoder.encode(data);
        if (bytes.byteLength > MAX_CHANNEL_MESSAGE) return false;
        return stream.trySend(bytes, { aux: AUX_TEXT });
      }
      if (data.byteLength > MAX_CHANNEL_MESSAGE) return false;
      return stream.trySend(data, { aux: AUX_BYTES });
    },
    close(code = 1000, reason = '') {
      if (state === 'closed' || state === 'closing') return;
      state = 'closing';
      stream.trySend(json({ t: 'close', code, reason }), { aux: AUX_JSON });
      closeTimer = setTimeout(() => ended(code, reason), CLOSE_WAIT_MS);
    },
  };
}
