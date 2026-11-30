// Native BrowserHost tests (PLAN.md §13 Step 2 desktop):
// - Registry keyed by (windowId, viewId), lazy creation on first show, scaled placement & hiding.
// - Nav state events & favicon capture, keyboard shortcut forwarding (max 64) & Meta/Alt keyUp.
// - Detach reparenting across windows without reloading.
// - Lifecycle tiers: hidden -> freeze after 2 min -> unload after 15 min, max 3 unfrozen hidden,
//   App tabs unload only beyond 6 most recently shown, audio/DevTools/download exemptions,
//   immediate destroy on tab close and window close.
// - DevTools window ownership check (`mode: 'detach'`).
// - Popups: window.open -> new tab in same window inheriting opener profile via createWindow +
//   outlivesOpener, window.close() refocuses opener, max 3 / 10s rate limit, safeWebUrl, no forwarding.
// - Uniform session policy & User-Agent rules across default and named profile partitions.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { WebPreferences, WindowOpenHandlerResponse } from 'electron';
import { APP_NAME, APP_SLUG } from '../../web/src/brand';
import type { BrowserNavState, BrowserPopupClosed, BrowserPopupOpen, BrowserShortcutEvent, ViewRect } from '../../web/src/host/contract';
import { channels } from './bridge';
import {
  BrowserHost,
  buildBrowserViewOptions,
  type BrowserDownloadItemLike,
  type BrowserHostWindowLike,
  type BrowserInputEventLike,
  type BrowserSessionLike,
  type BrowserWebContentsLike,
  type BrowserWebContentsViewLike,
  type CreateBrowserViewOptions,
} from './browserHost';
import { APP_HOST, APP_ORIGIN } from './origin';
import { BROWSER_PARTITION, POPUP_LIMIT, POPUP_WINDOW_MS } from './policy';
import { FREEZE_AFTER_MS, MAX_KEPT_APP_TABS, MAX_UNFROZEN_HIDDEN, UNLOAD_AFTER_MS } from './viewLifecycle';
import { FaviconCache, ProfileWhitelist } from './webApps';

