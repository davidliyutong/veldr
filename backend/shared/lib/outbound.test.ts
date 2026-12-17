// Automated regression & acceptance tests for the unified outbound HTTP(S) and
// WebSocket layer (outbound.ts + proxy.ts). Strictly loopback/mock fixtures:
// zero external network requests.
import { afterEach, describe, expect, test } from 'bun:test';
import { extended } from '../testdata/extended.ts';
import { writeFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect as netConnect, createServer as createTcpServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { generateSelfSignedCert } from '../proto/hublink-transports/cert.ts';
import { createOutboundFetch, createProxyWebSocketFactory } from './outbound.ts';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function listenServer<
  T extends { listen(port: number, host: string, cb: () => void): unknown; close(cb?: () => void): unknown; address(): unknown },
>(server: T): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    try {
      server.close();
    } catch {
      // ignore
    }
  });
  return (server.address() as AddressInfo).port;
}

/** Starts a local loopback HTTP CONNECT & forward proxy that tunnels any
 * CONNECT request to `overrideTargetPort` (or the requested port on 127.0.0.1)
 * and records every CONNECT line and headers for assertions. */
async function startConnectProxy(
  opts: {
    overrideTargetPort?: number;
    requireAuth?: string;
  } = {},
) {
  const requests: Array<{ firstLine: string; headers: string[] }> = [];
  const server = createTcpServer((client) => {
    let buf: Buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) return;
      client.off('data', onData);
      const rawHead = buf.subarray(0, idx).toString('latin1');
      const rest = buf.subarray(idx + 4);
      const lines = rawHead.split('\r\n');
      const firstLine = lines[0] ?? '';
      requests.push({ firstLine, headers: lines.slice(1) });

      if (opts.requireAuth) {
        const expected = 'Basic ' + Buffer.from(opts.requireAuth, 'utf8').toString('base64');
        const hasAuth = lines.some((l) => l.toLowerCase() === `proxy-authorization: ${expected}`.toLowerCase());
        if (!hasAuth) {
          client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="corp"\r\nContent-Length: 0\r\n\r\n');
          return;
        }
      }

      const m = /^CONNECT\s+(?:\[([^\]]+)\]|([^:\s]+)):(\d+)\s+HTTP\/1\.[01]$/i.exec(firstLine);
      if (!m) {
        client.end('HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const targetPort = opts.overrideTargetPort ?? Number(m[3]);
      const upstream = netConnect({ host: '127.0.0.1', port: targetPort }, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length > 0) upstream.write(rest);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on('error', () => client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n'));
      client.on('error', () => upstream.destroy());
    };
    client.on('data', onData);
  });
  const port = await listenServer(server);
  return { port, url: `http://127.0.0.1:${port}`, requests };
}

