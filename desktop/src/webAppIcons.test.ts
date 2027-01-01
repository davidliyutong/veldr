// Web App icon detection (webAppIcons.ts): which icons a page and its manifest
// name, the order they are tried in, the bounds of every fetch, and when an
// app is detected again.
import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_WEB_APP_ICON_BYTES } from '@workspace/desktop-contract/contract/webApps';
import ipHostVectors from '../../spec/vectors/ip-hosts.json';
import type { WebAppIconUpdate } from '@workspace/desktop-contract';
import { APP_ORIGIN } from './origin';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ClientRequest, ClientRequestConstructorOptions } from 'electron';
import {
  detectWebAppIcon,
  electronIconFetcher,
  iconCredentials,
  iconTries,
  iconUrlAllowed,
  isLocalWebHost,
  largestIconSize,
  MAX_ICON_DOWNLOAD_BYTES,
  MAX_WEB_APP_ICON_REDIRECTS,
  MAX_WEB_APP_ICON_TRIES,
  parseIconLinks,
  parseManifestIcons,
  rankIconCandidates,
  WEB_APP_ICON_PAGE_MAX_BYTES,
  WEB_APP_ICON_REFRESH_MS,
  WEB_APP_ICON_RETRY_MS,
  WebAppIcons,
  type IconFetcher,
} from './webAppIcons';
import { FaviconCache, MAX_FAVICON_ICONS, type SyncedWebApp } from './webApps';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const pngUrl = (bytes: Uint8Array = PNG) => `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`;

const PAGE = `<!doctype html><html><head>
<meta charset="utf-8">
<link rel="icon" href="/favicon-16.png" sizes="16x16">
<link rel="icon" type="image/svg+xml" href="/icon.svg">
<link rel=icon href='/favicon-32.png' sizes='32x32'>
<link rel="shortcut icon" href="/legacy.ico">
<link href="/apple.png?v=1&amp;x=2" rel="apple-touch-icon">
<link rel="manifest" href="/site.webmanifest">
<link rel="stylesheet" href="/x.css">
</head><body><link rel="icon" href="/in-body.png"></body></html>`;

test('parseIconLinks reads the head: apple-touch-icon, icons with their sizes, the manifest; never SVG nor what the body says', () => {
  const { icons, manifest } = parseIconLinks(PAGE, 'https://app.example.com/start/');
  assert.equal(manifest, 'https://app.example.com/site.webmanifest');
  assert.deepEqual(icons, [
    { url: 'https://app.example.com/favicon-16.png', source: 'icon', size: 16 },
    { url: 'https://app.example.com/favicon-32.png', source: 'icon', size: 32 },
    { url: 'https://app.example.com/legacy.ico', source: 'icon', size: 0 },
    { url: 'https://app.example.com/apple.png?v=1&x=2', source: 'apple-touch-icon', size: 0 },
  ]);
  assert.equal(largestIconSize('16x16 48x48 any'), 48);
  assert.equal(largestIconSize('any'), 0);
  // Only http(s) addresses.
  assert.deepEqual(
    parseIconLinks(
      '<link rel="icon" href="javascript:alert(1)"><link rel="icon" href="data:image/png;base64,AA">',
      'https://a.example.com/',
    ).icons,
    [],
  );
});

test('parseManifestIcons keeps raster icons whose purpose includes any', () => {
  const icons = parseManifestIcons(
    {
      icons: [
        { src: '/i/192.png', sizes: '192x192', type: 'image/png' },
        { src: 'i/512.png', sizes: '512x512', purpose: 'any maskable' },
        { src: '/i/mask.png', sizes: '192x192', purpose: 'maskable' },
        { src: '/i/vector.svg', sizes: 'any' },
        { src: '/i/vector2', type: 'image/svg+xml' },
        { src: 42 },
      ],
    },
    'https://app.example.com/assets/manifest.json',
  );
  assert.deepEqual(icons, [
    { url: 'https://app.example.com/i/192.png', source: 'manifest', size: 192 },
    { url: 'https://app.example.com/assets/i/512.png', source: 'manifest', size: 512 },
  ]);
  assert.deepEqual(parseManifestIcons('nope', 'https://a.example.com/m.json'), []);
});

