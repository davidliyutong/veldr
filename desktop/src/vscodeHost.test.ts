// Isolated-origin VS Code host tests (PLAN.md §5.5, §13 Step 2 desktop):
// - Safe collision-free DNS label encoding & per-(hubId, machineId) origin + partition isolation.
// - Strict single-machine `protocol.handle('https')` routing (no other machines, no other Hub APIs,
//   no port proxy, no APP_ORIGIN access, external HTTPS passthrough).
// - Strictly scoped MessagePort WebSocket routing (`resolveChannelHead` / `codeChannelHead`).
// - Shared placement scaling, lazy creation, reparenting, lifecycle freeze/unload tiers & exemptions.
// - Main-process focus event reporting (`vscode.viewFocus`), permission scoping, navigation containment.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { WebPreferences, WindowOpenHandlerResponse } from 'electron';
import type { ViewRect, VscodeViewFocus } from '../../web/src/host/contract';
import { channels } from './bridge';
import { APP_HOST, APP_ORIGIN, DNS_LABEL_RE, isCodeOrigin, parseCodeOrigin } from './origin';
import { FREEZE_AFTER_MS, UNLOAD_AFTER_MS } from './viewLifecycle';
import {
  encodeDnsLabel,
  VscodeHost,
  vscodeOriginFor,
  vscodePaneUrl,
  type VscodeDownloadItemLike,
  type VscodeHostWindowLike,
  type VscodeSessionLike,
  type VscodeWebContentsLike,
  type VscodeWebContentsViewLike,
} from './vscodeHost';

class FakeDebugger {
  attached = false;
  readonly commands: Array<{ method: string; params?: Record<string, unknown> }> = [];
  isAttached() {
    return this.attached;
  }
  attach() {
    this.attached = true;
  }
  detach() {
    this.attached = false;
  }
  async sendCommand(method: string, params?: Record<string, unknown>) {
    this.commands.push({ method, params });
    return {};
  }
}

class FakeVscodeWebContents implements VscodeWebContentsLike {
  readonly debugger = new FakeDebugger();
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  windowOpenHandler?: (details: { url: string }) => WindowOpenHandlerResponse;
  destroyed = false;
  lateDestroyed = false;
  audible = false;
  devtoolsOpen = false;
  url = '';
  loadedUrls: string[] = [];
  zoomFactors: number[] = [];
  focusCount = 0;

  isDestroyed() {
    return this.destroyed;
  }
  isCurrentlyAudible() {
    return this.audible;
  }
  isDevToolsOpened() {
    return this.devtoolsOpen;
  }
  loadURL(url: string) {
    this.url = url;
    this.loadedUrls.push(url);
  }
  getURL() {
    return this.url;
  }
  focus() {
    this.focusCount++;
  }
  close() {
    if (!this.destroyed) {
      this.destroyed = true;
      if (!this.lateDestroyed) this.emit('destroyed');
    }
  }
  reportDestroyed() {
    this.emit('destroyed');
  }
  setZoomFactor(factor: number) {
    this.zoomFactors.push(factor);
  }
  setWindowOpenHandler(handler: (details: { url: string }) => WindowOpenHandlerResponse) {
    this.windowOpenHandler = handler;
  }
  on = ((event: string, listener: (...args: unknown[]) => void) => {
    if (!this.listeners.has(event)) this.listeners.set(event, []);
    this.listeners.get(event)!.push(listener);
  }) as VscodeWebContentsLike['on'];
  emit(event: string, ...args: unknown[]) {
    for (const fn of [...(this.listeners.get(event) ?? [])]) fn(...args);
  }
}

class FakeVscodeView implements VscodeWebContentsViewLike {
  readonly webContents = new FakeVscodeWebContents();
  bounds: ViewRect | null = null;
  boundsCalls = 0;
  visible = false;
  visibleCalls: boolean[] = [];
  backgroundColor?: string;
  constructor(readonly prefs: WebPreferences) {}
  setBounds(rect: ViewRect) {
    this.bounds = { ...rect };
    this.boundsCalls++;
  }
  setVisible(visible: boolean) {
    this.visible = visible;
    this.visibleCalls.push(visible);
  }
  setBackgroundColor(color: string) {
    this.backgroundColor = color;
  }
}

