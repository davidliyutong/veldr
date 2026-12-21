// The app's origin in the app's session (protocol.ts): the UI's files are
// the shell's, its other requests go to the hub, every other https request
// to the network as it would.
import test from 'node:test';
import assert from 'node:assert/strict';
import { APP_HOST, APP_ORIGIN, codeHostForLabels, codeOriginForLabels } from './origin';
import { windowPath } from './paths';
import { viteAssets } from './devMode';
import {
  codeChannelHead,
  forHub,
  isAllowedCodePath,
  serveApp,
  serveCodeOrigin,
  type HandlingSession,
  type InterceptedRequest,
} from './protocol';

test("only the app's origin is the hub's", () => {
  for (const url of [`${APP_ORIGIN}/`, `${APP_ORIGIN}/api/m/local/files?x=1`, `https://${APP_HOST.toUpperCase()}/x`])
    assert.ok(forHub(url), url);
  for (const url of [`http://${APP_HOST}/`, `https://${APP_HOST}:8443/`, `https://x.${APP_HOST}/`, 'https://example.com/', 'nope'])
    assert.equal(forHub(url), false, url);
});

test("the session's https handler: the UI's files to the shell, the app's other requests to the hub, the rest passed through", async () => {
  let handler: ((req: Request) => Response | Promise<Response>) | undefined;
  const passed: Array<[string, boolean]> = [];
  const ses: HandlingSession = {
    protocol: {
      handle(scheme, h) {
        assert.equal(scheme, 'https');
        handler = h;
      },
    },
    fetch: async (req, init) => {
      passed.push([req.url, init.bypassCustomProtocolHandlers]);
      return new Response('network');
    },
  };
  const toHub: Array<[string, string, string | undefined]> = [];
  const toShell: Array<[string, string, string | undefined, string]> = [];
  serveApp(
    ses,
    {
      request: async (req, origin) => {
        toHub.push([req.method, new URL(req.url).pathname, origin]);
        return new Response('hub');
      },
    },
    {
      assets: async (req: InterceptedRequest, at) => {
        toShell.push([req.method, new URL(req.url).pathname, req.initiatorOrigin, at.origin]);
        return new Response('shell');
      },
    },
  );
  // Who made the request is the initiator Electron reports.
  const made = (url: string, initiatorOrigin?: string, method = 'GET') =>
    Object.assign(new Request(url, { method }), initiatorOrigin === undefined ? {} : { initiatorOrigin });
  for (const [path, method] of [
    ['/', 'GET'],
    ['/index.html', 'GET'],
    ['/assets/a.js', 'HEAD'],
    ['/m/local/gui/3', 'GET'],
  ])
    assert.equal(await (await handler!(made(`${APP_ORIGIN}${path}`, APP_ORIGIN, method))).text(), 'shell', path);
  for (const [path, method] of [
    ['/api/config', 'GET'],
    ['/api/nope', 'GET'],
    ['/ws', 'GET'],
    ['/m/local/gui/3/ws', 'GET'],
    ['/m/local/code/', 'GET'],
    ['/m/local/gui/3/close', 'POST'],
    ['/', 'POST'],
  ])
    assert.equal(await (await handler!(made(`${APP_ORIGIN}${path}`, APP_ORIGIN, method))).text(), 'hub', `${method} ${path}`);
  for (const o of ['null', 'https://example.com', 'http://localhost:3000'])
    assert.equal(await (await handler!(made(`${APP_ORIGIN}/api/config`, o))).text(), 'hub');
  assert.equal(await (await handler!(made('https://open-vsx.org/api', APP_ORIGIN))).text(), 'network');
  assert.deepEqual(toShell, [
    ['GET', '/', APP_ORIGIN, APP_ORIGIN],
    ['GET', '/index.html', APP_ORIGIN, APP_ORIGIN],
    ['HEAD', '/assets/a.js', APP_ORIGIN, APP_ORIGIN],
    ['GET', '/m/local/gui/3', APP_ORIGIN, APP_ORIGIN],
  ]);
  assert.deepEqual(toHub, [
    ['GET', '/api/config', APP_ORIGIN],
    ['GET', '/api/nope', APP_ORIGIN],
    ['GET', '/ws', APP_ORIGIN],
    ['GET', '/m/local/gui/3/ws', APP_ORIGIN],
    ['GET', '/m/local/code/', APP_ORIGIN],
    ['POST', '/m/local/gui/3/close', APP_ORIGIN],
    ['POST', '/', APP_ORIGIN],
    ['GET', '/api/config', 'null'],
    ['GET', '/api/config', 'https://example.com'],
    ['GET', '/api/config', 'http://localhost:3000'],
  ]);
  assert.deepEqual(passed, [['https://open-vsx.org/api', true]]);
});