test('rankIconCandidates: apple-touch-icon, manifest and icons of 32 px or more (nearest 128 first), unknown sizes, /favicon.ico, then small ones', () => {
  const page = 'https://app.example.com/start';
  const ranked = rankIconCandidates(
    [
      { url: 'https://app.example.com/16.png', source: 'icon', size: 16 },
      { url: 'https://app.example.com/32.png', source: 'icon', size: 32 },
      { url: 'https://app.example.com/unknown.ico', source: 'icon', size: 0 },
      { url: 'https://app.example.com/m512.png', source: 'manifest', size: 512 },
      { url: 'https://app.example.com/m192.png', source: 'manifest', size: 192 },
      { url: 'https://app.example.com/apple.png', source: 'apple-touch-icon', size: 0 },
      { url: 'https://app.example.com/32.png', source: 'icon', size: 32 },
    ],
    page,
  ).map((c) => c.url.replace('https://app.example.com', ''));
  assert.deepEqual(ranked, ['/apple.png', '/m192.png', '/m512.png', '/32.png', '/unknown.ico', '/favicon.ico', '/16.png']);
  // The tries are bounded, and /favicon.ico is always one of them.
  const tries = iconTries(
    rankIconCandidates(
      ranked.map((u, i) => ({ url: `https://app.example.com${u}?${i}`, source: 'manifest', size: 64 })),
      page,
    ),
  );
  assert.equal(tries.length, MAX_WEB_APP_ICON_TRIES);
  assert.equal(tries.at(-1)?.url, 'https://app.example.com/favicon.ico');
});

/** A fetcher serving `routes` (path, or full URL, -> response factory) and
 * recording what was asked and with which credentials. */
function serve(routes: Record<string, () => Response>) {
  const asked: string[] = [];
  const credentials: Record<string, string> = {};
  const fetcher: IconFetcher = async (url, init) => {
    asked.push(url);
    credentials[url] = init.credentials;
    assert.ok(init.signal instanceof AbortSignal, 'every fetch has a time limit');
    const u = new URL(url);
    const make = routes[url] ?? routes[u.pathname + u.search] ?? routes[u.pathname];
    return make ? make() : new Response('not found', { status: 404 });
  };
  return { fetcher, asked, credentials };
}

const redirect =
  (location: string, status = 302) =>
  () =>
    new Response(null, { status, headers: { location } });

test('detectWebAppIcon fetches the page, its manifest and the best icons in turn; keeps the first raster image of at most 32 KiB', async () => {
  const kept: string[] = [];
  const store = (bytes: Uint8Array) => {
    const cache = new FaviconCache({ iconsOnly: true });
    const url = cache.put('k', null, bytes);
    if (url) kept.push(url);
    return url;
  };
  const { fetcher, asked } = serve({
    '/start/': () => new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    '/site.webmanifest': () => new Response(JSON.stringify({ icons: [{ src: '/m192.png', sizes: '192x192' }] })),
    // The apple-touch-icon is too big, the manifest's is an SVG in disguise, the 32 px one is a PNG.
    '/apple.png': () => new Response(new Uint8Array(MAX_WEB_APP_ICON_BYTES + 1)),
    '/m192.png': () => new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', { headers: { 'content-type': 'image/png' } }),
    '/favicon-32.png': () => new Response(PNG, { headers: { 'content-type': 'image/png' } }),
  });
  const icon = await detectWebAppIcon('https://app.example.com/start/', fetcher, APP_ORIGIN, store);
  assert.equal(icon, pngUrl());
  assert.deepEqual(asked, [
    'https://app.example.com/start/',
    'https://app.example.com/site.webmanifest',
    'https://app.example.com/apple.png?v=1&x=2',
    'https://app.example.com/m192.png',
    'https://app.example.com/favicon-32.png',
  ]);
});

