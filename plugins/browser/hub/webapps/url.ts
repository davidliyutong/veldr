// Safe web URL validation for UI-side Web Apps definitions
// (docs/features/32-browser-and-ports.md): allows http(s) URLs without
// embedded credentials, and refuses any address that leads to the app's own
// origin: the desktop app's `<slug>.localhost` or a name below it, under any
// scheme and port, or an origin the request names. No hub has a loopback
// address of its own (none listens on TCP for pages), so loopback addresses
// are other programs' and allowed. The UI (renderer/src/lib/webUrl.ts
// isOwnAddress) and the desktop shell (desktop/src/policy.ts leadsToHub) take
// the same addresses for the app's, as spec/vectors/app-address.json says.
import { SLUG } from '../../../../backend/shared/lib/brand.ts';

export const MAX_WEB_URL_LEN = 2048;

// Control, format and whitespace characters that browsers strip or fold when
// resolving URLs; refused outright so obfuscated schemes/hosts cannot sneak in.
const FORBIDDEN_CHARS = /[\p{Cc}\p{Cf}\s]/u;

/** Lowercases a hostname and strips trailing DNS root dots. */
function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, '');
}

function effectivePort(u: { protocol: string; port: string }): string {
  return u.port || (u.protocol === 'https:' ? '443' : '80');
}

export interface HubAddressContext {
  /** Known origins of the app (e.g. "https://<slug>.localhost", a remote
   * window's "https://<hub>.hub.<slug>.localhost"). */
  origins?: readonly (string | undefined)[];
  /** The request's Host header (e.g. "<slug>.localhost"). */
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
      if (u.hostname) out.push({ hostname: normalizeHost(u.hostname), ...(u.port ? { port: u.port } : {}) });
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