class FakeVscodeSession implements VscodeSessionLike {
  httpsHandler?: (req: Request) => Response | Promise<Response>;
  bypassed: string[] = [];
  permReqHandler?: (
    contents: { getURL(): string },
    permission: string,
    callback: (granted: boolean) => void,
    details: { requestingUrl: string },
  ) => void;
  permCheckHandler?: (
    contents: { getURL(): string } | null,
    permission: string,
    requestingOrigin: string,
    details: { requestingUrl?: string },
  ) => boolean;
  willDownloadHandler?: (item: VscodeDownloadItemLike, wc: VscodeWebContentsLike) => void;

  readonly protocol = {
    handle: (scheme: string, handler: (req: Request) => Response | Promise<Response>) => {
      assert.equal(scheme, 'https');
      this.httpsHandler = handler;
    },
  };
  async fetch(req: Request, init: { bypassCustomProtocolHandlers: boolean }) {
    assert.equal(init.bypassCustomProtocolHandlers, true);
    this.bypassed.push(req.url);
    return new Response(`net:${req.url}`, { status: 200 });
  }
  setPermissionRequestHandler(handler: NonNullable<FakeVscodeSession['permReqHandler']>) {
    this.permReqHandler = handler;
  }
  setPermissionCheckHandler(handler: NonNullable<FakeVscodeSession['permCheckHandler']>) {
    this.permCheckHandler = handler;
  }
  onWillDownload(listener: (item: VscodeDownloadItemLike, wc: VscodeWebContentsLike) => void) {
    this.willDownloadHandler = listener;
  }
}

class FakeHostWindow implements VscodeHostWindowLike {
  destroyed = false;
  scaleFactor = 1;
  readonly children: FakeVscodeView[] = [];
  readonly sent: Array<{ channel: string; payload: unknown }> = [];
  constructor(readonly id: string) {}
  isDestroyed() {
    return this.destroyed;
  }
  getScaleFactor() {
    return this.scaleFactor;
  }
  addChildView(view: VscodeWebContentsViewLike) {
    const v = view as FakeVscodeView;
    if (!this.children.includes(v)) this.children.push(v);
  }
  removeChildView(view: VscodeWebContentsViewLike) {
    const i = this.children.indexOf(view as FakeVscodeView);
    if (i >= 0) this.children.splice(i, 1);
  }
  send(channel: string, payload: unknown) {
    this.sent.push({ channel, payload });
  }
}

function createFixture() {
  let clock = 10_000;
  let scheduled: { at: number; fn: () => void } | undefined;
  const windows = new Map<string, FakeHostWindow>([
    ['main', new FakeHostWindow('main')],
    ['detached:gpu-1\nc1', new FakeHostWindow('detached:gpu-1\nc1')],
  ]);
  const sessions = new Map<string, FakeVscodeSession>();
  const views: FakeVscodeView[] = [];
  const hubRequests: Array<{ hubId: string; method: string; url: string; origin: string | undefined }> = [];
  const openedExternal: string[] = [];
  const activities: Array<{ windowId: string; kind: 'focus' | 'input' }> = [];

  const host = new VscodeHost({
    framePreloadPath: '/app/frames.cjs',
    onUserActivity: (windowId, kind) => activities.push({ windowId, kind }),
    getHub: (hubId) =>
      hubId === 'local' || hubId === 'hub-remote' || hubId === 'hub-a' || hubId === 'hub'
        ? {
            request: async (req, origin) => {
              hubRequests.push({ hubId, method: req.method, url: req.url, origin });
              return new Response(`hub:${hubId}:${req.method}:${new URL(req.url).pathname}`, { status: 200 });
            },
          }
        : undefined,
    getWindow: (id) => windows.get(id),
    getSession: (part) => {
      let s = sessions.get(part);
      if (!s) sessions.set(part, (s = new FakeVscodeSession()));
      return s;
    },
    createView: (prefs) => {
      const v = new FakeVscodeView(prefs);
      views.push(v);
      return v;
    },
    openExternal: (url) => openedExternal.push(url),
    getZoomFactor: () => 1.1,
    now: () => clock,
    setTimer: (fn, ms) => {
      const entry = { at: clock + ms, fn };
      scheduled = entry;
      return () => {
        if (scheduled === entry) scheduled = undefined;
      };
    },
  });

  const advance = async (ms: number) => {
    clock += ms;
    if (scheduled && scheduled.at <= clock) {
      const fn = scheduled.fn;
      scheduled = undefined;
      fn();
    } else {
      host.sweepLifecycle();
    }
    await Promise.resolve();
  };

  return { host, windows, sessions, views, hubRequests, openedExternal, activities, advance };
}

