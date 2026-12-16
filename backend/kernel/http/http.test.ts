import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { SLUG } from '#shared/lib/brand.ts';
import { discard } from '#shared/lib/log.ts';
import { Fail } from '../fail.ts';
import { memoryAudit } from '../testing.ts';
import { Http, jsonBody, readBody } from './app.ts';
import { Guard, hostOnly, type GuardOptions } from './guard.ts';

/** An Http with one route, GET /api/machines. */
function testHttp(o: GuardOptions = {}) {
  const audit = memoryAudit();
  const http = new Http({
    guard: new Guard(o),
    audit: audit.audit,
    logger: discard,
    machine: () => undefined,
  });
  http.app.get('/api/machines', (c) => c.json([]));
  http.app.get('/whoami', (c) => c.json({ client: c.var.client, sameHost: c.var.sameHost, trustedOrigin: c.var.trustedOrigin }));
  const request = (
    host: string,
    init: {
      origin?: string;
      remote?: string;
      user?: string;
      deviceId?: string;
      headers?: Record<string, string>;
      method?: string;
      body?: string;
      path?: string;
      desktop?: boolean;
    } = {},
  ) => {
    const headers = new Headers(init.headers);
    headers.set('Host', host);
    if (init.origin) headers.set('Origin', init.origin);
    const req = new Request(`http://localhost${init.path ?? '/api/machines'}`, { method: init.method ?? 'GET', headers, body: init.body });
    const desktop = init.desktop ?? false;
    return Promise.resolve(
      http.app.fetch(req, {
        remote: desktop ? undefined : (init.remote ?? '192.0.2.1'),
        desktop,
        user: init.user,
        deviceId: init.deviceId,
      }),
    );
  };
  return { http, audit, request };
}

