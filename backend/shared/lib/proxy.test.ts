import { expect, test } from 'bun:test';
import { createServer } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';
import { generateSelfSignedCert } from '../proto/hublink-transports/cert.ts';
import {
  matchesNoProxy,
  openProxyConnectTunnel,
  proxyAuthHeader,
  proxyEnv,
  redactProxyUrl,
  resolveProxy,
  subprocessProxyEnv,
  useEnvProxy,
} from './proxy.ts';

test("the proxy settings: the user's, lower case first, loopback never proxied", () => {
  expect(proxyEnv({})).toEqual({});
  expect(proxyEnv({ NO_PROXY: 'corp' })).toEqual({});
  expect(proxyEnv({ HTTPS_PROXY: '   ', http_proxy: '\t' })).toEqual({});
  expect(proxyEnv({ HTTPS_PROXY: 'http://p:3128', https_proxy: 'http://lower:3128', NO_PROXY: 'corp, .internal' })).toEqual({
    HTTPS_PROXY: 'http://lower:3128',
    NO_PROXY: 'corp,.internal,localhost,.localhost,127.0.0.1,::1',
  });
  expect(proxyEnv({ http_proxy: 'http://p:3128', no_proxy: 'localhost' })).toEqual({
    HTTP_PROXY: 'http://p:3128',
    NO_PROXY: 'localhost,.localhost,127.0.0.1,::1',
  });
  expect(proxyEnv({ all_proxy: 'http://all:8080', ALL_PROXY: 'http://upper:8080' })).toEqual({
    ALL_PROXY: 'http://all:8080',
    NO_PROXY: 'localhost,.localhost,127.0.0.1,::1',
  });
});

test('Bun sets nothing: its fetch reads the environment itself', () => {
  expect(useEnvProxy({ HTTPS_PROXY: 'http://127.0.0.1:9' })).toBe(false);
});

test('resolveProxy enforces protocol precedence, ALL_PROXY fallback, loopback bypass and fail-closed schemes', () => {
  const httpsUrl = new URL('https://api.example.org/v1');
  const httpUrl = new URL('http://api.example.org/v1');
  const wssUrl = new URL('wss://cloud.example.org/v1/signal/h1');
  const wsUrl = new URL('ws://cloud.example.org/v1/signal/h1');

  // HTTPS / WSS precedence: HTTPS_PROXY > ALL_PROXY > HTTP_PROXY
  expect(resolveProxy(httpsUrl, { HTTPS_PROXY: 'http://s:3128', ALL_PROXY: 'http://a:3128', HTTP_PROXY: 'http://h:3128' })).toMatchObject({
    mode: 'proxy',
    url: 'http://s:3128',
    source: 'https_proxy',
  });
  expect(resolveProxy(wssUrl, { ALL_PROXY: 'http://a:3128', HTTP_PROXY: 'http://h:3128' })).toMatchObject({
    mode: 'proxy',
    url: 'http://a:3128',
    source: 'all_proxy',
  });
  expect(resolveProxy(httpsUrl, { HTTP_PROXY: 'http://h:3128' })).toMatchObject({
    mode: 'proxy',
    url: 'http://h:3128',
    source: 'http_proxy',
  });

  // HTTP / WS precedence: HTTP_PROXY > ALL_PROXY; never HTTPS_PROXY
  expect(resolveProxy(httpUrl, { HTTPS_PROXY: 'http://s:3128' })).toEqual({ mode: 'direct', reason: 'no_proxy_configured' });
  expect(resolveProxy(wsUrl, { ALL_PROXY: 'http://a:3128' })).toMatchObject({
    mode: 'proxy',
    url: 'http://a:3128',
    source: 'all_proxy',
  });

  // Loopback always bypasses proxy even when NO_PROXY is unset
  for (const loop of [
    'http://127.0.0.1:11434/v1',
    'http://127.0.0.2:11434/v1',
    'http://localhost:8787/',
    'https://sub.localhost:8443/',
    'http://localhost.:8080/',
    'http://[::1]:11434/v1',
    'http://[::ffff:127.0.0.1]:8080/',
  ]) {
    expect(resolveProxy(loop, { HTTP_PROXY: 'http://p:3128', HTTPS_PROXY: 'http://p:3128', ALL_PROXY: 'http://p:3128' })).toEqual({
      mode: 'direct',
      reason: 'loopback',
    });
  }

  // Unsupported proxy schemes fail closed (no silent bypass) and never leak credentials
  expect(() => resolveProxy(httpsUrl, { ALL_PROXY: 'socks5://alice:s3cret@proxy.corp:1080' })).toThrow('unsupported proxy');
  expect(() => resolveProxy(httpsUrl, { HTTPS_PROXY: 'not a valid url' })).toThrow('invalid proxy URL');

  // Redaction strips credentials
  const authed = resolveProxy(httpsUrl, { HTTPS_PROXY: 'http://alice:s3cret@proxy.corp:8080/?k=1#f' });
  expect(authed).toEqual({
    mode: 'proxy',
    url: 'http://alice:s3cret@proxy.corp:8080/?k=1#f',
    redactedUrl: 'http://proxy.corp:8080/',
    source: 'https_proxy',
  });
  expect(redactProxyUrl('http://alice:s3cret@proxy.corp:8080')).toBe('http://proxy.corp:8080/');
  expect(proxyAuthHeader(new URL('http://alice:s3cret@proxy.corp:8080'))).toBe('Basic ' + Buffer.from('alice:s3cret').toString('base64'));
  expect(proxyAuthHeader(new URL('http://proxy.corp:8080'))).toBeUndefined();
});

