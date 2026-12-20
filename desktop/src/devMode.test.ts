import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createDevHubRestarter,
  enforceDebugPort,
  isBackendSourceFile,
  LOOPBACK_DEBUG_ADDRESS,
  parseLoopbackOrigin,
  readDevToolsEndpoint,
  resolveDevMode,
  viteAssets,
  watchBackendSources,
  isPluginServerSource,
  type CommandLineLike,
  type RestartableHub,
  type WindowRef,
} from './devMode';
import { devAppCSP } from './csp';
import { APP_ORIGIN, remoteHubOrigin } from './origin';
import type { InterceptedRequest } from './protocol';

function fakeCommandLine(initial: Record<string, string> = {}) {
  const switches = new Map<string, string>(Object.entries(initial));
  const removed: string[] = [];
  const appended: Array<[string, string | undefined]> = [];
  const commandLine: CommandLineLike = {
    hasSwitch: (name) => switches.has(name),
    getSwitchValue: (name) => switches.get(name) ?? '',
    appendSwitch(name, value) {
      appended.push([name, value]);
      switches.set(name, value ?? '');
    },
    removeSwitch(name) {
      removed.push(name);
      switches.delete(name);
    },
  };
  return { commandLine, switches, removed, appended };
}

test('packaged app rejects --remote-debugging-port and related debugging flags', () => {
  const cases: Array<{ argv: string[]; switches?: Record<string, string> }> = [
    { argv: ['app', '--remote-debugging-port=9222'] },
    { argv: ['app', '--remote-debugging-port=0'] },
    { argv: ['app', '--remote-debugging-port'] },
    { argv: ['app', '--remote-debugging-port', '9222'] },
    { argv: ['app', '--REMOTE-DEBUGGING-PORT=9222'] },
    { argv: ['app', '--remote-debugging-address=127.0.0.1'] },
    { argv: ['app', '--remote-debugging-pipe'] },
    // Even if Playwright or a wrapper already spliced argv, commandLine catches it.
    { argv: ['app'], switches: { 'remote-debugging-port': '0' } },
    { argv: ['app'], switches: { 'remote-debugging-pipe': '' } },
  ];
  for (const tc of cases) {
    const { commandLine, switches } = fakeCommandLine(tc.switches);
    const res = enforceDebugPort({ isPackaged: true, argv: tc.argv, commandLine });
    assert.equal(res.kind, 'rejected', JSON.stringify(tc));
    assert.equal(switches.has('remote-debugging-port'), false);
    assert.equal(switches.has('remote-debugging-address'), false);
    assert.equal(switches.has('remote-debugging-pipe'), false);
  }
  // Normal packaged launch with no remote debugging switches proceeds disabled.
  const normal = fakeCommandLine();
  assert.deepEqual(
    enforceDebugPort({
      isPackaged: true,
      argv: ['app', '--user-data-dir=/tmp/u', '--', '--remote-debugging-port=9222'],
      commandLine: normal.commandLine,
    }),
    {
      kind: 'disabled',
    },
  );
});