describe('guard', () => {
  test('offline guard descriptions do not evaluate dynamic events or override audit decisions', async () => {
    const { http, request, audit } = testHttp();
    let calls = 0;
    const dynamic = http.mutating(() => {
      calls++;
      return 'runtime';
    });
    const plugin = http.mutating({ prefix: 'plugin', name: 'default' });
    expect(http.defaultAuditEvent(dynamic)).toBeNull();
    expect(http.defaultAuditEvent(plugin)).toBe('plugin.default');
    expect(calls).toBe(0);
    http.app.post('/dynamic', dynamic, (c) => c.text('ok'));
    http.app.post('/override', plugin, (c) => {
      c.set('event', 'chosen');
      return c.text('ok');
    });
    http.app.post('/unchanged', plugin, (c) => {
      c.set('unchanged', true);
      return c.text('ok');
    });
    for (const path of ['/dynamic', '/override', '/unchanged'])
      expect((await request('localhost', { path, method: 'POST', desktop: true })).status).toBe(200);
    expect(calls).toBe(1);
    expect(audit.records().map((r) => r.event)).toEqual(['runtime', 'plugin.chosen']);
  });

  test('Host and Origin for desktop and hublink clients', async () => {
    const { request } = testHttp({ allowedOrigins: [`https://${SLUG}.localhost`, 'https://ide.example.com'] });
    const hublink = { deviceId: 'dev-1' };
    const cases: Array<[string, string, number, { deviceId?: string; desktop?: boolean }?]> = [
      // Without an Origin: the shell's own requests, a hublink client's.
      ['127.0.0.1:7780', '', 200, hublink],
      ['[::1]:7780', '', 200, hublink],
      [`${SLUG}.localhost`, '', 200, { desktop: true }],
      // The explicitly allowed origins.
      [`${SLUG}.localhost`, `https://${SLUG}.localhost`, 200, { desktop: true }],
      [`${SLUG}.localhost`, `https://${SLUG}.localhost`, 200, hublink],
      ['ide.example.com', 'https://ide.example.com', 200, hublink],
      // Remote desktop windows over authenticated Noise-IK hublink match their `.localhost` origin.
      [`hub1.hub.${SLUG}.localhost`, `https://hub1.hub.${SLUG}.localhost`, 200, hublink],
      [`hub1.hub.${SLUG}.localhost`, `https://HUB1.hub.${SLUG}.localhost`, 200, hublink],
      // ...only over hublink, only https, only their own host.
      [`hub1.hub.${SLUG}.localhost`, `https://hub1.hub.${SLUG}.localhost`, 403],
      [`hub1.hub.${SLUG}.localhost`, `https://hub1.hub.${SLUG}.localhost`, 403, { desktop: true }],
      [`hub1.hub.${SLUG}.localhost`, `http://hub1.hub.${SLUG}.localhost`, 403, hublink],
      [`hub1.hub.${SLUG}.localhost`, `https://hub2.hub.${SLUG}.localhost`, 403, hublink],
      [`hub1.hub.${SLUG}.localhost`, 'https://evil.example', 403, hublink],
      ['localhost:7780', 'https://localhost:7780', 403, hublink],
      // No page of a loopback address is the hub's own, whatever its host and port.
      ['localhost:7780', 'http://localhost:7780', 403],
      ['LocalHost:7780', 'http://localhost:7780', 403],
      ['[::1]:7780', 'http://[::1]:7780', 403],
      ['localhost', 'http://localhost', 403],
      ['127.0.0.1:7780', 'http://127.0.0.1:7780', 403],
      ['127.0.0.1:7780', 'http://127.0.0.1:7780', 403, { desktop: true }],
      ['localhost:7780', 'http://localhost:7780', 403, hublink],
      ['localhost', 'https://localhost', 403],
      ['[::1]', 'https://[::1]', 403],
      ['evil.example.com', '', 403], // DNS rebinding
      ['[127.0.0.1]', '', 403], // RFC 3986 brackets apply only to IPv6
      ['[127.0.0.1]:7780', '', 403],
      ['::1%', '', 403],
      ['[::1%evil.com]:8080', '', 403],
      ['::1%lo0', '', 403],
      ['::1% foo', '', 403],
      ['127.0.0.1:7780', 'https://evil.example', 403], // cross-site
      ['127.0.0.1:7780', 'null', 403],
      [`${SLUG}.localhost`, 'null', 403, hublink],
      ['ide.example.com', 'http://ide.example.com', 403], // scheme must match
      ['localhost:7780', 'http://localhost:3000', 403],
      ['127.0.0.1:7780', 'http://localhost:7780', 403],
      ['localhost:7780', 'http://127.0.0.1:7780', 403],
      ['localhost:7780', 'http://app.localhost:7780', 403],
      ['localhost:7780', 'ftp://localhost:7780', 403],
      ['ide.example.com', 'http://localhost:7780', 403],
      ['localhost:7780', 'not a url', 403],
    ];
    for (const [host, origin, want, extra] of cases) {
      const res = await request(host, { origin: origin || undefined, ...extra });
      expect([host, origin, extra, res.status]).toEqual([host, origin, extra, want]);
    }
  });

  // The guard's refusals are JSON naming what is wrong, with the security headers.
  test('refusals', async () => {
    const { request } = testHttp();
    let res = await request('evil.example.com');
    expect([res.status, await res.json()]).toEqual([403, { error: 'host_not_allowed', message: `${SLUG}: host not allowed` }]);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    res = await request('127.0.0.1:7780', { origin: 'https://evil.example' });
    expect(await res.json()).toMatchObject({ error: 'origin_not_allowed' });
    expect(res.headers.get('Referrer-Policy')).toBe('same-origin');
  });

  test('hostOnly', () => {
    for (const [i, want] of Object.entries({
      'localhost:7780': 'localhost',
      localhost: 'localhost',
      '[::1]:7780': '::1',
      '[::1]': '::1',
      '::1': '::1',
      'fe80::1': 'fe80::1',
      '127.0.0.1:80': '127.0.0.1',
    }))
      expect([i, hostOnly(i)]).toEqual([i, want]);
  });

  // trustedOrigin vouches only for an explicitly allowed origin the request
  // carries (the desktop app's); nothing else stands in for an Origin.
  test('trustedOrigin', () => {
    const g = new Guard({ allowedOrigins: [`https://${SLUG}.localhost`] });
    const facts = (host: string, origin: string | null, more: Record<string, string> = {}) => {
      const headers = new Headers(more);
      if (origin) headers.set('Origin', origin);
      return { host, headers };
    };
    expect(g.trustedOrigin(facts(`${SLUG}.localhost`, `https://${SLUG.toUpperCase()}.localhost`))).toBe(`https://${SLUG}.localhost`);
    expect(g.trustedOrigin(facts('localhost:7780', 'http://localhost:7780'))).toBe('');
    expect(g.trustedOrigin(facts(`hub1.hub.${SLUG}.localhost`, `https://hub1.hub.${SLUG}.localhost`))).toBe('');
    // No Fetch Metadata vouches for a request without an Origin.
    for (const site of ['same-origin', 'same-site', 'none', 'cross-site'])
      expect(g.trustedOrigin(facts(`${SLUG}.localhost`, null, { 'Sec-Fetch-Site': site }))).toBe('');
  });

  // An invalid allowed origin is logged and ignored.
  test('invalid allowed origins', () => {
    const logs: string[] = [];
    const g = new Guard({ allowedOrigins: ['not an origin', 'https://ok.example'], logger: (l) => void logs.push(l) });
    expect(logs).toEqual(['ignoring invalid allowed origin "not an origin"']);
    expect(g.hostAllowed('ok.example')).toBe(true);
  });
});

