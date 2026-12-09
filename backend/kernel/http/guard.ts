// The guards every request passes (SECURITY.md):
//
//   - Host/Origin checks for desktop windows and authenticated hublink
//     sessions (DNS rebinding, cross-site WebSocket hijacking);
//   - each request's level from the hub's grants (app.ts, ../access);
//   - the audit log of security-relevant actions (../audit.ts).
//
// Requests reach a hub only from the desktop app's windows (over its stdio,
// in process) and over authenticated hublink sessions: no browser talks to a
// hub, so no loopback page, address or Fetch Metadata vouches for anything,
// and no reverse-proxy authentication or proxy secret header is accepted.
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

/** The parts of a request the guards look at. */
export interface RequestFacts {
  /** The Host header. */
  host: string;
  headers: Headers;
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
   * explicitly allowed origin (e.g. the desktop app's `https://<slug>.localhost`)
   * or, on a Noise-IK authenticated hublink session (authenticatedTransport),
   * a remote desktop window's own `https://<name>.localhost` matching the
   * request's Host. No other page, loopback or not, may use the hub. */
  originAllowed(origin: string, host: string, authenticatedTransport = false): boolean {
    if (origin === 'null') return false;
    const u = parseOrigin(origin);
    if (!u) return false;
    if (this.origins.has(originKey(u))) return true;
    return (
      authenticatedTransport &&
      u.protocol === 'https:' &&
      hostOnly(host).toLowerCase().endsWith('.localhost') &&
      u.host.toLowerCase() === host.toLowerCase()
    );
  }

  /** The request's Origin when it is explicitly trusted by this hub
   * (`allowedOrigins`), or "" otherwise; a request without an Origin header
   * has none. */
  trustedOrigin(r: RequestFacts): string {
    const origin = r.headers.get('Origin');
    return origin ? this.trustedOriginOf(origin) : '';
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
    if (!this.hostAllowed(r.host)) return 'host';
    const origin = r.headers.get('Origin');
    // A request without an Origin is the shell's own or a hublink client's;
    // one that carries a foreign Origin is refused.
    if (origin && !this.originAllowed(origin, r.host, opts?.authenticatedTransport === true)) return 'origin';
    return null;
  }
}
