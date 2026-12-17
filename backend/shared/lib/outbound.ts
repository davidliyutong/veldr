// Unified outbound HTTP(S) and WebSocket client layer.
//
// Every managed download, credentialed API call, and Cloud signaling socket
// routes through this module so one policy governs:
//   - Offline enforcement (--offline blocks managed external requests before DNS/IO)
//   - Corporate proxy selection (HTTPS_PROXY / HTTP_PROXY / ALL_PROXY + NO_PROXY
//     with CIDR, IPv6 brackets/ports, wildcards, and mandatory loopback bypass)
//   - Redirect safety (credentialed/metadata refuse redirects; artifacts follow
//     bounded hops with per-hop proxy re-evaluation, TLS downgrade refusal, and
//     cross-origin sensitive header stripping)
//   - Enterprise CA support (inherits NODE_EXTRA_CA_CERTS and optional explicit ca)
//
// Pure Node APIs + `ws` (no Bun.* / bun:* imports) so shared/ stays runtime-agnostic.
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import { connect as tlsConnect } from 'node:tls';
import { WebSocket as WsWebSocket, type RawData } from 'ws';
import { Fail } from './fail.ts';
import { isLoopbackIp, unwrapIpLiteral } from './ip.ts';
import { openProxyConnectTunnel, resolveProxy } from './proxy.ts';
import { discardResponse } from './response-body.ts';
import { shownURL } from './urls.ts';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_REDIRECT_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);
const DEFAULT_MAX_REDIRECTS = 5;

export type OutboundPolicy =
  | {
      /** Managed artifact/release downloads (resumable archives, models, runtimes, SDKs). */
      readonly kind: 'artifact';
      readonly offline?: boolean;
      readonly maxRedirects?: number;
    }
  | {
      /** Authenticated API calls (AI providers, Cloud HTTP, Usage subscription/renewal). */
      readonly kind: 'credentialed';
      readonly offline?: boolean;
      /** Allow loopback endpoints (e.g. local Ollama/LM Studio) even when offline is set. */
      readonly allowOfflineLoopback?: boolean;
    }
  | {
      /** Public unauthenticated metadata / registry lookups (no redirects, credentials omitted). */
      readonly kind: 'metadata';
      readonly offline?: boolean;
    };

export type OutboundFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface OutboundFetchOptions {
  readonly policy: OutboundPolicy;
  /** Environment for proxy/NO_PROXY lookup (defaults to live process.env per request). */
  readonly env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
  /** Optional explicit CA certificate(s) for TLS verification. */
  readonly ca?: string | Buffer;
  /** Underlying fetch transport (defaults to globalThis.fetch; injectable in tests). */
  readonly transport?: (input: string, init?: RequestInit) => Promise<Response>;
}

function readEnv(source?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv)): NodeJS.ProcessEnv {
  if (!source) return process.env;
  return typeof source === 'function' ? source() : source;
}

function isLoopbackUrl(u: URL): boolean {
  const host = (unwrapIpLiteral(u.hostname) ?? '').toLowerCase().replace(/\.$/, '');
  return host === 'localhost' || host.endsWith('.localhost') || isLoopbackIp(host);
}