test('dev build accepts --remote-debugging-port bound strictly to loopback (127.0.0.1)', () => {
  // Bare switch, =0, and =auto select a random OS port (0) on 127.0.0.1.
  for (const argv of [
    ['electron', '.', '--remote-debugging-port'],
    ['electron', '.', '--remote-debugging-port', '--user-data-dir=/tmp/u'],
    ['electron', '.', '--remote-debugging-port=0'],
    ['electron', '.', '--remote-debugging-port=auto'],
  ]) {
    const { commandLine, switches } = fakeCommandLine();
    const res = enforceDebugPort({ isPackaged: false, argv, commandLine });
    assert.deepEqual(res, { kind: 'enabled', port: '0', address: LOOPBACK_DEBUG_ADDRESS }, argv.join(' '));
    assert.equal(switches.get('remote-debugging-port'), '0');
    assert.equal(switches.get('remote-debugging-address'), '127.0.0.1');
  }

  // Explicit valid port also binds strictly to 127.0.0.1.
  for (const argv of [
    ['electron', '.', '--remote-debugging-port=9222'],
    ['electron', '.', '--remote-debugging-port', '9222', '--remote-debugging-address=127.0.0.1'],
  ]) {
    const { commandLine, switches } = fakeCommandLine();
    const res = enforceDebugPort({ isPackaged: false, argv, commandLine });
    assert.deepEqual(res, { kind: 'enabled', port: '9222', address: '127.0.0.1' });
    assert.equal(switches.get('remote-debugging-address'), '127.0.0.1');
  }

  // Playwright-style launch where commandLine has remote-debugging-port=0 after argv splice.
  {
    const { commandLine, switches } = fakeCommandLine({ 'remote-debugging-port': '0' });
    const res = enforceDebugPort({ isPackaged: false, argv: ['electron', '.'], commandLine });
    assert.deepEqual(res, { kind: 'enabled', port: '0', address: '127.0.0.1' });
    assert.equal(switches.get('remote-debugging-address'), '127.0.0.1');
  }

  // Any non-loopback address is rejected and stripped even in dev builds.
  for (const badAddr of ['0.0.0.0', '::', '::1', '192.168.1.5', 'localhost', '']) {
    const { commandLine, switches } = fakeCommandLine();
    const res = enforceDebugPort({
      isPackaged: false,
      argv: ['electron', '.', '--remote-debugging-port=0', `--remote-debugging-address=${badAddr}`],
      commandLine,
    });
    assert.equal(res.kind, 'rejected', `address ${badAddr}`);
    assert.equal(switches.has('remote-debugging-port'), false);
    assert.equal(switches.has('remote-debugging-address'), false);
  }

  // Invalid port values are rejected and stripped.
  for (const badPort of ['-1', '65536', 'abc', '0.0.0.0:9222']) {
    const { commandLine, switches } = fakeCommandLine();
    const res = enforceDebugPort({
      isPackaged: false,
      argv: ['electron', '.', `--remote-debugging-port=${badPort}`],
      commandLine,
    });
    assert.equal(res.kind, 'rejected', `port ${badPort}`);
    assert.equal(switches.has('remote-debugging-port'), false);
  }

  // No flag: disabled in dev build as well.
  const none = fakeCommandLine();
  assert.deepEqual(enforceDebugPort({ isPackaged: false, argv: ['electron', '.'], commandLine: none.commandLine }), { kind: 'disabled' });
});