test('encodeDnsLabel and vscodeOriginFor produce collision-free RFC-1123 origins and partitions per (hubId, machineId)', () => {
  assert.equal(encodeDnsLabel('local'), 'local');
  assert.equal(encodeDnsLabel('gpu-1'), 'gpu-1');
  const weird = ['My_Server.1', 'my-server-1', 'my_server_1', 'a--b', 'a-b', 'x'.repeat(80), '主机:1'];
  const labels = weird.map(encodeDnsLabel);
  for (const label of labels) {
    assert.ok(DNS_LABEL_RE.test(label), label);
    assert.ok(label.length <= 63, label);
  }
  assert.equal(new Set(labels).size, weird.length, 'every distinct machine id maps to a distinct DNS label');

  const localInfo = vscodeOriginFor('local', 'gpu-1');
  assert.equal(localInfo.origin, `https://gpu-1.code.local.${APP_HOST}`);
  assert.equal(localInfo.partition, 'persist:code-local_gpu-1');
  assert.equal(isCodeOrigin(localInfo.origin), true);
  assert.deepEqual(parseCodeOrigin(localInfo.origin), { hubLabel: 'local', machineLabel: 'gpu-1' });
  assert.equal(isCodeOrigin(APP_ORIGIN), false);
  assert.equal(isCodeOrigin('https://example.com'), false);

  const otherMachine = vscodeOriginFor('local', 'gpu-2');
  const otherHub = vscodeOriginFor('hub-remote', 'gpu-1');
  assert.notEqual(localInfo.origin, otherMachine.origin);
  assert.notEqual(localInfo.partition, otherMachine.partition);
  assert.notEqual(localInfo.origin, otherHub.origin);
  assert.notEqual(localInfo.partition, otherHub.partition);

  // Ambiguous hyphen boundary: ('hub-a', 'b') vs ('hub', 'a-b') MUST get distinct partitions and origins.
  const pair1 = vscodeOriginFor('hub-a', 'b');
  const pair2 = vscodeOriginFor('hub', 'a-b');
  assert.equal(pair1.partition, 'persist:code-hub-a_b');
  assert.equal(pair2.partition, 'persist:code-hub_a-b');
  assert.notEqual(pair1.partition, pair2.partition);
  assert.notEqual(pair1.origin, pair2.origin);
});

test('VS Code partitions for hyphen-boundary pairs (hub-a, b) and (hub, a-b) stay isolated and both serve cleanly', async () => {
  const f = createFixture();
  assert.equal(f.host.open('main', { viewId: 'v-pair1', hubId: 'hub-a', machineId: 'b' }), true);
  assert.equal(f.host.open('main', { viewId: 'v-pair2', hubId: 'hub', machineId: 'a-b' }), true);

  const p1 = vscodeOriginFor('hub-a', 'b');
  const p2 = vscodeOriginFor('hub', 'a-b');
  const ses1 = f.sessions.get(p1.partition)!;
  const ses2 = f.sessions.get(p2.partition)!;
  assert.ok(ses1 && ses2);
  assert.notEqual(ses1, ses2);

  const req = (url: string, initiatorOrigin: string) => Object.assign(new Request(url), { initiatorOrigin });
  const r1 = await ses1.httpsHandler!(req(`${p1.origin}/m/b/code/`, p1.origin));
  const r2 = await ses2.httpsHandler!(req(`${p2.origin}/m/a-b/code/`, p2.origin));
  assert.equal(r1.status, 200);
  assert.equal(await r1.text(), 'hub:hub-a:GET:/m/b/code/');
  assert.equal(r2.status, 200);
  assert.equal(await r2.text(), 'hub:hub:GET:/m/a-b/code/');

  // Neither partition can reach the other's origin.
  assert.equal((await ses1.httpsHandler!(req(`${p2.origin}/m/a-b/code/`, p1.origin))).status, 403);
  assert.equal((await ses2.httpsHandler!(req(`${p1.origin}/m/b/code/`, p2.origin))).status, 403);
});