test('a large PNG is resized before caching, with bounds on download, dimensions and output', async () => {
  const large = Buffer.alloc(61823);
  large.set(PNG);
  large.write('IHDR', 12);
  large.writeUInt32BE(512, 16);
  large.writeUInt32BE(512, 20);
  const cache = new FaviconCache({ iconsOnly: true });
  const calls: number[] = [];
  async function detect(input: Uint8Array, output = PNG) {
    const { fetcher } = serve({
      '/': () => new Response('<link rel="icon" sizes="512x512" href="/icon.png">', { headers: { 'content-type': 'text/html' } }),
      '/icon.png': () => new Response(new Uint8Array(input)),
    });
    return detectWebAppIcon(
      'https://app.example.com/',
      fetcher,
      APP_ORIGIN,
      (bytes, type) => cache.put('k', type, bytes),
      (_bytes, size) => {
        calls.push(size);
        return output;
      },
    );
  }
  assert.equal(await detect(large), pngUrl());
  assert.equal(cache.get('k'), pngUrl());
  assert.equal(await detect(large, new Uint8Array(MAX_WEB_APP_ICON_BYTES + 1)), '');
  assert.equal(await detect(Buffer.concat([large], MAX_ICON_DOWNLOAD_BYTES + 1)), '');
  large.writeUInt32BE(65535, 20);
  assert.equal(await detect(large), '');
  large.writeUInt32BE(512, 20);
  large.write('<svg>', 0);
  assert.equal(await detect(large), '');
  assert.deepEqual(calls, [128, 128]);
});

test('detectWebAppIcon falls back to /favicon.ico, reads only the head of a long page, and never fetches the app or a non-web address', async () => {
  const store = (bytes: Uint8Array) => new FaviconCache({ iconsOnly: true }).put('k', null, bytes);
  const ico = new Uint8Array([0, 0, 1, 0, 1, 0, 16, 16, 0, 0]);
  let pulled = 0;
  const { fetcher, asked } = serve({
    '/': () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            pulled += 64 * 1024;
            // A page that never ends; only its first 256 KiB is read.
            if (pulled > 10 * WEB_APP_ICON_PAGE_MAX_BYTES) c.close();
            else c.enqueue(new TextEncoder().encode(' '.repeat(64 * 1024)));
          },
        }),
        { headers: { 'content-type': 'text/html' } },
      ),
    '/favicon.ico': () => new Response(ico),
  });
  assert.equal(
    await detectWebAppIcon('https://plain.example.com/', fetcher, APP_ORIGIN, store),
    `data:image/x-icon;base64,${Buffer.from(ico).toString('base64')}`,
  );
  assert.ok(pulled <= WEB_APP_ICON_PAGE_MAX_BYTES + 2 * 64 * 1024, `read ${pulled} bytes`);
  assert.deepEqual(asked, ['https://plain.example.com/', 'https://plain.example.com/favicon.ico']);

  // The app's own origin and other schemes are never fetched.
  const never = serve({});
  assert.equal(await detectWebAppIcon(`${APP_ORIGIN}/`, never.fetcher, APP_ORIGIN, store), '');
  assert.equal(await detectWebAppIcon('file:///etc/passwd', never.fetcher, APP_ORIGIN, store), '');
  assert.deepEqual(never.asked, []);

  // A page linking icons on the app's origin: those are skipped.
  const own = serve({ '/': () => new Response(`<link rel="apple-touch-icon" href="${APP_ORIGIN}/icon.png">`) });
  assert.equal(await detectWebAppIcon('https://evil.example.com/', own.fetcher, APP_ORIGIN, store), '');
  assert.deepEqual(own.asked, ['https://evil.example.com/', 'https://evil.example.com/favicon.ico']);
});

