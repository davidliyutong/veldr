import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeEndpointResult } from '@workspace/desktop-contract';
import { createRedactor } from '@workspace/redaction';
import { channels } from './bridge';
import { BrowserHost } from './browserHost';
import { ShellDiagnostics, type ShellDiagnosticInput } from './diagnostics';
import { createIpcRouter, type IpcEventLike, type IpcMainLike } from './ipcContract';
import { APP_ORIGIN } from './origin';
import { VscodeHost } from './vscodeHost';
import { ProfileWhitelist, FaviconCache } from './webApps';

test('ShellDiagnostics bounds entries and bytes, buffers multiline chunks, and redacts registered secrets', () => {
  const redactor = createRedactor();
  const diag = new ShellDiagnostics({ maxEntries: 4, maxBytes: 1024, redactor });
  const secret = 'desktop-verify-key-abcdef0123456789';
  const unregister = diag.registerSecret(secret, 'verifyKey');

  const received: string[] = [];
  const off = diag.subscribe((e) => received.push(e.message));

  diag.recordLines('shell:hub', `starting hub with ${secret}\nENOSPC: disk full\npartial`);
  diag.recordLines('shell:hub', ' line finished\n');
  assert.equal(diag.size, 3);
  const items = diag.list();
  assert.equal(items[0]!.message.includes(secret), false);
  assert.equal(items[0]!.message.includes('[key]'), true);
  assert.equal(items[1]!.level, 'error');
  assert.equal(items[2]!.message, 'partial line finished');
  assert.equal(received.length, 3);

  // Eviction respects maxEntries.
  for (let i = 0; i < 6; i++) {
    diag.record({ channel: 'shell:hub', level: 'info', message: `msg-${i}` });
  }
  assert.equal(diag.size, 4);
  assert.deepEqual(
    diag.list().map((x) => x.message),
    ['msg-2', 'msg-3', 'msg-4', 'msg-5'],
  );

  // Unregistering removes secret from active redactor.
  unregister();
  const after = diag.record({ channel: 'shell:hub', level: 'info', message: `echo ${secret}` });
  assert.equal(after.message.includes(secret), true);

  off();
  diag.clear();
  assert.equal(diag.size, 0);
});

test('shell evidence preserves the clear boundary and only the declared partition fields', () => {
  const diag = new ShellDiagnostics({ maxEntries: 1, tick: () => 9.7 });
  const partition = { catalog: 'complete', outcome: 'removed', count: 1, path: 'private' } as const;
  diag.record({ channel: 'shell:hublink', message: 'one', level: 'info' });
  const event = diag.record({ channel: 'shell:hublink', message: 'two', level: 'info', partition });
  assert.deepEqual(event.partition, { catalog: 'complete', outcome: 'removed', count: 1 });
  assert.equal(event.tickMs, 10);
  assert.equal(event.evicted, 1);
  assert.equal(decodeEndpointResult('diagnostics.list', diag.list()).ok, true);
  assert.equal(decodeEndpointResult('diagnostics.list', [{ ...event, partition: { ...partition, outcome: 'unknown' } }]).ok, false);
  assert.equal(diag.clear(), 2);
  const next = diag.record({ channel: 'shell:hub', message: 'three', level: 'info' });
  assert.equal(next.evicted, 0);
  assert.equal(next.seq, 3);
});

test('ShellDiagnostics strips control characters from channel and code so diagnostics.list IPC decode always succeeds', () => {
  const diag = new ShellDiagnostics();
  const e1 = diag.record({
    channel: 'shell:\x00hub\n\r\x1b\x7f',
    level: 'error',
    code: 'err\x00_code\n\x7f',
    message: 'renderer crashed',
  });
  assert.equal(e1.channel, 'shell:hub');
  assert.equal(e1.code, 'err_code');

  const e2 = diag.record({
    channel: '\x00\n\r\x7f',
    level: 'warn',
    code: '\x00\x1f',
    message: 'fallback channel and omitted code',
  });
  assert.equal(e2.channel, 'shell');
  assert.equal(e2.code, undefined);

  const decoded = decodeEndpointResult('diagnostics.list', diag.list());
  assert.equal(decoded.ok, true);
  if (decoded.ok) {
    assert.equal(decoded.value.length, 2);
  }
});