test('VS Code partition protocol handler forwards strictly to the bound machine code-server proxy ONLY', async () => {
  const f = createFixture();
  assert.equal(f.host.open('main', { viewId: 'local|c1', machineId: 'gpu-1', folder: '/work/repo' }), true);
  const info = vscodeOriginFor('local', 'gpu-1');
  const ses = f.sessions.get(info.partition)!;
  assert.ok(ses.httpsHandler);

  const req = (url: string, opts: { method?: string; initiatorOrigin?: string } = {}) =>
    Object.assign(
      new Request(url, { method: opts.method ?? 'GET' }),
      opts.initiatorOrigin !== undefined ? { initiatorOrigin: opts.initiatorOrigin } : {},
    );

  // Allowed: bound machine's code-server proxy and loading status/start.
  const r1 = await ses.httpsHandler!(req(`${info.origin}/m/gpu-1/code/?folder=%2Fwork%2Frepo`));
  assert.equal(r1.status, 200);
  const r2 = await ses.httpsHandler!(req(`${info.origin}/m/gpu-1/code/static/out/main.js`, { initiatorOrigin: info.origin }));
  assert.equal(r2.status, 200);
  const r3 = await ses.httpsHandler!(req(`${info.origin}/api/m/gpu-1/code/status`, { initiatorOrigin: info.origin }));
  assert.equal(r3.status, 200);
  const r4 = await ses.httpsHandler!(req(`${info.origin}/api/m/gpu-1/code/start`, { method: 'POST', initiatorOrigin: info.origin }));
  assert.equal(r4.status, 200);

  assert.deepEqual(f.hubRequests, [
    { hubId: 'local', method: 'GET', url: `${APP_ORIGIN}/m/gpu-1/code/?folder=%2Fwork%2Frepo`, origin: undefined },
    { hubId: 'local', method: 'GET', url: `${APP_ORIGIN}/m/gpu-1/code/static/out/main.js`, origin: APP_ORIGIN },
    { hubId: 'local', method: 'GET', url: `${APP_ORIGIN}/api/m/gpu-1/code/status`, origin: APP_ORIGIN },
    { hubId: 'local', method: 'POST', url: `${APP_ORIGIN}/api/m/gpu-1/code/start`, origin: APP_ORIGIN },
  ]);

  // Refused with 403 (never reaches hub): other machines, other Hub APIs, port proxy, traversal, APP_ORIGIN, foreign initiator.
  f.hubRequests.length = 0;
  const refused = [
    req(`${info.origin}/m/other/code/`, { initiatorOrigin: info.origin }),
    req(`${info.origin}/api/m/other/code/status`, { initiatorOrigin: info.origin }),
    req(`${info.origin}/api/settings`, { initiatorOrigin: info.origin }),
    req(`${info.origin}/api/web-apps`, { initiatorOrigin: info.origin }),
    req(`${info.origin}/api/p/vault/variables`, { initiatorOrigin: info.origin }),
    req(`${info.origin}/api/m/gpu-1/files`, { initiatorOrigin: info.origin }),
    req(`${info.origin}/api/m/gpu-1/bridge`, { method: 'POST', initiatorOrigin: info.origin }),
    req(`${info.origin}/api/m/gpu-1/code/status`, { method: 'POST', initiatorOrigin: info.origin }),
    req(`${info.origin}/api/m/gpu-1/code/start`, { method: 'GET', initiatorOrigin: info.origin }),
    req(`${info.origin}/m/gpu-1/code/proxy/3000/`, { initiatorOrigin: info.origin }),
    req(`${info.origin}/m/gpu-1/code/ABSPROXY/8080/`, { initiatorOrigin: info.origin }),
    req(`${info.origin}/m/gpu-1/code//proxy/8080/`, { initiatorOrigin: info.origin }),
    req(`${info.origin}/m/gpu-1/code///absproxy/8080/`, { initiatorOrigin: info.origin }),
    req(`${info.origin}/m/gpu-1/code/../../other/code/`, { initiatorOrigin: info.origin }),
    req(`${info.origin}/m/gpu-1/code/%2e%2e/%2e%2e/other/code/`, { initiatorOrigin: info.origin }),
    req(`${info.origin}/m/gpu-1/code/%2e/proxy/8080/`, { initiatorOrigin: info.origin }),
    req(`${info.origin}/m/gpu-1/code/foo%2f..%2fproxy/8080/`, { initiatorOrigin: info.origin }),
    req(`${info.origin}/m/gpu-1/code/%zz`, { initiatorOrigin: info.origin }),
    req(`${info.origin}/m/gpu-1/code/`, { initiatorOrigin: 'null' }),
    req(`${info.origin}/m/gpu-1/code/`, { initiatorOrigin: 'https://evil.example' }),
    req(`${APP_ORIGIN}/api/settings`, { initiatorOrigin: info.origin }),
    req(`https://other.code.local.${APP_HOST}/m/other/code/`, { initiatorOrigin: info.origin }),
  ];
  for (const r of refused) {
    const res = await ses.httpsHandler!(r);
    assert.equal(res.status, 403, `${r.method} ${r.url}`);
  }
  assert.equal(f.hubRequests.length, 0);

  // External marketplace HTTPS bypasses to network without hitting Hub.
  const ext = await ses.httpsHandler!(req('https://open-vsx.org/api/ext', { initiatorOrigin: info.origin }));
  assert.equal(ext.status, 200);
  assert.deepEqual(f.sessions.get(info.partition)!.bypassed, ['https://open-vsx.org/api/ext']);
  assert.equal(f.hubRequests.length, 0);
});

