// The phone's side of hublink's stream bridge: delegates HTTP requests and
// WebSocket channels to the unified stream bridge (`backend/shared/proto/hublink/bridge.ts`),
// shared `HublinkStreamPort`, and unified `classifyHttpStreamKind` lane
// classifier, while keeping the Mobile PWA's bounded buffered `HubResponse`
// and `BridgeError` surface.
//
// Zero Node APIs: runs directly in the browser.

import {
  ABNORMAL,
  BridgeStreamError,
  HublinkStreamPort,
  bridgeRequest,
  bytesStream,
  channelClient,
  classifyHttpStreamKind,
  type ChannelHead,
  type RequestHead,
} from '../../../backend/shared/proto/hublink/bridge.ts';
import type { MuxStream, Multiplexer } from '../../../backend/shared/proto/hublink/mux.ts';

/** The longest response body the phone buffers. */
export const MAX_RESPONSE_BYTES = 8 << 20;
/** The longest message a channel takes or sends. */
export const MAX_CHANNEL_MESSAGE = 4 << 20;
/** The code of a channel that ended without a close (as a WebSocket's). */
export const ABNORMAL_CLOSE = ABNORMAL;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const json = (v: unknown): Uint8Array => encoder.encode(JSON.stringify(v));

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
export async function hublinkRequest(mux: Multiplexer, host: string, req: HubRequest): Promise<HubResponse> {
  let bodyBytes: Uint8Array | null = null;
  const headers: Array<[string, string]> = [['Host', host]];
  for (const [k, v] of req.headers ?? []) headers.push([k, v]);
  if (req.body !== undefined) {
    if (typeof req.body === 'string') {
      bodyBytes = encoder.encode(req.body);
    } else if (req.body instanceof Uint8Array) {
      bodyBytes = req.body;
    } else {
      bodyBytes = json(req.body);
      if (!headers.some(([k]) => k.toLowerCase() === 'content-type')) headers.push(['Content-Type', 'application/json']);
    }
  }
  const head: RequestHead = { method: req.method, url: `https://${host}${req.path}`, headers, body: bodyBytes !== null };
  if (req.signal?.aborted) throw new BridgeError('aborted', 'aborted');

  let stream: MuxStream;
  try {
    const kind = classifyHttpStreamKind(req.method, req.path);
    stream = mux.openStream({ kind, payload: json({ t: 'request', head }) });
  } catch (e) {
    throw new BridgeError('closed', e instanceof Error ? e.message : String(e));
  }

  const port = new HublinkStreamPort('client', stream);
  try {
    const res = await bridgeRequest(port, head, bodyBytes ? bytesStream(bodyBytes) : null, req.signal);
    const resHeaders: Array<[string, string]> = [];
    res.headers.forEach((v, k) => resHeaders.push([k, v]));
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (res.body) {
      const reader = res.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_RESPONSE_BYTES) {
            void reader.cancel().catch(() => {});
            throw new BridgeError('too_large', `response over ${MAX_RESPONSE_BYTES} bytes`);
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
    }
    const body = new Uint8Array(size);
    let off = 0;
    for (const c of chunks) {
      body.set(c, off);
      off += c.byteLength;
    }
    return {
      status: res.status,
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
    };
  } catch (e) {
    if (e instanceof BridgeError) throw e;
    if (e instanceof BridgeStreamError) throw new BridgeError(e.code, e.message);
    throw new BridgeError('closed', e instanceof Error ? e.message : String(e));
  }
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
  const head: ChannelHead = {
    url: `https://${host}${path}`,
    headers: [['Host', host], ...headers.map(([k, v]): [string, string] => [k, v])],
  };
  const stream = mux.openStream({ kind: 'channel', payload: json({ t: 'channel', head }) });
  const port = new HublinkStreamPort('client', stream, MAX_CHANNEL_MESSAGE);
  const client = channelClient(port, {
    open() {
      state = 'open';
      on.open?.();
    },
    message(data) {
      on.message(data);
    },
    close(code, reason) {
      state = 'closed';
      on.close?.(code, reason);
    },
  });

  return {
    get state() {
      return state;
    },
    send(data) {
      if (state !== 'open' || stream.closed) return false;
      if (typeof data === 'string') {
        if (data.length > MAX_CHANNEL_MESSAGE || encoder.encode(data).byteLength > MAX_CHANNEL_MESSAGE) return false;
      } else if (data.byteLength > MAX_CHANNEL_MESSAGE) {
        return false;
      }
      client.send(data);
      return true;
    },
    close(code = 1000, reason = '') {
      if (state === 'closed' || state === 'closing') return;
      state = 'closing';
      client.close(code, reason);
    },
  };
}