const BASE_UA = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ${APP_NAME}/0.7.0 Chrome/136.0.0.0 Electron/45.4.1 Safari/537.36`;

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

class FakeWebContents implements BrowserWebContentsLike {
  readonly debugger = new FakeDebugger();
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  windowOpenHandler?: (details: { url: string; frameName: string; disposition: string }) => WindowOpenHandlerResponse;
  destroyed = false;
  audible = false;
  devtoolsOpen = false;
  url = '';
  title = '';
  back = false;
  forward = false;
  loadedUrls: string[] = [];
  userAgents: string[] = [];
  devToolsModes: string[] = [];
  focusCount = 0;
  reloadCount = 0;
  stopCount = 0;
  goBackCount = 0;
  goForwardCount = 0;
  closeCount = 0;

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
  getTitle() {
    return this.title;
  }
  canGoBack() {
    return this.back;
  }
  canGoForward() {
    return this.forward;
  }
  goBack() {
    this.goBackCount++;
  }
  goForward() {
    this.goForwardCount++;
  }
  reload() {
    this.reloadCount++;
  }
  stop() {
    this.stopCount++;
  }
  focus() {
    this.focusCount++;
  }
  close() {
    this.closeCount++;
    if (!this.destroyed) {
      this.destroyed = true;
      this.emit('destroyed');
    }
  }
  setUserAgent(ua: string) {
    this.userAgents.push(ua);
  }
  openDevTools(options: { mode: 'detach' }) {
    this.devToolsModes.push(options.mode);
    this.devtoolsOpen = true;
  }
  setWindowOpenHandler(handler: (details: { url: string; frameName: string; disposition: string }) => WindowOpenHandlerResponse) {
    this.windowOpenHandler = handler;
  }
  on = ((event: string, listener: (...args: unknown[]) => void) => {
    if (!this.listeners.has(event)) this.listeners.set(event, []);
    this.listeners.get(event)!.push(listener);
  }) as BrowserWebContentsLike['on'];
  emit(event: string, ...args: unknown[]) {
    for (const fn of [...(this.listeners.get(event) ?? [])]) fn(...args);
  }
}

interface FakeNativeWebContents {
  readonly native: true;
  readonly adapted: FakeWebContents;
}

class FakeView implements BrowserWebContentsViewLike {
  readonly webContents: FakeWebContents;
  readonly rawWebContents: FakeNativeWebContents;
  readonly prefs: WebPreferences;
  readonly createOpts: CreateBrowserViewOptions;
  readonly adopted: boolean;
  bounds: ViewRect | null = null;
  visible = false;

  constructor(opts: CreateBrowserViewOptions) {
    this.createOpts = opts;
    this.prefs = opts.webPreferences;
    this.adopted = Boolean(opts.adoptWebContents);
    if (opts.adoptWebContents && typeof opts.adoptWebContents === 'object' && 'adapted' in opts.adoptWebContents) {
      this.rawWebContents = opts.adoptWebContents as FakeNativeWebContents;
      this.webContents = this.rawWebContents.adapted;
    } else {
      this.webContents = new FakeWebContents();
      this.rawWebContents = { native: true, adapted: this.webContents };
    }
  }
  setBounds(rect: ViewRect) {
    this.bounds = { ...rect };
  }
  setVisible(visible: boolean) {
    this.visible = visible;
  }
}

class FakeSession implements BrowserSessionLike {
  ua = BASE_UA;
  permReqHandler?: (contents: unknown, permission: string, callback: (granted: boolean) => void) => void;
  permCheckHandler?: (contents: unknown, permission: string) => boolean;
  beforeSendHeaders?: (
    details: { url: string; requestHeaders: Record<string, string> },
    callback: (res: { requestHeaders?: Record<string, string> }) => void,
  ) => void;
  willDownloadHandler?: (item: BrowserDownloadItemLike, wc: BrowserWebContentsLike) => void;
  storageCleared = 0;
  cacheCleared = 0;
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = async () => new Response('not found', { status: 404 });

  getUserAgent() {
    return this.ua;
  }
  setUserAgent(ua: string) {
    this.ua = ua;
  }
  setPermissionRequestHandler(handler: (contents: unknown, permission: string, callback: (granted: boolean) => void) => void) {
    this.permReqHandler = handler;
  }
  setPermissionCheckHandler(handler: (contents: unknown, permission: string) => boolean) {
    this.permCheckHandler = handler;
  }
  onBeforeSendHeaders(
    listener: (
      details: { url: string; requestHeaders: Record<string, string> },
      callback: (res: { requestHeaders?: Record<string, string> }) => void,
    ) => void,
  ) {
    this.beforeSendHeaders = listener;
  }
  onWillDownload(listener: (item: BrowserDownloadItemLike, wc: BrowserWebContentsLike) => void) {
    this.willDownloadHandler = listener;
  }
  fetch(url: string, init?: RequestInit) {
    return this.fetchImpl(url, init);
  }
  async clearStorageData() {
    this.storageCleared++;
  }
  async clearCache() {
    this.cacheCleared++;
  }
}

class FakeHostWindow implements BrowserHostWindowLike {
  destroyed = false;
  scaleFactor = 1;
  readonly children: FakeView[] = [];
  readonly sent: Array<{ channel: string; payload: unknown }> = [];
  focusContentsCount = 0;

  constructor(readonly id: string) {}
  isDestroyed() {
    return this.destroyed;
  }
  getScaleFactor() {
    return this.scaleFactor;
  }
  addChildView(view: BrowserWebContentsViewLike) {
    const v = view as FakeView;
    if (!this.children.includes(v)) this.children.push(v);
  }
  removeChildView(view: BrowserWebContentsViewLike) {
    const i = this.children.indexOf(view as FakeView);
    if (i >= 0) this.children.splice(i, 1);
  }
  focusContents() {
    this.focusContentsCount++;
  }
  send(channel: string, payload: unknown) {
    this.sent.push({ channel, payload });
  }
}

async function createFixture(initialProfiles: string[] = ['work', 'personal']) {
  let clock = 10_000;
  let scheduled: { at: number; fn: () => void } | undefined;
  let activeProfiles = [...initialProfiles];
  const windows = new Map<string, FakeHostWindow>([
    ['main', new FakeHostWindow('main')],
    ['detached:local\nv1', new FakeHostWindow('detached:local\nv1')],
  ]);
  const sessions = new Map<string, FakeSession>();
  const createdViews: FakeView[] = [];
  let popupCounter = 0;

  const profiles = new ProfileWhitelist({
    hub: {
      fetch: async () => ({
        ok: true,
        json: async () => ({ version: 1, apps: [], profiles: activeProfiles.map((id) => ({ id, name: id, color: 'blue' })) }),
      }),
    },
    userDataDir: '',
    onProfileRemoved: (id) => host.clearProfile(id),
  });
  const favicons = new FaviconCache({ now: () => clock });

  const host = new BrowserHost({
    origin: APP_ORIGIN,
    appName: APP_NAME,
    appSlug: APP_SLUG,
    profiles,
    favicons,
    getWindow: (id) => windows.get(id),
    getSession: (part) => {
      let s = sessions.get(part);
      if (!s) sessions.set(part, (s = new FakeSession()));
      return s;
    },
    createView: (opts) => {
      const v = new FakeView(opts);
      createdViews.push(v);
      return v;
    },
    nextPopupId: () => `popup-${++popupCounter}`,
    now: () => clock,
    setTimer: (fn, ms) => {
      const entry = { at: clock + ms, fn };
      scheduled = entry;
      return () => {
        if (scheduled === entry) scheduled = undefined;
      };
    },
  });

  await profiles.sync();

  const advance = async (ms: number) => {
    clock += ms;
    if (scheduled && scheduled.at <= clock) {
      const run = scheduled.fn;
      scheduled = undefined;
      run();
    } else {
      host.sweepLifecycle();
    }
    await Promise.resolve();
  };

  return {
    host,
    profiles,
    favicons,
    windows,
    sessions,
    createdViews,
    advance,
    setProfiles: (ids: string[]) => {
      activeProfiles = [...ids];
    },
    getClock: () => clock,
    setClock: (v: number) => {
      clock = v;
    },
  };
}

test('view registry lazily creates WebContentsView on first show, scales bounds, and enforces safeWebUrl', async () => {
  const f = await createFixture();
  const main = f.windows.get('main')!;
  main.scaleFactor = 1.25;

  // Rejects unsafe URLs and unknown profiles.
  assert.deepEqual(f.host.create('main', { viewId: 'bad1', url: `${APP_ORIGIN}/api/settings` }), { ok: false, error: 'invalid_url' });
  assert.deepEqual(f.host.create('main', { viewId: 'bad2', url: `https://local.code.local.${APP_HOST}/` }), {
    ok: false,
    error: 'invalid_url',
  });
  assert.deepEqual(f.host.create('main', { viewId: 'bad3', url: 'file:///etc/passwd' }), { ok: false, error: 'invalid_url' });
  assert.deepEqual(f.host.create('main', { viewId: 'bad4', url: 'https://example.com', profile: 'ghost' }), {
    ok: false,
    error: 'unknown_profile',
  });

  // Registers lazily without creating a WebContentsView yet.
  assert.deepEqual(f.host.create('main', { viewId: 'v1', url: 'https://example.com/start' }), { ok: true });
  assert.equal(f.createdViews.length, 0);
  assert.equal(f.host.inspect('v1')?.state, 'lazy');

  // Hiding a lazy view keeps it uninstantiated.
  assert.equal(f.host.place('main', 'v1', null), true);
  assert.equal(f.createdViews.length, 0);

  // First non-null place lazily creates WebContentsView with hardened prefs and scaled bounds.
  assert.equal(f.host.place('main', 'v1', { x: 100, y: 40, width: 800, height: 600 }), true);
  assert.equal(f.createdViews.length, 1);
  const view = f.createdViews[0]!;
  assert.equal(view.prefs.partition, BROWSER_PARTITION);
  assert.equal(view.prefs.sandbox, true);
  assert.equal(view.prefs.contextIsolation, true);
  assert.equal(view.prefs.webviewTag, false);
  assert.equal('preload' in view.prefs, false);
  assert.deepEqual(view.bounds, { x: 125, y: 50, width: 1000, height: 750 });
  assert.equal(view.visible, true);
  assert.deepEqual(view.webContents.loadedUrls, ['https://example.com/start']);
  assert.deepEqual(main.children, [view]);

  // place(null) hides without destroying.
  assert.equal(f.host.place('main', 'v1', null), true);
  assert.equal(view.visible, false);
  assert.equal(view.webContents.isDestroyed(), false);

  // Navigation guards refuse hub origin and non-http(s) in will-navigate / will-redirect / navigate.
  assert.deepEqual(f.host.navigate('main', 'v1', `${APP_ORIGIN}/`), { ok: false, error: 'invalid_url' });
  let prevented = false;
  view.webContents.emit('will-navigate', { preventDefault: () => (prevented = true) }, `${APP_ORIGIN}/api/config`);
  assert.equal(prevented, true);
  prevented = false;
  view.webContents.emit('will-redirect', { preventDefault: () => (prevented = true) }, 'javascript:alert(1)');
  assert.equal(prevented, true);
  prevented = false;
  view.webContents.emit('will-navigate', { preventDefault: () => (prevented = true) }, 'https://docs.example.com/');
  assert.equal(prevented, false);
});

