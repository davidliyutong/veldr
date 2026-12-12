// The two loopback addresses of a host: the name "localhost" leads to
// 127.0.0.1 and to ::1, and a browser tries either first. A program that
// listens on one of them for a port leaves the other to whoever takes it,
// who then answers under the same name and port.
import { createServer, type AddressInfo, type Server } from 'node:net';
import { ipLoopbackFamily, isLoopbackIp } from '#shared/lib/ip.ts';

/** Windows' sockets report their own codes (WSAEAFNOSUPPORT,
 * WSAEADDRINUSE, WSAEADDRNOTAVAIL) where others report EAFNOSUPPORT,
 * EADDRINUSE and EADDRNOTAVAIL. libuv maps them to the same codes, so a
 * Node error has the POSIX code; an error that carries the raw Windows
 * number is mapped here. */
const wsa: Record<number, string> = { 10047: 'EAFNOSUPPORT', 10048: 'EADDRINUSE', 10049: 'EADDRNOTAVAIL' };

/** The system error codes of err and of the errors it wraps (cause,
 * AggregateError's errors). */
function codes(err: unknown, out: Set<string> = new Set(), depth = 0): Set<string> {
  if (!err || typeof err !== 'object' || depth > 8) return out;
  const e = err as { code?: unknown; errno?: unknown; cause?: unknown; errors?: unknown };
  if (typeof e.code === 'string') out.add(e.code);
  if (typeof e.errno === 'number' && wsa[e.errno]) out.add(wsa[e.errno]);
  codes(e.cause, out, depth + 1);
  if (Array.isArray(e.errors)) for (const x of e.errors) codes(x, out, depth + 1);
  return out;
}

/** Whether err says that another program holds the address. */
export function inUse(err: unknown): boolean {
  return codes(err).has('EADDRINUSE');
}

/** Whether err says that the host has no such address or no such family
 * of addresses: nobody listens there. */
export function noAddress(err: unknown): boolean {
  const c = codes(err);
  return c.has('EADDRNOTAVAIL') || c.has('EAFNOSUPPORT');
}

/** Listens on host and port; resolves with the listener once it listens. */
export type Listen<T> = (host: string, port: number) => Promise<T>;

/** Listens with a net.Server of its own on host (an IPv6 address only on
 * IPv6) and port. */
export const listenTCP: Listen<Server> = (host, port) =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen({ host, port, ipv6Only: host.includes(':'), exclusive: true }, () => {
      s.off('error', reject);
      resolve(s);
    });
  });

/** What other found: the second listener, whether "localhost" leads to
 * this program, and why not. */
export interface OtherResult<T> {
  other: T | null;
  owned: boolean;
  err?: Error;
}

/** Listens on the other loopback address for the port of addr, the
 * address of a listener on 127.0.0.1 or ::1 (a server's address()). owned
 * says whether "localhost" with that port then leads to this program
 * whichever address is tried: true with the second listener, and when the
 * host has no such address or family (noAddress: nobody listens there).
 * Any other failure leaves the address to whoever holds or takes it:
 * owned is false and err says why (inUse when another program holds it).
 * A listener that is not on a loopback address has no other one: false,
 * without an error. */
export async function other<T = Server>(addr: AddressInfo | string | null, listen?: Listen<T>): Promise<OtherResult<T>> {
  if (!addr || typeof addr === 'string') return { other: null, owned: false };
  const family = loopbackFamily(addr.address);
  if (family === null) return { other: null, owned: false };
  const host = family === 4 ? '::1' : '127.0.0.1';
  try {
    const l = await (listen ?? (listenTCP as unknown as Listen<T>))(host, addr.port);
    return { other: l, owned: true };
  } catch (e) {
    if (noAddress(e)) return { other: null, owned: true };
    return { other: null, owned: false, err: e instanceof Error ? e : new Error(String(e)) };
  }
}

/** 4 or 6 for a loopback address of that family (an IPv4-mapped one is of
 * IPv4), null for any other address. Accepts valid RFC 4007 IPv6 `%zone`
 * suffixes by default; pass `{ allowZone: false }` to reject zones (e.g. for
 * HTTP Host or URL validation). */
export function loopbackFamily(address: string, opts: { allowZone?: boolean } = {}): 4 | 6 | null {
  return ipLoopbackFamily(address, opts);
}

/** Whether host is a loopback IPv4 or IPv6 address (with optional `[brackets]`
 * for IPv6 literals only). Disallows IPv6 `%zone` suffixes by default for HTTP
 * Host / URL validation; pass `{ allowZone: true }` to accept valid zones. */
export function isLoopbackIP(host: string, opts: { allowZone?: boolean } = {}): boolean {
  return isLoopbackIp(host, opts);
}
