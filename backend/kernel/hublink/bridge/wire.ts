// Shared wire constants, frame/head types, validation parsers and byte helpers
// for the Hublink L1 stream bridge (`backend/kernel/hublink/bridge.ts`).
import { MAX_FRAME_PAYLOAD } from '#shared/proto/hublink/frame.ts';
import type { ChannelOpen } from '../../channel.ts';

export const WINDOW = 8;
export const ACK_BYTES = 64 << 10;
export const ABNORMAL = 1006;
export const INTERNAL = 1011;
export const TOO_BIG = 1009;
export const MAX_MESSAGE = 64 << 20;
/** Maximum bytes per HTTP body `AUX_CHUNK` frame (<= 64 KiB, fitting in one L1 DATA frame). */
export const MAX_BODY_CHUNK = MAX_FRAME_PAYLOAD;
export const CLOSE_WAIT_MS = 5000;

export const AUX_JSON = 0;
export const AUX_TEXT = 1;
export const AUX_BYTES = 2;
export const AUX_CHUNK = 3;

export interface RequestHead {
  method: string;
  url: string;
  headers: [string, string][];
  body: boolean;
}

export interface ResponseHead {
  status: number;
  statusText: string;
  headers: [string, string][];
}

export interface ChannelHead {
  url: string;
  headers: [string, string][];
}

export type BridgeFrame =
  | { t: 'head'; head: ResponseHead }
  | { t: 'chunk'; data: Uint8Array }
  | { t: 'end' }
  | { t: 'error'; message: string }
  | { t: 'credit'; n: number }
  | { t: 'abort' };

export type ChannelControl =
  { t: 'open'; protocol: string } | { t: 'close'; code: number; reason: string } | { t: 'ack'; n: number } | { t: 'oversize' };

export interface StreamPort {
  post(msg: unknown): void;
  listen(message: (data: unknown) => void, closed: () => void): void;
  close(): void;
}

export type Upgrade = (open: ChannelOpen, opts?: { compress?: boolean }) => Response;

export interface HublinkChannelClient {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export const NULL_BODY = new Set([101, 103, 204, 205, 304]);
const utf8Encoder = new TextEncoder();
export const OVERSIZE_JSON = Buffer.from(JSON.stringify({ t: 'oversize' } satisfies ChannelControl), 'utf8');

export function later(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  const t = setTimeout(fn, ms);
  (t as { unref?: () => void }).unref?.();
  return t;
}

export function asBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(0);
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