test('nav state events, favicon capture (bounded 32 KiB), view focus, and shortcut forwarding (max 64)', async () => {
  const f = await createFixture();
  const main = f.windows.get('main')!;
  f.host.create('main', { viewId: 'v1', url: 'https://example.com' });
  f.host.place('main', 'v1', { x: 0, y: 0, width: 500, height: 400 });
  const view = f.createdViews[0]!;
  const ses = f.sessions.get(BROWSER_PARTITION)!;

  // Serve valid small PNG favicon.
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  ses.fetchImpl = async (url) => {
    if (url === 'https://example.com/favicon.png') {
      return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
    }
    return new Response(new Uint8Array(32 * 1024 + 1), { status: 200, headers: { 'content-type': 'image/png' } });
  };

  view.webContents.back = true;
  view.webContents.forward = false;
  view.webContents.url = 'https://example.com/page';
  view.webContents.title = 'Example Page';
  view.webContents.emit('did-start-loading');
  view.webContents.emit('did-navigate', {}, 'https://example.com/page');
  view.webContents.emit('page-title-updated', {}, 'Example Page');
  view.webContents.emit('did-stop-loading');
  view.webContents.emit('page-favicon-updated', {}, ['https://example.com/favicon.png']);
  await new Promise((r) => setTimeout(r, 10));

  const navEvents = main.sent.filter((m) => m.channel === channels.browserNavState).map((m) => m.payload as BrowserNavState);
  assert.ok(navEvents.length >= 4);
  const last = navEvents.at(-1)!;
  assert.equal(last.viewId, 'v1');
  assert.equal(last.url, 'https://example.com/page');
  assert.equal(last.title, 'Example Page');
  assert.equal(last.loading, false);
  assert.equal(last.canGoBack, true);
  assert.equal(last.canGoForward, false);
  assert.ok(last.favicon.startsWith('data:image/png;base64,'));

  // Oversized favicon (> 32 KiB) is ignored without clobbering.
  const prevFavicon = last.favicon;
  view.webContents.emit('page-favicon-updated', {}, ['https://example.com/huge.png']);
  await new Promise((r) => setTimeout(r, 10));
  const afterHuge = main.sent
    .filter((m) => m.channel === channels.browserNavState)
    .map((m) => m.payload as BrowserNavState)
    .at(-1)!;
  assert.equal(afterHuge.favicon, prevFavicon);

  // Keyboard forwarding: register shortcuts (capped at 64), matching shortcut is intercepted & forwarded.
  const many = Array.from({ length: 80 }, (_, i) => `cmd+f${(i % 24) + 1}`);
  many[0] = 'cmd+l';
  many[63] = 'ctrl+shift+p';
  many[64] = 'cmd+k'; // beyond 64 cap
  f.host.setShortcuts('main', many);

  let prevented = false;
  const cmdL: BrowserInputEventLike = { type: 'keyDown', key: 'l', code: 'KeyL', meta: true, control: false, alt: false, shift: false };
  view.webContents.emit('before-input-event', { preventDefault: () => (prevented = true) }, cmdL);
  assert.equal(prevented, true);
  assert.equal(main.focusContentsCount, 1);
  const shortcutMsg = main.sent.find((m) => m.channel === channels.browserShortcut)?.payload as BrowserShortcutEvent;
  assert.deepEqual(shortcutMsg, {
    viewId: 'v1',
    stroke: 'cmd+l',
    key: 'l',
    code: 'KeyL',
    meta: true,
    ctrl: false,
    alt: false,
    shift: false,
  });

  // 65th shortcut (beyond 64 cap) is NOT intercepted.
  prevented = false;
  const cmdK: BrowserInputEventLike = { type: 'keyDown', key: 'k', code: 'KeyK', meta: true, control: false, alt: false, shift: false };
  view.webContents.emit('before-input-event', { preventDefault: () => (prevented = true) }, cmdK);
  assert.equal(prevented, false);

  // Meta/Alt keyUp relays browserKeyUp for swipe / push-to-talk.
  view.webContents.emit(
    'before-input-event',
    { preventDefault: () => {} },
    {
      type: 'keyUp',
      key: 'Meta',
      code: 'MetaLeft',
      meta: false,
      control: false,
      alt: false,
      shift: false,
    },
  );
  assert.deepEqual(
    main.sent.filter((m) => m.channel === channels.browserKeyUp).map((m) => m.payload),
    ['Meta'],
  );

  // Focus event reports viewFocus to host window.
  view.webContents.emit('focus');
  assert.deepEqual(
    main.sent.filter((m) => m.channel === channels.browserViewFocus).map((m) => m.payload),
    [{ viewId: 'v1' }],
  );
});

