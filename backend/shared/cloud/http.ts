// Cloud JSON HTTP client (with timeouts and Fail mapping) and default `ws` WebSocket adapter.
import {
  createOutboundFetch,
  createProxyWebSocketFactory,
  type OutboundWebSocketLike as CloudWebSocketLike,
  type OutboundWebSocketOptions as CloudWebSocketOptions,
} from '../lib/outbound.ts';
import { CloudApiError } from './lease.ts';
import { cloudRequest } from '../lib/cloud-http.ts';
import { PairingErrorCode } from '../proto/pairing/request.ts';
import { Fail } from '../lib/fail.ts';
import { normalizeCloudUrl, type RemoteCloudUser } from '../../../packages/hub-contract/src/remote.ts';

export type { CloudWebSocketLike, CloudWebSocketOptions };
export type CloudFetch = (input: string, init?: RequestInit) => Promise<Response>;
export type CloudWebSocketFactory = (url: string, options?: CloudWebSocketOptions) => CloudWebSocketLike;
export interface CloudSession {
  readonly url: string;
  readonly token: string;
  readonly user: RemoteCloudUser;
  readonly savedAt: number;
}
export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function cloudNetwork(opts: {
  fetch?: CloudFetch;
  createWebSocket?: CloudWebSocketFactory;
  offline?: boolean;
  env?: NodeJS.ProcessEnv;
  httpTimeoutMs?: number;
}) {
  const { offline, env } = opts;
  const fetchImpl = opts.fetch ?? createOutboundFetch({ policy: { kind: 'credentialed', offline }, env });
  return {
    http: new CloudHttpClient(fetchImpl, Math.max(100, opts.httpTimeoutMs ?? 15000)),
    createWs: opts.createWebSocket ?? createProxyWebSocketFactory({ env, offline }),
  };
}

export function hubSignalingWsUrl(baseUrl: string, hubId: string): string {
  const norm = normalizeCloudUrl(baseUrl);
  const u = new URL(norm);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  const prefix = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '');
  u.pathname = `${prefix}/v1/signal/${encodeURIComponent(hubId)}`;
  return u.toString();
}

export function openSignalSocket(create: CloudWebSocketFactory, baseUrl: string, hubId: string, ticket: string) {
  return create(hubSignalingWsUrl(baseUrl, hubId), { headers: { 'X-Signaling-Ticket': ticket } });
}

export function signalingTicket(
  http: CloudHttpClient,
  creds: Pick<CloudSession, 'url' | 'token'>,
  hubId: string,
  signal: AbortSignal,
  deviceId?: string,
) {
  const send = deviceId ? http.clientJson.bind(http) : http.cloudJson.bind(http);
  return send<Record<string, unknown>>(creds.url, '/v1/signal/tickets', {
    method: 'POST',
    token: creds.token,
    signal,
    body: deviceId ? { hubId, role: 'client', deviceId, requirePairing: true } : { hubId, role: 'hub' },
  });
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

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    if (!path.startsWith('/')) throw new Error('Invalid Cloud request path');
    return cloudRequest(
      this.fetchImpl,
      normalizeCloudUrl(baseUrl) + path,
      {
        method: opts.method,
        headers,
        ...(payload !== undefined ? { body: payload } : {}),
      },
      signal,
      'control',
    );
  }

  async clientJson<T = Record<string, unknown>>(url: string, path: string, opts: CloudRequestOptions): Promise<T> {
    const res = await this.rawFetchJson(url, path, opts);
    opts.signal?.throwIfAborted();
    if (!res.ok)
      throw new CloudApiError(res.status, isRecord(res.body) && typeof res.body.error === 'string' ? res.body.error : 'cloud_unreachable');
    return res.body as T;
  }

  async cloudJson<T = Record<string, unknown>>(baseUrl: string, path: string, opts: CloudRequestOptions): Promise<T> {
    let res: { ok: boolean; status: number; body: unknown };
    try {
      res = await this.rawFetchJson(baseUrl, path, opts);
    } catch {
      throw new Fail('upstream_unreachable', 502, 'cloud server unreachable');
    }
    if (res.ok) return res.body as T;

    const errCode = isRecord(res.body) && typeof res.body.error === 'string' ? res.body.error : `http_${res.status}`;
    const errMsg = `cloud HTTP ${res.status}`;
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