test('serveApp with the Vite proxy and with the built files alike: the proxy fetches past the handler', async () => {
  let handler: ((req: Request) => Response | Promise<Response>) | undefined;
  const ses: HandlingSession = {
    protocol: {
      handle(_scheme, h) {
        handler = h;
      },
    },
    fetch: async (req) => new Response(`bypass:${req.url}`),
  };
  serveApp(ses, { request: async () => new Response('hub') }, { assets: viteAssets('http://127.0.0.1:5173') });
  const vite = await handler!(new Request(`${APP_ORIGIN}/src/main.tsx`));
  assert.equal(await vite.text(), 'bypass:http://127.0.0.1:5173/src/main.tsx');
  assert.match(
    vite.headers.get('Content-Security-Policy') ?? '',
    /connect-src 'self' http:\/\/127\.0\.0\.1:5173 ws:\/\/127\.0\.0\.1:5173;/,
  );
  assert.equal(await (await handler!(new Request(`${APP_ORIGIN}/api/config`))).text(), 'hub');
  assert.equal(await (await handler!(new Request('https://example.com/a'))).text(), 'bypass:https://example.com/a');
});

test('serveCodeOrigin and codeChannelHead restrict isolated VS Code partitions to one bound machine only', async () => {
  const host = codeHostForLabels('local', 'm1');
  const origin = codeOriginForLabels('local', 'm1');
  const binding = { hubId: 'local', machineId: 'm1', host, origin };
  assert.equal(isAllowedCodePath('/m/m1/code/', 'GET', 'm1'), true);
  assert.equal(isAllowedCodePath('/m/m1/code/proxyish/', 'GET', 'm1'), true);
  assert.equal(isAllowedCodePath('/m/m1/code/static/proxy/1', 'GET', 'm1'), true);
  assert.equal(isAllowedCodePath('/api/m/m1/code/status', 'GET', 'm1'), true);
  assert.equal(isAllowedCodePath('/api/m/m1/code/start', 'POST', 'm1'), true);
  for (const denied of [
    '/m/m2/code/',
    '/api/backend/settings',
    '/m/m1/code/proxy/3000/',
    '/m/m1/code//proxy/8080/',
    '/m/m1/code///absproxy/8080/',
    '/m/m1/code//PROXY',
    '/m/m1/code/%70roxy/8080/',
    '/m/m1/code//%70roxy/8080/',
    '/m/m1/code/%2e%2e/%2e%2e/other/code/',
    '/m/m1/code/%2e/proxy/8080/',
    '/m/m1/code/%2e%2e/proxy/8080/',
    '/m/m1/code/.%2e/proxy/8080/',
    '/m/m1/code/foo%2f..%2fproxy/8080/',
    '/m/m1/code/foo%5cbar',
    '/m/m1/code/%zz',
    '/m/m1/code/%00',
  ]) {
    assert.equal(isAllowedCodePath(denied, 'GET', 'm1'), false, denied);
  }

  let handler: ((req: Request) => Response | Promise<Response>) | undefined;
  const passed: string[] = [];
  const toHub: Array<[string, string | undefined]> = [];
  const ses: HandlingSession = {
    protocol: {
      handle(scheme, h) {
        assert.equal(scheme, 'https');
        handler = h;
      },
    },
    fetch: async (req) => {
      passed.push(req.url);
      return new Response('ext');
    },
  };
  serveCodeOrigin(
    ses,
    {
      request: async (req, orig) => {
        toHub.push([req.url, orig]);
        return new Response('code');
      },
    },
    binding,
  );
  const made = (url: string, initiatorOrigin?: string) =>
    Object.assign(new Request(url), initiatorOrigin === undefined ? {} : { initiatorOrigin });

  assert.equal((await handler!(made(`${origin}/m/m1/code/`, origin))).status, 200);
  assert.equal((await handler!(made(`${origin}/api/backend/settings`, origin))).status, 403);
  assert.equal((await handler!(made(`${origin}/m/m1/code//proxy/8080/`, origin))).status, 403);
  assert.equal((await handler!(made(`${origin}/m/m1/code///absproxy/8080/`, origin))).status, 403);
  assert.equal((await handler!(made(`${origin}/m/m1/code/%2e%2e/%2e%2e/other/code/`, origin))).status, 403);
  assert.equal((await handler!(made(`${origin}/m/m1/code/%2e/proxy/8080/`, origin))).status, 403);
  assert.equal((await handler!(made(`${APP_ORIGIN}/api/backend/settings`, origin))).status, 403);
  assert.equal((await handler!(made('https://open-vsx.org/x', origin))).status, 200);
  assert.deepEqual(toHub, [[`${APP_ORIGIN}/m/m1/code/`, APP_ORIGIN]]);
  assert.deepEqual(passed, ['https://open-vsx.org/x']);

  const wsHead = codeChannelHead(origin, binding, '/m/m1/code/ws?t=1', ['p1']);
  assert.ok(wsHead);
  assert.equal(wsHead.url, `${APP_ORIGIN}/m/m1/code/ws?t=1`);
  assert.equal(codeChannelHead(origin, binding, '/ws', []), undefined);
  assert.equal(codeChannelHead(origin, binding, '/m/m2/code/ws', []), undefined);
  assert.equal(codeChannelHead(origin, binding, '/m/m1/code//proxy/8080/', []), undefined);
  assert.equal(codeChannelHead(origin, binding, '/m/m1/code/%2e%2e/%2e%2e/other/code/', []), undefined);
  assert.equal(codeChannelHead(origin, binding, '/m/m1/code/%2e/proxy/8080/', []), undefined);
});