test('detach reparenting moves WebContentsView across windows without reloading and enforces DevTools ownership', async () => {
  const f = await createFixture();
  const main = f.windows.get('main')!;
  const det = f.windows.get('detached:local\nv1')!;

  f.host.create('main', { viewId: 'v1', url: 'https://example.com/doc' });
  f.host.place('main', 'v1', { x: 0, y: 0, width: 600, height: 400 });
  const view = f.createdViews[0]!;
  assert.deepEqual(view.webContents.loadedUrls, ['https://example.com/doc']);

  // DevTools owner check: detached window CANNOT open DevTools on main window's view.
  assert.equal(f.host.openDevTools('detached:local\nv1', 'v1'), false);
  assert.deepEqual(view.webContents.devToolsModes, []);
  // Main window CAN open DevTools in 'detach' mode.
  assert.equal(f.host.openDevTools('main', 'v1'), true);
  assert.deepEqual(view.webContents.devToolsModes, ['detach']);

  // Reparent from main to detached: same WebContentsView instance moves without reload.
  assert.equal(f.host.reparent('main', 'v1', 'detached:local\nv1'), true);
  assert.equal(main.children.length, 0);
  assert.deepEqual(det.children, [view]);
  assert.equal(f.createdViews.length, 1);
  assert.deepEqual(view.webContents.loadedUrls, ['https://example.com/doc']);
  assert.equal(view.webContents.reloadCount, 0);
  assert.equal(f.host.inspect('v1')?.windowId, 'detached:local\nv1');

  // Now detached owns DevTools and main no longer does.
  assert.equal(f.host.openDevTools('main', 'v1'), false);
  assert.equal(f.host.openDevTools('detached:local\nv1', 'v1'), true);
  assert.deepEqual(view.webContents.devToolsModes, ['detach', 'detach']);

  // Detached window closing immediately destroys its reparented view.
  f.host.destroyWindow('detached:local\nv1');
  assert.equal(view.webContents.isDestroyed(), true);
  assert.equal(f.host.inspect('v1'), undefined);
});

