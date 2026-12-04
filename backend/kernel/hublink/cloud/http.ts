// Cloud JSON HTTP client (with timeouts and Fail mapping) and default `ws` WebSocket adapter.
import { WebSocket as WsWebSocket, type RawData } from 'ws';
import { PairingErrorCode } from '#shared/proto/hublink/pairing.ts';
import { Fail } from '../../fail.ts';
import { normalizeCloudUrl } from '../listen.ts';
import { isRecord, type CloudFetch, type CloudWebSocketLike, type CloudWebSocketOptions } from './types.ts';

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

export function hubSignalingWsUrl(baseUrl: string, hubId: string): string {
  const norm = normalizeCloudUrl(baseUrl);
  const u = new URL(norm);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  const prefix = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '');
  u.pathname = `${prefix}/v1/signal/${encodeURIComponent(hubId)}`;
  return u.toString();
}

export function defaultWebSocketFactory(url: string, options?: CloudWebSocketOptions): CloudWebSocketLike {
  const ws = options?.headers ? new WsWebSocket(url, { headers: options.headers }) : new WsWebSocket(url);
  const adapter: CloudWebSocketLike = {
    get readyState() {
      return ws.readyState;
    },
    send(data: string) {
      ws.send(data);
    },
    close(code?: number, reason?: string) {
      try {
        if (code !== undefined) ws.close(code, reason);
        else ws.close();
      } catch {
        // ignore close on already-closing socket
      }
    },
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
  };
  ws.on('open', () => adapter.onopen?.());
  ws.on('message', (data) => adapter.onmessage?.({ data: rawDataToString(data) }));
  ws.on('error', (err) => adapter.onerror?.(err));
  ws.on('close', (code, reason) => adapter.onclose?.({ code, reason: reason.toString('utf8') }));
  return adapter;
}

export interface CloudRequestOptions {
  readonly method: string;
  readonly token?: string;
  readonly body?: unknown;
  readonly signal?: AbortSignal;
}

export class CloudHttpClient {
  private readonly fetchImpl: CloudFetch;
  private readonly timeoutMs: number;

  constructor(fetchImpl: CloudFetch, timeoutMs: number) {
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async rawFetchJson(baseUrl: string, path: string, opts: CloudRequestOptions): Promise<{ ok: boolean; status: number; body: unknown }> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    let payload: string | undefined;
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(opts.body);
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    const onExternalAbort = () => ac.abort();
    opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const res = await this.fetchImpl(`${normalizeCloudUrl(baseUrl)}${path}`, {
        method: opts.method,
        headers,
        ...(payload !== undefined ? { body: payload } : {}),
        signal: ac.signal,
      });
      const text = await res.text();
      let body: unknown = {};
      if (text.trim()) {
        try {
          body = JSON.parse(text);
        } catch {
          body = {};
        }
      }
      return { ok: res.ok, status: res.status, body };
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  async cloudJson<T = Record<string, unknown>>(baseUrl: string, path: string, opts: CloudRequestOptions): Promise<T> {
    let res: { ok: boolean; status: number; body: unknown };
    try {
      res = await this.rawFetchJson(baseUrl, path, opts);
    } catch (e) {
      throw new Fail('upstream_unreachable', 502, `cloud server unreachable: ${(e as Error).message}`);
    }
    if (res.ok) return res.body as T;

    const errCode = isRecord(res.body) && typeof res.body.error === 'string' ? res.body.error : `http_${res.status}`;
    const errMsg = isRecord(res.body) && typeof res.body.message === 'string' ? res.body.message : `cloud HTTP ${res.status}`;
    if (res.status === 401 || (res.status === 403 && errCode === 'account_disabled')) {
      throw new Fail('unauthenticated', 401, errMsg);
    }
    if (res.status === 404) {
      throw new Fail('not_found', 404, errMsg);
    }
    if (res.status === 409) {
      if (errCode === 'pairing_not_claimed') throw new Fail(PairingErrorCode.CodeNotClaimed, 409, errMsg);
      throw new Fail('conflict', 409, errMsg);
    }
    if (res.status === 410) {
      if (errCode === 'pairing_expired') throw new Fail(PairingErrorCode.CodeExpired, 410, errMsg);
      if (errCode === 'pairing_cancelled') throw new Fail('cancelled', 410, errMsg);
      throw new Fail('upstream_rejected', 410, errMsg);
    }
    if (res.status === 429) {
      throw new Fail('rate_limited', 429, errMsg);
    }
    if (res.status >= 400 && res.status < 500) {
      throw new Fail('upstream_rejected', res.status, errMsg);
    }
    throw new Fail('upstream_error', 502, errMsg);
  }
}
