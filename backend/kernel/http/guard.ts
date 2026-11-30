// The guards every request passes (SECURITY.md):
//
//   - Host/Origin checks for desktop windows and authenticated hublink
//     sessions (DNS rebinding, cross-site WebSocket hijacking);
//   - each request's level from the hub's grants (app.ts, ../access);
//   - CSP and framing headers on desktop UI pages;
//   - the audit log of security-relevant actions (../audit.ts).
//
// Headless hubs do not listen on TCP for browsers and accept no reverse-proxy
// authentication or proxy secret headers.
import { isIP } from 'node:net';

/** The host part of a Host header or host:port, without brackets. */
export function hostOnly(hostport: string): string {
  const m = /^\[([^\]]*)\](?::\d*)?$/.exec(hostport);
  if (m) return m[1];
  const i = hostport.lastIndexOf(':');
  // One colon: host:port; more: a bare IPv6 address.
  if (i >= 0 && hostport.indexOf(':') === i) return hostport.slice(0, i);
  return hostport;
}

const hasPort = (hostport: string) => (hostport.startsWith('[') ? /\]:/.test(hostport) : hostport.split(':').length === 2);

function isLoopbackIP(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return ip.startsWith('127.');
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === '::1' || s === '0:0:0:0:0:0:0:1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    return !!mapped && mapped[1].startsWith('127.');
  }
  return false;
}

/** localhost, a name under .localhost, or a loopback address. */
export function isLoopbackHost(h: string): boolean {
  h = h.toLowerCase();
  return h === 'localhost' || h.endsWith('.localhost') || isLoopbackIP(h);
}

/** A connection's remote address is a loopback one. */
export const isLoopbackAddr = (remote: string | undefined): boolean => !!remote && isLoopbackIP(hostOnly(remote));

/** The parts of a request the guards look at. */
export interface RequestFacts {
  method: string;
  /** The Host header. */
  host: string;
  headers: Headers;
  /** The connection's remote address; undefined in process (the desktop
   * app's built-in hub windows). */
  remote?: string;
}

/** The request comes from a program of the hub's own host talking to loopback
 * directly. */
export function sameHost(r: RequestFacts): boolean {
  return isLoopbackAddr(r.remote) && isLoopbackHost(hostOnly(r.host)) && !r.headers.get('X-Forwarded-For');
}

const parseOrigin = (o: string): URL | null => {
  try {
    const u = new URL(o);
    return u.host ? u : null;
  } catch {
    return null;
  }
};

/** scheme://host[:port] in lower case, as origins are serialized. */
const originKey = (u: URL) => `${u.protocol}//${u.host}`.toLowerCase();

export interface GuardOptions {
  /** Explicit origins (scheme://host[:port]) allowed to use the hub, e.g. the
   * desktop app's `https://<slug>.localhost`. */
  allowedOrigins?: readonly string[];
  /** Logs an allowedOrigins entry that is not a valid origin. */
  logger?: (line: string) => void;
}

/** The Host/Origin rules of one hub. */
export class Guard {
  private readonly origins = new Set<string>();
  private readonly hosts = new Set<string>();

  constructor(o: GuardOptions = {}) {
    for (const raw of o.allowedOrigins ?? []) {
      const u = parseOrigin(raw.replace(/\/+$/, ''));
      if (!u) {
        o.logger?.(`ignoring invalid allowed origin ${JSON.stringify(raw)}`);
        continue;
      }
      this.origins.add(originKey(u));
      this.hosts.add(u.hostname.replace(/^\[|\]$/g, '').toLowerCase());
    }
  }

  /** The Host is a loopback name or an allowed origin's host. */
  hostAllowed(host: string): boolean {
    const h = hostOnly(host).toLowerCase();
    return isLoopbackHost(h) || this.hosts.has(h);
  }

  /** Whether a request for host (its Host header) may carry origin: an
   * explicitly allowed origin (e.g. the desktop app's `https://<slug>.localhost`),
   * or a matching loopback origin on the same host and port. */
  originAllowed(origin: string, host: string): boolean {
    if (origin === 'null') return false;
    const u = parseOrigin(origin);
    if (!u) return false;
    if (this.origins.has(originKey(u))) return true;
    if (!isLoopbackHost(u.hostname.replace(/^\[|\]$/g, '')) || u.host.toLowerCase() !== host.toLowerCase()) return false;
    if (!hasPort(host)) return u.protocol === 'http:';
    return u.protocol === 'http:' || u.protocol === 'https:';
  }

  /** The request's Origin when it is explicitly trusted by this hub
   * (`allowedOrigins`), or "" otherwise. */
  trustedOrigin(r: RequestFacts): string {
    const origin = r.headers.get('Origin');
    if (!origin) {
      if ((r.method !== 'GET' && r.method !== 'HEAD') || r.headers.get('Sec-Fetch-Site') !== 'same-origin') return '';
      for (const scheme of ['http', 'https']) {
        const got = this.trustedOriginOf(`${scheme}://${r.host}`);
        if (got) return got;
      }
      return '';
    }
    return this.trustedOriginOf(origin);
  }

  private trustedOriginOf(origin: string): string {
    const u = parseOrigin(origin);
    if (!u) return '';
    const norm = originKey(u);
    return this.origins.has(norm) ? norm : '';
  }

  /** Why the guard refuses a request, or null when it passes.
   * authenticatedTransport is true for Noise-IK authenticated hublink sessions
   * (where `.localhost` HTTPS remote window origins match their own host). */
  check(r: RequestFacts, opts?: { authenticatedTransport?: boolean }): 'host' | 'origin' | null {
    const authTransport = opts?.authenticatedTransport === true;
    if (!this.hostAllowed(r.host)) return 'host';
    const origin = r.headers.get('Origin');
    // Same-origin GETs of static assets never carry a foreign Origin;
    // anything that does is refused.
    if (origin && !this.originAllowed(origin, r.host)) {
      if (authTransport && this.remoteLocalhostOriginAllowed(origin, r.host)) return null;
      return 'origin';
    }
    return null;
  }

  /** Allows `https://<hub>.localhost` matching Host `<hub>.localhost` on
   * Noise-authenticated hublink sessions (remote desktop windows). */
  private remoteLocalhostOriginAllowed(origin: string, host: string): boolean {
    if (origin === 'null') return false;
    const u = parseOrigin(origin);
    if (!u || u.protocol !== 'https:') return false;
    const h = hostOnly(host).toLowerCase();
    return h.endsWith('.localhost') && u.host.toLowerCase() === host.toLowerCase();
  }
}

/** Headers of every answer. Same-origin requests keep their Origin (a POST
 * under no-referrer would carry "Origin: null", which the guard refuses);
 * other sites get no referrer. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

/** The policy of the desktop UI shell. 'unsafe-inline' styles are needed by
 * React inline styles; scripts come only from our origin. 'wasm-unsafe-eval'
 * lets the page compile WebAssembly (the terminal emulator); it does not
 * allow eval or inline scripts. Browser panes and VS Code run in isolated
 * native WebContentsViews, so the UI shell frames only `'self'`. */
export function appCSP(): string {
  return (
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self'; " +
    "frame-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'"
  );
}
