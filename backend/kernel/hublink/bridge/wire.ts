// Shared wire constants, frame/head types, validation parsers and byte helpers
// for the Hublink L1 stream bridge (`backend/kernel/hublink/bridge.ts`).
import type { BridgeFrame, ChannelControl, ChannelHead, RequestHead } from '#shared/proto/hublink/bridgewire.ts';
import { MAX_FRAME_PAYLOAD } from '#shared/proto/hublink/frame.ts';
import type { ChannelOpen } from '../../channel.ts';

export {
  ABNORMAL,
  ACK_BYTES,
  AUX_BYTES,
  AUX_CHUNK,
  AUX_JSON,
  AUX_TEXT,
  CLOSE_WAIT_MS,
  INTERNAL,
  MAX_MESSAGE,
  TOO_BIG,
  WINDOW,
  asBytes,
  type BridgeFrame,
  type ChannelControl,
  type ChannelHead,
  type Port as StreamPort,
  type RequestHead,
  type ResponseHead,
} from '#shared/proto/hublink/bridgewire.ts';

/** Maximum bytes per HTTP body `AUX_CHUNK` frame (<= 64 KiB, fitting in one L1 DATA frame). */
export const MAX_BODY_CHUNK = MAX_FRAME_PAYLOAD;

export type Upgrade = (open: ChannelOpen, opts?: { compress?: boolean }) => Response;

export interface HublinkChannelClient {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export const NULL_BODY = new Set([101, 103, 204, 205, 304]);
const utf8Encoder = new TextEncoder();

export function later(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  const t = setTimeout(fn, ms);
  (t as { unref?: () => void }).unref?.();
  return t;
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
