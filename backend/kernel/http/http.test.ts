import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { SLUG } from '#shared/lib/brand.ts';
import { discard } from '#shared/lib/log.ts';
import { whoOf } from '../audit.ts';
import { Access, DEFAULT_GRANTS, type Grant } from '../access/index.ts';
import { Fail } from '../fail.ts';
import { memoryAudit } from '../testing.ts';
import { Http, jsonBody } from './app.ts';
import { Guard, appCSP, hostOnly, type GuardOptions } from './guard.ts';

/** An Http with one route, GET /api/machines. */
function testHttp(o: GuardOptions = {}, grants: readonly Grant[] = DEFAULT_GRANTS) {
  const audit = memoryAudit();
  const http = new Http({
    guard: new Guard(o),
    audit: audit.audit,
    access: new Access(grants),
    logger: discard,
    machine: () => undefined,
  });
  http.app.get('/api/machines', (c) => c.json([]));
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
  test('Host and Origin for desktop and hublink clients', async () => {
    const { request } = testHttp({ allowedOrigins: [`https://${SLUG}.localhost`, 'https://ide.example.com'] });
    const cases: Array<[string, string, number, { deviceId?: string }?]> = [
      ['127.0.0.1:7780', '', 200],
      ['localhost:7780', 'http://localhost:7780', 200],
      ['LocalHost:7780', 'http://localhost:7780', 200],
      ['[::1]:7780', 'http://[::1]:7780', 200],
      ['localhost', 'http://localhost', 200],
      ['localhost', 'https://localhost', 403],
      ['[::1]', 'https://[::1]', 403],
      ['[::1]:7780', '', 200],
      [`${SLUG}.localhost`, `https://${SLUG}.localhost`, 200],
      ['ide.example.com', 'https://ide.example.com', 200],
      // Remote desktop windows over authenticated Noise-IK hublink match their `.localhost` origin.
      [`hub1.hub.${SLUG}.localhost`, `https://hub1.hub.${SLUG}.localhost`, 200, { deviceId: 'dev-1' }],
      [`hub1.hub.${SLUG}.localhost`, 'https://evil.example', 403, { deviceId: 'dev-1' }],
      ['evil.example.com', '', 403], // DNS rebinding
      ['127.0.0.1:7780', 'https://evil.example', 403], // cross-site
      ['127.0.0.1:7780', 'null', 403],
      ['ide.example.com', 'http://ide.example.com', 403], // scheme must match
      // Another page of the same machine is another site.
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
      expect([host, origin, res.status]).toEqual([host, origin, want]);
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

  // trustedOrigin vouches only for explicitly allowed origins (e.g. desktop origin).
  test('trustedOrigin', () => {
    const g = new Guard({ allowedOrigins: [`https://${SLUG}.localhost`] });
    const facts = (host: string, origin: string | null, remote = '127.0.0.1', more: Record<string, string> = {}, method = 'GET') => {
      const headers = new Headers(more);
      if (origin) headers.set('Origin', origin);
      return { method, host, headers, remote };
    };
    expect(g.trustedOrigin(facts(`${SLUG}.localhost`, `https://${SLUG.toUpperCase()}.localhost`, '10.0.0.1'))).toBe(
      `https://${SLUG}.localhost`,
    );
    expect(g.trustedOrigin(facts('localhost:7780', 'http://localhost:7780'))).toBe('');
    // A page's own GET carries no Origin: Sec-Fetch-Site vouches for it.
    expect(g.trustedOrigin(facts(`${SLUG}.localhost`, null, '10.0.0.1', { 'Sec-Fetch-Site': 'same-origin' }))).toBe(
      `https://${SLUG}.localhost`,
    );
    expect(g.trustedOrigin(facts(`${SLUG}.localhost`, null, '10.0.0.1', { 'Sec-Fetch-Site': 'cross-site' }))).toBe('');
    expect(g.trustedOrigin(facts(`${SLUG}.localhost`, null, '10.0.0.1', { 'Sec-Fetch-Site': 'same-origin' }, 'POST'))).toBe('');
  });

  // An invalid allowed origin is logged and ignored.
  test('invalid allowed origins', () => {
    const logs: string[] = [];
    const g = new Guard({ allowedOrigins: ['not an origin', 'https://ok.example'], logger: (l) => void logs.push(l) });
    expect(logs).toEqual(['ignoring invalid allowed origin "not an origin"']);
    expect(g.hostAllowed('ok.example')).toBe(true);
  });
});

describe('CSP', () => {
  // The policy of the desktop UI shell: scripts of its own origin and WebAssembly
  // only, framed by its own pages only; no otherHost loopback framing.
  test('appCSP', () => {
    const csp = appCSP();
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval';");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).not.toContain("script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("; frame-src 'self'; ");
    expect(csp).not.toContain('http://127.0.0.1:*');
    expect(csp).not.toContain('http://localhost:*');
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
    let res = await request('localhost', { path: '/fail' });
    expect([res.status, await res.json(), res.headers.get('Cache-Control'), res.headers.get('X-Content-Type-Options')]).toEqual([
      409,
      { error: 'nope', message: 'not now' },
      'no-store',
      'nosniff',
    ]);
    res = await request('localhost', { path: '/throw' });
    expect([res.status, await res.json()]).toEqual([500, { error: 'failed', message: 'boom' }]);
    res = await request('localhost', { path: '/none', method: 'POST' });
    expect([res.status, await res.json()]).toEqual([404, { error: 'not_found', message: 'no route for POST /none' }]);
  });

  // A JSON body is limited, parsed and checked against its schema; what
  // fails is answered with the route's code.
  test('jsonBody', async () => {
    const { http, request } = testHttp();
    http.app.post('/b', jsonBody(z.object({ n: z.number() }), { limit: 16, code: 'invalid' }), (c) => c.json(c.req.valid('json')));
    const post = async (body: string, headers: Record<string, string> = {}) => {
      const res = await request('localhost', { path: '/b', method: 'POST', body, headers });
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

  // A viewer (a user below operate) is refused writable and mutating
  // routes, and reads.
  test('a viewer', async () => {
    const { http, request, audit } = testHttp({}, [{ subject: '*', tag: '*', level: 'view' }]);
    http.app.post('/w', http.writable, (c) => c.text('w'));
    http.app.post('/m', http.mutating('x.y'), (c) => c.text('m'));
    for (const path of ['/w', '/m']) {
      const res = await request('localhost', { path, method: 'POST' });
      expect([path, res.status, await res.json()]).toEqual([path, 403, { error: 'forbidden', message: 'not allowed' }]);
    }
    expect((await request('localhost')).status).toBe(200);
    expect(audit.lines).toEqual([]);
  });

  // A remote peer with no matching grant is refused every request, audited; the
  // desktop app's built-in windows are admin whatever the grants; authenticated
  // Peer.user matches user grants, while spoofed HTTP identity headers are ignored.
  test('grants use authenticated Peer.user and ignore all HTTP proxy headers', async () => {
    const { http, request, audit } = testHttp({}, [{ subject: 'ann', tag: '*', level: 'operate' }]);
    http.app.post('/m', http.mutating('x.y'), (c) => c.text('m'));

    // Unauthenticated peer fails closed even with spoofed proxy headers.
    let res = await request('localhost', {
      headers: {
        'Remote-User': 'ann',
        'X-Forwarded-User': 'ann',
        'Tailscale-User-Login': 'ann',
        'Cf-Access-Authenticated-User-Email': 'ann',
      },
    });
    expect([res.status, await res.json()]).toEqual([403, { error: 'forbidden', message: 'not allowed' }]);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(audit.lines.map((l) => JSON.parse(l))).toEqual([expect.objectContaining({ event: 'denied.access', path: '/api/machines' })]);
    expect(JSON.parse(audit.lines[0]).user).toBeUndefined();

    // Authenticated Peer.user without a grant is refused and audited with that user.
    res = await request('localhost', { user: 'bob', headers: { 'Remote-User': 'ann' } });
    expect(res.status).toBe(403);
    expect(audit.lines.map((l) => JSON.parse(l).user)).toEqual([undefined, 'bob']);

    // Authenticated Peer.user with an operate grant succeeds.
    res = await request('localhost', { user: 'ann' });
    expect(res.status).toBe(200);
    res = await request('localhost', { path: '/m', method: 'POST', user: 'ann' });
    expect([res.status, await res.text()]).toEqual([200, 'm']);

    // Built-in desktop windows stay admin regardless of grants.
    res = await request('localhost', { desktop: true });
    expect(res.status).toBe(200);
    res = await request('localhost', { path: '/m', method: 'POST', desktop: true });
    expect([res.status, await res.text()]).toEqual([200, 'm']);

    expect(whoOf('127.0.0.1', 'ann')).toEqual({ remote: '127.0.0.1', user: 'ann' });
    expect(whoOf(undefined, undefined)).toEqual({});
  });
});
