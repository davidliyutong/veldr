// Authoritative outbound proxy environment parsing, NO_PROXY matching
// (domains, wildcards, ports, IPv4/IPv6 literals and CIDRs, mandatory loopback
// bypass), credential redaction, and HTTP CONNECT tunneling.
//
// Pure Node APIs only (no Bun.* / bun:*) so shared/ stays runtime-agnostic.
// Neither Bun's nor Node's fetch skips loopback automatically when HTTP_PROXY
// or ALL_PROXY is set without NO_PROXY, and `ws` ignores proxy environment
// variables altogether; callers route through `resolveProxy` / `outbound.ts`
// so every outbound transport applies one policy.
import http from 'node:http';
import { isIP, connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { isLoopbackIp, parseIpv4, parseIpv6, unwrapIpLiteral, type Ipv4Octets, type Ipv6Groups } from './ip.ts';
import { shownURL } from './urls.ts';

/** What NO_PROXY always holds for the hub: loopback. */
export const LOOPBACK = ['localhost', '.localhost', '127.0.0.1', '::1'];

/** Maximum bytes accepted for a proxy CONNECT response header block. */
const MAX_CONNECT_HEAD_BYTES = 16 << 10;

export type ProxySource = 'https_proxy' | 'http_proxy' | 'all_proxy';

export type ProxyResolution =
  | { readonly mode: 'direct'; readonly reason: 'no_proxy_configured' | 'loopback' | 'no_proxy_match' }
  | { readonly mode: 'proxy'; readonly url: string; readonly redactedUrl: string; readonly source: ProxySource };

function readEnvTrimmed(env: NodeJS.ProcessEnv, key: string): string {
  const lower = (env[key.toLowerCase()] ?? '').trim();
  if (lower) return lower;
  return (env[key] ?? '').trim();
}

/** Merges NO_PROXY rules with mandatory loopback exclusions (case-insensitive dedupe). */
function mergeLoopbackNoProxy(rawNoProxy: string): string {
  const list = rawNoProxy
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set(list.map((s) => s.toLowerCase()));
  for (const l of LOOPBACK) {
    if (!seen.has(l)) {
      list.push(l);
      seen.add(l);
    }
  }
  return list.join(',');
}

/** The proxy settings of env (upper or lower case, lower first as curl and
 * Node read them), with loopback added to NO_PROXY; {} without a proxy. */
export function proxyEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const http_ = readEnvTrimmed(env, 'HTTP_PROXY');
  const https_ = readEnvTrimmed(env, 'HTTPS_PROXY');
  const all_ = readEnvTrimmed(env, 'ALL_PROXY');
  if (!http_ && !https_ && !all_) return {};
  const no = mergeLoopbackNoProxy(readEnvTrimmed(env, 'NO_PROXY'));
  return {
    ...(http_ ? { HTTP_PROXY: http_ } : {}),
    ...(https_ ? { HTTPS_PROXY: https_ } : {}),
    ...(all_ ? { ALL_PROXY: all_ } : {}),
    NO_PROXY: no,
  };
}

/** Ensures child download tools (`curl`, `wget`) inherit mandatory loopback
 * NO_PROXY exclusions whenever proxy variables are set in `env`. */
export function subprocessProxyEnv(env: Record<string, string>): Record<string, string> {
  const p = proxyEnv(env);
  if (!p.NO_PROXY) return env;
  return {
    ...env,
    NO_PROXY: p.NO_PROXY,
    no_proxy: p.NO_PROXY,
  };
}

/** In Node, sets this process's fetch and global agents to the proxy of
 * env (proxyEnv); whether it did. Bun needs nothing (outbound.ts passes an
 * explicit per-request proxy option). */
export function useEnvProxy(env: NodeJS.ProcessEnv = process.env): boolean {
  const set = (http as { setGlobalProxyFromEnv?: (env: Record<string, string>) => unknown }).setGlobalProxyFromEnv;
  if (process.versions.bun || typeof set !== 'function') return false;
  const p = proxyEnv(env);
  if (!p.HTTP_PROXY && !p.HTTPS_PROXY && !p.ALL_PROXY) return false;
  // Node's setGlobalProxyFromEnv inspects HTTP_PROXY and HTTPS_PROXY; map a
  // valid http(s) ALL_PROXY into any missing protocol slot.
  const nodeEnv: Record<string, string> = { NO_PROXY: p.NO_PROXY };
  const allHttp = p.ALL_PROXY && isSupportedHttpProxyUrl(p.ALL_PROXY) ? p.ALL_PROXY : '';
  const httpProxy = p.HTTP_PROXY || allHttp;
  const httpsProxy = p.HTTPS_PROXY || allHttp;
  if (!httpProxy && !httpsProxy) return false;
  if (httpProxy) nodeEnv.HTTP_PROXY = httpProxy;
  if (httpsProxy) nodeEnv.HTTPS_PROXY = httpsProxy;
  set(nodeEnv);
  return true;
}