test('detectWebAppIcon follows at most 3 redirects, checking every address: never to the local machine or network for a public app', async () => {
  const store = (bytes: Uint8Array) => new FaviconCache({ iconsOnly: true }).put('k', null, bytes);
  // A public page sending the fetch to the hub host's loopback and its network.
  const local = serve({
    'https://app.example.com/': redirect('http://127.0.0.1:8080/admin'),
    'https://app.example.com/favicon.ico': redirect('http://[::ffff:7f00:1]/favicon.ico', 301),
  });
  assert.equal(await detectWebAppIcon('https://app.example.com/', local.fetcher, APP_ORIGIN, store), '');
  assert.deepEqual(local.asked, ['https://app.example.com/', 'https://app.example.com/favicon.ico']);

  // Redirects within the app are followed, the page read at the address that answered.
  const moved = serve({
    'https://example.com/': redirect('https://www.example.com/start', 301),
    'https://www.example.com/start': redirect('/home/'),
    'https://www.example.com/home/': () =>
      new Response('<link rel="apple-touch-icon" href="t.png">', { headers: { 'content-type': 'text/html' } }),
    'https://www.example.com/home/t.png': () => new Response(PNG),
  });
  assert.equal(await detectWebAppIcon('https://example.com/', moved.fetcher, APP_ORIGIN, store), pngUrl());
  assert.deepEqual(moved.asked, [
    'https://example.com/',
    'https://www.example.com/start',
    'https://www.example.com/home/',
    'https://www.example.com/home/t.png',
  ]);

  // A fourth redirect is not followed.
  const loop = serve({
    'https://a.example.net/': redirect('https://a.example.net/1'),
    'https://a.example.net/1': redirect('https://a.example.net/2'),
    'https://a.example.net/2': redirect('https://a.example.net/3'),
    'https://a.example.net/3': redirect('https://a.example.net/4'),
    'https://a.example.net/4': () =>
      new Response('<link rel="icon" href="/never.png" sizes="64x64">', { headers: { 'content-type': 'text/html' } }),
  });
  await detectWebAppIcon('https://a.example.net/', loop.fetcher, APP_ORIGIN, store);
  assert.equal(loop.asked.filter((u) => /\/\d$/.test(u)).length, MAX_WEB_APP_ICON_REDIRECTS);
  assert.ok(!loop.asked.includes('https://a.example.net/4'));

  // An app on the local network (a development server) reaches it.
  const dev = serve({
    'http://localhost:5173/': () =>
      new Response('<link rel="icon" href="http://127.0.0.1:5173/i.png" sizes="64x64">', { headers: { 'content-type': 'text/html' } }),
    'http://127.0.0.1:5173/i.png': () => new Response(PNG),
  });
  assert.equal(await detectWebAppIcon('http://localhost:5173/', dev.fetcher, APP_ORIGIN, store), pngUrl());
});

test("detectWebAppIcon sends the app profile's cookies to the app's own site only", async () => {
  const store = (bytes: Uint8Array) => new FaviconCache({ iconsOnly: true }).put('k', null, bytes);
  const { fetcher, asked, credentials } = serve({
    'https://mail.example.com/': redirect('https://accounts.example.com/login'),
    'https://accounts.example.com/login': () =>
      new Response('<link rel="apple-touch-icon" href="https://static.cdn.test/a.png"><link rel="icon" href="/i.png" sizes="64x64">', {
        headers: { 'content-type': 'text/html' },
      }),
    'https://static.cdn.test/a.png': redirect('https://bank.test/transfer?to=x'),
    'https://bank.test/transfer?to=x': () => new Response('no', { status: 403 }),
    'https://accounts.example.com/i.png': () => new Response(PNG),
  });
  assert.equal(await detectWebAppIcon('https://mail.example.com/', fetcher, APP_ORIGIN, store), pngUrl());
  assert.deepEqual(asked, [
    'https://mail.example.com/',
    'https://accounts.example.com/login',
    'https://static.cdn.test/a.png',
    'https://bank.test/transfer?to=x',
    'https://accounts.example.com/i.png',
  ]);
  assert.deepEqual(credentials, {
    'https://mail.example.com/': 'include',
    // A sibling of the app's host is not taken for its site without the public suffix list.
    'https://accounts.example.com/login': 'omit',
    'https://static.cdn.test/a.png': 'omit',
    'https://bank.test/transfer?to=x': 'omit',
    'https://accounts.example.com/i.png': 'omit',
  });
  assert.equal(iconCredentials('https://cdn.mail.example.com/x.png', 'https://mail.example.com/'), 'include');
  assert.equal(iconCredentials('https://example.com/x.png', 'https://www.example.com/'), 'include');
  assert.equal(iconCredentials('https://com/x.png', 'https://example.com/'), 'omit');
});