test('VS Code MessagePort WebSocket channel routing allows ONLY the bound machine code-server path', () => {
  const f = createFixture();
  f.host.open('main', { viewId: 'local|c1', machineId: 'gpu-1' });
  const info = vscodeOriginFor('local', 'gpu-1');

  const ok = f.host.resolveChannelHead(info.origin, '/m/gpu-1/code/stable-1/?reconnectionToken=abc', ['v1']);
  assert.ok(ok);
  assert.equal(ok.hubId, 'local');
  assert.equal(ok.head.url, `${APP_ORIGIN}/m/gpu-1/code/stable-1/?reconnectionToken=abc`);
  assert.ok(ok.head.headers.some(([k, v]) => k === 'origin' && v === APP_ORIGIN));
  assert.ok(ok.head.headers.some(([k, v]) => k === 'sec-websocket-protocol' && v === 'v1'));

  for (const badPath of [
    '/ws',
    '/api/v1/term?m=gpu-1',
    '/api/p/ai/speech/ws',
    '/m/other/code/',
    '/m/gpu-1/code/proxy/3000/',
    '/m/gpu-1/code/absproxy/8080/',
    '/m/gpu-1/code//proxy/8080/',
    '/m/gpu-1/code///absproxy/8080/',
    '/m/gpu-1/code/../../ws',
    '/m/gpu-1/code/%2e%2e/%2e%2e/other/code/',
    '/m/gpu-1/code/%2e/proxy/8080/',
    '/m/gpu-1/code/foo%2f..%2fws',
    '/m/gpu-1/code/%zz',
    '/api/m/gpu-1/code/status',
  ]) {
    assert.equal(f.host.resolveChannelHead(info.origin, badPath, []), undefined, badPath);
  }
  assert.equal(f.host.resolveChannelHead(`https://other.code.local.${APP_HOST}`, '/m/gpu-1/code/', []), undefined);
  assert.equal(f.host.resolveChannelHead(APP_ORIGIN, '/m/gpu-1/code/', []), undefined);
});

