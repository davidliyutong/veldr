// Safe web URL validation for UI-side Web Apps definitions
// (docs/features/32-browser-and-ports.md): allows http(s) URLs without
// embedded credentials, and refuses any address that leads to the hub's
// own origin or loopback/desktop host.
import { SLUG } from '#shared/lib/brand.ts';

export const MAX_WEB_URL_LEN = 2048;

// Control, format and whitespace characters that browsers strip or fold when
// resolving URLs; refused outright so obfuscated schemes/hosts cannot sneak in.
const FORBIDDEN_CHARS = /[\p{Cc}\p{Cf}\s]/u;

/** Lowercases a hostname and strips trailing DNS root dots. */
function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, '');
}

/** Whether a parsed URL.hostname is a loopback host (matching web/src/lib/webUrl.ts). */
export function isLoopbackHostname(hostname: string): boolean {
  const h = normalizeHost(hostname);
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    /^127(?:\.\d{1,3}){3}$/.test(h) ||
    h === '[::1]' ||
    /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(h)
  );
}

/** Whether a parsed URL.hostname is an unspecified bind address that local OS
 * stacks route to loopback (0.0.0.0, [::], [::ffff:0:0]). */
function isUnspecifiedHostname(hostname: string): boolean {
  const h = normalizeHost(hostname);
  return h === '0.0.0.0' || h === '[::]' || h === '[::ffff:0:0]';
}

function effectivePort(u: { protocol: string; port: string }): string {
  return u.port || (u.protocol === 'https:' ? '443' : '80');
}

export interface HubAddressContext {
  /** Known hub origins (e.g. "https://<slug>.localhost", "http://127.0.0.1:7780"). */
  origins?: readonly (string | undefined)[];
  /** The request's Host header (e.g. "<slug>.localhost" or "127.0.0.1:7780"). */
  host?: string;
}

interface ParsedHubAddr {
  protocol?: string;
  hostname: string;
  port?: string;
}

function parseHubAddresses(ctx?: HubAddressContext): ParsedHubAddr[] {
  const out: ParsedHubAddr[] = [];
  // Always guard the desktop app's own built-in origin host (<slug>.localhost).
  const appHost = `${SLUG.toLowerCase()}.localhost`;
  out.push({ hostname: appHost });

  for (const raw of ctx?.origins ?? []) {
    if (!raw) continue;
    try {
      const u = new URL(raw);
      if (u.hostname) out.push({ protocol: u.protocol, hostname: normalizeHost(u.hostname), port: effectivePort(u) });
    } catch {
      // ignore unparseable origin
    }
  }
  if (ctx?.host) {
    try {
      const u = new URL(`http://${ctx.host}`);
      if (u.hostname) {
        const hostname = normalizeHost(u.hostname);
        if (u.port) {
          out.push({ hostname, port: u.port });
        } else if (hostname.endsWith('.localhost')) {
          out.push({ hostname });
        } else if (isLoopbackHostname(hostname)) {
          out.push({ hostname, port: '80' });
          out.push({ hostname, port: '443' });
        } else {
          out.push({ hostname });
        }
      }
    } catch {
      // ignore unparseable Host header
    }
  }
  return out;
}

/** Whether parsed URL u points to the hub's own origin or address. */
export function isHubAddress(u: URL, ctx?: HubAddressContext): boolean {
  const targetHost = normalizeHost(u.hostname);
  const targetPort = effectivePort(u);
  const addrs = parseHubAddresses(ctx);

  for (const hub of addrs) {
    // Desktop app's <slug>.localhost (and subdomains such as <hub>.hub.<slug>.localhost
    // or <m>.code.<hub>.<slug>.localhost) are reserved under every scheme and port.
    if (hub.hostname.endsWith('.localhost')) {
      if (targetHost === hub.hostname || targetHost.endsWith(`.${hub.hostname}`)) return true;
      continue;
    }
    // Exact origin match.
    if (hub.protocol && hub.port && u.protocol === hub.protocol && targetHost === hub.hostname && targetPort === hub.port) {
      return true;
    }
    // Host match when no protocol is known (Host header).
    if (!hub.protocol && targetHost === hub.hostname && (!hub.port || targetPort === hub.port)) {
      return true;
    }
    // Loopback hub on port P: refuse any loopback or unspecified address on port P
    // under either http or https (matches web/src/lib/webUrl.ts isOwnAddress).
    if (
      hub.port &&
      isLoopbackHostname(hub.hostname) &&
      (isLoopbackHostname(targetHost) || isUnspecifiedHostname(targetHost)) &&
      targetPort === hub.port
    ) {
      return true;
    }
  }
  return false;
}

/** Returns the normalized URL if raw is a safe http(s) URL without embedded
 * credentials and not pointing at the hub's own origin/address; otherwise
 * returns undefined. */
export function safeWebUrl(raw: string, ctx?: HubAddressContext): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_WEB_URL_LEN) return undefined;
  if (FORBIDDEN_CHARS.test(raw)) return undefined;
  if (!/^https?:\/\//i.test(raw)) return undefined;
  // Reject any '@' in the authority section, including empty userinfo like https://@host.
  const afterScheme = raw.slice(raw.indexOf('://') + 3);
  const authEnd = afterScheme.search(/[/?#]/);
  const authority = authEnd >= 0 ? afterScheme.slice(0, authEnd) : afterScheme;
  if (authority.includes('@')) return undefined;

  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
  if (!u.hostname) return undefined;
  if (u.username !== '' || u.password !== '') return undefined;
  if (isHubAddress(u, ctx)) return undefined;
  return u.href;
}