test('isLocalWebHost: loopback, private, link-local, .local and single-label hosts; iconUrlAllowed keeps them for local apps', () => {
  for (const url of [
    'http://localhost/',
    'http://app.localhost/',
    'http://127.0.0.1/',
    'http://2130706433/',
    'http://0.0.0.0/',
    'http://10.1.2.3/',
    'http://172.16.0.1/',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.100.1.1/',
    'http://[::1]/',
    'http://[::]/',
    'http://[fe80::1]/',
    'http://[fd12:3456::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://[::ffff:10.0.0.1]/',
    'http://[::ffff:0:127.0.0.1]/',
    'http://[2002:7f00:1::1]/',
    'http://[2001:0000::1]/',
    'http://[64:ff9b:1::1]/',
    'http://[100::1]/',
    'http://metadata.google.internal/',
    'http://printer.local/',
    'http://nas/',
  ]) {
    assert.equal(isLocalWebHost(url), true, url);
    assert.equal(iconUrlAllowed(url, 'https://app.example.com/', APP_ORIGIN), false, url);
    assert.equal(iconUrlAllowed(url, 'http://192.168.1.20:8080/', APP_ORIGIN), true, url);
  }
  for (const ip of ipHostVectors.privateOrReservedIps) {
    const bare = ip.replace(/^\[|\]$/g, '');
    const host = bare.includes(':') ? `[${bare}]` : bare;
    assert.equal(isLocalWebHost(`http://${host}/`), true, ip);
  }
  for (const ip of ipHostVectors.publicIps) {
    const host = ip.includes(':') ? `[${ip}]` : ip;
    assert.equal(isLocalWebHost(`http://${host}/`), false, ip);
  }
  for (const url of [
    'https://example.com/',
    'http://8.8.8.8/',
    'http://172.32.0.1/',
    'http://[2606:4700::1111]/',
    'http://[::ffff:8.8.8.8]/',
  ]) {
    assert.equal(isLocalWebHost(url), false, url);
    assert.equal(iconUrlAllowed(url, 'https://app.example.com/', APP_ORIGIN), true, url);
  }
  assert.equal(iconUrlAllowed(`${APP_ORIGIN}/x.png`, 'http://localhost:3000/', APP_ORIGIN), false);
  // Invalid, non-web, app-origin, credentialed, or malformed (`..` / leading-dot) appUrls must never unlock local icon fetches.
  for (const badAppUrl of [
    '',
    'not-a-url',
    'file:///etc/passwd',
    'javascript:alert(1)',
    `${APP_ORIGIN}/`,
    'https://user:pass@localhost:3000/',
    'https://evil..example.com/',
    'https://app.example.com../',
    'https://..example.com/',
    'https://.example.com/',
  ]) {
    assert.equal(iconUrlAllowed('http://127.0.0.1:8080/admin', badAppUrl, APP_ORIGIN), false, `local icon for ${badAppUrl}`);
    assert.equal(iconUrlAllowed('https://example.com/icon.png', badAppUrl, APP_ORIGIN), false, `public icon for ${badAppUrl}`);
  }
  assert.equal(iconUrlAllowed('https://evil..example.com/icon.png', 'https://app.example.com/', APP_ORIGIN), false);
  assert.equal(isLocalWebHost('https://app.example.com../'), true);
});