describe('createOutboundFetch', () => {
  test('regression: loopback requests bypass HTTP_PROXY and ALL_PROXY in Bun even when NO_PROXY is unset', async () => {
    const proxyHits: string[] = [];
    const proxy = createHttpServer((req, res) => {
      proxyHits.push(`${req.method} ${req.url}`);
      res.writeHead(200).end('FROM_PROXY');
    });
    const proxyPort = await listenServer(proxy);

    const direct = createHttpServer((_req, res) => {
      res.writeHead(200).end('FROM_DIRECT');
    });
    const directPort = await listenServer(direct);

    const env = { HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, ALL_PROXY: `http://127.0.0.1:${proxyPort}` };
    const outbound = createOutboundFetch({ policy: { kind: 'credentialed' }, env });

    const r1 = await outbound(`http://127.0.0.1:${directPort}/v1/models`);
    expect(await r1.text()).toBe('FROM_DIRECT');
    const r2 = await outbound(`http://localhost:${directPort}/v1/models`);
    expect(await r2.text()).toBe('FROM_DIRECT');
    expect(proxyHits).toEqual([]);
  });

  test('routes external HTTP requests through HTTP_PROXY/ALL_PROXY with Basic auth and respects NO_PROXY CIDR/domain', async () => {
    const seen: Array<{ url: string; proxyAuth: string | undefined }> = [];
    const proxy = createHttpServer((req, res) => {
      seen.push({ url: req.url ?? '', proxyAuth: req.headers['proxy-authorization'] });
      res.writeHead(200).end('PROXIED_OK');
    });
    const proxyPort = await listenServer(proxy);

    const env = {
      ALL_PROXY: `http://corp:p4ss@127.0.0.1:${proxyPort}`,
      NO_PROXY: '10.0.0.0/8, .corp.internal',
    };
    const outbound = createOutboundFetch({ policy: { kind: 'artifact' }, env });

    const res = await outbound('http://releases.external.invalid/file.tgz');
    expect(await res.text()).toBe('PROXIED_OK');
    expect(seen).toEqual([
      {
        url: 'http://releases.external.invalid/file.tgz',
        proxyAuth: 'Basic ' + Buffer.from('corp:p4ss').toString('base64'),
      },
    ]);

    // Verify NO_PROXY CIDR & subdomain bypass via transport inspection
    const recorded: Array<{ url: string; proxy: unknown }> = [];
    const inspected = createOutboundFetch({
      policy: { kind: 'artifact' },
      env,
      transport: async (url, init) => {
        recorded.push({ url, proxy: (init as { proxy?: unknown })?.proxy });
        return new Response('ok');
      },
    });
    await inspected('http://10.42.0.5/mirror/pkg.tgz');
    await inspected('http://artifactory.corp.internal/pkg.tgz');
    await inspected('http://cdn.outside.invalid/pkg.tgz');
    expect(recorded).toEqual([
      { url: 'http://10.42.0.5/mirror/pkg.tgz', proxy: false },
      { url: 'http://artifactory.corp.internal/pkg.tgz', proxy: false },
      { url: 'http://cdn.outside.invalid/pkg.tgz', proxy: `http://corp:p4ss@127.0.0.1:${proxyPort}` },
    ]);
  });

  test('artifact policy follows redirects hop-by-hop, re-evaluates NO_PROXY per hop, strips cross-origin secrets, and refuses HTTPS->HTTP downgrade', async () => {
    const direct = createHttpServer((req, res) => {
      res.writeHead(200).end(`DIRECT:${req.headers.authorization ?? 'none'}`);
    });
    const directPort = await listenServer(direct);

    // Real proxy redirects from external host to loopback direct server (NO_PROXY / loopback).
    let proxyHits = 0;
    const proxy = createHttpServer((_req, res) => {
      proxyHits++;
      res.writeHead(302, { Location: `http://127.0.0.1:${directPort}/final` }).end();
    });
    const proxyPort = await listenServer(proxy);

    const outbound = createOutboundFetch({
      policy: { kind: 'artifact' },
      env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` },
    });
    const res = await outbound('http://cdn.external.invalid/start', {
      headers: { Authorization: 'Bearer should-be-stripped' },
    });
    expect(await res.text()).toBe('DIRECT:none');
    // Only hop 1 hit the proxy; hop 2 re-evaluated proxy and bypassed it for loopback!
    expect(proxyHits).toBe(1);

    // HTTPS -> HTTP downgrade on redirect is strictly refused
    const downgrade = createOutboundFetch({
      policy: { kind: 'artifact' },
      env: {},
      transport: async (url) => {
        if (url.startsWith('https://')) {
          return new Response(null, { status: 302, headers: { Location: 'http://mirror.invalid/payload' } });
        }
        return new Response('should-never-reach');
      },
    });
    await expect(downgrade('https://releases.invalid/payload')).rejects.toMatchObject({
      code: 'redirect_refused',
    });

    // Redirect with embedded credentials is refused
    const credRedirect = createOutboundFetch({
      policy: { kind: 'artifact' },
      env: {},
      transport: async () => new Response(null, { status: 302, headers: { Location: 'https://u:p@mirror.invalid/payload' } }),
    });
    await expect(credRedirect('https://releases.invalid/payload')).rejects.toMatchObject({
      code: 'redirect_refused',
    });

    // Exceeding maxRedirects is refused
    let hops = 0;
    const loopRedirect = createOutboundFetch({
      policy: { kind: 'artifact', maxRedirects: 2 },
      env: {},
      transport: async () => {
        hops++;
        return new Response(null, { status: 302, headers: { Location: `https://releases.invalid/hop/${hops}` } });
      },
    });
    await expect(loopRedirect('https://releases.invalid/start')).rejects.toMatchObject({ code: 'redirect_refused' });
    expect(hops).toBe(3);
  });

  test('offline policy blocks artifact, metadata and credentialed requests before invoking transport', async () => {
    let calls = 0;
    const transport = async () => {
      calls++;
      return new Response('ok');
    };
    const artifact = createOutboundFetch({ policy: { kind: 'artifact', offline: true }, transport });
    const metadata = createOutboundFetch({ policy: { kind: 'metadata', offline: true }, transport });
    const cred = createOutboundFetch({ policy: { kind: 'credentialed', offline: true }, transport });
    const credLoop = createOutboundFetch({ policy: { kind: 'credentialed', offline: true, allowOfflineLoopback: true }, transport });

    await expect(artifact('https://github.com/org/repo/releases/download/v1/a.tgz')).rejects.toMatchObject({ code: 'offline' });
    await expect(metadata('https://registry.npmjs.org/pkg')).rejects.toMatchObject({ code: 'offline' });
    await expect(cred('https://api.openai.com/v1/models')).rejects.toMatchObject({ code: 'offline' });
    await expect(credLoop('https://api.openai.com/v1/models')).rejects.toMatchObject({ code: 'offline' });
    expect(calls).toBe(0);

    // Loopback allowed only when allowOfflineLoopback is explicitly opted in
    const r = await credLoop('http://127.0.0.1:11434/v1/models');
    expect(r.status).toBe(200);
    expect(calls).toBe(1);
  });

  test('credentialed policy refuses redirects by default and honors custom enterprise root CA (explicit ca & NODE_EXTRA_CA_CERTS)', async () => {
    const cred = createOutboundFetch({
      policy: { kind: 'credentialed' },
      env: {},
      transport: async () => new Response('secret', { status: 307, headers: { Location: 'https://evil.invalid/' } }),
    });
    await expect(cred('https://api.example.invalid/v1/chat')).rejects.toMatchObject({ code: 'redirect_refused' });

    // Real loopback HTTPS server with custom self-signed corporate CA
    const cert = generateSelfSignedCert({ commonName: '127.0.0.1', dnsNames: ['localhost'], ipAddresses: ['127.0.0.1'] });
    const srv = createHttpsServer({ cert: cert.certPem, key: cert.keyPem }, (_req, res) => {
      res.writeHead(200).end('CORP_CA_OK');
    });
    const port = await listenServer(srv);

    const withoutCa = createOutboundFetch({ policy: { kind: 'credentialed' }, env: {} });
    await expect(withoutCa(`https://127.0.0.1:${port}/check`)).rejects.toThrow();

    const withCa = createOutboundFetch({ policy: { kind: 'credentialed' }, env: {}, ca: cert.certPem });
    expect(await (await withCa(`https://127.0.0.1:${port}/check`)).text()).toBe('CORP_CA_OK');
  });

  extended('honors NODE_EXTRA_CA_CERTS transparently in a fresh child process', async () => {
    const cert = generateSelfSignedCert({ commonName: '127.0.0.1', dnsNames: ['localhost'], ipAddresses: ['127.0.0.1'] });
    const srv = createHttpsServer({ cert: cert.certPem, key: cert.keyPem }, (_req, res) => {
      res.writeHead(200).end('CORP_CA_OK');
    });
    const port = await listenServer(srv);

    const caFile = join(tmpdir(), `veldr-outbound-ca-${process.pid}-${Date.now()}.pem`);
    writeFileSync(caFile, cert.certPem);
    cleanups.push(() => rmSync(caFile, { force: true }));
    const proc = Bun.spawn(
      [
        process.execPath,
        '-e',
        `import { createOutboundFetch } from ${JSON.stringify(join(import.meta.dir, 'outbound.ts'))};
         const f = createOutboundFetch({ policy: { kind: 'credentialed' }, env: {} });
         const r = await f('https://127.0.0.1:${port}/check');
         process.stdout.write(await r.text());`,
      ],
      { env: { ...process.env, NODE_EXTRA_CA_CERTS: caFile }, stdout: 'pipe', stderr: 'pipe' },
    );
    const out = await new Response(proc.stdout).text();
    const exit = await proc.exited;
    expect(exit).toBe(0);
    expect(out).toBe('CORP_CA_OK');
  });
});

