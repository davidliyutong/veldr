// Shared wire constants, frame/head types, port adapters, validation parsers
// and byte helpers for the unified stream bridge (`backend/shared/proto/hublink/bridge.ts`).
//
// Zero Node APIs: imported directly by backend, desktop shell, Mobile PWA,
// web tests, and E2E harnesses.
import type { BridgeFrame, ChannelControl, ChannelHead, Port, RequestHead } from '../bridgewire';
import { MAX_FRAME_PAYLOAD } from '../frame';
import type { MuxStream, OpenStreamOptions } from '../mux';
import type { Channel, ChannelHandlers, ChannelOpen } from '../../channel';

export {
  ABNORMAL,
  ACK_BYTES,
  AUX_BYTES,
  AUX_CHUNK,
  AUX_JSON,
  AUX_TEXT,
  BULK_WINDOW,
  CLOSE_WAIT_MS,
  INTERNAL,
  MAX_MESSAGE,
  TOO_BIG,
  WINDOW,
  asBytes,
  type BridgeFrame,
  type ChannelControl,
  type ChannelHead,
  type Port,
  type Port as StreamPort,
  type RequestHead,
  type ResponseHead,
} from '../bridgewire';

export type { Channel, ChannelHandlers, ChannelOpen };

/** Maximum bytes per HTTP body `AUX_CHUNK` frame (<= 64 KiB, fitting in one L1 DATA frame). */
export const MAX_BODY_CHUNK = MAX_FRAME_PAYLOAD;

/** Minimal L1 stream opener satisfied by both `HublinkSession` and `Multiplexer`. */
export interface StreamOpener {
  openStream(opts?: OpenStreamOptions): MuxStream;
}

export type Upgrade = (open: ChannelOpen, opts?: { compress?: boolean }) => Response;

export interface HublinkChannelClient {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

/** Alias matching desktop shell callers of `channelClient`. */
export type ChannelClient = HublinkChannelClient;

export type BridgeStreamErrorCode = 'aborted' | 'hub_error' | 'closed';

/** Structured error thrown by `bridgeRequest` so callers (including Mobile PWA)
 * can distinguish aborts, remote handler errors, and broken streams. */
export class BridgeStreamError extends Error {
  readonly code: BridgeStreamErrorCode;

  constructor(code: BridgeStreamErrorCode, message: string) {
    super(message);
    this.name = 'BridgeStreamError';
    this.code = code;
  }
}

/** What the bridge uses of Electron's MessagePortMain. */
export interface ElectronPort {
  on(event: 'message', fn: (e: { data: unknown }) => void): unknown;
  on(event: 'close', fn: () => void): unknown;
  start(): void;
  close(): void;
  postMessage(msg: unknown): void;
}

/** What the bridge uses of a worker_threads MessagePort. */
export interface NodePort {
  on(event: 'message', fn: (data: unknown) => void): unknown;
  on(event: 'close', fn: () => void): unknown;
  close(): void;
  postMessage(msg: unknown): void;
}

function once(fn: () => void): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    fn();
  };
}

export function electronPort(p: ElectronPort): Port {
  return {
    post: (m) => p.postMessage(m),
    listen(message, closed) {
      p.on('message', (e) => message(e.data));
      p.on('close', once(closed));
      p.start();
    },
    close: () => p.close(),
  };
}

export function nodePort(p: NodePort): Port {
  return {
    post: (m) => p.postMessage(m),
    listen(message, closed) {
      p.on('message', message);
      p.on('close', once(closed));
    },
    close: () => p.close(),
  };
}

/** Bridges two ports end to end (e.g. a frame's MessagePort and a hublink
 * stream port): messages pass both ways and closing either closes the other. */
export function pipePort(a: Port, b: Port): void {
  let done = false;
  const endBoth = () => {
    if (done) return;
    done = true;
    a.close();
    b.close();
  };
  a.listen((m) => !done && b.post(m), endBoth);
  b.listen((m) => !done && a.post(m), endBoth);
}

export const NULL_BODY = new Set([101, 103, 204, 205, 304]);
export const utf8Encoder = new TextEncoder();

/** Forwarded sockets carry raw bytes on the bulk lane. */
export function openHublinkForward(session: StreamOpener, m: string, port: number): MuxStream {
  const payload = utf8Encoder.encode(JSON.stringify({ t: 'forward', m, port }));
  return session.openStream({ kind: 'forward', payload });
}

export type Timer = Parameters<typeof clearTimeout>[0];

export function later(fn: () => void, ms: number): Timer {
  const t: unknown = setTimeout(fn, ms);
  (t as { unref?: () => void }).unref?.();
  return t as Timer;
}

export function compact(b: Uint8Array): Uint8Array {
  return b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b : b.slice();
}

export function exceedsLimit(d: string | Uint8Array, limit: number): boolean {
  if (typeof d !== 'string') return d.byteLength > limit;
  if (d.length > limit) return true;
  if (d.length * 3 <= limit) return false;
  return utf8Encoder.encode(d).byteLength > limit;
}

export const isBridgeFrame = (m: unknown): m is BridgeFrame =>
  typeof m === 'object' && m !== null && typeof (m as { t?: unknown }).t === 'string';

export const isChannelControl = (m: unknown): m is ChannelControl =>
  typeof m === 'object' && m !== null && !ArrayBuffer.isView(m) && !(m instanceof ArrayBuffer);

export const channelSize = (d: string | Uint8Array | ArrayBuffer): number => (typeof d === 'string' ? d.length : d.byteLength);

export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Validates a parsed RequestHead from a remote hublink OPEN envelope. */
export function parseRequestHead(raw: unknown): RequestHead | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.method !== 'string' || !o.method || o.method.length > 16) return null;
  if (typeof o.url !== 'string' || !o.url || o.url.length > 16 * 1024) return null;
  if (!Array.isArray(o.headers) || o.headers.length > 256) return null;
  const headers: [string, string][] = [];
  for (const h of o.headers) {
    if (!Array.isArray(h) || h.length !== 2 || typeof h[0] !== 'string' || typeof h[1] !== 'string') return null;
    headers.push([h[0], h[1]]);
  }
  return { method: o.method, url: o.url, headers, body: Boolean(o.body) };
}

/** Validates a parsed ChannelHead from a remote hublink OPEN envelope. */
export function parseChannelHead(raw: unknown): ChannelHead | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.url !== 'string' || !o.url || o.url.length > 16 * 1024) return null;
  if (!Array.isArray(o.headers) || o.headers.length > 256) return null;
  const headers: [string, string][] = [];
  for (const h of o.headers) {
    if (!Array.isArray(h) || h.length !== 2 || typeof h[0] !== 'string' || typeof h[1] !== 'string') return null;
    headers.push([h[0], h[1]]);
  }
  return { url: o.url, headers };
}
