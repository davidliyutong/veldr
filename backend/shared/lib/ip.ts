// Pure-JS IP and hostname classification shared across backend, cloud
// (Cloudflare Workers without nodejs_compat), and desktop: single source of
// truth for IPv4/IPv6 parsing, loopback detection, private/reserved CIDR
// matching, and SSRF host guards.

/** Valid RFC 4007 IPv6 zone identifier characters (non-empty). */
const ZONE_ID_RE = /^[A-Za-z0-9._-]+$/;

/** Canonical 4-octet IPv4 tuple. */
export type Ipv4Octets = readonly [number, number, number, number];

/** Canonical 8-group IPv6 tuple (each 16-bit unsigned integer). */
export type Ipv6Groups = readonly [number, number, number, number, number, number, number, number];

export interface ParseIpv6Options {
  /** Whether to accept valid RFC 4007 `%zone` suffixes (default: false). */
  allowZone?: boolean;
}

export interface IpClassifyOptions {
  /** Treat all IPv4-mapped (`::ffff:0:0/96`), IPv4-compatible (`::/96`), and
   * IPv4-translated (`::ffff:0:0:0/96`) addresses as non-public regardless of
   * the embedded IPv4 address (default: true). When false, embedded IPv4
   * addresses in those prefixes are classified by `isPrivateOrReservedIpv4`. */
  blockAllIpv4Mapped?: boolean;
  /** Treat the entire well-known NAT64 prefix (`64:ff9b::/96`) as non-public
   * rather than inspecting its embedded IPv4 address (default: false). */
  blockAllNat64?: boolean;
}

export interface NonPublicHostOptions extends IpClassifyOptions {
  /** Treat single-label hostnames without dots (e.g. `intranet`, `metadata`)
   * as non-public (default: true). */
  blockSingleLabel?: boolean;
  /** Treat `.internal` and `metadata` hostnames as non-public (default: true). */
  blockInternalNames?: boolean;
}

/** Parses a strict canonical dotted-quad IPv4 address (rejecting leading zeros
 * such as `0177.0.0.1` so octal strings are never misread as decimal). */