describe('createProxyWebSocketFactory (Cloud signaling over corporate proxy)', () => {
  test('tunnels wss:// WebSocket through HTTP CONNECT proxy with Basic auth and custom CA without leaking ticket to proxy', async () => {
    const cert = generateSelfSignedCert({ commonName: 'cloud.example.invalid', dnsNames: ['cloud.example.invalid'], ipAddresses: [] });
    const httpsSrv = createHttpsServer({ cert: cert.certPem, key: cert.keyPem });
    const wss = new WebSocketServer({ server: httpsSrv });
    const wsTickets: Array<string | undefined> = [];
    wss.on('connection', (sock, req) => {
      wsTickets.push(req.headers['x-signaling-ticket'] as string | undefined);
      sock.on('message', (msg) => sock.send(`echo:${msg.toString()}`));
    });
    cleanups.push(() => wss.close());
    const wssPort = await listenServer(httpsSrv);

    const proxy = await startConnectProxy({ overrideTargetPort: wssPort, requireAuth: 'alice:corp-secret' });

    const createWs = createProxyWebSocketFactory({
      env: { HTTPS_PROXY: `http://alice:corp-secret@127.0.0.1:${proxy.port}` },
      ca: cert.certPem,
      handshakeTimeoutMs: 5000,
    });

    const ws = createWs(`wss://cloud.example.invalid:${wssPort}/v1/signal/hub_1`, {
      headers: { 'X-Signaling-Ticket': 'ticket-secret-xyz' },
    });
    const reply = await new Promise<string>((resolve, reject) => {
      ws.onopen = () => ws.send('ping');
      ws.onmessage = (ev) => resolve(String(ev.data));
      ws.onerror = (err) => reject(err);
    });
    ws.close(1000, 'done');

    expect(reply).toBe('echo:ping');
    expect(wsTickets).toEqual(['ticket-secret-xyz']);
    expect(proxy.requests).toHaveLength(1);
    expect(proxy.requests[0]!.firstLine).toBe(`CONNECT cloud.example.invalid:${wssPort} HTTP/1.1`);
    // Signaling ticket must travel ONLY inside TLS, never in the proxy CONNECT headers!
    expect(proxy.requests[0]!.headers.join('\n')).not.toContain('ticket-secret-xyz');
  });

  test('bypasses proxy for NO_PROXY / loopback WebSocket targets, enforces offline, and fails closed on HTTP 407', async () => {
    const httpSrv = createHttpServer();
    const wss = new WebSocketServer({ server: httpSrv });
    wss.on('connection', (sock) => {
      sock.on('message', (msg) => sock.send(`direct:${msg.toString()}`));
    });
    cleanups.push(() => wss.close());
    const wsPort = await listenServer(httpSrv);

    const proxy = await startConnectProxy({ overrideTargetPort: wsPort, requireAuth: 'right:creds' });

    // Loopback bypasses proxy even when HTTP_PROXY / ALL_PROXY are set
    const directWsFactory = createProxyWebSocketFactory({
      env: { HTTP_PROXY: `http://wrong:creds@127.0.0.1:${proxy.port}`, ALL_PROXY: `http://wrong:creds@127.0.0.1:${proxy.port}` },
      handshakeTimeoutMs: 5000,
    });
    const ws = directWsFactory(`ws://127.0.0.1:${wsPort}/v1/signal/hub_1`);
    const reply = await new Promise<string>((resolve, reject) => {
      ws.onopen = () => ws.send('hello');
      ws.onmessage = (ev) => resolve(String(ev.data));
      ws.onerror = (err) => reject(err);
    });
    ws.close(1000, 'done');
    expect(reply).toBe('direct:hello');
    expect(proxy.requests).toHaveLength(0);

    // Wrong proxy credentials -> fails with 407 error and never leaks password
    const badAuthFactory = createProxyWebSocketFactory({
      env: { HTTP_PROXY: `http://alice:LEAK_ME_NOT@127.0.0.1:${proxy.port}` },
      handshakeTimeoutMs: 5000,
    });
    const badWs = badAuthFactory(`ws://cloud.example.invalid:${wsPort}/v1/signal/hub_1`);
    const err = await new Promise<Error>((resolve) => {
      badWs.onerror = (e) => resolve(e instanceof Error ? e : new Error(String(e)));
    });
    expect(err.message).toContain('407');
    expect(err.message).not.toContain('LEAK_ME_NOT');

    // Offline mode blocks WebSocket creation before any socket opens
    const offlineFactory = createProxyWebSocketFactory({ offline: true, env: { HTTPS_PROXY: `http://127.0.0.1:${proxy.port}` } });
    expect(() => offlineFactory(`wss://cloud.example.invalid:${wsPort}/v1/signal/hub_1`)).toThrow();
  });
});
