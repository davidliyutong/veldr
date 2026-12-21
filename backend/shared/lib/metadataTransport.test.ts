import { expect, test } from 'bun:test';
import { createServer } from 'node:net';
import { generateSelfSignedCert } from '../proto/hublink-transports/cert.ts';
import { metadataGet, metadataProxy } from './metadataTransport.ts';

const proxy = 'http://proxy.invalid:1234';
const origin = new URL('https://catalog.example.org:8443/manifest');
test('proxy selection uses the approved hostname and port before dialing the IP', () => {
  const env = { HTTPS_PROXY: proxy };
  expect(metadataProxy(origin, env)).toBe(proxy);
  expect(metadataProxy(origin, { ...env, https_proxy: 'http://lower.invalid' })).toBe('http://lower.invalid');
  for (const rule of ['*', 'catalog.example.org', '*.example.org:8443', '.example.org', 'unrelated,catalog.example.org'])
    expect(metadataProxy(origin, { ...env, NO_PROXY: rule })).toBe(false);
  for (const rule of ['1.1.1.1', 'atalog.example.org', 'example.org:80'])
    expect(metadataProxy(origin, { ...env, NO_PROXY: rule })).toBe(proxy);
  const ipv6 = new URL('https://[2606:4700:4700::1111]:8443/feed');
  for (const rule of ['2606:4700:4700::1111', '[2606:4700:4700:0:0:0:0:1111]:8443'])
    expect(metadataProxy(ipv6, { ...env, NO_PROXY: rule })).toBe(false);
  expect(metadataProxy(ipv6, { ...env, NO_PROXY: '[2606:4700:4700::1111]:443' })).toBe(proxy);
  expect(metadataProxy(new URL('https://[::1]'), env)).toBe(false);
  expect(metadataProxy(new URL('https://catalog.example.org.'), { ...env, NO_PROXY: 'example.org' })).toBe(false);
  // Regression: ALL_PROXY fallback and CIDR rules in NO_PROXY apply to metadata transport too.
  expect(metadataProxy(origin, { ALL_PROXY: 'http://all-proxy.invalid:3128' })).toBe('http://all-proxy.invalid:3128');
  expect(metadataProxy(new URL('https://10.1.2.3/feed'), { ...env, NO_PROXY: '10.0.0.0/8' })).toBe(false);
  expect(metadataProxy(ipv6, { ...env, NO_PROXY: '2606:4700::/32' })).toBe(false);
  expect(() => metadataProxy(origin, { ALL_PROXY: 'socks5://127.0.0.1:1080' })).toThrow('unsupported proxy');
});

test('a private TLS fixture verifies the original certificate name and sends the correct authority', async () => {
  const host = 'metadata.invalid';
  const cert = generateSelfSignedCert({ commonName: host, dnsNames: [host], ipAddresses: [] });
  const received: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    tls: { cert: cert.certPem, key: cert.keyPem },
    fetch(req) {
      received.push(req.headers.get('host') ?? '');
      return new Response('answer');
    },
  });
  const get = (name: string) =>
    metadataGet('https://' + name + ':' + server.port + '/data', '127.0.0.1', {
      signal: AbortSignal.timeout(5000),
      accept: 'text/plain',
      env: {},
      ca: cert.certPem,
    });
  try {
    expect(await (await get(host)).text()).toBe('answer');
    await expect(get('wrong.invalid')).rejects.toThrow();
    expect(received).toEqual([host + ':' + server.port]);
  } finally {
    await server.stop(true);
  }
});

test('the proxy is asked to tunnel to the pinned IP and never receives a project path', async () => {
  let first = '';
  const server = createServer((c) => {
    c.once('data', (d) => {
      first = d.toString().split('\r\n')[0];
      c.end('HTTP/1.1 502 Error\r\nContent-Length: 0\r\n\r\n');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected local TCP fixture');
    await expect(
      metadataGet(origin.href, '127.0.0.1', {
        signal: AbortSignal.timeout(5000),
        accept: 'text/plain',
        env: { HTTPS_PROXY: 'http://127.0.0.1:' + addr.port },
      }),
    ).rejects.toThrow();
    expect(first).toBe('CONNECT 127.0.0.1:8443 HTTP/1.1');
  } finally {
    server.close();
  }
});
