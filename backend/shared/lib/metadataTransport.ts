// A public metadata GET dials only the literal IP approved by the resolver.
// Host and TLS identity remain those of the original URL. A proxy likewise
// receives a numeric CONNECT target, with exclusions matched before pinning.
import { Agent, request } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { isLoopbackIp, parseIpv6, unwrapIpLiteral } from './ip.ts';
import { proxyEnv } from './proxy.ts';

export function metadataProxy(origin: URL, env: NodeJS.ProcessEnv) {
  const p = proxyEnv(env);
  const proxy = p.HTTPS_PROXY || p.HTTP_PROXY;
  if (!proxy) return false;
  const host = (unwrapIpLiteral(origin.hostname) ?? '').toLowerCase().replace(/\.$/, '');
  if (isLoopbackIp(host)) return false;
  const ipv6 = parseIpv6(host, { allowZone: false });
  for (const rule of p.NO_PROXY.split(',')) {
    // A bare IPv6 literal always names the whole address. Only brackets
    // separate its last group from an optional port.
    const match = /^(?:\[([^\]]+)\]|([^:]+))(?::(\d+))?$/.exec(rule);
    const name = (match?.[1] ?? match?.[2] ?? rule).toLowerCase();
    const port = match?.[3];
    if (port && port !== (origin.port || '443')) continue;
    if (name === '*') return false;
    if (ipv6) {
      const groups = parseIpv6(name, { allowZone: false });
      if (groups && groups.every((part, i) => part === ipv6[i])) return false;
      continue;
    }
    if (!match || match[1]) continue;
    const suffix = name.replace(/^\*?\./, '').replace(/\.$/, '');
    if (suffix && (host === suffix || (!isIP(host) && host.endsWith('.' + suffix)))) return false;
  }
  const url = new URL(proxy);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('unsupported proxy');
  return proxy;
}

interface Connection {
  signal: AbortSignal;
  accept: string;
  env?: NodeJS.ProcessEnv;
  ca?: string;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

export async function metadataGet(target: string, address: string, o: Connection): Promise<Response> {
  o.signal.throwIfAborted();
  const origin = new URL(target);
  const family = isIP(address);
  if (!family || origin.protocol !== 'https:' || origin.username || origin.password) throw new Error('invalid metadata destination');
  const hostname = unwrapIpLiteral(origin.hostname);
  if (!hostname) throw new Error('missing metadata host');
  const wire = new URL(origin);
  wire.hostname = family === 6 ? '[' + address + ']' : address;
  const headers = { Host: origin.host, Accept: o.accept, 'Cache-Control': 'no-cache', 'Accept-Encoding': 'identity' };
  const proxy = metadataProxy(origin, o.env ?? (o.fetch ? {} : process.env));
  // Do not pool connections across two hostnames on the same address.
  if (process.versions.bun || o.fetch) {
    const options = {
      method: 'GET',
      signal: o.signal,
      redirect: 'manual',
      credentials: 'omit',
      keepalive: false,
      headers,
      proxy,
      decompress: false,
      tls: { serverName: hostname, rejectUnauthorized: true, ca: o.ca },
    } as const;
    return (o.fetch ?? globalThis.fetch)(wire.href, options);
  }
  // The embedded Node runtime's fetch does not accept a TLS server name.
  // Use a single-use HTTPS agent with the selected proxy.
  const agent = new Agent({ keepAlive: false, proxyEnv: proxy ? { HTTPS_PROXY: proxy } : {} });
  return new Promise((resolve, reject) => {
    const req = request(
      wire,
      { method: 'GET', agent, headers, signal: o.signal, ca: o.ca, rejectUnauthorized: true, servername: isIP(hostname) ? '' : hostname },
      (res) => {
        const status = res.statusCode;
        if (!status || status < 200 || status > 599 || status === 204 || status === 205 || status >= 300) {
          res.destroy();
          if (status && status >= 200 && status <= 599) resolve(new Response(null, { status }));
          else reject(new Error('metadata request rejected'));
          return;
        }
        const length = res.headers['content-length'];
        resolve(
          new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers: length ? { 'content-length': length } : {} }),
        );
      },
    );
    req.once('error', reject);
    req.end();
  });
}