/** What electronIconFetcher asks of Electron's net.request: a request that
 * records its options, headers and whether a redirect was followed. */
function fakeRequest() {
  const made: Array<{
    options: ClientRequestConstructorOptions;
    headers: Record<string, string>;
    followed: boolean;
    ended: boolean;
    aborted: boolean;
    req: EventEmitter;
  }> = [];
  const request = (options: ClientRequestConstructorOptions): ClientRequest => {
    const req = new EventEmitter();
    const rec = { options, headers: {} as Record<string, string>, followed: false, ended: false, aborted: false, req };
    made.push(rec);
    Object.assign(req, {
      setHeader: (name: string, value: string) => (rec.headers[name] = value),
      followRedirect: () => (rec.followed = true),
      end: () => (rec.ended = true),
      abort: () => (rec.aborted = true),
    });
    return req as unknown as ClientRequest;
  };
  return { made, request };
}

test("electronIconFetcher follows no redirect, sends the credentials it is told and streams a response's body", async () => {
  const { made, request } = fakeRequest();
  const fetcher = electronIconFetcher(request);

  const redirected = fetcher('https://app.example.com/', {
    signal: new AbortController().signal,
    credentials: 'include',
    headers: { Accept: 'text/html' },
  });
  const r = made[0]!;
  assert.deepEqual(r.options, { url: 'https://app.example.com/', method: 'GET', redirect: 'manual', credentials: 'include' });
  assert.deepEqual(r.headers, { Accept: 'text/html' });
  assert.equal(r.ended, true);
  r.req.emit('redirect', 302, 'GET', 'http://127.0.0.1/admin', {});
  // Electron cancels a manual redirect not followed, which then fails the request.
  r.req.emit('error', new Error('Redirect was cancelled'));
  const res = await redirected;
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), 'http://127.0.0.1/admin');
  assert.equal(r.followed, false);

  const icon = fetcher('https://cdn.test/i.png', { signal: new AbortController().signal, credentials: 'omit' });
  const i = made[1]!;
  assert.equal(i.options.credentials, 'omit');
  const body = new PassThrough();
  Object.assign(body, { statusCode: 200, headers: { 'content-type': 'image/png', 'set-cookie': ['a=1', 'b=2'] } });
  i.req.emit('response', body);
  body.end(Buffer.from(PNG));
  const got = await icon;
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'image/png');
  assert.deepEqual(new Uint8Array(await got.arrayBuffer()), PNG);

  const ac = new AbortController();
  const aborted = fetcher('https://slow.test/', { signal: ac.signal, credentials: 'omit' });
  ac.abort(new Error('timeout'));
  await assert.rejects(aborted, /timeout/);
  assert.equal(made[2]!.aborted, true);
});

function iconsFixture() {
  let now = 1_000_000;
  const updates: WebAppIconUpdate[] = [];
  const cache = new FaviconCache({ iconsOnly: true, now: () => now });
  const pages = new Map<string, number>();
  const profilesAsked: Array<string | undefined> = [];
  let icon: Uint8Array | undefined = PNG;
  const icons = new WebAppIcons({
    origin: APP_ORIGIN,
    cache,
    fetcherFor: (profile) => {
      profilesAsked.push(profile);
      if (profile === 'gone') return undefined;
      return async (url) => {
        const u = new URL(url);
        if (u.pathname === '/') pages.set(u.host, (pages.get(u.host) ?? 0) + 1);
        return u.pathname === '/favicon.ico' && icon ? new Response(new Uint8Array(icon)) : new Response('', { status: 404 });
      };
    },
    onIcon: (u) => updates.push(u),
    now: () => now,
  });
  return {
    icons,
    cache,
    updates,
    pages,
    profilesAsked,
    advance: (ms: number) => (now += ms),
    setIcon: (b: Uint8Array | undefined) => (icon = b),
  };
}