test('matchesNoProxy supports CIDR (IPv4 and IPv6), protocol-aware ports, wildcards, and brackets', () => {
  // IPv4 CIDR
  expect(matchesNoProxy(new URL('https://10.20.30.40/api'), '10.0.0.0/8')).toBe(true);
  expect(matchesNoProxy(new URL('https://11.0.0.1/api'), '10.0.0.0/8')).toBe(false);
  expect(matchesNoProxy(new URL('http://172.20.1.5:8080/'), '172.16.0.0/12')).toBe(true);
  expect(matchesNoProxy(new URL('http://172.32.0.1:8080/'), '172.16.0.0/12')).toBe(false);
  expect(matchesNoProxy(new URL('http://192.168.1.50:11434/'), '192.168.0.0/16:11434')).toBe(true);
  expect(matchesNoProxy(new URL('http://192.168.1.50:8080/'), '192.168.0.0/16:11434')).toBe(false);

  // IPv6 exact & CIDR (bare and bracketed)
  expect(matchesNoProxy(new URL('https://[fd12:3456:789a::1]/'), 'fc00::/7')).toBe(true);
  expect(matchesNoProxy(new URL('https://[2606:4700:4700::1111]/'), 'fc00::/7')).toBe(false);
  expect(matchesNoProxy(new URL('https://[2606:4700:4700::1111]:8443/'), '[2606:4700::/32]:8443')).toBe(true);
  expect(matchesNoProxy(new URL('https://[2606:4700:4700::1111]:443/'), '[2606:4700::/32]:8443')).toBe(false);
  expect(matchesNoProxy(new URL('https://[2606:4700:4700::1111]/'), '2606:4700:4700::1111')).toBe(true);

  // Protocol-aware default port (80 for http/ws, 443 for https/wss)
  expect(matchesNoProxy(new URL('http://corp.example/'), 'corp.example:80')).toBe(true);
  expect(matchesNoProxy(new URL('http://corp.example/'), 'corp.example:443')).toBe(false);
  expect(matchesNoProxy(new URL('https://corp.example/'), 'corp.example:443')).toBe(true);
  expect(matchesNoProxy(new URL('https://corp.example/'), 'corp.example:80')).toBe(false);
  expect(matchesNoProxy(new URL('ws://corp.example/sock'), 'corp.example:80')).toBe(true);
  expect(matchesNoProxy(new URL('wss://corp.example/sock'), 'corp.example:443')).toBe(true);

  // Malformed CIDR or rules are ignored without throwing
  expect(matchesNoProxy(new URL('https://api.example.org/'), '10.0.0.0/99, [bad, :443, *.example.org')).toBe(true);
  expect(matchesNoProxy(new URL('https://api.example.org/'), '10.0.0.0/99, [bad, :443')).toBe(false);
});