test('lifecycle tiers: freeze after 2 min, unload after 15 min, max 3 unfrozen hidden, App top-6 kept, audio/DevTools/download exemptions', async () => {
  const f = await createFixture();
  const showRect = { x: 0, y: 0, width: 500, height: 400 };

  // Create and show 4 regular tabs, then hide all 4 -> oldest 1 freezes immediately (max 3 unfrozen hidden).
  for (let i = 1; i <= 4; i++) {
    f.host.create('main', { viewId: `t${i}`, url: `https://example.com/${i}` });
    f.host.place('main', `t${i}`, showRect);
    await f.advance(10);
    f.host.place('main', `t${i}`, null);
  }
  await Promise.resolve();
  assert.equal(MAX_UNFROZEN_HIDDEN, 3);
  assert.equal(f.host.inspect('t1')?.state, 'frozen', 'oldest beyond 3 unfrozen hidden freezes immediately');
  assert.deepEqual(f.createdViews[0]!.webContents.debugger.commands.at(-1), {
    method: 'Page.setWebLifecycleState',
    params: { state: 'frozen' },
  });
  assert.equal(f.host.inspect('t2')?.state, 'loaded');
  assert.equal(f.host.inspect('t3')?.state, 'loaded');
  assert.equal(f.host.inspect('t4')?.state, 'loaded');

  // After 2 min, the remaining 3 hidden tabs freeze.
  await f.advance(FREEZE_AFTER_MS);
  for (const id of ['t1', 't2', 't3', 't4']) {
    assert.equal(f.host.inspect(id)?.state, 'frozen', id);
  }

  // Showing a frozen tab unfreezes it ('active') and detaches debugger.
  f.host.place('main', 't1', showRect);
  await Promise.resolve();
  assert.equal(f.host.inspect('t1')?.state, 'loaded');
  assert.deepEqual(f.createdViews[0]!.webContents.debugger.commands.at(-1), {
    method: 'Page.setWebLifecycleState',
    params: { state: 'active' },
  });
  assert.equal(f.createdViews[0]!.webContents.debugger.isAttached(), false);

  // After 15 min total hidden, t2..t4 unload (WebContents destroyed, metadata kept) while visible t1 stays loaded.
  await f.advance(UNLOAD_AFTER_MS);
  assert.equal(f.host.inspect('t1')?.state, 'loaded');
  for (const id of ['t2', 't3', 't4']) {
    assert.equal(f.host.inspect(id)?.state, 'unloaded', id);
    assert.equal(f.host.inspect(id)?.hasLiveView, false, id);
  }
  // Re-showing an unloaded tab recreates its WebContentsView and loads saved URL.
  const beforeCount = f.createdViews.length;
  f.host.place('main', 't2', showRect);
  assert.equal(f.createdViews.length, beforeCount + 1);
  assert.equal(f.host.inspect('t2')?.state, 'loaded');
  assert.equal(f.createdViews.at(-1)!.webContents.url, 'https://example.com/2');

  // Clean up regular tabs.
  for (const id of ['t1', 't2', 't3', 't4']) f.host.destroy('main', id);

  // Exemptions: audio, DevTools, and active download NEVER freeze or unload.
  const ses = f.sessions.get(BROWSER_PARTITION)!;
  for (const id of ['audioTab', 'devTab', 'dlTab']) {
    f.host.create('main', { viewId: id, url: `https://example.com/${id}` });
    f.host.place('main', id, showRect);
  }
  const [audioView, devView, dlView] = f.createdViews.slice(-3);
  audioView!.webContents.emit('media-started-playing');
  devView!.webContents.emit('devtools-opened');
  let finishDownload!: () => void;
  ses.willDownloadHandler?.(
    {
      once: (_ev, fn) => {
        finishDownload = fn;
      },
    },
    dlView!.webContents,
  );
  for (const id of ['audioTab', 'devTab', 'dlTab']) f.host.place('main', id, null);

  await f.advance(UNLOAD_AFTER_MS + 60_000);
  for (const id of ['audioTab', 'devTab', 'dlTab']) {
    assert.equal(f.host.inspect(id)?.state, 'loaded', `${id} must never freeze or unload while exempt`);
    assert.equal(f.host.inspect(id)?.hasLiveView, true, id);
  }

  // Ending exemptions allows immediate sweep to unload overdue hidden tabs.
  audioView!.webContents.emit('media-paused');
  devView!.webContents.emit('devtools-closed');
  finishDownload();
  await Promise.resolve();
  for (const id of ['audioTab', 'devTab', 'dlTab']) {
    assert.equal(f.host.inspect(id)?.state, 'unloaded', `${id} unloads once exemption ends`);
    f.host.destroy('main', id);
  }

  // App tabs: 6 most recently shown stay loaded/frozen even past 15 min; 7th unloads.
  assert.equal(MAX_KEPT_APP_TABS, 6);
  for (let i = 1; i <= 7; i++) {
    f.host.create('main', { viewId: `app${i}`, url: `https://app${i}.example.com`, isApp: true });
    f.host.place('main', `app${i}`, showRect);
    await f.advance(10);
    f.host.place('main', `app${i}`, null);
  }
  await f.advance(UNLOAD_AFTER_MS + 60_000);
  assert.equal(f.host.inspect('app1')?.state, 'unloaded', '7th oldest App tab unloads past 15 min');
  for (let i = 2; i <= 7; i++) {
    assert.equal(f.host.inspect(`app${i}`)?.state, 'frozen', `top-6 App tab app${i} stays frozen, not unloaded`);
    assert.equal(f.host.inspect(`app${i}`)?.hasLiveView, true);
  }
});

