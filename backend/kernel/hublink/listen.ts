// Addresses of the WSS direct endpoint (docs/features/46-remote-mode.md):
// where it listens (`remote.wss.listen`, `--wss-listen`) and what pairing
// offers advertise (`remote.wss.advertise`). Pure: the settings' checks
// (kernel/config/remote.ts) use it without the endpoint itself.
import { isIP, isIPv6 } from 'node:net';
import {
  HOST_NAME_RE,
  isLoopbackHostname,
  parseListenAddress as parseAddress,
  type ListenAddress,
} from '../../../packages/hub-contract/src/remote.ts';
export { cloudUrlRefusal, normalizeCloudUrl, type ListenAddress } from '../../../packages/hub-contract/src/remote.ts';

/** The path the endpoint upgrades (every other path is answered 404). */
export const WSS_PATH = '/hublink';

/** The most addresses a pairing offer names (PairingOffer's wss). */
export const MAX_ADVERTISED = 4;

/** The longest advertised address, as a pairing offer takes it. */
export const MAX_ADVERTISED_URL = 256;

// The Hub's socket parser accepts scoped IPv6 literals too.
export function parseListenAddress(raw: string): ListenAddress {
  return parseAddress(raw, isIPv6);
}

/** Whether host listens on every interface. */
export const isWildcardHost = (host: string): boolean => host === '0.0.0.0' || host === '::';

/** Why an advertised address is refused, or undefined (the settings' check). */
export function advertisedRefusal(item: string): string | undefined {
  try {
    advertisedUrl(item, 1);
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}

/** host as it goes into a URL (an IPv6 address in brackets). */
export const urlHost = (host: string): string => (isIP(host) === 6 ? `[${host}]` : host);

/** The endpoint's URL at host and port. */
export const wssUrl = (host: string, port: number): string => `wss://${urlHost(host)}:${port}${WSS_PATH}`;

/** An advertised address as the URL a pairing offer carries: a `wss://`
 * URL as it is (its path WSS_PATH when it names none), or `host[:port]`
 * (an IPv6 address in brackets) at port, the port the endpoint listens on
 * when it names none. Throws a message when it is neither. */
export function advertisedUrl(item: string, port: number): string {
  const s = item.trim();
  if (s === '' || s.length > MAX_ADVERTISED_URL) throw new Error('an address is empty or too long');
  if (/^wss:\/\//i.test(s)) {
    let url: URL;
    try {
      url = new URL(s);
    } catch {
      throw new Error(`${s} is not a URL`);
    }
    if (url.protocol !== 'wss:' || !url.hostname || url.username || url.password || url.search || url.hash) {
      throw new Error(`${s} must be wss://host[:port][/path] without credentials, query or fragment`);
    }
    if (url.pathname === '/') url.pathname = WSS_PATH;
    const out = url.toString();
    if (out.length > MAX_ADVERTISED_URL) throw new Error(`${s} is too long`);
    return out;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) throw new Error(`${s}: only wss:// URLs are advertised`);
  const m = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(s) ?? /^([^:[\]]+)(?::(\d{1,5}))?$/.exec(s);
  if (!m) throw new Error(`${s} is not host[:port] or a wss:// URL`);
  const host = m[1]!;
  if (s.startsWith('[') ? isIP(host) !== 6 : !isIP(host) && !HOST_NAME_RE.test(host)) throw new Error(`${host} is not a host name`);
  const p = m[2] === undefined ? port : Number(m[2]);
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`port ${m[2] ?? p} out of range`);
  return wssUrl(host, p);
}

/** Whether a Cloud base URL points to a loopback host (allowing http:// and loopback ICE candidates). */
export function isLoopbackCloudUrl(url: string): boolean {
  try {
    return isLoopbackHostname(new URL(url).hostname);
  } catch {
    return false;
  }
}
