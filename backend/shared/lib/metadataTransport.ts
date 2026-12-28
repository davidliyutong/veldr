// A public metadata GET dials only the literal IP the resolver returned.
// Host and TLS identity remain those of the original URL. A proxy likewise
// receives a numeric CONNECT target, with exclusions matched before pinning
// via the shared proxy engine (proxy.ts).
import { Agent, request } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { unwrapIpLiteral } from './ip.ts';
import { resolveProxy } from './proxy.ts';

export function metadataProxy(origin: URL, env: NodeJS.ProcessEnv): string | false {
  const decision = resolveProxy(origin, env);
  return decision.mode === 'proxy' ? decision.url : false;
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
  // Use a single-use HTTPS agent with the selected proxy (or explicit bypass).
  const agent = new Agent({ keepAlive: false, proxyEnv: proxy ? { HTTPS_PROXY: proxy } : { NO_PROXY: '*' } });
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
          new Response(Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>, {
            status,
            headers: length ? { 'content-length': length } : {},
          }),
        );
      },
    );
    req.once('error', reject);
    req.end();
  });
}