test('VS Code WebContentsView lifecycle, scaled placement, reparenting, permissions, navigation guard, and focus reporting', async () => {
  const f = createFixture();
  const main = f.windows.get('main')!;
  const det = f.windows.get('detached:gpu-1\nc1')!;
  main.scaleFactor = 1.5;

  assert.equal(f.host.open('main', { viewId: 'gpu-1|c1', machineId: 'gpu-1', folder: '/src' }), true);
  assert.equal(f.views.length, 0, 'lazily created on first show');

  assert.equal(f.host.place('main', 'gpu-1|c1', { x: 20, y: 30, width: 800, height: 600 }), true);
  assert.equal(f.views.length, 1);
  const view = f.views[0]!;
  const info = vscodeOriginFor('local', 'gpu-1');
  assert.equal(view.prefs.partition, info.partition);
  assert.equal(view.prefs.preload, '/app/frames.cjs');
  assert.equal(view.prefs.webviewTag, false);
  assert.equal(view.prefs.sandbox, true);
  assert.deepEqual(view.bounds, { x: 30, y: 45, width: 1200, height: 900 });
  assert.deepEqual(view.webContents.loadedUrls, [vscodePaneUrl(info.origin, 'gpu-1', '/src')]);
  assert.deepEqual(view.webContents.zoomFactors, [1.1]);

  // Focus event reported by main process to renderer without iframe DOM access.
  view.webContents.emit('focus');
  assert.deepEqual(
    main.sent.filter((m) => m.channel === channels.vscodeViewFocus).map((m) => m.payload as VscodeViewFocus),
    [{ viewId: 'gpu-1|c1', machineId: 'gpu-1' }],
  );

  // Permissions scoped strictly to codeOrigin (never media/microphone or foreign origins).
  const ses = f.sessions.get(info.partition)!;
  let granted = false;
  ses.permReqHandler!({ getURL: () => `${info.origin}/m/gpu-1/code/` }, 'clipboard-read', (ok) => (granted = ok), {
    requestingUrl: `${info.origin}/m/gpu-1/code/`,
  });
  assert.equal(granted, true);
  ses.permReqHandler!({ getURL: () => `${info.origin}/m/gpu-1/code/` }, 'media', (ok) => (granted = ok), {
    requestingUrl: `${info.origin}/m/gpu-1/code/`,
  });
  assert.equal(granted, false);
  ses.permReqHandler!({ getURL: () => `${info.origin}/m/gpu-1/code/` }, 'clipboard-read', (ok) => (granted = ok), {
    requestingUrl: 'https://evil.example/',
  });
  assert.equal(granted, false);

  // Navigation outside bound code path is blocked; external http(s) opens in OS browser; APP_ORIGIN never opens externally.
  let prevented = false;
  view.webContents.emit('will-navigate', { preventDefault: () => (prevented = true) }, 'https://docs.python.org/');
  assert.equal(prevented, true);
  assert.deepEqual(f.openedExternal, ['https://docs.python.org/']);
  prevented = false;
  view.webContents.emit('will-navigate', { preventDefault: () => (prevented = true) }, `${APP_ORIGIN}/`);
  assert.equal(prevented, true);
  assert.deepEqual(f.openedExternal, ['https://docs.python.org/']);
  assert.equal(view.webContents.windowOpenHandler!({ url: 'https://github.com/' }).action, 'deny');
  assert.deepEqual(f.openedExternal, ['https://docs.python.org/', 'https://github.com/']);

  // Reparenting moves the view without reloading.
  assert.equal(f.host.reparent('main', 'gpu-1|c1', 'detached:gpu-1\nc1'), true);
  assert.equal(main.children.length, 0);
  assert.deepEqual(det.children, [view]);
  assert.equal(f.views.length, 1);

  // Shared lifecycle tiers: freeze after 2 min hidden, unload after 15 min hidden.
  await f.advance(FREEZE_AFTER_MS);
  assert.equal(f.host.inspect('gpu-1|c1')?.state, 'frozen');
  await f.advance(UNLOAD_AFTER_MS);
  assert.equal(f.host.inspect('gpu-1|c1')?.state, 'unloaded');
  assert.equal(view.webContents.isDestroyed(), true);

  // Window close immediately removes entry.
  f.host.destroyWindow('detached:gpu-1\nc1');
  assert.equal(f.host.inspect('gpu-1|c1'), undefined);
});