test('the window and hub agree on the path before and after decoding', () => {
  for (const path of [
    '/api/ui%2fsettings',
    '/api/%75i',
    '/api//ui/x',
    '/api/ui/%2e%2e',
    '/api/ui/%5c',
    '/api/ui/%2500',
    '/m/ssh%3A%2F%2Fhost/gui/7',
    '/m/m/%67ui/1',
    '/m/m/gui/%31',
    '/assets/a%2f..%2fb',
    '/%2561pi',
    '/%ff',
    '/%0a',
    '/%zz',
    '/%2fhost',
  ])
    assert.equal(windowPath('GET', path), undefined, path);
  for (const path of ['/', '/m/a%40host/gui/22', '/m/a/gui/1/']) {
    assert.equal(windowPath('HEAD', path), 'navigation');
    assert.equal(windowPath('GET', path, true), 'backend');
  }
  for (const path of ['/src/main.tsx', '/assets/a.js', '/@vite/client']) {
    assert.equal(windowPath('GET', path), 'file');
    assert.equal(windowPath('POST', path), 'backend');
  }
  for (const path of ['/api', '/api/m/a%2fb/x', '/ws', '/unknown', '/m/x/gui/9007199254740992', '/m/x/gui/1/close', '/m/x/code'])
    assert.equal(windowPath('GET', path), 'backend', path);
});