export function parseIpv4(raw: string): Ipv4Octets | null {
  const parts = raw.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    if (p.length > 1 && p[0] === '0') return null;
    const n = Number(p);
    if (n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

/** Parses an IPv6 address (without surrounding brackets) into its eight 16-bit
 * groups, supporting `::` compression and trailing dotted IPv4 quads (e.g.
 * `::ffff:127.0.0.1`). Rejects `%zone` suffixes unless `allowZone: true`. */
export function parseIpv6(raw: string, opts: ParseIpv6Options = {}): Ipv6Groups | null {
  let addr = raw;
  const pct = addr.indexOf('%');
  if (pct >= 0) {
    if (!opts.allowZone) return null;
    const zone = addr.slice(pct + 1);
    if (!ZONE_ID_RE.test(zone)) return null;
    addr = addr.slice(0, pct);
  }
  if (!addr || !addr.includes(':')) return null;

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
  return [groups[0]!, groups[1]!, groups[2]!, groups[3]!, groups[4]!, groups[5]!, groups[6]!, groups[7]!];
}

/** Strips `[...]` around an IPv6 literal. Returns `null` when brackets are
 * malformed or wrap a non-IPv6 string (such as `[127.0.0.1]`). */
export function unwrapIpLiteral(host: string): string | null {
  if (host.startsWith('[') && host.endsWith(']')) {
    const inner = host.slice(1, -1);
    if (!inner.includes(':') || inner.includes('[') || inner.includes(']')) return null;
    return inner;
  }
  if (host.includes('[') || host.includes(']')) return null;
  return host;
}

/** Whether a 4-octet IPv4 address belongs to a local/private network where
 * cleartext `http://` endpoints (such as local Ollama/LM Studio) may listen:
 * unspecified (`0.0.0.0/8`), RFC 1918 (`10/8`, `172.16/12`, `192.168/16`),
 * CGNAT (`100.64/10`), loopback (`127/8`), or link-local (`169.254/16`).
 * Excludes documentation (TEST-NET), benchmarking, IETF protocol, multicast,
 * and reserved/broadcast ranges. */
export function isPrivateNetworkIpv4(octets: Ipv4Octets): boolean {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 ("this network")
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / RFC 6598)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  return false;
}

/** Whether a 4-octet IPv4 address falls in any RFC special-use / non-public
 * range: unspecified (`0.0.0.0/8`), RFC 1918 (`10/8`, `172.16/12`,
 * `192.168/16`), CGNAT (`100.64/10`), loopback (`127/8`), link-local / cloud
 * metadata (`169.254/16`), IETF / TEST-NET / benchmarking (`192.0.0/24`,
 * `192.0.2/24`, `198.18/15`, `198.51.100/24`, `203.0.113/24`), multicast
 * (`224/4`), or reserved / broadcast (`240/4`). */
export function isPrivateOrReservedIpv4(octets: Ipv4Octets): boolean {
  if (isPrivateNetworkIpv4(octets)) return true;
  const [a, b, c] = octets;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24 IETF, 192.0.2.0/24 TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function embeddedIpv4(hi: number, lo: number): Ipv4Octets {
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

/** Whether an 8-group IPv6 address belongs to a local/private network:
 * unspecified (`::`), loopback (`::1`), ULA (`fc00::/7`), link-local
 * (`fe80::/10`), or IPv4-mapped (`::ffff:0:0/96`), IPv4-compatible (`::/96`),
 * IPv4-translated (`::ffff:0:0:0/96`), or well-known NAT64 (`64:ff9b::/96`)
 * carrying a private-network IPv4 (`isPrivateNetworkIpv4`). Excludes Teredo,
 * 6to4, documentation, benchmarking, ORCHID, discard, multicast, and site-local. */
export function isPrivateNetworkIpv6(g: Ipv6Groups): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g;

  // :: (unspecified), ::1 (loopback), and ::/96 IPv4-compatible carrying a private IPv4
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    if (g6 === 0 && (g7 === 0 || g7 === 1)) return true;
    return isPrivateNetworkIpv4(embeddedIpv4(g6, g7));
  }
  // ::ffff:0:0/96 IPv4-mapped carrying a private IPv4
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateNetworkIpv4(embeddedIpv4(g6, g7));
  }
  // ::ffff:0:0:0/96 IPv4-translated carrying a private IPv4
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isPrivateNetworkIpv4(embeddedIpv4(g6, g7));
  }
  // fc00::/7 Unique Local Addresses (ULA)
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // 64:ff9b::/96 well-known NAT64 carrying a private IPv4
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isPrivateNetworkIpv4(embeddedIpv4(g6, g7));
  }
  return false;
}

/** Whether an 8-group IPv6 address is non-public / special-use: unspecified
 * (`::`), loopback (`::1`), IPv4-compatible (`::/96`), IPv4-mapped
 * (`::ffff:0:0/96`, in dotted or hex form), IPv4-translated (`::ffff:0:0:0/96`),
 * ULA (`fc00::/7`), link-local (`fe80::/10`), site-local (`fec0::/10`),
 * multicast (`ff00::/8`), discard (`100::/64`), Teredo (`2001::/32`),
 * benchmarking (`2001:2::/48`), ORCHID / ORCHIDv2 (`2001:10::/28`,
 * `2001:20::/28`), documentation (`2001:db8::/32`, `3fff::/20`), NAT64
 * (`64:ff9b::/96`, `64:ff9b:1::/48`), or 6to4 (`2002::/16`) carrying a
 * non-public IPv4 address. */