test('VS Code late-destroyed race after unload, rematerialize, and destroy+reopen', async () => {
  const f = createFixture();
  const main = f.windows.get('main')!;
  const showRect = { x: 0, y: 0, width: 800, height: 600 };

  assert.equal(f.host.open('main', { viewId: 'gpu-1|c1', machineId: 'gpu-1', folder: '/src' }), true);
  assert.equal(f.host.place('main', 'gpu-1|c1', showRect), true);
  const first = f.views[0]!;
  first.webContents.lateDestroyed = true;

  // Unload after 15 min hidden; late destroyed arrives afterwards and must NOT remove unloaded entry.
  f.host.place('main', 'gpu-1|c1', null);
  await f.advance(UNLOAD_AFTER_MS);
  assert.equal(f.host.inspect('gpu-1|c1')?.state, 'unloaded');
  first.webContents.reportDestroyed();
  assert.equal(f.host.inspect('gpu-1|c1')?.state, 'unloaded');

  // Revisit rematerializes view2.
  assert.equal(f.host.place('main', 'gpu-1|c1', showRect), true);
  const second = f.views[1]!;
  assert.equal(f.host.inspect('gpu-1|c1')?.hasLiveView, true);

  // Unload + revisit BEFORE late destroyed arrives: view3 stays intact.
  second.webContents.lateDestroyed = true;
  f.host.place('main', 'gpu-1|c1', null);
  await f.advance(UNLOAD_AFTER_MS);
  assert.equal(f.host.place('main', 'gpu-1|c1', showRect), true);
  const third = f.views[2]!;
  second.webContents.reportDestroyed();
  assert.equal(f.host.inspect('gpu-1|c1')?.hasLiveView, true);
  assert.equal(f.host.inspect('gpu-1|c1')?.visible, true);
  assert.ok(main.children.includes(third));
  assert.equal(third.webContents.isDestroyed(), false);

  // Destroy + reopen under same id (e.g. Undo Close) before late destroyed arrives.
  third.webContents.lateDestroyed = true;
  assert.equal(f.host.destroy('main', 'gpu-1|c1'), true);
  assert.equal(f.host.open('main', { viewId: 'gpu-1|c1', machineId: 'gpu-1', folder: '/src' }), true);
  assert.equal(f.host.place('main', 'gpu-1|c1', showRect), true);
  const fourth = f.views[3]!;
  third.webContents.reportDestroyed();
  assert.equal(f.host.inspect('gpu-1|c1')?.hasLiveView, true);
  assert.ok(main.children.includes(fourth));
  assert.equal(f.host.place('main', 'gpu-1|c1', showRect), true);
});

test('VS Code hidden view ignores focus and frozen view awaits unfreeze before becoming visible', async () => {
  const f = createFixture();
  const main = f.windows.get('main')!;
  const showRect = { x: 0, y: 0, width: 800, height: 600 };

  assert.equal(f.host.open('main', { viewId: 'gpu-1|c1', machineId: 'gpu-1', folder: '/src' }), true);
  assert.equal(f.host.place('main', 'gpu-1|c1', showRect), true);
  const view = f.views[0]!;

  // Hide view -> focus event must not be forwarded.
  f.host.place('main', 'gpu-1|c1', null);
  const beforeFocus = main.sent.filter((m) => m.channel === channels.vscodeViewFocus).length;
  view.webContents.emit('focus');
  assert.equal(main.sent.filter((m) => m.channel === channels.vscodeViewFocus).length, beforeFocus);

  // Freeze after 2 min hidden.
  await f.advance(FREEZE_AFTER_MS);
  assert.equal(f.host.inspect('gpu-1|c1')?.state, 'frozen');

  // Showing a frozen view sets bounds first and waits for unfreeze before setVisible(true).
  f.host.place('main', 'gpu-1|c1', showRect);
  assert.equal(view.visible, false, 'stays hidden until unfreeze completes');
  await new Promise((r) => setImmediate(r));
  assert.equal(view.visible, true, 'becomes visible after unfreeze resolves');
});