describe('who a request is', () => {
  test('the desktop client, a hublink peer and a bare loopback peer', async () => {
    const { request } = testHttp({ allowedOrigins: [`https://${SLUG}.localhost`] });
    const who = async (host: string, init: Parameters<typeof request>[1]) => {
      const res = await request(host, { path: '/whoami', ...init });
      return [res.status, res.status === 200 ? await res.json() : (((await res.json()) as { error: string }).error as unknown)];
    };
    expect(await who(`${SLUG}.localhost`, { desktop: true, origin: `https://${SLUG}.localhost` })).toEqual([
      200,
      { client: 'desktop', sameHost: true, trustedOrigin: `https://${SLUG}.localhost` },
    ]);
    expect(
      await who(`${SLUG}.localhost`, { deviceId: 'dev-1', user: 'ann', remote: '127.0.0.1', origin: `https://${SLUG}.localhost` }),
    ).toEqual([200, { client: 'remote', sameHost: false, trustedOrigin: `https://${SLUG}.localhost` }]);
    expect(
      await who('127.0.0.1:7780', {
        remote: '127.0.0.1',
        user: 'ann',
        headers: { 'Remote-User': 'ann', 'X-Forwarded-User': 'ann', 'X-Device-Id': 'dev-1', 'Sec-Fetch-Site': 'same-origin' },
      }),
    ).toEqual([403, 'forbidden']);
  });
});

describe('answers', () => {
  // A Fail is answered as {error, message} with its status; anything else
  // thrown is a 500 failed; neither is cached.
  test('errors are JSON', async () => {
    const { http, request } = testHttp();
    http.app.get('/fail', () => {
      throw new Fail('nope', 409, 'not now');
    });
    http.app.get('/throw', () => {
      throw new Error('boom');
    });
    let res = await request('localhost', { deviceId: 'paired', path: '/fail' });
    expect([res.status, await res.json(), res.headers.get('Cache-Control'), res.headers.get('X-Content-Type-Options')]).toEqual([
      409,
      { error: 'nope', message: 'not now' },
      'no-store',
      'nosniff',
    ]);
    res = await request('localhost', { deviceId: 'paired', path: '/throw' });
    expect([res.status, await res.json()]).toEqual([500, { error: 'failed', message: 'boom' }]);
    res = await request('localhost', { deviceId: 'paired', path: '/none', method: 'POST' });
    expect([res.status, await res.json()]).toEqual([404, { error: 'not_found', message: 'no route for POST /none' }]);
  });

  // A JSON body is limited, parsed and checked against its schema; what
  // fails is answered with the route's code.
  test('jsonBody', async () => {
    const { http, request } = testHttp();
    http.app.post('/b', jsonBody(z.object({ n: z.number() }), { limit: 16, code: 'invalid' }), (c) => c.json(c.req.valid('json')));
    const post = async (body: string, headers: Record<string, string> = {}) => {
      const res = await request('localhost', { deviceId: 'paired', path: '/b', method: 'POST', body, headers });
      return [res.status, ((await res.json()) as { error?: string }).error ?? 'ok'];
    };
    expect(await post('{"n":1}')).toEqual([200, 'ok']);
    expect(await post('{"n":"1"}')).toEqual([400, 'invalid']);
    expect(await post('{')).toEqual([400, 'invalid']);
    expect(await post('')).toEqual([400, 'invalid']);
    expect(await post('{"n":1,"pad":"xxxxxxxxxxxx"}')).toEqual([413, 'too_large']);
    // A Content-Length over the limit is refused before reading.
    expect(await post('{"n":1}', { 'Content-Length': '1000' })).toEqual([413, 'too_large']);
  });
});

test('revoking an in-flight body read cancels the stream and never returns a valid prefix', async () => {
  let cancelled = 0;
  let pending!: () => void;
  const started = new Promise<void>((resolve) => {
    pending = resolve;
  });
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{}'));
    },
    pull() {
      pending();
    },
    cancel() {
      cancelled++;
    },
  });
  const controller = new AbortController();
  const result = readBody(new Request('http://localhost/', { method: 'POST', body }), 1024, controller.signal);
  await started;
  controller.abort(new Error('revoked'));
  await expect(result).rejects.toThrow('revoked');
  expect(cancelled).toBe(1);
  expect(body.locked).toBe(false);
});
