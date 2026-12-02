import { CloudError } from '../types';

export interface OutboundUrlOptions {
  /** Allow http:// and https:// on exact loopback hosts (127.0.0.1, localhost, [::1]) for local dev/tests only. */
  allowLoopbackHttp?: boolean;
  /** Reject query strings and fragments (e.g. OIDC issuer URLs). */
  rejectQueryOrFragment?: boolean;
  /** Machine error code for thrown CloudError (default: 'unsafe_outbound_url'). */
  errorCode?: string;
  /** HTTP status code for thrown CloudError (default: 400). */
  status?: number;
  /** Human-readable label for error messages (default: 'URL'). */
  label?: string;
}

const MAX_OUTBOUND_URL_LEN = 2048;

function parseIpv4(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return null;
  return [a, b, c, d];
}

function isBlockedIpv4(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 ("this network")
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / RFC 6598)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv6(raw: string): number[] | null {
  let addr = raw;
  if (addr.includes('%')) return null; // Reject scoped zone IDs

  // Convert trailing embedded IPv4 dotted quad (e.g. ::ffff:127.0.0.1) into two hex groups.
  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':');
    if (lastColon < 0) return null;
    const v4 = parseIpv4(addr.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;

  let parts: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    parts = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    parts = addr.split(':');
    if (parts.length !== 8) return null;
  }

  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

function isBlockedIpv6Groups(g: number[]): boolean {
  const g0 = g[0]!;
  const g1 = g[1]!;
  const g2 = g[2]!;
  const g3 = g[3]!;
  const g4 = g[4]!;
  const g5 = g[5]!;
  const g6 = g[6]!;
  const g7 = g[7]!;

  // ::/96 covers unspecified (::), loopback (::1), and deprecated IPv4-compatible addresses (::127.0.0.1).
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
  // ::ffff:0:0/96 IPv4-mapped IPv6 addresses (e.g. [::ffff:127.0.0.1] normalized to [::ffff:7f00:1]).
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) return true;
  // ::ffff:0:0:0/96 IPv4-translated addresses.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return true;
  // fc00::/7 Unique Local Addresses (ULA).
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local and fec0::/10 deprecated site-local.
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8 multicast.
  if ((g0 & 0xff00) === 0xff00) return true;
  // 100::/64 discard-only prefix.
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // 64:ff9b::/96 (NAT64 well-known prefix) and 64:ff9b:1::/48 (local-use NAT64).
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 0x0001) return true;
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isBlockedIpv4(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
    }
  }
  // 2002::/16 (6to4) carrying an embedded private/internal IPv4 address.
  if (g0 === 0x2002) {
    return isBlockedIpv4(g1 >> 8, g1 & 0xff, g2 >> 8, g2 & 0xff);
  }
  // 2001:0000::/32 (Teredo).
  if (g0 === 0x2001 && g1 === 0x0000) return true;
  return false;
}

export function isExactLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.+$/, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
}

export function isBlockedOutboundHost(hostname: string): boolean {
  const raw = hostname.toLowerCase();
  if (raw.includes('..')) return true;
  const host = raw.replace(/\.+$/, '');
  if (!host) return true;

  // IPv6 literal (WHATWG URL keeps square brackets around IPv6 hostnames).
  if ((host.startsWith('[') && host.endsWith(']')) || host.includes(':')) {
    const inner = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    const groups = parseIpv6(inner);
    if (!groups) return true; // fail closed on unparseable IPv6
    return isBlockedIpv6Groups(groups);
  }

  // IPv4 literal (WHATWG URL canonicalizes octal/hex/decimal IPv4 to dotted quad).
  const v4 = parseIpv4(host);
  if (v4) {
    return isBlockedIpv4(v4[0], v4[1], v4[2], v4[3]);
  }

  // Hostname checks: block localhost, mDNS .local, cloud .internal, and single-label internal names.
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  if (!host.includes('.')) {
    return true;
  }
  return false;
}

/**
 * Validates an outbound server-side URL against SSRF, cleartext transport, and
 * embedded credentials. Requires `https:` on non-private/non-loopback hosts unless
 * `allowLoopbackHttp` is explicitly enabled for exact loopback (`127.0.0.1`,
 * `localhost`, `[::1]`) in local development/tests.
 */
export function assertSafeOutboundUrl(rawUrl: string, options?: OutboundUrlOptions): URL {
  const code = options?.errorCode ?? 'unsafe_outbound_url';
  const status = options?.status ?? 400;
  const label = options?.label ?? 'URL';

  if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > MAX_OUTBOUND_URL_LEN || /[\u0000-\u001f\u007f]/.test(rawUrl)) {
    throw new CloudError(status, code, `${label} is invalid`);
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new CloudError(status, code, `${label} is malformed`);
  }

  if (parsed.username || parsed.password) {
    throw new CloudError(status, code, `${label} must not contain credentials`);
  }

  if (options?.rejectQueryOrFragment && (parsed.search || parsed.hash)) {
    throw new CloudError(status, code, `${label} must not contain query parameters or fragments`);
  }

  const rawHost = parsed.hostname.toLowerCase();
  if (!rawHost || rawHost.includes('..')) {
    throw new CloudError(status, code, `${label} must have a valid host`);
  }
  const host = rawHost.replace(/\.+$/, '');
  if (!host) {
    throw new CloudError(status, code, `${label} must have a valid host`);
  }

  if (options?.allowLoopbackHttp && isExactLoopbackHost(host)) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new CloudError(status, code, `${label} must use http or https`);
    }
    return parsed;
  }

  if (parsed.protocol !== 'https:') {
    throw new CloudError(status, code, `${label} must use https`);
  }

  if (isBlockedOutboundHost(host)) {
    throw new CloudError(status, code, `${label} must not target private, internal, or loopback addresses`);
  }

  return parsed;
}
