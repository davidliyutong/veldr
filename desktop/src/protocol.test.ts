// The app's origin in the app's session (protocol.ts): its requests go to
// the hub, every other https request to the network as it would.
import test from 'node:test';
import assert from 'node:assert/strict';
import { APP_HOST, APP_ORIGIN, codeHostForLabels, codeOriginForLabels } from './origin';
import { codeChannelHead, forHub, isAllowedCodePath, serveApp, serveCodeOrigin, type HandlingSession } from './protocol';

test("only the app's origin is the hub's", () => {
  for (const url of [`${APP_ORIGIN}/`, `${APP_ORIGIN}/api/m/local/files?x=1`, `https://${APP_HOST.toUpperCase()}/x`])
    assert.ok(forHub(url), url);
  for (const url of [`http://${APP_HOST}/`, `https://${APP_HOST}:8443/`, `https://x.${APP_HOST}/`, 'https://example.com/', 'nope'])
    assert.equal(forHub(url), false, url);
});

test("the session's https handler: the app's origin to the hub, the rest passed through", async () => {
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
  const toHub: Array<[string, string | undefined]> = [];
  serveApp(ses, {
    request: async (req, origin) => {
      toHub.push([req.url, origin]);
      return new Response('hub');
    },
  });
  // Who made the request is the initiator Electron reports.
  const made = (url: string, initiatorOrigin?: string) =>
    Object.assign(new Request(url), initiatorOrigin === undefined ? {} : { initiatorOrigin });
  assert.equal(await (await handler!(made(`${APP_ORIGIN}/index.html`))).text(), 'hub');
  for (const o of [APP_ORIGIN, 'null', 'https://example.com', 'http://localhost:3000'])
    assert.equal(await (await handler!(made(`${APP_ORIGIN}/api/config`, o))).text(), 'hub');
  assert.equal(await (await handler!(made('https://open-vsx.org/api', APP_ORIGIN))).text(), 'network');
  assert.deepEqual(toHub, [
    [`${APP_ORIGIN}/index.html`, undefined],
    [`${APP_ORIGIN}/api/config`, APP_ORIGIN],
    [`${APP_ORIGIN}/api/config`, 'null'],
    [`${APP_ORIGIN}/api/config`, 'https://example.com'],
    [`${APP_ORIGIN}/api/config`, 'http://localhost:3000'],
  ]);
  assert.deepEqual(passed, [['https://open-vsx.org/api', true]]);
});

test('serveApp devProxy intercepts matched app-origin requests and falls through to the hub otherwise', async () => {
  let handler: ((req: Request) => Response | Promise<Response>) | undefined;
  const ses: HandlingSession = {
    protocol: {
      handle(_scheme, h) {
        handler = h;
      },
    },
    fetch: async (req) => new Response(`bypass:${req.url}`),
  };
  const toHub: string[] = [];
  serveApp(
    ses,
    {
      request: async (req) => {
        toHub.push(req.url);
        return new Response('hub');
      },
    },
    {
      devProxy(req, bypass) {
        if (new URL(req.url).pathname.startsWith('/api/')) return undefined;
        return bypass(new Request(`http://127.0.0.1:5173${new URL(req.url).pathname}`));
      },
    },
  );
  assert.equal(await (await handler!(new Request(`${APP_ORIGIN}/src/main.tsx`))).text(), 'bypass:http://127.0.0.1:5173/src/main.tsx');
  assert.equal(await (await handler!(new Request(`${APP_ORIGIN}/api/config`))).text(), 'hub');
  assert.equal(await (await handler!(new Request('https://example.com/a'))).text(), 'bypass:https://example.com/a');
  assert.deepEqual(toHub, [`${APP_ORIGIN}/api/config`]);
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
    '/api/settings',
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
  assert.equal((await handler!(made(`${origin}/api/settings`, origin))).status, 403);
  assert.equal((await handler!(made(`${origin}/m/m1/code//proxy/8080/`, origin))).status, 403);
  assert.equal((await handler!(made(`${origin}/m/m1/code///absproxy/8080/`, origin))).status, 403);
  assert.equal((await handler!(made(`${origin}/m/m1/code/%2e%2e/%2e%2e/other/code/`, origin))).status, 403);
  assert.equal((await handler!(made(`${origin}/m/m1/code/%2e/proxy/8080/`, origin))).status, 403);
  assert.equal((await handler!(made(`${APP_ORIGIN}/api/settings`, origin))).status, 403);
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