test('readDevToolsEndpoint parses Chromium DevToolsActivePort safely', () => {
  const dir = mkdtempSync(join(tmpdir(), 'devmode-cdp-'));
  try {
    assert.equal(readDevToolsEndpoint(dir), undefined);
    writeFileSync(join(dir, 'DevToolsActivePort'), '54321\n/devtools/browser/abc-123\n');
    assert.deepEqual(readDevToolsEndpoint(dir), {
      port: 54321,
      wsPath: '/devtools/browser/abc-123',
      httpUrl: 'http://127.0.0.1:54321',
      wsUrl: 'ws://127.0.0.1:54321/devtools/browser/abc-123',
    });
    writeFileSync(join(dir, 'DevToolsActivePort'), 'not-a-port\n/devtools/browser/x\n');
    assert.equal(readDevToolsEndpoint(dir), undefined);
    writeFileSync(join(dir, 'DevToolsActivePort'), '70000\n/devtools/browser/x\n');
    assert.equal(readDevToolsEndpoint(dir), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseLoopbackOrigin and resolveDevMode stay loopback-only and inactive when packaged', () => {
  assert.equal(parseLoopbackOrigin(undefined), undefined);
  assert.equal(parseLoopbackOrigin('http://127.0.0.1:5173/'), 'http://127.0.0.1:5173');
  assert.equal(parseLoopbackOrigin('http://localhost:5173'), 'http://localhost:5173');
  assert.equal(parseLoopbackOrigin('http://[::1]:5173'), 'http://[::1]:5173');
  for (const bad of ['https://example.com', 'http://192.168.1.2:5173', 'http://u:p@127.0.0.1:5173', 'file:///tmp/x', 'nope']) {
    assert.throws(() => parseLoopbackOrigin(bad), bad);
  }

  const devEnv: NodeJS.ProcessEnv = {
    TEST_DEV_HUB_SOURCE: '1',
    TEST_DEV_VITE_URL: 'http://127.0.0.1:5173',
    TEST_BUN_BIN: '/opt/bin/bun',
  };
  // Packaged builds ignore every dev-mode override.
  assert.deepEqual(resolveDevMode({ isPackaged: true, env: devEnv, repoRoot: '/repo', defaultHubBin: '/app/hub', envPrefix: 'TEST_' }), {
    sourceHub: false,
    hubCommand: '/app/hub',
    hubArgs: ['desktop'],
    viteOrigin: undefined,
    watchBackendDir: undefined,
  });
  // Unpackaged source mode runs bun against backend/hosts/bun/main.ts and watches backend/.
  assert.deepEqual(resolveDevMode({ isPackaged: false, env: devEnv, repoRoot: '/repo', defaultHubBin: '/app/hub', envPrefix: 'TEST_' }), {
    sourceHub: true,
    hubCommand: '/opt/bin/bun',
    hubArgs: [join('/repo', 'backend', 'hosts', 'bun', 'main.ts'), 'desktop'],
    viteOrigin: 'http://127.0.0.1:5173',
    watchBackendDir: join('/repo', 'backend'),
  });
  // DEV_WATCH=0 disables file watching while keeping bun source hub.
  const noWatch = resolveDevMode({
    isPackaged: false,
    env: { ...devEnv, TEST_DEV_WATCH: '0' },
    repoRoot: '/repo',
    defaultHubBin: '/app/hub',
    envPrefix: 'TEST_',
  });
  assert.equal(noWatch.sourceHub, true);
  assert.equal(noWatch.watchBackendDir, undefined);
});

test("viteAssets answers a window's static files from Vite with the dev CSP, at the window's origin", async () => {
  const viteOrigin = 'http://127.0.0.1:5173';
  const assets = viteAssets(viteOrigin);
  const fetched: Request[] = [];
  const fakeFetch = async (req: Request): Promise<Response> => {
    fetched.push(req);
    const u = new URL(req.url);
    if (u.pathname === '/assets/not-modified') return new Response(null, { status: 304, headers: { ETag: '"v1"' } });
    if (u.pathname === '/assets/redir') return new Response(null, { status: 302, headers: { Location: `${viteOrigin}/next` } });
    return new Response('<html>vite</html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip', 'Content-Length': '999' },
    });
  };
  const makeReq = (path: string, initiatorOrigin?: string, origin = APP_ORIGIN): InterceptedRequest =>
    Object.assign(new Request(`${origin}${path}`), initiatorOrigin === undefined ? {} : { initiatorOrigin });
  const proxy = (req: InterceptedRequest, fetcher: (req: Request) => Promise<Response>, origin = APP_ORIGIN) =>
    assets(req, { origin, bypass: fetcher });

  // Static route proxies to Vite with dev CSP, security headers, and stripped encoding headers.
  const indexRes = await proxy(makeReq('/?tab=1'), fakeFetch);
  assert.ok(indexRes);
  assert.equal(indexRes.status, 200);
  assert.equal(await indexRes.text(), '<html>vite</html>');
  assert.equal(fetched[0].url, `${viteOrigin}/?tab=1`);
  assert.equal(indexRes.headers.get('Content-Security-Policy'), devAppCSP(viteOrigin));
  assert.equal(indexRes.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(indexRes.headers.get('Content-Encoding'), null);
  assert.equal(indexRes.headers.get('Content-Length'), null);

  // 304 null-body status does not throw and preserves ETag.
  const res304 = await proxy(makeReq('/assets/not-modified', APP_ORIGIN), fakeFetch);
  assert.equal(res304?.status, 304);
  assert.equal(res304?.headers.get('ETag'), '"v1"');

  // Redirect Location pointing to Vite is rewritten to the window's origin.
  const redir = await proxy(makeReq('/assets/redir', APP_ORIGIN), fakeFetch);
  assert.equal(redir?.status, 302);
  assert.equal(redir?.headers.get('Location'), `${APP_ORIGIN}/next`);
  const hubOrigin = remoteHubOrigin('h1');
  const remoteRedir = await proxy(makeReq('/assets/redir', hubOrigin, hubOrigin), fakeFetch, hubOrigin);
  assert.equal(remoteRedir.headers.get('Location'), `${hubOrigin}/next`);

  // Foreign or opaque initiator origins are rejected with 403 before contacting Vite.
  const beforeCount = fetched.length;
  for (const badOrigin of ['null', 'https://example.com', hubOrigin]) {
    const refused = await proxy(makeReq('/src/main.tsx', badOrigin), fakeFetch);
    assert.equal(refused?.status, 403);
  }
  assert.equal(fetched.length, beforeCount);

  // Unreachable Vite returns 503 cleanly.
  const down = await proxy(makeReq('/'), async () => {
    throw new Error('ECONNREFUSED');
  });
  assert.equal(down?.status, 503);
});

test('server plugin sources restart the development hub and UI edits stay with Vite', () => {
  for (const file of [
    'chat/hub/index.ts',
    'usage/shared/providers.ts',
    'git/protocol.ts',
    'gui\\machine\\index.ts',
    'agents/machine/detect/manifests/pi.toml',
  ])
    assert.equal(isPluginServerSource(file), true, file);
  for (const file of ['chat/ui/index.ts', 'ai/ui/manifest.ts', 'git/manifest.json', 'vault/hub/store.test.ts'])
    assert.equal(isPluginServerSource(file), false, file);
});

test('isBackendSourceFile and watchBackendSources filter backend runtime sources', () => {
  for (const p of ['kernel/http/app.ts', 'features/git/hub.ts', 'hosts\\bun\\main.ts', 'shared/lib/brand.ts', 'package.json']) {
    assert.equal(isBackendSourceFile(p), true, p);
  }
  for (const p of [
    '',
    'kernel/http/http.test.ts',
    'features/git/testdata/sample.json',
    'node_modules/hono/index.js',
    'scripts/build.ts',
    '.git/HEAD',
    'kernel/.hidden.ts',
    'kernel/app.ts~',
    'kernel/app.ts.swp',
    'shared/types.d.ts',
    'shared/testing.ts',
  ]) {
    assert.equal(isBackendSourceFile(p), false, p);
  }

  let listener: ((event: string, filename: string | Buffer | null) => void) | undefined;
  let closed = false;
  const emitter = new EventEmitter();
  const seen: string[] = [];
  const stop = watchBackendSources('/repo/backend', (f) => seen.push(f), {
    watch(_dir, _opts, fn) {
      listener = fn;
      return {
        on: (ev: string, h: (...args: unknown[]) => void) => emitter.on(ev, h),
        close: () => {
          closed = true;
        },
      } as unknown as ReturnType<typeof import('node:fs').watch>;
    },
  });
  listener?.('change', 'kernel/http/app.ts');
  listener?.('change', 'kernel/http/http.test.ts');
  listener?.('change', Buffer.from('features\\chat\\hub.ts'));
  listener?.('change', null);
  assert.deepEqual(seen, ['kernel/http/app.ts', 'features/chat/hub.ts']);
  stop();
  assert.equal(closed, true);
});

test('dev Hub restart helper preserves window references, debounces, serializes, and survives failures', async () => {
  interface FakeWin extends WindowRef {
    readonly id: string;
    destroyed: boolean;
    closed: boolean;
    close(): void;
  }
  const makeWin = (id: string): FakeWin => ({
    id,
    destroyed: false,
    closed: false,
    isDestroyed() {
      return this.destroyed;
    },
    close() {
      this.closed = true;
      this.destroyed = true;
    },
  });
  const mainWin = makeWin('main');
  const detachedWin = makeWin('detached');
  const closedWin = makeWin('already-gone');
  closedWin.destroyed = true;

  let pid = 100;
  let restarts = 0;
  let failNext = false;
  let releaseRestart: (() => void) | undefined;
  const hub: RestartableHub = {
    get pid() {
      return pid;
    },
    async restart() {
      restarts++;
      if (releaseRestart) {
        const wait = new Promise<void>((r) => {
          const prev = releaseRestart!;
          releaseRestart = () => {
            prev();
            r();
          };
        });
        await wait;
      }
      if (failNext) {
        failNext = false;
        throw new Error('syntax error');
      }
      pid++;
    },
  };

  const timers: Array<{ fn: () => void; cancelled: boolean }> = [];
  const reattached: Array<{ windows: readonly FakeWin[]; pid: number | undefined }> = [];
  const errors: unknown[] = [];

  const restarter = createDevHubRestarter({
    hub,
    getWindows: () => [mainWin, detachedWin, closedWin],
    onReattached: (windows, nextPid) => reattached.push({ windows, pid: nextPid }),
    onError: (err) => errors.push(err),
    debounceMs: 200,
    setTimer(fn) {
      const entry = { fn, cancelled: false };
      timers.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
  });

  // 1. Burst of file changes debounces to a single restart and keeps exact window references.
  restarter.schedule('kernel/a.ts');
  restarter.schedule('kernel/b.ts');
  assert.equal(timers[0].cancelled, true);
  assert.equal(timers[1].cancelled, false);
  timers[1].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(restarts, 1);
  assert.equal(reattached.length, 1);
  assert.equal(reattached[0].pid, 101);
  assert.equal(reattached[0].windows.length, 2);
  assert.strictEqual(reattached[0].windows[0], mainWin);
  assert.strictEqual(reattached[0].windows[1], detachedWin);
  assert.equal(mainWin.closed, false);
  assert.equal(detachedWin.closed, false);

  // 2. Edits during an in-flight restart coalesce into one follow-up restart without overlap.
  let gateResolve: (() => void) | undefined;
  const slowHub: RestartableHub = {
    get pid() {
      return pid;
    },
    async restart() {
      restarts++;
      if (restarts === 2) {
        await new Promise<void>((r) => {
          gateResolve = r;
        });
      }
      pid++;
    },
  };
  const serialized = createDevHubRestarter({
    hub: slowHub,
    getWindows: () => [mainWin, detachedWin],
    onReattached: (windows, nextPid) => reattached.push({ windows, pid: nextPid }),
  });
  const first = serialized.restartNow('edit1.ts');
  const second = serialized.restartNow('edit2.ts');
  const third = serialized.restartNow('edit3.ts');
  assert.equal(restarts, 2);
  gateResolve!();
  const [r1, r2, r3] = await Promise.all([first, second, third]);
  assert.equal(restarts, 3); // edit2 + edit3 coalesced into a single follow-up restart
  assert.strictEqual(r1[0], mainWin);
  assert.strictEqual(r2[0], mainWin);
  assert.strictEqual(r3[0], mainWin);

  // 3. Failed restart (e.g. TypeScript syntax error) reports error and preserves windows; next save recovers.
  failNext = true;
  const keptAfterFail = await restarter.restartNow('broken.ts');
  assert.equal(errors.length, 1);
  assert.equal(keptAfterFail.length, 2);
  assert.strictEqual(keptAfterFail[0], mainWin);
  assert.strictEqual(keptAfterFail[1], detachedWin);
  const keptAfterFix = await restarter.restartNow('fixed.ts');
  assert.strictEqual(keptAfterFix[0], mainWin);
  assert.equal(reattached.at(-1)?.pid, pid);

  // 4. dispose() cancels pending timers and ignores subsequent calls.
  const beforeDispose = restarts;
  restarter.schedule('after.ts');
  restarter.dispose();
  assert.equal(timers.at(-1)?.cancelled, true);
  await restarter.restartNow('ignored.ts');
  assert.equal(restarts, beforeDispose);
});