test('createIpcRouter allows diagnostics.list on main & detached windows in both modes, and restricts diagnostics.clear to main', async () => {
  const handlers = new Map<string, (ev: IpcEventLike, ...args: unknown[]) => unknown>();
  const fakeIpc: IpcMainLike = {
    handle: (ch, fn) => void handlers.set(ch, fn),
    on: () => {},
  };
  const mainFrame = { url: `${APP_ORIGIN}/`, origin: APP_ORIGIN };
  const detFrame = { url: `${APP_ORIGIN}/window/tab`, origin: APP_ORIGIN };
  const mainSender = { mainFrame };
  const detSender = { mainFrame: detFrame };

  const router = createIpcRouter(fakeIpc, {
    origin: APP_ORIGIN,
    platform: 'darwin',
    resolveWindow(sender) {
      if (sender === mainSender) return { window: 'main', mode: 'remote' };
      if (sender === detSender) return { window: 'detached', mode: 'remote' };
      return undefined;
    },
  });
  const diag = new ShellDiagnostics();
  diag.record({ channel: 'shell:hublink', level: 'error', message: 'dial refused' });
  router.handle('diagnostics.list', () => diag.list());
  router.handle('diagnostics.clear', () => {
    diag.clear();
    return true;
  });

  const mainList = await router.dispatch(channels.diagnosticsList, 'call', { sender: mainSender, senderFrame: mainFrame });
  assert.equal(mainList.allowed, true);
  assert.equal((mainList.result as unknown[]).length, 1);

  const detList = await router.dispatch(channels.diagnosticsList, 'call', { sender: detSender, senderFrame: detFrame });
  assert.equal(detList.allowed, true);

  const detClear = await router.dispatch(channels.diagnosticsClear, 'call', { sender: detSender, senderFrame: detFrame });
  assert.equal(detClear.allowed, false);
  assert.equal(detClear.code, 'window_not_allowed');

  const mainClear = await router.dispatch(channels.diagnosticsClear, 'call', { sender: mainSender, senderFrame: mainFrame });
  assert.equal(mainClear.allowed, true);
  assert.equal(diag.size, 0);
});

test('BrowserHost captures render-process-gone and did-fail-load into diagnostics and pushes recovery nav error', () => {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const recorded: ShellDiagnosticInput[] = [];

  const wc = {
    isDestroyed: () => false,
    isCurrentlyAudible: () => false,
    isDevToolsOpened: () => false,
    loadURL: () => {},
    getURL: () => 'https://example.com',
    getTitle: () => 'Example',
    canGoBack: () => false,
    canGoForward: () => false,
    goBack: () => {},
    goForward: () => {},
    reload: () => {},
    stop: () => {},
    focus: () => {},
    close: () => {},
    setUserAgent: () => {},
    openDevTools: () => {},
    setWindowOpenHandler: () => {},
    on: (ev: string, fn: (...args: unknown[]) => void) => {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
    },
  };
  const win = {
    id: 'main',
    isDestroyed: () => false,
    getScaleFactor: () => 1,
    addChildView: () => {},
    removeChildView: () => {},
    focusContents: () => {},
    send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
  };
  const ses = {
    getUserAgent: () => 'UA',
    setUserAgent: () => {},
    setPermissionRequestHandler: () => {},
    setPermissionCheckHandler: () => {},
    onWillDownload: () => {},
    fetch: async () => new Response(''),
    clearStorageData: async () => {},
    clearCache: async () => {},
  };
  const profiles = new ProfileWhitelist({ hub: undefined as never, userDataDir: '/tmp', platform: 'darwin' });
  const favicons = new FaviconCache({ dir: '/tmp/fav-test' });

  const host = new BrowserHost({
    origin: APP_ORIGIN,
    appName: 'App',
    appSlug: 'app',
    profiles,
    favicons,
    getWindow: () => win,
    getSession: () => ses,
    createView: () => ({ webContents: wc as never, setBounds: () => {}, setVisible: () => {} }),
    onDiagnostic: (e) => recorded.push(e),
  });

  const created = host.create('main', { viewId: 'b1', url: 'https://example.com' });
  assert.equal(created.ok, true);
  host.place('main', 'b1', { x: 0, y: 0, width: 800, height: 600 });

  for (const fn of listeners.get('render-process-gone') ?? []) {
    fn({}, { reason: 'oom', exitCode: 137 });
  }
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.channel, 'shell:browser');
  assert.equal(recorded[0]!.level, 'error');
  assert.equal(recorded[0]!.code, 'oom');

  const navPush = sent.filter((s) => s.channel === channels.browserNavState).at(-1);
  assert.ok(navPush);
  assert.match(String((navPush.payload as { error?: { text?: string } }).error?.text), /oom/);
  host.dispose();
});