test('popups inherit opener profile via createWindow + outlivesOpener, window.close refocuses opener, rate limited 3/10s, safeWebUrl enforced', async () => {
  const f = await createFixture(['work']);
  const main = f.windows.get('main')!;
  f.host.create('main', { viewId: 'opener', url: 'https://mail.example.com', profile: 'work' });
  f.host.place('main', 'opener', { x: 0, y: 0, width: 800, height: 600 });
  const openerView = f.createdViews[0]!;
  const openHandler = openerView.webContents.windowOpenHandler!;

  // Unsafe URLs are denied.
  assert.equal(openHandler({ url: `${APP_ORIGIN}/api/settings`, frameName: '', disposition: 'new-window' }).action, 'deny');
  assert.equal(openHandler({ url: 'javascript:alert(1)', frameName: '', disposition: 'new-window' }).action, 'deny');
  assert.equal(openHandler({ url: 'file:///etc/passwd', frameName: '', disposition: 'new-window' }).action, 'deny');
  assert.equal(openHandler({ url: 'https://user:pw@example.com/', frameName: '', disposition: 'new-window' }).action, 'deny');

  // Valid popup opens with outlivesOpener: true and createWindow inheriting opener's profile & hardened prefs.
  const res1 = openHandler({ url: 'https://accounts.google.com/o/oauth2/v2/auth', frameName: 'oauth', disposition: 'new-window' });
  assert.equal(res1.action, 'allow');
  assert.equal(res1.outlivesOpener, true);
  assert.equal(res1.overrideBrowserWindowOptions?.webPreferences?.partition, 'persist:profile-work');
  assert.equal('preload' in (res1.overrideBrowserWindowOptions?.webPreferences ?? {}), false);
  assert.equal(typeof res1.createWindow, 'function');

  // Chromium calls createWindow with a pre-created native WebContents carrying window.opener:
  // createWindow MUST return the real native WebContents (rawWebContents), not the JS adapter.
  const prewiredWc = new FakeWebContents();
  const nativePrewired: FakeNativeWebContents = { native: true, adapted: prewiredWc };
  const returnedWc = res1.createWindow!({ webContents: nativePrewired } as never);
  assert.equal(returnedWc, nativePrewired);
  assert.notEqual(returnedWc, prewiredWc, 'must return rawWebContents, never the JS adapter');
  const popup1View = f.createdViews.at(-1)!;
  assert.deepEqual(buildBrowserViewOptions(popup1View.createOpts), { webContents: nativePrewired });

  const popupEvents = main.sent.filter((m) => m.channel === channels.browserPopupOpen).map((m) => m.payload as BrowserPopupOpen);
  assert.deepEqual(popupEvents, [
    {
      viewId: 'popup-1',
      openerViewId: 'opener',
      url: 'https://accounts.google.com/o/oauth2/v2/auth',
      profile: 'work',
    },
  ]);
  assert.equal(f.host.inspect('popup-1')?.partition, 'persist:profile-work');
  assert.equal(f.host.inspect('popup-1')?.openerViewId, 'opener');
  // Google accounts popup preserves Electron/ in User-Agent.
  assert.ok(prewiredWc.userAgents.at(-1)?.includes('Electron/45.4.1'));
  assert.equal(prewiredWc.userAgents.at(-1)?.includes(`${APP_NAME}/`), false);

  // Popup calling window.close() destroys popup, refocuses opener, and emits browserPopupClosed.
  const focusBefore = openerView.webContents.focusCount;
  prewiredWc.close();
  assert.equal(f.host.inspect('popup-1'), undefined);
  assert.equal(openerView.webContents.focusCount, focusBefore + 1);
  const closedEvents = main.sent.filter((m) => m.channel === channels.browserPopupClosed).map((m) => m.payload as BrowserPopupClosed);
  assert.deepEqual(closedEvents, [{ viewId: 'popup-1', openerViewId: 'opener' }]);

  // When Electron invokes createWindow without a pre-created webContents, buildBrowserViewOptions
  // preserves internal opener webPreferences (e.g. openerId) while hardened browserViewPreferences
  // win and preload is stripped; createWindow still returns rawWebContents.
  const res2 = openHandler({ url: 'https://example.com/p1', frameName: '', disposition: 'new-window' });
  assert.equal(res2.action, 'allow');
  const returned2 = res2.createWindow!({
    webPreferences: {
      openerId: 42,
      preload: '/evil/preload.js',
      preloadURL: 'file:///evil/preload.js',
      nodeIntegration: true,
      sandbox: false,
      webviewTag: true,
    } as WebPreferences & { openerId: number; preloadURL: string },
  });
  const popup2View = f.createdViews.at(-1)!;
  assert.equal(returned2, popup2View.rawWebContents);
  assert.notEqual(returned2, popup2View.webContents);
  assert.deepEqual(popup2View.webContents.loadedUrls, [], 'Chromium performs popup initial load itself');
  const built2 = buildBrowserViewOptions(popup2View.createOpts);
  assert.equal('webContents' in built2, false);
  const builtPrefs = built2.webPreferences as WebPreferences & { openerId?: number; preloadURL?: string };
  assert.equal(builtPrefs.openerId, 42, 'internal popup opener linkage preserved');
  assert.equal('preload' in builtPrefs, false, 'preload stripped');
  assert.equal('preloadURL' in builtPrefs, false, 'preloadURL stripped');
  assert.equal(builtPrefs.nodeIntegration, false);
  assert.equal(builtPrefs.sandbox, true);
  assert.equal(builtPrefs.contextIsolation, true);
  assert.equal(builtPrefs.webviewTag, false);
  assert.equal(builtPrefs.partition, 'persist:profile-work');

  // Rate limit: 1 more popup allowed within 10s (total 3), 4th denied until 10s elapse.
  for (let i = 2; i < POPUP_LIMIT; i++) {
    assert.equal(openHandler({ url: `https://example.com/p${i}`, frameName: '', disposition: 'new-window' }).action, 'allow');
  }
  assert.equal(openHandler({ url: 'https://example.com/p-over', frameName: '', disposition: 'new-window' }).action, 'deny');
  await f.advance(POPUP_WINDOW_MS);
  assert.equal(openHandler({ url: 'https://example.com/p-after', frameName: '', disposition: 'new-window' }).action, 'allow');
});