export function isPrivateOrReservedIpv6(g: Ipv6Groups, opts: IpClassifyOptions = {}): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g;
  const blockAllMapped = opts.blockAllIpv4Mapped ?? true;

  // :: (unspecified) and ::1 (loopback)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    if (g6 === 0 && (g7 === 0 || g7 === 1)) return true;
    // ::/96 deprecated IPv4-compatible addresses (e.g. ::127.0.0.1 / ::7f00:1)
    return blockAllMapped ? true : isPrivateOrReservedIpv4(embeddedIpv4(g6, g7));
  }
  // ::ffff:0:0/96 IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or WHATWG hex ::ffff:7f00:1)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return blockAllMapped ? true : isPrivateOrReservedIpv4(embeddedIpv4(g6, g7));
  }
  // ::ffff:0:0:0/96 IPv4-translated addresses
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return blockAllMapped ? true : isPrivateOrReservedIpv4(embeddedIpv4(g6, g7));
  }
  // fc00::/7 Unique Local Addresses (ULA)
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local and fec0::/10 deprecated site-local
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8 multicast
  if ((g0 & 0xff00) === 0xff00) return true;
  // 100::/64 discard-only prefix
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // 2001:0000::/32 (Teredo), 2001:2::/48 (benchmarking), 2001:10::/28 & 2001:20::/28 (ORCHID/v2), 2001:db8::/32 (documentation)
  if (
    g0 === 0x2001 &&
    (g1 === 0x0000 || g1 === 0x0db8 || (g1 === 0x0002 && g2 === 0) || (g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020)
  ) {
    return true;
  }
  // 3fff::/20 (RFC 9637 documentation prefix)
  if (g0 === 0x3fff && (g1 & 0xf000) === 0) return true;
  // 64:ff9b::/96 (NAT64 well-known) and 64:ff9b:1::/48 (local-use NAT64)
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 0x0001) return true;
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return opts.blockAllNat64 ? true : isPrivateOrReservedIpv4(embeddedIpv4(g6, g7));
    }
  }
  // 2002::/16 (6to4) carrying an embedded private/reserved IPv4 address
  if (g0 === 0x2002) {
    return isPrivateOrReservedIpv4(embeddedIpv4(g1, g2));
  }
  return false;
}

/** Whether `rawIp` (v4 or v6, optional `[brackets]` for v6) is a valid non-public
 * IP address. Returns `false` for non-IP strings (such as DNS hostnames). */
export function isPrivateOrReservedIp(rawIp: string, opts: IpClassifyOptions = {}): boolean {
  const unwrapped = unwrapIpLiteral(rawIp.trim());
  if (!unwrapped) return false;
  const v4 = parseIpv4(unwrapped);
  if (v4) return isPrivateOrReservedIpv4(v4);
  const v6 = parseIpv6(unwrapped, { allowZone: false });
  if (v6) return isPrivateOrReservedIpv6(v6, opts);
  return false;
}

/** Returns 4 or 6 when `address` is a loopback IP of that family (IPv4-mapped
 * `::ffff:127.0.0.0/8` returns 4), or `null` otherwise. Accepts valid RFC 4007
 * `%zone` suffixes on IPv6 by default; pass `{ allowZone: false }` to reject. */
export function ipLoopbackFamily(address: string, opts: { allowZone?: boolean } = {}): 4 | 6 | null {
  const v4 = parseIpv4(address);
  if (v4) return v4[0] === 127 ? 4 : null;
  const g = parseIpv6(address, { allowZone: opts.allowZone ?? true });
  if (!g) return null;
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0) {
    if (g[5] === 0xffff) return g[6] >> 8 === 127 ? 4 : null;
    if (g[5] === 0 && g[6] === 0 && g[7] === 1) return 6;
  }
  return null;
}

/** Whether `host` is a loopback IPv4 or IPv6 literal (with optional `[brackets]`
 * around IPv6 literals only). Disallows `%zone` suffixes by default. */
export function isLoopbackIp(host: string, opts: { allowZone?: boolean } = {}): boolean {
  const unwrapped = unwrapIpLiteral(host);
  if (!unwrapped) return false;
  return ipLoopbackFamily(unwrapped, { allowZone: opts.allowZone ?? false }) !== null;
}

/** Whether `hostname` is an exact loopback host (`127.0.0.1`, `localhost`,
 * `[::1]`, `::1`, ignoring case; trailing DNS root dot allowed on `localhost`
 * only, never on IP literals). */
export function isExactLoopbackHost(hostname: string): boolean {
  const raw = hostname.toLowerCase();
  if (!raw || raw.includes('..')) return false;
  if (raw === '127.0.0.1' || raw === '[::1]' || raw === '::1') return true;
  if (raw.startsWith('[') || raw.includes(':')) return false;
  return raw.replace(/\.+$/, '') === 'localhost';
}