test('VscodeHost captures render-process-gone and did-fail-load, hides view, emits diagnostic and vscodeViewCrash', () => {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const recorded: ShellDiagnosticInput[] = [];
  const vis: boolean[] = [];

  const wc = {
    isDestroyed: () => false,
    isCurrentlyAudible: () => false,
    isDevToolsOpened: () => false,
    loadURL: () => {},
    getURL: () => 'https://m1.code.local.test/m/m1/code/',
    focus: () => {},
    close: () => {},
    setZoomFactor: () => {},
    setWindowOpenHandler: () => {},
    on: (ev: string, fn: (...args: unknown[]) => void) => {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
    },
  };
  const win = {
    id: 'main',
    isDestroyed: () => false,
    getScaleFactor: () => 1,
    addChildView: () => {},
    removeChildView: () => {},
    send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
  };
  const ses = {
    protocol: { handle: () => {} },
    setPermissionRequestHandler: () => {},
    setPermissionCheckHandler: () => {},
    onWillDownload: () => {},
  };

  const host = new VscodeHost({
    framePreloadPath: '/tmp/frame.js',
    getHub: () => ({ request: async () => new Response('ok') }),
    getWindow: () => win,
    getSession: () => ses as never,
    createView: () => ({
      webContents: wc as never,
      setBounds: () => {},
      setVisible: (v: boolean) => vis.push(v),
    }),
    openExternal: () => {},
    onDiagnostic: (e) => recorded.push(e),
  });

  assert.equal(host.open('main', { viewId: 'm1|c1', machineId: 'm1', hubId: 'local' }), true);
  host.place('main', 'm1|c1', { x: 0, y: 0, width: 800, height: 600 });

  for (const fn of listeners.get('render-process-gone') ?? []) {
    fn({}, { reason: 'crashed', exitCode: 11 });
  }
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.channel, 'shell:vscode');
  assert.equal(recorded[0]!.level, 'error');
  assert.equal(vis.at(-1), false);

  const crashEv = sent.find((s) => s.channel === channels.vscodeViewCrash);
  assert.ok(crashEv);
  assert.deepEqual(crashEv.payload, {
    viewId: 'm1|c1',
    machineId: 'm1',
    reason: 'crashed',
    exitCode: 11,
  });

  for (const fn of listeners.get('did-fail-load') ?? []) {
    fn({}, -102, 'ERR_CONNECTION_REFUSED', 'https://m1.code.local.test/m/m1/code/', true);
  }
  assert.equal(recorded.length, 2);
  assert.equal(recorded[1]!.level, 'warn');
  host.dispose();
});

test('scrubs registered values in the shell channel and error code before publication', () => {
  const diagnostics = new ShellDiagnostics();
  const secret = 'registered-probe-value-2345689';
  const off = diagnostics.registerSecret(secret);
  try {
    const entry = diagnostics.record({ channel: 'shell:' + secret, code: secret, message: secret, level: 'warn' });
    assert.ok(!JSON.stringify(entry).includes(secret));
  } finally {
    off();
  }
});