const app = (id: string, extra: Partial<SyncedWebApp> = {}): SyncedWebApp => ({
  id,
  url: `https://${id}.example.com/`,
  userAgent: 'standard',
  autoIcon: true,
  ...extra,
});

test('WebAppIcons detects auto icons through the app profile’s session, once; again after a week, or six hours after finding nothing', async () => {
  const f = iconsFixture();
  f.icons.sync([app('chat', { profile: 'work' }), app('mail', { autoIcon: false }), app('gone', { profile: 'gone' })]);
  await f.icons.idle();
  assert.deepEqual(f.profilesAsked, ['work', 'gone'], 'only auto apps, each through its own profile');
  assert.deepEqual(f.updates, [{ app: 'chat', icon: pngUrl() }]);
  assert.deepEqual(f.icons.list(), [{ app: 'chat', icon: pngUrl() }]);

  // A sync soon after fetches nothing.
  f.icons.sync([app('chat', { profile: 'work' })]);
  await f.icons.idle();
  assert.equal(f.pages.get('chat.example.com'), 1);

  // After a week the icon is fetched again (and kept meanwhile).
  f.advance(WEB_APP_ICON_REFRESH_MS);
  f.icons.sync([app('chat', { profile: 'work' })]);
  await f.icons.idle();
  assert.equal(f.pages.get('chat.example.com'), 2);
  assert.equal(f.updates.length, 1, 'the same icon is not announced again');

  // An app whose detection finds nothing is tried again only after six hours.
  f.setIcon(undefined);
  f.icons.sync([app('chat', { profile: 'work' }), app('docs')]);
  await f.icons.idle();
  f.icons.sync([app('chat', { profile: 'work' }), app('docs')]);
  await f.icons.idle();
  assert.equal(f.pages.get('docs.example.com'), 1);
  f.advance(WEB_APP_ICON_RETRY_MS);
  f.icons.sync([app('chat', { profile: 'work' }), app('docs')]);
  await f.icons.idle();
  assert.equal(f.pages.get('docs.example.com'), 2);

  // An app gone or moved loses its icon (the page is told).
  f.icons.sync([app('docs')]);
  assert.deepEqual(f.updates.at(-1), { app: 'chat', icon: '' });
  assert.deepEqual(f.icons.list(), []);
});

test("WebAppIcons takes a running app's raster favicon while no icon was detected, and never an SVG", async () => {
  const f = iconsFixture();
  f.setIcon(undefined);
  f.icons.sync([app('chat')]);
  await f.icons.idle();
  assert.deepEqual(f.updates, []);
  f.icons.noteFavicon('chat', `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`);
  f.icons.noteFavicon('other', pngUrl());
  assert.deepEqual(f.updates, []);
  f.icons.noteFavicon('chat', pngUrl());
  assert.deepEqual(f.updates, [{ app: 'chat', icon: pngUrl() }]);
  // Once it has one, a favicon does not replace it.
  const other = new Uint8Array([...PNG, 1]);
  f.icons.noteFavicon('chat', pngUrl(other));
  assert.equal(f.updates.length, 1);
});

test('WebAppIcons keeps its icons within the cache bound of 64', async () => {
  const f = iconsFixture();
  const many = Array.from({ length: MAX_FAVICON_ICONS + 6 }, (_, i) => app(`a${i}`));
  f.icons.sync(many);
  await f.icons.idle();
  assert.equal(f.cache.size, MAX_FAVICON_ICONS);
});

test('a new default profile cannot reuse the previous profile icon', async () => {
  const f = iconsFixture();
  for (const profile of ['work', 'personal']) {
    f.icons.sync([app('chat', { profile })]);
    await f.icons.idle();
  }
  assert.deepEqual(f.profilesAsked, ['work', 'personal']);
});