/** Whether a dotted hostname ends in a numeric label (e.g. non-canonical IPv4
 * forms like `0177.0.0.1`, `127.1`, `0x7f000001`, `2130706433` passed directly
 * without WHATWG URL normalization). Per RFC 1123 / WHATWG URL §3.5, no valid
 * public DNS TLD is numeric. */
function looksLikeNumericHost(host: string): boolean {
  const lastDot = host.lastIndexOf('.');
  const lastLabel = lastDot >= 0 ? host.slice(lastDot + 1) : host;
  return /^(?:\d+|0x[0-9a-f]+)$/i.test(lastLabel);
}

/** Fail-closed SSRF blocklist check for a URL hostname (or raw host): returns
 * `true` if the host is empty, malformed (`..`, unparseable IPv6, non-canonical
 * numeric IPv4), a private/reserved IPv4 or IPv6 literal, `localhost` /
 * `*.localhost`, `.local`, `.internal` / `metadata`, or a single-label name. */
export function isNonPublicHost(hostname: string, opts: NonPublicHostOptions = {}): boolean {
  const raw = hostname.trim().toLowerCase();
  if (!raw || raw.includes('..')) return true;

  // Reject stray/malformed brackets first.
  const unwrapped = unwrapIpLiteral(raw);
  if (unwrapped === null) return true;

  // IPv6 literal (with or without brackets): fail closed if unparseable or zoned.
  if (raw.startsWith('[') || unwrapped.includes(':')) {
    const g = parseIpv6(unwrapped, { allowZone: false });
    if (!g) return true;
    return isPrivateOrReservedIpv6(g, opts);
  }

  const host = unwrapped.replace(/\.+$/, '');
  if (!host || host.startsWith('.')) return true;

  const v4 = parseIpv4(host);
  if (v4) return isPrivateOrReservedIpv4(v4);

  // Any non-canonical numeric host (e.g. 0177.0.0.1, 127.1, 2130706433) fails closed.
  if (looksLikeNumericHost(host)) return true;

  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if ((opts.blockInternalNames ?? true) && (host === 'metadata' || host.endsWith('.internal'))) return true;
  if ((opts.blockSingleLabel ?? true) && !host.includes('.')) return true;
  return false;
}

/** Fail-closed private-network allowlist check (used where plain `http://` is
 * allowed only to local/private servers such as Ollama/LM Studio, never to
 * public, non-private special-use, or malformed hosts): returns `true` only
 * for valid `localhost`, `<non-empty>.localhost`, `<non-empty>.local` (no
 * leading dot), or a private-network IPv4/IPv6 address (loopback, `0.0.0.0/8`,
 * RFC 1918, `100.64.0.0/10` CGNAT, link-local `169.254/16` / `fe80::/10`, ULA
 * `fc00::/7`, and IPv4-mapped/compatible/translated/NAT64 carrying one of
 * those private IPv4s — never Teredo, 6to4, documentation, benchmarking,
 * ORCHID, discard, multicast, or mapped public/reserved IPv4). */
export function isPrivateNetworkHost(hostname: string): boolean {
  const raw = hostname.trim().toLowerCase();
  if (!raw || raw.includes('..')) return false;

  const unwrapped = unwrapIpLiteral(raw);
  if (unwrapped === null) return false;

  if (raw.startsWith('[') || unwrapped.includes(':')) {
    const g = parseIpv6(unwrapped, { allowZone: false });
    if (!g) return false;
    return isPrivateNetworkIpv6(g);
  }

  const v4 = parseIpv4(unwrapped);
  if (v4) return isPrivateNetworkIpv4(v4);

  const host = unwrapped.replace(/\.+$/, '');
  if (!host || host.startsWith('.')) return false;

  if (host === 'localhost') return true;
  if (host.endsWith('.localhost') || host.endsWith('.local')) {
    const prefix = host.slice(0, host.lastIndexOf('.'));
    return prefix.length > 0 && !/[\s/?#@:\\]/.test(prefix);
  }
  return false;
}