test('subprocessProxyEnv adds loopback NO_PROXY exclusions only when a proxy is configured', () => {
  const plain = { PATH: '/usr/bin' };
  expect(subprocessProxyEnv(plain)).toBe(plain);
  const proxied = subprocessProxyEnv({ PATH: '/usr/bin', HTTPS_PROXY: 'http://corp:3128', NO_PROXY: 'corp.internal' });
  expect(proxied.NO_PROXY).toBe('corp.internal,localhost,.localhost,127.0.0.1,::1');
  expect(proxied.no_proxy).toBe('corp.internal,localhost,.localhost,127.0.0.1,::1');
});

test('openProxyConnectTunnel sends Basic Proxy-Authorization, formats IPv6, preserves trailing bytes, and redacts errors', async () => {
  const seen: string[] = [];
  const server = createServer((sock) => {
    sock.once('data', (d) => {
      const req = d.toString('utf8');
      seen.push(req);
      if (req.includes('407.invalid')) {
        sock.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="corp"\r\n\r\n');
        return;
      }
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\nHELLO');
      sock.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const addr = server.address() as { port: number };
    const sock = await openProxyConnectTunnel({
      proxyUrl: `http://corpuser:SuperSecret!@127.0.0.1:${addr.port}`,
      targetHost: '2606:4700:4700::1111',
      targetPort: 443,
      timeoutMs: 5000,
    });
    const payload = await new Promise<string>((resolve) => {
      const chunks: Buffer[] = [];
      sock.on('data', (c: Buffer) => chunks.push(c));
      sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    expect(payload).toBe('HELLO');
    expect(seen[0]).toContain('CONNECT [2606:4700:4700::1111]:443 HTTP/1.1\r\n');
    expect(seen[0]).toContain('Proxy-Authorization: Basic ' + Buffer.from('corpuser:SuperSecret!').toString('base64'));

    let err: Error | undefined;
    try {
      await openProxyConnectTunnel({
        proxyUrl: `http://corpuser:SuperSecret!@127.0.0.1:${addr.port}`,
        targetHost: '407.invalid',
        targetPort: 443,
        timeoutMs: 5000,
      });
    } catch (e) {
      err = e as Error;
    }
    expect(err?.message).toContain('HTTP 407');
    expect(err?.message).not.toContain('SuperSecret');
  } finally {
    server.close();
  }
});

test('openProxyConnectTunnel supports HTTPS corporate proxies with custom CA', async () => {
  const cert = generateSelfSignedCert({ commonName: '127.0.0.1', dnsNames: ['localhost'], ipAddresses: ['127.0.0.1'] });
  let reqLine = '';
  const server = createTlsServer({ cert: cert.certPem, key: cert.keyPem }, (sock) => {
    sock.once('data', (d) => {
      reqLine = d.toString('utf8').split('\r\n')[0]!;
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\nTLS_TUNNEL_OK');
      sock.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const addr = server.address() as { port: number };
    // Without custom CA: untrusted self-signed corporate proxy cert is refused
    await expect(
      openProxyConnectTunnel({
        proxyUrl: `https://127.0.0.1:${addr.port}`,
        targetHost: 'cloud.example.org',
        targetPort: 443,
        timeoutMs: 5000,
      }),
    ).rejects.toThrow();

    // With custom CA: CONNECT succeeds
    const sock = await openProxyConnectTunnel({
      proxyUrl: `https://127.0.0.1:${addr.port}`,
      targetHost: 'cloud.example.org',
      targetPort: 443,
      timeoutMs: 5000,
      ca: cert.certPem,
    });
    const payload = await new Promise<string>((resolve) => {
      const chunks: Buffer[] = [];
      sock.on('data', (c: Buffer) => chunks.push(c));
      sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    expect(reqLine).toBe('CONNECT cloud.example.org:443 HTTP/1.1');
    expect(payload).toBe('TLS_TUNNEL_OK');
  } finally {
    server.close();
  }
});