test('uniform session policy & UA header switching across persist:browser and persist:profile-* partitions', async () => {
  const f = await createFixture(['work']);
  f.host.create('main', { viewId: 'def', url: 'https://example.com' });
  f.host.place('main', 'def', { x: 0, y: 0, width: 400, height: 300 });
  f.host.create('main', { viewId: 'wrk', url: 'https://claude.ai', profile: 'work' });
  f.host.place('main', 'wrk', { x: 0, y: 0, width: 400, height: 300 });

  for (const part of [BROWSER_PARTITION, 'persist:profile-work']) {
    const ses = f.sessions.get(part)!;
    assert.equal(f.host.isManagedSession(ses), true, part);
    // Default session UA strips Electron/ and app name.
    assert.equal(ses.ua.includes('Electron/'), false, part);
    assert.equal(ses.ua.includes(`${APP_NAME}/`), false, part);
    assert.ok(ses.ua.includes('Chrome/136.0.0.0'), part);

    // Permissions: fullscreen ONLY.
    let granted = false;
    ses.permReqHandler!({}, 'fullscreen', (ok) => (granted = ok));
    assert.equal(granted, true, part);
    for (const denied of ['media', 'notifications', 'geolocation', 'clipboard-read', 'fileSystem', 'hid']) {
      granted = true;
      ses.permReqHandler!({}, denied, (ok) => (granted = ok));
      assert.equal(granted, false, `${part}:${denied}`);
      assert.equal(ses.permCheckHandler!({}, denied), false, `${part}:${denied}`);
    }

    // onBeforeSendHeaders preserves Electron/ ONLY for accounts.google.com.
    let sentUa = '';
    ses.beforeSendHeaders!({ url: 'https://accounts.google.com/signin', requestHeaders: {} }, (r) => {
      sentUa = r.requestHeaders?.['User-Agent'] ?? '';
    });
    assert.ok(sentUa.includes('Electron/45.4.1'), `${part}: accounts.google.com keeps Electron/`);
    assert.equal(sentUa.includes(`${APP_NAME}/`), false, `${part}: app name still stripped`);

    ses.beforeSendHeaders!({ url: 'https://gemini.google.com/app', requestHeaders: {} }, (r) => {
      sentUa = r.requestHeaders?.['User-Agent'] ?? '';
    });
    assert.equal(sentUa.includes('Electron/'), false, `${part}: other Google subdomains strip Electron/`);
  }
});