function assertHttpUrl(input: string | URL): URL {
  let u: URL;
  try {
    u = input instanceof URL ? new URL(input.href) : new URL(input);
  } catch {
    throw new Fail('bad_url', 400, 'invalid outbound URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Fail('bad_url', 400, `unsupported URL scheme: ${u.protocol}`);
  }
  return u;
}

function cloneHeaders(input?: RequestInit['headers']): Headers {
  return new Headers(input ?? undefined);
}

function stripSensitiveHeaders(headers: Headers): void {
  for (const name of SENSITIVE_REDIRECT_HEADERS) headers.delete(name);
}

/** Creates a fetch-compatible function enforcing `opts.policy` (offline mode,
 * unified proxy/NO_PROXY + loopback bypass, and redirect safety). */
export function createOutboundFetch(opts: OutboundFetchOptions): OutboundFetch {
  const { policy } = opts;
  const maxRedirects = policy.kind === 'artifact' ? Math.max(0, policy.maxRedirects ?? DEFAULT_MAX_REDIRECTS) : 0;

  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? undefined;
    signal?.throwIfAborted();

    let current = assertHttpUrl(input);
    if (policy.offline) {
      const allowLoopback = policy.kind === 'credentialed' && Boolean(policy.allowOfflineLoopback) && isLoopbackUrl(current);
      if (!allowLoopback) {
        throw new Fail('offline', 400, 'outbound network requests are disabled in offline mode');
      }
    }

    const transport = opts.transport ?? ((url: string, reqInit?: RequestInit) => globalThis.fetch(url, reqInit));
    const useBunProxyOption = Boolean(process.versions.bun) || Boolean(opts.transport);

    const buildHopInit = (
      url: URL,
      method: string | undefined,
      headers: Headers,
      body: RequestInit['body'] | undefined,
      redirect: NonNullable<RequestInit['redirect']>,
    ): RequestInit => {
      const proxyDecision = resolveProxy(url, readEnv(opts.env));
      const base: Record<string, unknown> = {
        ...init,
        method,
        headers,
        redirect,
        ...(body === undefined ? {} : { body }),
        ...(policy.kind === 'artifact' || policy.kind === 'metadata' ? { credentials: 'omit' as const } : {}),
      };
      if (body === undefined) delete base.body;
      if (useBunProxyOption) {
        base.proxy = proxyDecision.mode === 'proxy' ? proxyDecision.url : false;
      }
      if (opts.ca !== undefined && url.protocol === 'https:') {
        base.tls = { rejectUnauthorized: true, ca: opts.ca };
      }
      return base as RequestInit;
    };

    // Credentialed and metadata policies never follow redirects.
    if (policy.kind === 'credentialed' || policy.kind === 'metadata') {
      const requestedRedirect = policy.kind === 'metadata' ? 'manual' : init?.redirect === 'manual' ? 'manual' : 'error';
      const headers = cloneHeaders(init?.headers);
      const res = await transport(current.href, buildHopInit(current, init?.method, headers, init?.body, requestedRedirect));
      const isRedirect = res.redirected || (res.status >= 300 && res.status < 400);
      if (isRedirect && requestedRedirect === 'error') {
        discardResponse(res);
        throw new Fail('redirect_refused', 502, `redirects are refused for ${shownURL(current.href)}`);
      }
      return res;
    }

    // Artifact policy: either explicit manual/error (no follow) or bounded hop-by-hop redirect loop.
    const requestedRedirect = init?.redirect ?? 'follow';
    let method = init?.method;
    let body = init?.body;
    const headers = cloneHeaders(init?.headers);

    if (requestedRedirect !== 'follow') {
      const res = await transport(current.href, buildHopInit(current, method, headers, body, requestedRedirect));
      if (requestedRedirect === 'error' && (res.redirected || (res.status >= 300 && res.status < 400))) {
        discardResponse(res);
        throw new Fail('redirect_refused', 502, `redirects are refused for ${shownURL(current.href)}`);
      }
      return res;
    }

    for (let hop = 0; ; hop++) {
      signal?.throwIfAborted();
      const res = await transport(current.href, buildHopInit(current, method, headers, body, 'manual'));
      if (!REDIRECT_STATUSES.has(res.status)) {
        return res;
      }
      const location = res.headers.get('location');
      discardResponse(res);
      if (!location) {
        throw new Fail('redirect_refused', 502, `redirect without location for ${shownURL(current.href)}`);
      }
      if (hop >= maxRedirects) {
        throw new Fail('redirect_refused', 502, `too many redirects for ${shownURL(current.href)}`);
      }
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new Fail('redirect_refused', 502, `invalid redirect location for ${shownURL(current.href)}`);
      }
      if (next.protocol !== 'http:' && next.protocol !== 'https:') {
        throw new Fail('redirect_refused', 502, `unsupported redirect scheme for ${shownURL(current.href)}`);
      }
      // Never allow an HTTPS download to downgrade to cleartext HTTP on redirect.
      if (current.protocol === 'https:' && next.protocol !== 'https:') {
        throw new Fail('redirect_refused', 502, `HTTPS to HTTP redirect downgrade refused for ${shownURL(current.href)}`);
      }
      if (next.username || next.password) {
        throw new Fail('redirect_refused', 502, `redirect URL with credentials refused for ${shownURL(current.href)}`);
      }
      if (next.origin !== current.origin) {
        stripSensitiveHeaders(headers);
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method && method.toUpperCase() === 'POST')) {
        method = 'GET';
        body = undefined;
      }
      current = next;
    }
  };
}

// ---- Proxy-aware WebSocket client (for Cloud signaling, etc.) ----

export interface OutboundWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: string | Uint8Array | ArrayBuffer }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
}

export interface OutboundWebSocketOptions {
  readonly headers?: Record<string, string>;
}

