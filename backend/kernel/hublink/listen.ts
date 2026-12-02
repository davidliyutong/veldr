// Addresses of the WSS direct endpoint (docs/features/46-remote-mode.md):
// where it listens (`remote.wss.listen`, `--wss-listen`) and what pairing
// offers advertise (`remote.wss.advertise`). Pure: the settings' checks
// (kernel/config/remote.ts) use it without the endpoint itself.
import { isIP } from 'node:net';

/** The path the endpoint upgrades (every other path is answered 404). */
export const WSS_PATH = '/hublink';

/** The most addresses a pairing offer names (PairingOffer's wss). */
export const MAX_ADVERTISED = 4;

/** The longest advertised address, as a pairing offer takes it. */
export const MAX_ADVERTISED_URL = 256;

const HOST_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;

export interface ListenAddress {
  readonly host: string;
  readonly port: number;
}

/** Parses `host:port` or `[ipv6]:port` (port 0: a free one). The host is
 * required, so listening on every interface (`0.0.0.0`, `[::]`) is always
 * written out. Throws a message for the flag otherwise. */
export function parseListenAddress(s: string): ListenAddress {
  const m = /^\[([^\]]+)\]:(\d{1,5})$/.exec(s) ?? /^([^:[\]]+):(\d{1,5})$/.exec(s);
  if (!m) throw new Error('expected host:port or [ipv6]:port');
  const host = m[1]!;
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port > 65535) throw new Error(`port ${m[2]} out of range`);
  if (s.startsWith('[') && isIP(host) !== 6) throw new Error(`${host} is not an IPv6 address`);
  if (!isIP(host) && !HOST_NAME_RE.test(host)) throw new Error(`${host} is not a host name`);
  return { host, port };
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