/** Strips proxy credentials, query and fragment so proxy URLs are safe for
 * logs and error messages. */
export function redactProxyUrl(proxyUrl: string): string {
  return shownURL(proxyUrl);
}

function isSupportedHttpProxyUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.hostname);
  } catch {
    return false;
  }
}

function defaultPortForProtocol(protocol: string): string {
  return protocol === 'http:' || protocol === 'ws:' ? '80' : '443';
}

function isLoopbackName(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost') || isLoopbackIp(host);
}

function ipv4ToUint32(o: Ipv4Octets): number {
  return (((o[0] << 24) >>> 0) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
}

function matchIpv4Cidr(addr: Ipv4Octets, cidrBase: Ipv4Octets, prefixLen: number): boolean {
  if (!Number.isInteger(prefixLen) || prefixLen < 0 || prefixLen > 32) return false;
  if (prefixLen === 0) return true;
  const mask = (0xffffffff << (32 - prefixLen)) >>> 0;
  return (ipv4ToUint32(addr) & mask) === (ipv4ToUint32(cidrBase) & mask);
}

function matchIpv6Cidr(addr: Ipv6Groups, cidrBase: Ipv6Groups, prefixLen: number): boolean {
  if (!Number.isInteger(prefixLen) || prefixLen < 0 || prefixLen > 128) return false;
  let remaining = prefixLen;
  for (let i = 0; i < 8; i++) {
    if (remaining <= 0) return true;
    const bits = Math.min(16, remaining);
    const mask = (0xffff << (16 - bits)) & 0xffff;
    if ((addr[i]! & mask) !== (cidrBase[i]! & mask)) return false;
    remaining -= bits;
  }
  return true;
}

/** Parses one NO_PROXY entry into its host/CIDR token and optional port.
 * Bare IPv6 literals (with or without `/prefix`) name the full address without
 * a port; brackets `[...]` separate an IPv6 address or CIDR from `:port`. */
function parseNoProxyRule(rawRule: string): { host: string; port?: string; bracketed: boolean } | null {
  const rule = rawRule.trim();
  if (!rule) return null;
  if (rule === '*') return { host: '*', bracketed: false };
  if (rule.startsWith('[')) {
    const close = rule.indexOf(']');
    if (close < 0) return null;
    const inside = rule.slice(1, close).toLowerCase();
    const rest = rule.slice(close + 1);
    if (!inside) return null;
    if (!rest) return { host: inside, bracketed: true };
    const portMatch = /^:(\d+)$/.exec(rest);
    if (!portMatch) return null;
    return { host: inside, port: portMatch[1], bracketed: true };
  }
  const firstColon = rule.indexOf(':');
  const lastColon = rule.lastIndexOf(':');
  // Multiple colons without brackets => bare IPv6 literal or IPv6 CIDR (no port).
  if (firstColon !== lastColon) {
    return { host: rule.toLowerCase(), bracketed: false };
  }
  if (firstColon >= 0) {
    const portPart = rule.slice(firstColon + 1);
    if (!/^\d+$/.test(portPart)) return null;
    const hostPart = rule.slice(0, firstColon).toLowerCase();
    return hostPart ? { host: hostPart, port: portPart, bracketed: false } : null;
  }
  return { host: rule.toLowerCase(), bracketed: false };
}

/** Whether `origin` is excluded from proxying by `noProxy` (or is loopback).
 * Supports `*`, domains, `.domain`, `*.domain`, optional `:port` (with
 * protocol-aware default port), IPv4/IPv6 literals (bare or bracketed), and
 * IPv4/IPv6 CIDR blocks (`10.0.0.0/8`, `fc00::/7`, `[2606:4700::/32]:443`). */
export function matchesNoProxy(origin: URL, noProxy: string): boolean {
  const host = (unwrapIpLiteral(origin.hostname) ?? '').toLowerCase().replace(/\.$/, '');
  if (!host) return false;
  if (isLoopbackName(host)) return true;

  const targetPort = origin.port || defaultPortForProtocol(origin.protocol);
  const targetV4 = parseIpv4(host);
  const targetV6 = targetV4 ? null : parseIpv6(host, { allowZone: false });

  for (const rawRule of noProxy.split(',')) {
    const parsed = parseNoProxyRule(rawRule);
    if (!parsed) continue;
    if (parsed.port && parsed.port !== targetPort) continue;
    const name = parsed.host;
    if (name === '*') return true;

    // CIDR match (IPv4 or IPv6)
    const slash = name.indexOf('/');
    if (slash >= 0) {
      const baseStr = name.slice(0, slash);
      const prefixStr = name.slice(slash + 1);
      if (!/^\d{1,3}$/.test(prefixStr)) continue;
      const prefixLen = Number(prefixStr);
      if (targetV4) {
        const baseV4 = parseIpv4(baseStr);
        if (baseV4 && matchIpv4Cidr(targetV4, baseV4, prefixLen)) return true;
      } else if (targetV6) {
        const baseV6 = parseIpv6(baseStr, { allowZone: false });
        if (baseV6 && matchIpv6Cidr(targetV6, baseV6, prefixLen)) return true;
      }
      continue;
    }

    if (targetV6) {
      const groups = parseIpv6(name, { allowZone: false });
      if (groups && groups.every((part, i) => part === targetV6[i])) return true;
      continue;
    }

    if (parsed.bracketed) continue;

    if (targetV4) {
      const ruleV4 = parseIpv4(name);
      if (ruleV4 && ruleV4.every((part, i) => part === targetV4[i])) return true;
      continue;
    }

    const suffix = name.replace(/^\*?\./, '').replace(/\.$/, '');
    if (suffix && (host === suffix || (!isIP(host) && host.endsWith('.' + suffix)))) return true;
  }
  return false;
}

/** Resolves the proxy decision for `target` under `env`.
 * - Loopback hosts always resolve to `direct`.
 * - `https:` / `wss:` prefer `HTTPS_PROXY`, then `ALL_PROXY`, then `HTTP_PROXY`.
 * - `http:` / `ws:` prefer `HTTP_PROXY`, then `ALL_PROXY` (never `HTTPS_PROXY`).
 * - Throws a sanitized error if a matching explicit proxy has an invalid URL or
 *   unsupported scheme (fail closed so traffic never silently bypasses proxy). */
export function resolveProxy(target: string | URL, env: NodeJS.ProcessEnv = process.env): ProxyResolution {
  const origin = target instanceof URL ? target : new URL(target);
  const host = (unwrapIpLiteral(origin.hostname) ?? '').toLowerCase().replace(/\.$/, '');
  if (host && isLoopbackName(host)) {
    return { mode: 'direct', reason: 'loopback' };
  }

  const p = proxyEnv(env);
  let selected: { url: string; source: ProxySource } | undefined;
  if (origin.protocol === 'https:' || origin.protocol === 'wss:') {
    if (p.HTTPS_PROXY) selected = { url: p.HTTPS_PROXY, source: 'https_proxy' };
    else if (p.ALL_PROXY) selected = { url: p.ALL_PROXY, source: 'all_proxy' };
    else if (p.HTTP_PROXY) selected = { url: p.HTTP_PROXY, source: 'http_proxy' };
  } else if (origin.protocol === 'http:' || origin.protocol === 'ws:') {
    if (p.HTTP_PROXY) selected = { url: p.HTTP_PROXY, source: 'http_proxy' };
    else if (p.ALL_PROXY) selected = { url: p.ALL_PROXY, source: 'all_proxy' };
  } else {
    return { mode: 'direct', reason: 'no_proxy_configured' };
  }

  if (!selected) return { mode: 'direct', reason: 'no_proxy_configured' };
  if (matchesNoProxy(origin, p.NO_PROXY)) return { mode: 'direct', reason: 'no_proxy_match' };

  let parsed: URL;
  try {
    parsed = new URL(selected.url);
  } catch {
    throw new Error('invalid proxy URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
    throw new Error('unsupported proxy');
  }
  return {
    mode: 'proxy',
    url: selected.url,
    redactedUrl: redactProxyUrl(selected.url),
    source: selected.source,
  };
}

/** Builds a `Basic` Proxy-Authorization header value from proxy URL credentials,
 * or undefined when the proxy URL carries no credentials. */
export function proxyAuthHeader(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const user = decodeURIComponent(proxyUrl.username);
  const pass = decodeURIComponent(proxyUrl.password);
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

export interface ProxyConnectOptions {
  readonly proxyUrl: string;
  readonly targetHost: string;
  readonly targetPort: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly ca?: string | Buffer | readonly (string | Buffer)[];
}

function formatAuthorityHost(host: string): string {
  const clean = unwrapIpLiteral(host) ?? host;
  return clean.includes(':') ? `[${clean}]` : clean;
}

/** Opens an HTTP `CONNECT` tunnel through an `http:` or `https:` proxy to
 * `targetHost:targetPort`. Never leaks proxy credentials in errors. */
export function openProxyConnectTunnel(opts: ProxyConnectOptions): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(opts.signal.reason ?? new Error('proxy connect aborted'));
      return;
    }

    let proxy: URL;
    try {
      proxy = new URL(opts.proxyUrl);
    } catch {
      reject(new Error('invalid proxy URL'));
      return;
    }
    if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
      reject(new Error('unsupported proxy'));
      return;
    }
    const proxyHost = unwrapIpLiteral(proxy.hostname);
    if (!proxyHost) {
      reject(new Error('invalid proxy URL'));
      return;
    }
    const proxyPort = proxy.port ? Number(proxy.port) : proxy.protocol === 'https:' ? 443 : 80;
    const authority = `${formatAuthorityHost(opts.targetHost)}:${opts.targetPort}`;
    const auth = proxyAuthHeader(proxy);

    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let socket: Socket | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      opts.signal?.removeEventListener('abort', onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket?.destroy();
      reject(err);
    };
    const onAbort = () => fail(opts.signal?.reason instanceof Error ? opts.signal.reason : new Error('proxy connect aborted'));

    opts.signal?.addEventListener('abort', onAbort, { once: true });
    if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
      timer = setTimeout(() => fail(new Error(`proxy CONNECT timed out (${redactProxyUrl(opts.proxyUrl)})`)), opts.timeoutMs);
      (timer as { unref?: () => void }).unref?.();
    }

    const sendConnect = () => {
      const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`, 'Proxy-Connection: Keep-Alive'];
      if (auth) lines.push(`Proxy-Authorization: ${auth}`);
      lines.push('', '');
      socket!.write(lines.join('\r\n'));
    };

    try {
      if (proxy.protocol === 'https:') {
        const ca = opts.ca === undefined ? undefined : Array.isArray(opts.ca) ? [...opts.ca] : (opts.ca as string | Buffer);
        socket = tlsConnect(
          {
            host: proxyHost,
            port: proxyPort,
            servername: isIP(proxyHost) ? undefined : proxyHost,
            rejectUnauthorized: true,
            ...(ca !== undefined ? { ca } : {}),
          },
          sendConnect,
        );
      } else {
        socket = netConnect({ host: proxyHost, port: proxyPort }, sendConnect);
      }
    } catch {
      fail(new Error(`proxy connection failed (${redactProxyUrl(opts.proxyUrl)})`));
      return;
    }

    let head: Buffer = Buffer.alloc(0);
    const onReadable = () => {
      for (;;) {
        const chunk = socket!.read() as Buffer | null;
        if (chunk === null) return;
        head = head.length ? Buffer.concat([head, chunk]) : chunk;
        const end = head.indexOf('\r\n\r\n');
        if (end < 0) {
          if (head.length > MAX_CONNECT_HEAD_BYTES) {
            fail(new Error('proxy CONNECT response header too large'));
            return;
          }
          continue;
        }
        const statusLine = head.subarray(0, head.indexOf('\r\n')).toString('latin1');
        const m = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(statusLine);
        const status = m ? Number(m[1]) : 0;
        if (status < 200 || status >= 300) {
          fail(new Error(`proxy CONNECT failed: HTTP ${status || 'invalid'}`));
          return;
        }
        const rest = head.subarray(end + 4);
        socket!.off('readable', onReadable);
        socket!.off('error', onError);
        socket!.off('close', onClose);
        socket!.off('end', onEnd);
        if (rest.length > 0) socket!.unshift(rest);
        settled = true;
        cleanup();
        resolve(socket!);
        return;
      }
    };
    const onError = () => fail(new Error(`proxy connection failed (${redactProxyUrl(opts.proxyUrl)})`));
    const onClose = () => fail(new Error(`proxy closed connection before CONNECT completed (${redactProxyUrl(opts.proxyUrl)})`));
    const onEnd = () => fail(new Error(`proxy ended connection before CONNECT completed (${redactProxyUrl(opts.proxyUrl)})`));

    socket.on('readable', onReadable);
    socket.on('error', onError);
    socket.on('close', onClose);
    socket.on('end', onEnd);
  });
}