export interface ProxyWebSocketFactoryOptions {
  readonly env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
  readonly offline?: boolean;
  readonly maxPayload?: number;
  readonly handshakeTimeoutMs?: number;
  readonly ca?: string | Buffer | readonly (string | Buffer)[];
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function createTunnelAgent(
  targetUrl: URL,
  proxyUrl: string,
  opts: { timeoutMs: number; ca?: string | Buffer | readonly (string | Buffer)[] },
): http.Agent | https.Agent {
  const targetHost = unwrapIpLiteral(targetUrl.hostname) ?? targetUrl.hostname;
  const isSecure = targetUrl.protocol === 'wss:' || targetUrl.protocol === 'https:';
  const targetPort = targetUrl.port ? Number(targetUrl.port) : isSecure ? 443 : 80;
  const ca = opts.ca === undefined ? undefined : Array.isArray(opts.ca) ? [...opts.ca] : (opts.ca as string | Buffer);

  if (isSecure) {
    class ProxyHttpsAgent extends https.Agent {
      constructor() {
        super({ keepAlive: false });
      }
      override createConnection(_options: https.RequestOptions, callback?: (err: Error | null, stream: Duplex) => void): undefined {
        openProxyConnectTunnel({
          proxyUrl,
          targetHost,
          targetPort,
          timeoutMs: opts.timeoutMs,
          ca: opts.ca,
        }).then(
          (tunnel) => {
            const tlsSock = tlsConnect({
              socket: tunnel,
              servername: isIP(targetHost) ? undefined : targetHost,
              rejectUnauthorized: true,
              ...(ca !== undefined ? { ca } : {}),
            });
            callback?.(null, tlsSock);
          },
          (err: Error) => callback?.(err, undefined as unknown as Duplex),
        );
        return undefined;
      }
    }
    return new ProxyHttpsAgent();
  }

  class ProxyHttpAgent extends http.Agent {
    constructor() {
      super({ keepAlive: false });
    }
    override createConnection(_options: http.ClientRequestArgs, callback?: (err: Error | null, stream: Duplex) => void): undefined {
      openProxyConnectTunnel({
        proxyUrl,
        targetHost,
        targetPort,
        timeoutMs: opts.timeoutMs,
        ca: opts.ca,
      }).then(
        (tunnel) => callback?.(null, tunnel),
        (err: Error) => callback?.(err, undefined as unknown as Duplex),
      );
      return undefined;
    }
  }
  return new ProxyHttpAgent();
}

/** Creates a WebSocket factory that enforces offline mode, `followRedirects: false`,
 * and corporate HTTP(S) proxy CONNECT tunneling with NO_PROXY & loopback bypass. */
export function createProxyWebSocketFactory(
  factoryOpts: ProxyWebSocketFactoryOptions = {},
): (url: string, options?: OutboundWebSocketOptions) => OutboundWebSocketLike {
  const maxPayload = factoryOpts.maxPayload ?? 256 << 10;
  const handshakeTimeout = factoryOpts.handshakeTimeoutMs ?? 15_000;

  return (url: string, options?: OutboundWebSocketOptions): OutboundWebSocketLike => {
    if (factoryOpts.offline) {
      throw new Fail('offline', 400, 'outbound WebSocket connections are disabled in offline mode');
    }
    const parsed = new URL(url);
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      throw new Fail('bad_url', 400, `unsupported WebSocket scheme: ${parsed.protocol}`);
    }

    const decision = resolveProxy(parsed, readEnv(factoryOpts.env));
    let agent: http.Agent | https.Agent | undefined;
    if (decision.mode === 'proxy') {
      agent = createTunnelAgent(parsed, decision.url, { timeoutMs: handshakeTimeout, ca: factoryOpts.ca });
    }
    const ca =
      factoryOpts.ca === undefined ? undefined : Array.isArray(factoryOpts.ca) ? [...factoryOpts.ca] : (factoryOpts.ca as string | Buffer);

    const ws = new WsWebSocket(url, {
      headers: options?.headers,
      maxPayload,
      handshakeTimeout,
      followRedirects: false,
      ...(agent ? { agent } : ca !== undefined && parsed.protocol === 'wss:' ? { ca } : {}),
    });

    const destroyAgent = () => {
      if (agent) {
        try {
          agent.destroy();
        } catch {
          // ignore
        }
        agent = undefined;
      }
    };

    const adapter: OutboundWebSocketLike = {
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
    ws.on('error', (err) => {
      destroyAgent();
      adapter.onerror?.(err);
    });
    ws.on('close', (code, reason) => {
      destroyAgent();
      adapter.onclose?.({ code, reason: reason.toString('utf8') });
    });
    return adapter;
  };
}