test('VS Code host deduplicates unchanged setBounds/setVisible, clears lastBounds on unload, and updates background color', async () => {
  const f = createFixture();
  const rect1 = { x: 10, y: 20, width: 900, height: 700 };
  const rect2 = { x: 30, y: 40, width: 800, height: 600 };

  assert.equal(f.host.open('main', { viewId: 'gpu-1|c1', machineId: 'gpu-1', folder: '/src' }), true);
  assert.equal(f.host.open('main', { viewId: 'gpu-1|lazy', machineId: 'gpu-1', folder: '/lazy' }), true);

  // First show materializes (initial setVisible(false) + setBounds + setVisible(true)).
  assert.equal(f.host.place('main', 'gpu-1|c1', rect1), true);
  const view1 = f.views[0]!;
  assert.equal(view1.boundsCalls, 1);
  assert.deepEqual(view1.visibleCalls, [false, true]);

  // Repeating identical show rect does NOT call setBounds or setVisible again.
  assert.equal(f.host.place('main', 'gpu-1|c1', rect1), true);
  assert.equal(view1.boundsCalls, 1);
  assert.deepEqual(view1.visibleCalls, [false, true]);

  // Moving to a new rect updates bounds once without calling setVisible again.
  assert.equal(f.host.place('main', 'gpu-1|c1', rect2), true);
  assert.equal(view1.boundsCalls, 2);
  assert.deepEqual(view1.bounds, rect2);
  assert.deepEqual(view1.visibleCalls, [false, true]);

  // Repeated hide calls setVisible(false) only once.
  assert.equal(f.host.place('main', 'gpu-1|c1', null), true);
  assert.equal(f.host.place('main', 'gpu-1|c1', null), true);
  assert.deepEqual(view1.visibleCalls, [false, true, false]);

  // Showing again at the same rect skips redundant setBounds and calls setVisible(true) once.
  assert.equal(f.host.place('main', 'gpu-1|c1', rect2), true);
  assert.equal(view1.boundsCalls, 2);
  assert.deepEqual(view1.visibleCalls, [false, true, false, true]);

  // Theme background color propagates to live views and skips lazy views safely.
  f.host.applyBackgroundColor('#111214');
  assert.equal(view1.backgroundColor, '#111214');

  // Unloading clears lastBounds and skips destroyed views on subsequent applyBackgroundColor;
  // rematerializing at the same rect sets bounds on the new view.
  assert.equal(f.host.place('main', 'gpu-1|c1', null), true);
  await f.advance(UNLOAD_AFTER_MS);
  assert.equal(f.host.inspect('gpu-1|c1')?.state, 'unloaded');
  f.host.applyBackgroundColor('#222428');
  assert.equal(view1.backgroundColor, '#111214');

  assert.equal(f.host.place('main', 'gpu-1|c1', rect2), true);
  const view2 = f.views[1]!;
  assert.equal(view2.boundsCalls, 1);
  assert.deepEqual(view2.bounds, rect2);
  assert.deepEqual(view2.visibleCalls, [false, true]);
  f.host.applyBackgroundColor('#222428');
  assert.equal(view2.backgroundColor, '#222428');
});

test('VS Code view focus and user input invoke onUserActivity only while visible', () => {
  const f = createFixture();
  assert.equal(f.host.open('main', { viewId: 'gpu-1|c1', machineId: 'gpu-1' }), true);
  assert.equal(f.host.place('main', 'gpu-1|c1', { x: 0, y: 0, width: 600, height: 400 }), true);
  const view = f.views[0]!;

  view.webContents.emit('focus');
  view.webContents.emit('before-input-event', {}, { type: 'keyDown' });
  view.webContents.emit('before-input-event', {}, { type: 'keyUp' });
  view.webContents.emit('input-event', {}, { type: 'mouseDown' });
  view.webContents.emit('input-event', {}, { type: 'mouseMove' });
  assert.deepEqual(f.activities, [
    { windowId: 'main', kind: 'focus' },
    { windowId: 'main', kind: 'input' },
    { windowId: 'main', kind: 'input' },
  ]);

  // Hidden view ignores focus and input for presence.
  f.activities.length = 0;
  f.host.place('main', 'gpu-1|c1', null);
  view.webContents.emit('focus');
  view.webContents.emit('before-input-event', {}, { type: 'keyDown' });
  view.webContents.emit('input-event', {}, { type: 'mouseWheel' });
  assert.deepEqual(f.activities, []);
});
