import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeChild, FakeGuest, nativeFixture, lateDestruction, verifyActivity, verifyPlacement } from './fakeNativeViews';
import { EventEmitter } from 'node:events';
import { BrowserVibrancy } from './browser/vibrancy';
import type { WebPreferences, WindowOpenHandlerResponse } from 'electron';
import { NAME, SLUG } from '../../backend/shared/lib/brand';
import {
  CONTRACT_LIMITS,
  type BrowserNavState,
  type BrowserPopupClosed,
  type BrowserPopupOpen,
  type BrowserShortcutEvent,
} from '@workspace/desktop-contract';
import { channels } from './bridge';
import { dockNativeViews } from './nativeDock';
import {
  BrowserHost,
  buildBrowserViewOptions,
  type BrowserDownloadItemLike,
  type BrowserInputEventLike,
  type BrowserSessionLike,
  type BrowserWebContentsLike,
  type BrowserWebContentsViewLike,
  type CreateBrowserViewOptions,
} from './browserHost';
import { APP_HOST, APP_ORIGIN } from './origin';
import { BROWSER_PARTITION, POPUP_LIMIT, POPUP_WINDOW_MS, WEBAUTHN_DENY_POLICY } from './policy';
import { FREEZE_AFTER_MS, MAX_KEPT_APP_TABS, MAX_UNFROZEN_HIDDEN, UNLOAD_AFTER_MS, scaleBounds } from './viewLifecycle';
import { FaviconCache, ProfileWhitelist } from './webApps';

const BASE_UA = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ${NAME}/0.7.0 Chrome/136.0.0.0 Electron/45.4.1 Safari/537.36`;
const STANDARD_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';
const EMBEDDED_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Electron/45.4.1 Safari/537.36';

class FakeWebContents extends FakeGuest implements BrowserWebContentsLike {
  windowOpenHandler?: (details: { url: string; frameName: string; disposition: string }) => WindowOpenHandlerResponse;
  title = '';
  back = false;
  forward = false;
  userAgents: string[] = [];
  devToolsModes: string[] = [];
  reloadCount = 0;
  stopCount = 0;
  goBackCount = 0;
  goForwardCount = 0;
  readonly findCalls: Array<{ text: string; options?: { forward?: boolean; findNext?: boolean; matchCase?: boolean } }> = [];
  readonly stopFindActions: string[] = [];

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
  setUserAgent(ua: string) {
    this.userAgents.push(ua);
  }
  openDevTools(options: { mode: 'detach' }) {
    this.devToolsModes.push(options.mode);
    this.devtoolsOpen = true;
  }
  findInPage(text: string, options?: { forward?: boolean; findNext?: boolean; matchCase?: boolean }) {
    this.findCalls.push({ text, options });
    return this.findCalls.length;
  }
  stopFindInPage(action: 'clearSelection' | 'keepSelection' | 'activateSelection') {
    this.stopFindActions.push(action);
  }
  setWindowOpenHandler(handler: (details: { url: string; frameName: string; disposition: string }) => WindowOpenHandlerResponse) {
    this.windowOpenHandler = handler;
  }
}

interface FakeNativeWebContents {
  readonly native: true;
  readonly adapted: FakeWebContents;
}

class FakeView extends FakeChild<FakeWebContents> implements BrowserWebContentsViewLike {
  readonly rawWebContents: FakeNativeWebContents;
  readonly adopted: boolean;

  constructor(readonly createOpts: CreateBrowserViewOptions) {
    const adopted = createOpts.adoptWebContents;
    const raw =
      adopted && typeof adopted === 'object' && 'adapted' in adopted
        ? (adopted as FakeNativeWebContents)
        : { native: true as const, adapted: new FakeWebContents() };
    super(raw.adapted, createOpts.webPreferences);
    this.adopted = Boolean(adopted);
    this.rawWebContents = raw;
  }
}

class FakeSession implements BrowserSessionLike {
  ua = BASE_UA;
  permReqHandler?: (contents: unknown, permission: string, callback: (granted: boolean) => void) => void;
  permCheckHandler?: (contents: unknown, permission: string) => boolean;
  headersReceived?: (
    details: { resourceType: string; responseHeaders?: Record<string, string[]> },
    callback: (res: { responseHeaders?: Record<string, string[]> }) => void,
  ) => void;
  sent?: Parameters<NonNullable<BrowserSessionLike['onSendHeaders']>>[0];
  readonly userAgentsSet: string[] = [];
  willDownloadHandler?: (item: BrowserDownloadItemLike, wc: BrowserWebContentsLike) => void;
  storageCleared = 0;
  cacheCleared = 0;
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = async () => new Response('not found', { status: 404 });

  getUserAgent() {
    return this.ua;
  }
  setUserAgent(ua: string) {
    this.ua = ua;
    this.userAgentsSet.push(ua);
  }
  setPermissionRequestHandler(handler: (contents: unknown, permission: string, callback: (granted: boolean) => void) => void) {
    this.permReqHandler = handler;
  }
  setPermissionCheckHandler(handler: (contents: unknown, permission: string) => boolean) {
    this.permCheckHandler = handler;
  }
  onHeadersReceived(
    listener: (
      details: { resourceType: string; responseHeaders?: Record<string, string[]> },
      callback: (res: { responseHeaders?: Record<string, string[]> }) => void,
    ) => void,
  ) {
    this.headersReceived = listener;
  }
  onSendHeaders(listener: NonNullable<FakeSession['sent']>) {
    this.sent = listener;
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

interface FixtureOptions {
  apps?: Array<Record<string, unknown>>;
  blockWebAuthn?: boolean;
  onAppFavicon?: (app: string, dataUrl: string) => void;
  proxy?: ConstructorParameters<typeof BrowserHost>[0]['proxy'];
}

async function createFixture(initialProfiles: string[] = ['work', 'personal'], o: FixtureOptions = {}) {
  const { windows, activities, advanceFor, deps } = nativeFixture('detached:local\nv1');
  let activeApps = [...(o.apps ?? [])];
  let activeProfiles = [...initialProfiles];
  const sessions = new Map<string, FakeSession>();
  const createdViews: FakeView[] = [];
  let popupCounter = 0;

  const profiles = new ProfileWhitelist({
    catalog: {
      snapshot: () => ({
        version: 1,
        apps: activeApps.map((a) => ({
          id: String(a.id),
          name: String(a.name ?? a.id),
          url: String(a.url),
          ...(typeof a.profile === 'string' && { profile: a.profile }),
          ...(a.userAgent === 'embedded' && { userAgent: 'embedded' as const }),
        })),
        profiles: activeProfiles.map((id) => ({ id, name: id, color: 'blue' })),
        rev: 0,
        digest: 'f'.repeat(64),
      }),
    },
    userDataDir: '',
    onProfileRemoved: (id) => host.clearProfile(id),
    onAppsSynced: () => host.applyUserAgentModes(),
  });
  const favicons = new FaviconCache({ now: deps.now });

  const host = new BrowserHost({
    ...(o.proxy ? { proxy: o.proxy } : {}),
    origin: APP_ORIGIN,
    appName: NAME,
    appSlug: SLUG,
    blockWebAuthn: o.blockWebAuthn,
    onAppFavicon: o.onAppFavicon,
    ...deps,
    profiles,
    favicons,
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
  });

  profiles.sync();

  const advance = advanceFor(host);
  return {
    host,
    profiles,
    favicons,
    windows,
    sessions,
    createdViews,
    activities,
    advance,
    setProfiles: (ids: string[]) => {
      activeProfiles = [...ids];
    },
    setApps: (apps: Array<Record<string, unknown>>) => {
      activeApps = [...apps];
    },
  };
}

test('scaled bounds round each edge, so a view in a pane at a fractional position ends where its pane does', () => {
  // 125.375 → 125 and 375.75 → 376: 251 wide, where a rounded width (250)
  // would stop a DIP short of the pane's divider.
  assert.deepEqual(scaleBounds({ x: 100.3, y: 40.2, width: 200.3, height: 100.3 }, 1.25), { x: 125, y: 50, width: 251, height: 126 });
  // Views side by side meet: no DIP between them, none covered twice.
  const left = scaleBounds({ x: 0, y: 0, width: 333.5, height: 10 }, 1.5);
  const right = scaleBounds({ x: 333.5, y: 0, width: 333.5, height: 10 }, 1.5);
  assert.equal(left.x + left.width, right.x);
  assert.deepEqual(scaleBounds({ x: 10, y: 20, width: 300, height: 200 }, Number.NaN), { x: 10, y: 20, width: 300, height: 200 });
});

test('view registry lazily creates WebContentsView on first show, scales bounds, and enforces safeWebUrl', async () => {
  const f = await createFixture();
  const main = f.windows.get('main')!;
  main.scaleFactor = 1.25;

  // Rejects unsafe URLs and unknown profiles.
  assert.deepEqual(f.host.create('main', { viewId: 'bad1', url: `${APP_ORIGIN}/api/backend/settings` }), {
    ok: false,
    error: 'invalid_url',
  });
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
  const { promise: hugeFetched, resolve: resolveHugeFetch } = Promise.withResolvers<void>();
  ses.fetchImpl = async (url) => {
    if (url === 'https://example.com/favicon.png') {
      return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
    }
    resolveHugeFetch();
    return new Response(new Uint8Array(32 * 1024 + 1), { status: 200, headers: { 'content-type': 'image/png' } });
  };

  const { promise: faviconSent, resolve: resolveFaviconSent } = Promise.withResolvers<void>();
  main.onSend = (ch, payload) => {
    if (ch === channels.browserNavState && (payload as BrowserNavState).favicon) resolveFaviconSent();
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
  await faviconSent;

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
  await hugeFetched;
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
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

  const page = { viewId: 'v1', url: 'https://example.com/doc', isApp: true, app: 'docs' };
  f.host.create('main', page);
  f.host.place('main', 'v1', { x: 0, y: 0, width: 600, height: 400 });
  const view = f.createdViews[0]!;
  assert.deepEqual(view.webContents.loadedUrls, ['https://example.com/doc']);

  // DevTools owner check: detached window CANNOT open DevTools on main window's view.
  assert.equal(f.host.openDevTools('detached:local\nv1', 'v1'), false);
  assert.deepEqual(view.webContents.devToolsModes, []);
  // Main window CAN open DevTools in 'detach' mode.
  assert.equal(f.host.openDevTools('main', 'v1'), true);
  assert.deepEqual(view.webContents.devToolsModes, ['detach']);

  view.webContents.url = 'https://example.com/edited';
  view.webContents.emit('did-navigate', {}, view.webContents.url);
  const adopt = { ...page, adopt: true };
  for (const other of [page, { ...adopt, profile: 'work' }, { ...adopt, isApp: false }, { ...adopt, app: 'other' }])
    assert.deepEqual(f.host.create(det.id, other), { ok: false, error: 'not_found' });
  assert.deepEqual(main.children, [view]);
  assert.equal(view.visible, true);
  assert.deepEqual(f.host.create(det.id, adopt), { ok: true });
  assert.deepEqual(f.host.create(det.id, adopt), { ok: true });
  assert.equal(f.host.inspect(page.viewId)?.url, 'https://example.com/edited');
  assert.equal(dockNativeViews(det.id, main.id, [f.host, undefined]), true);
  assert.deepEqual(main.children, [view]);
  assert.deepEqual(f.host.create(det.id, adopt), { ok: true });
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

  // Ordinary same-owner creation still changes the URL.
  assert.deepEqual(f.host.create(det.id, page), { ok: true });
  assert.deepEqual(view.webContents.loadedUrls, [page.url, page.url]);

  // Detached window closing immediately destroys its reparented view.
  f.host.destroyWindow('detached:local\nv1');
  assert.equal(view.webContents.isDestroyed(), true);
  assert.equal(f.host.inspect('v1'), undefined);
});

test('a late destroyed event leaves the replacement intact, and a guest can close itself', async () => {
  const f = await createFixture();
  const view = await lateDestruction(f, f.createdViews, 'v1', () =>
    assert.deepEqual(f.host.create('main', { viewId: 'v1', url: 'https://example.com/1' }), { ok: true }),
  );
  const main = f.windows.get('main')!;
  main.sent.length = 0;
  const events: string[] = [];
  f.host.onAutomationEvent((ev) => events.push(ev.kind));
  for (const { webContents: old } of f.createdViews.slice(0, -1)) {
    old.emit('did-start-loading');
    old.emit('did-navigate', {}, 'https://example.com/stale');
    old.emit('page-title-updated', {}, 'Stale');
    old.emit('found-in-page', {}, { activeMatchOrdinal: 1, matches: 1, finalUpdate: true });
    old.emit('before-input-event', {}, { type: 'keyDown', key: 'x' });
    old.emit('input-event', {}, { type: 'mouseDown' });
    old.emit('devtools-opened');
    assert.equal(old.windowOpenHandler!({ url: 'https://example.com/', frameName: '', disposition: 'new-window' }).action, 'deny');
  }
  assert.deepEqual(main.sent, []);
  assert.deepEqual(events, []);
  assert.equal(f.host.inspect('v1')?.url, 'https://example.com/1');
  view.webContents.close();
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
  assert.equal(openHandler({ url: `${APP_ORIGIN}/api/backend/settings`, frameName: '', disposition: 'new-window' }).action, 'deny');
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
  const popup = { viewId: 'popup-1', url: popupEvents[0]!.url, profile: 'work', adopt: true };
  assert.deepEqual(f.host.create('detached:local\nv1', popup), { ok: false, error: 'not_found' });
  assert.equal(f.host.inspect('popup-1')?.windowId, 'main');
  const det = f.windows.get('detached:local\nv1')!;
  assert.equal(dockNativeViews(main.id, det.id, [f.host]), true);
  assert.deepEqual(det.children, [openerView, popup1View]);
  assert.equal(dockNativeViews(det.id, main.id, [f.host]), true);
  assert.equal(f.host.inspect('popup-1')?.openerViewId, 'opener');
  // A popup (even to accounts.google.com) keeps the app-wide standard user agent, its opener's here.
  assert.deepEqual(prewiredWc.userAgents, [STANDARD_UA]);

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

test('uniform session policy & one user agent per session across persist:browser and persist:profile-* partitions', async () => {
  const f = await createFixture(['work']);
  f.host.create('main', { viewId: 'def', url: 'https://example.com' });
  f.host.place('main', 'def', { x: 0, y: 0, width: 400, height: 300 });
  f.host.create('main', { viewId: 'wrk', url: 'https://claude.ai', profile: 'work' });
  f.host.place('main', 'wrk', { x: 0, y: 0, width: 400, height: 300 });

  for (const part of [BROWSER_PARTITION, 'persist:profile-work']) {
    const ses = f.sessions.get(part)!;
    assert.equal(f.host.isManagedSession(ses), true, part);
    // The session's one user agent: standard (no Electron/, no app name), set once.
    assert.equal(ses.ua, STANDARD_UA, part);
    assert.deepEqual(ses.userAgentsSet, [STANDARD_UA], part);
    // No request headers are rewritten, and WebAuthn is left alone unless asked.
    assert.equal(ses.headersReceived, undefined, part);

    // Permissions: full screen and clipboard writes (a site's Copy button) only; never clipboard reads.
    let granted = false;
    for (const allowed of ['fullscreen', 'clipboard-sanitized-write']) {
      granted = false;
      ses.permReqHandler!({}, allowed, (ok) => (granted = ok));
      assert.equal(granted, true, `${part}:${allowed}`);
      assert.equal(ses.permCheckHandler!({}, allowed), true, `${part}:${allowed}`);
    }
    for (const denied of [
      'media',
      'notifications',
      'geolocation',
      'clipboard-read',
      'deprecated-sync-clipboard-read',
      'fileSystem',
      'hid',
    ]) {
      granted = true;
      ses.permReqHandler!({}, denied, (ok) => (granted = ok));
      assert.equal(granted, false, `${part}:${denied}`);
      assert.equal(ses.permCheckHandler!({}, denied), false, `${part}:${denied}`);
    }
  }
});

test('the user agent never changes within a session: navigations, redirects, Google sign-in hosts and popups', async () => {
  const f = await createFixture(['work']);
  f.host.create('main', { viewId: 'chat', url: 'https://chatgpt.com/auth/login', isApp: true, app: 'chat' });
  f.host.place('main', 'chat', { x: 0, y: 0, width: 800, height: 600 });
  const ses = f.sessions.get(BROWSER_PARTITION)!;
  const wc = f.createdViews[0]!.webContents;

  // The sign-in chain of "Continue with Google": navigations and redirects across hosts.
  const allow = { preventDefault: () => assert.fail('a safe address is never refused') };
  wc.emit('will-navigate', allow, 'https://auth.openai.com/oauth/authorize?client_id=x');
  wc.emit('will-redirect', allow, 'https://accounts.google.com/o/oauth2/v2/auth?x=1');
  wc.emit('will-redirect', allow, 'https://accounts.google.com/v3/signin/identifier');
  wc.emit('will-navigate', allow, 'https://accounts.youtube.com/accounts/SetSID');
  wc.emit('will-redirect', allow, 'https://auth.openai.com/api/callback');
  wc.emit('will-redirect', allow, 'https://chatgpt.com/');
  assert.deepEqual(f.host.navigate('main', 'chat', 'https://accounts.google.com/signin'), { ok: true });
  assert.deepEqual(f.host.navigate('main', 'chat', 'https://chatgpt.com/'), { ok: true });
  f.host.reload('main', 'chat');

  // Nothing set the view's user agent: it has the session's, which was set once.
  assert.deepEqual(wc.userAgents, []);
  assert.deepEqual(ses.userAgentsSet, [STANDARD_UA]);

  // A popup to Google gets the app-wide user agent, the same one.
  const res = wc.windowOpenHandler!({ url: 'https://accounts.google.com/o/oauth2/v2/auth', frameName: '', disposition: 'new-window' });
  const popupWc = new FakeWebContents();
  res.createWindow!({ webContents: { native: true, adapted: popupWc } } as never);
  assert.deepEqual(popupWc.userAgents, [STANDARD_UA]);
  popupWc.emit('will-redirect', allow, 'https://accounts.google.com/signin/challenge');
  assert.deepEqual(popupWc.userAgents, [STANDARD_UA]);
  assert.deepEqual(ses.userAgentsSet, [STANDARD_UA]);
  assert.equal(f.host.inspect('popup-1')?.partition, BROWSER_PARTITION);
});

test("an embedded Web App's profile has Electron's token (never the app's name) for its whole session; a changed option applies to the session and its views", async () => {
  const chat = { id: 'chat', name: 'Chat', url: 'https://chatgpt.com/', profile: 'work', userAgent: 'embedded' };
  const f = await createFixture(['work', 'personal'], { apps: [chat] });
  f.host.create('main', { viewId: 'w', url: 'https://chatgpt.com/', profile: 'work', isApp: true, app: 'chat' });
  f.host.place('main', 'w', { x: 0, y: 0, width: 400, height: 300 });
  f.host.create('main', { viewId: 'p', url: 'https://example.com/', profile: 'personal' });
  f.host.place('main', 'p', { x: 0, y: 0, width: 400, height: 300 });
  f.host.create('main', { viewId: 'd', url: 'https://example.com/' });
  f.host.place('main', 'd', { x: 0, y: 0, width: 400, height: 300 });
  const work = f.sessions.get('persist:profile-work')!;
  assert.equal(work.ua, EMBEDDED_UA);
  assert.equal(work.ua.includes(`${NAME}/`), false);
  assert.equal(f.sessions.get('persist:profile-personal')!.ua, STANDARD_UA);
  assert.equal(f.sessions.get(BROWSER_PARTITION)!.ua, STANDARD_UA, 'the Default partition keeps one user agent');

  // Navigating to any host keeps it.
  const wc = f.createdViews[0]!.webContents;
  wc.emit('will-redirect', { preventDefault() {} }, 'https://accounts.google.com/');
  wc.emit('will-navigate', { preventDefault() {} }, 'https://chatgpt.com/');
  assert.deepEqual(wc.userAgents, []);
  assert.deepEqual(work.userAgentsSet, [EMBEDDED_UA]);

  // The option changes in the settings: the session and its live views take the new one.
  f.setApps([{ ...chat, userAgent: undefined }]);
  f.profiles.sync();
  assert.equal(work.ua, STANDARD_UA);
  assert.deepEqual(wc.userAgents, [STANDARD_UA]);
  assert.deepEqual(f.createdViews[1]!.webContents.userAgents, [], 'other partitions are left alone');
  assert.deepEqual(f.createdViews[2]!.webContents.userAgents, []);
  // A sync without a change sets nothing.
  f.profiles.sync();
  assert.deepEqual(work.userAgentsSet, [EMBEDDED_UA, STANDARD_UA]);
});

test('a view loads and reloads only once its session has the proxy routes, and not at all without them', async () => {
  let routes = Promise.withResolvers<void>();
  const f = await createFixture(['work'], { proxy: { active: true, attach() {}, ready: () => routes.promise } });
  f.host.create('main', { viewId: 'a|p1', url: 'https://git.corp.com/' });
  f.host.place('main', 'a|p1', { x: 0, y: 0, width: 500, height: 400 });
  const wc = f.createdViews[0]!.webContents;
  const turn = () => new Promise((r) => setImmediate(r));
  await turn();
  assert.deepEqual(wc.loadedUrls, []);
  // An address replaced while waiting is never requested.
  f.host.navigate('main', 'a|p1', 'https://wiki.corp.com/');
  routes.resolve();
  await turn();
  assert.deepEqual(wc.loadedUrls, ['https://wiki.corp.com/']);
  routes = Promise.withResolvers<void>();
  f.host.reload('main', 'a|p1');
  await turn();
  assert.equal(wc.reloadCount, 0);
  routes.reject(new Error('no routes'));
  await turn();
  assert.equal(wc.reloadCount, 0);
  const shown = f.windows.get('main')!.sent.at(-1)?.payload as { loading: boolean; error?: { code: number; url: string } };
  assert.deepEqual([shown.loading, shown.error?.code, shown.error?.url], [false, -130, 'https://wiki.corp.com/']);
  // Retrying requests the address, which reload() would not know.
  routes = Promise.withResolvers<void>();
  routes.resolve();
  f.host.reload('main', 'a|p1');
  await turn();
  assert.deepEqual(wc.loadedUrls, ['https://wiki.corp.com/', 'https://wiki.corp.com/']);
});

test('a route that moved ends the connections of every page that used the host, and of no other', async () => {
  const f = await createFixture([], { proxy: { active: true, attach() {}, ready: () => undefined } });
  const open = (viewId: string, url: string) => {
    f.host.create('main', { viewId, url });
    f.host.place('main', viewId, { x: 0, y: 0, width: 500, height: 400 });
    return f.createdViews.at(-1)!.webContents;
  };
  const [app, , other, sw] = [
    open('app', 'https://app.example/'),
    open('hidden', 'https://api.corp.com/'),
    open('other', 'https://other.example/'),
    open('sw', 'https://pwa.example/'),
  ];
  f.host.place('main', 'hidden', null);
  const { sent } = f.sessions.get(BROWSER_PARTITION)!;
  const ask = (webContents: FakeWebContents | undefined, url: string, resourceType = 'xhr', referrer?: string) =>
    sent!({ url, resourceType, referrer, ...(webContents ? { webContents } : {}) });
  ask(app, 'https://app.example/', 'mainFrame');
  app!.emit('did-navigate', {}, 'https://app.example/');
  ask(app, 'wss://api.corp.com/live', 'webSocket');
  // A page that went elsewhere no longer holds what the last one opened.
  ask(other, 'https://api.corp.com/');
  ask(other, 'https://other.example/', 'mainFrame');
  other!.emit('did-navigate', {}, 'https://other.example/');
  // A worker's request names its site only.
  ask(sw, 'https://pwa.example/', 'mainFrame');
  ask(undefined, 'https://api.corp.com/events', 'xhr', 'https://pwa.example/sw.js');
  f.host.applyProxy((h) => h === 'api.corp.com');
  assert.deepEqual([app!.reloadCount, other!.reloadCount, sw!.reloadCount], [1, 0, 1]);
  assert.equal(f.host.inspect('hidden')?.state, 'unloaded');
  // The page cannot keep its old connections by refusing to unload.
  let unloads = 0;
  const leave = { preventDefault: () => void unloads++ };
  app!.emit('will-prevent-unload', leave);
  app!.emit('did-stop-loading');
  app!.emit('will-prevent-unload', leave);
  assert.equal(unloads, 1);
});

test('WebAuthn: documents (only) get the deny Permissions-Policy when the host asks for it', async () => {
  const f = await createFixture(['work'], { blockWebAuthn: true });
  f.host.create('main', { viewId: 'd', url: 'https://webauthn.example/' });
  f.host.place('main', 'd', { x: 0, y: 0, width: 400, height: 300 });
  const ses = f.sessions.get(BROWSER_PARTITION)!;
  for (const resourceType of ['mainFrame', 'subFrame']) {
    let got: Record<string, string[]> | undefined;
    ses.headersReceived!({ resourceType, responseHeaders: { 'Permissions-Policy': ['publickey-credentials-get=*'] } }, (r) => {
      got = r.responseHeaders;
    });
    assert.deepEqual(got, { 'Permissions-Policy': ['publickey-credentials-get=*', WEBAUTHN_DENY_POLICY] }, resourceType);
  }
  for (const resourceType of ['script', 'image', 'xhr']) {
    let got: unknown = 'unset';
    ses.headersReceived!({ resourceType, responseHeaders: { a: ['b'] } }, (r) => {
      got = r;
    });
    assert.deepEqual(got, {}, resourceType);
  }
});

test("a Web App view's favicon is offered as the app's icon; other views' are not", async () => {
  const offered: Array<[string, string]> = [];
  const f = await createFixture(['work'], { onAppFavicon: (app, dataUrl) => offered.push([app, dataUrl]) });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  const icon = `data:image/png;base64,${png.toString('base64')}`;
  f.host.create('main', { viewId: 'app', url: 'https://app.example.com/', isApp: true, app: 'chat' });
  f.host.place('main', 'app', { x: 0, y: 0, width: 400, height: 300 });
  f.host.create('main', { viewId: 'tab', url: 'https://other.example.com/', app: 'ignored' });
  f.host.place('main', 'tab', { x: 0, y: 0, width: 400, height: 300 });
  const app = f.createdViews[0]!.webContents;
  app.emit('page-favicon-updated', {}, [icon]);
  app.emit('did-navigate', {}, app.url); // A reload replaces the page even at the same URL.
  await Promise.resolve();
  assert.deepEqual(offered, []);
  app.emit('page-favicon-updated', {}, [icon]);
  app.emit('page-favicon-updated', {}, [icon]);
  f.createdViews[1]!.webContents.emit('page-favicon-updated', {}, [icon]);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(offered, [['chat', icon]]);
  const adopt = { url: 'https://other.example.com/', adopt: true, app: 'other' };
  assert.deepEqual(f.host.create('main', { ...adopt, viewId: 'tab' }), { ok: true });
  assert.equal(f.createdViews[1]!.webContents.isDestroyed(), false);
  assert.deepEqual(f.host.create('main', { ...adopt, viewId: 'app', isApp: true }), { ok: true });
  assert.equal(f.createdViews[0]!.webContents.isDestroyed(), true);
  assert.equal(f.host.inspect('app')?.state, 'lazy');
});

test('findInPage and stopFindInPage enforce window ownership, validate bounds, and relay found-in-page updates', async () => {
  const f = await createFixture();
  f.host.create('main', { viewId: 'v1', url: 'https://example.com/' });
  f.host.place('main', 'v1', { x: 0, y: 0, width: 600, height: 400 });
  const wc = f.createdViews[0]!.webContents;

  // Another window cannot search or stop find in a view it does not own.
  assert.equal(f.host.findInPage('det1', { viewId: 'v1', text: 'hello' }), false);
  assert.equal(f.host.stopFindInPage('det1', { viewId: 'v1' }), false);
  assert.equal(wc.findCalls.length, 0);

  // Empty and oversized queries are refused.
  assert.equal(f.host.findInPage('main', { viewId: 'v1', text: '' }), false);
  assert.equal(f.host.findInPage('main', { viewId: 'v1', text: 'a'.repeat(CONTRACT_LIMITS.maxFindTextLen + 1) }), false);

  // Valid search calls webContents.findInPage with options.
  assert.equal(f.host.findInPage('main', { viewId: 'v1', text: 'needle', forward: true, findNext: false, matchCase: true }), true);
  assert.deepEqual(wc.findCalls, [{ text: 'needle', options: { forward: true, findNext: false, matchCase: true } }]);

  // Chromium found-in-page event is clamped and relayed to the owning window.
  wc.emit('found-in-page', {}, { activeMatchOrdinal: 2, matches: 5, finalUpdate: true });
  wc.emit('found-in-page', {}, { activeMatchOrdinal: -3, matches: CONTRACT_LIMITS.maxFindMatches + 99, finalUpdate: false });
  const foundMsgs = f.windows
    .get('main')!
    .sent.filter((m) => m.channel === channels.browserFoundInPage)
    .map((m) => m.payload);
  assert.deepEqual(foundMsgs, [
    { viewId: 'v1', activeMatchOrdinal: 2, matches: 5, finalUpdate: true },
    { viewId: 'v1', activeMatchOrdinal: 0, matches: CONTRACT_LIMITS.maxFindMatches, finalUpdate: false },
  ]);

  // Stopping find clears selection by default and honors explicit actions.
  assert.equal(f.host.stopFindInPage('main', { viewId: 'v1' }), true);
  assert.equal(f.host.stopFindInPage('main', { viewId: 'v1', action: 'keepSelection' }), true);
  assert.deepEqual(wc.stopFindActions, ['clearSelection', 'keepSelection']);
});

test('hidden browser view ignores focus, frozen view awaits unfreeze before visible, and clearPartitionData unloads hidden / reloads visible views', async () => {
  const f = await createFixture(['work']);
  const main = f.windows.get('main')!;
  const showRect = { x: 0, y: 0, width: 600, height: 400 };

  f.host.create('main', { viewId: 'vis', url: 'https://a.example.com/', profile: 'work' });
  f.host.place('main', 'vis', showRect);
  f.host.create('main', { viewId: 'hid', url: 'https://b.example.com/', profile: 'work' });
  f.host.place('main', 'hid', showRect);
  f.host.place('main', 'hid', null);
  f.host.create('main', { viewId: 'def', url: 'https://c.example.com/' });
  f.host.place('main', 'def', showRect);

  const [visView, hidView, defView] = f.createdViews;

  // Hidden view emitting focus must not forward browserViewFocus.
  const beforeFocus = main.sent.filter((m) => m.channel === channels.browserViewFocus).length;
  hidView!.webContents.emit('focus');
  assert.equal(main.sent.filter((m) => m.channel === channels.browserViewFocus).length, beforeFocus);

  // Visible view emitting focus forwards browserViewFocus.
  visView!.webContents.emit('focus');
  assert.equal(main.sent.filter((m) => m.channel === channels.browserViewFocus).length, beforeFocus + 1);

  // Freeze hidView after 2 min hidden; showing it waits for unfreeze before setVisible(true).
  await f.advance(FREEZE_AFTER_MS);
  assert.equal(f.host.inspect('hid')?.state, 'frozen');
  f.host.place('main', 'hid', showRect);
  assert.equal(hidView!.visible, false, 'stays hidden until CDP thaw completes');
  await new Promise((r) => setImmediate(r));
  assert.equal(hidView!.visible, true, 'becomes visible after thaw');

  // Hide hidView again, then clear 'work' partition data.
  f.host.place('main', 'hid', null);
  const workSes = f.sessions.get('persist:profile-work')!;
  const reloadsBefore = visView!.webContents.reloadCount;
  const defReloadsBefore = defView!.webContents.reloadCount;
  assert.equal(await f.host.clearPartitionData('work'), true);
  assert.equal(workSes.storageCleared, 1);
  assert.equal(workSes.cacheCleared, 1);
  assert.equal(f.host.inspect('hid')?.state, 'unloaded', 'hidden view in cleared profile is unloaded');
  assert.equal(visView!.webContents.reloadCount, reloadsBefore + 1, 'visible view in cleared profile is reloaded');
  assert.equal(defView!.webContents.reloadCount, defReloadsBefore, 'other partition view is untouched');

  workSes.clearStorageData = async () => {
    throw new Error('storage unavailable');
  };
  assert.equal(await f.host.clearPartitionData('work'), false);
  assert.equal(workSes.cacheCleared, 2, 'still attempts to clear cache');
  workSes.clearStorageData = async () => {};
  workSes.clearCache = async () => {
    throw new Error('cache unavailable');
  };
  assert.equal(await f.host.clearPartitionData('work'), false);
});

test('deduplicates unchanged setBounds and redundant setVisible calls and updates view background colors', async () => {
  const f = await createFixture();
  f.host.create('main', { viewId: 'chatgpt', url: 'https://chatgpt.com/', isApp: true });
  verifyPlacement(f, f.createdViews, 'chatgpt');
});

test('NativeViewHost.place skips sweepLifecycle on visible bounds updates while still sweeping visibility transitions', async () => {
  const f = await createFixture();
  f.host.create('main', { viewId: 'b1', url: 'https://example.com' });
  const main = f.windows.get('main')!;
  main.scaleFactor = 1.5;

  let sweeps = 0;
  const origSweep = f.host.sweepLifecycle.bind(f.host);
  f.host.sweepLifecycle = () => {
    sweeps++;
    origSweep();
  };

  // hidden -> visible: sweeps lifecycle and sets bounds.
  assert.equal(f.host.place('main', 'b1', { x: 10, y: 20, width: 400, height: 300 }), true);
  assert.equal(sweeps, 1);
  assert.equal(f.createdViews[0]!.boundsCalls, 1);

  // visible -> visible with identical scaled DIP bounds: skips setBounds AND sweepLifecycle.
  assert.equal(f.host.place('main', 'b1', { x: 10.1, y: 20.1, width: 400, height: 300 }), true);
  assert.equal(sweeps, 1);
  assert.equal(f.createdViews[0]!.boundsCalls, 1);

  // visible -> visible with changed bounds: calls setBounds, updates bounds, and SKIPS sweepLifecycle.
  assert.equal(f.host.place('main', 'b1', { x: 40, y: 50, width: 600, height: 420 }), true);
  assert.equal(sweeps, 1);
  assert.equal(f.createdViews[0]!.boundsCalls, 2);
  assert.deepEqual(f.createdViews[0]!.bounds, scaleBounds({ x: 40, y: 50, width: 600, height: 420 }, 1.5));

  // visible -> hidden: sweeps lifecycle.
  assert.equal(f.host.place('main', 'b1', null), true);
  assert.equal(sweeps, 2);

  // hidden -> hidden: no-op, skips sweepLifecycle.
  assert.equal(f.host.place('main', 'b1', null), true);
  assert.equal(sweeps, 2);

  // Freeze while hidden, then frozen -> visible: sweeps lifecycle.
  await f.advance(FREEZE_AFTER_MS);
  assert.equal(f.host.inspect('b1')?.state, 'frozen');
  const sweepsBeforeWake = sweeps;
  assert.equal(f.host.place('main', 'b1', { x: 40, y: 50, width: 600, height: 420 }), true);
  assert.equal(sweeps, sweepsBeforeWake + 1);
});

test('browser view reports user activity only while visible', async () => {
  const f = await createFixture();
  f.host.create('main', { viewId: 'b1', url: 'https://example.com' });
  f.host.place('main', 'b1', { x: 0, y: 0, width: 640, height: 480 });
  verifyActivity(f, 'b1', f.createdViews[0]!.webContents);
});

test('browser vibrancy isolates each guest document only while glass is enabled', async () => {
  const glass = new BrowserVibrancy();
  const inserted: string[] = [];
  const removed: string[] = [];
  const page = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    insertCSS: async (css: string, options: { cssOrigin: 'user' }) => {
      inserted.push(options.cssOrigin + ' ' + css);
      return String(inserted.length);
    },
    removeInsertedCSS: async (key: string) => {
      removed.push(key);
    },
  });
  glass.track(page);
  page.emit('dom-ready');
  assert.equal(inserted.length, 0);
  glass.setEnabled(true);
  glass.setEnabled(true);
  assert.equal(inserted.length, 1);
  assert.match(inserted[0]!, /^user\s+:root.*will-change: opacity/);
  assert.match(inserted[0]!, /\[popover\]/);
  assert.match(inserted[0]!, /::backdrop.*backdrop-filter: none !important/);
  page.emit('dom-ready');
  assert.equal(inserted.length, 2);
  glass.setEnabled(false);
  await Promise.resolve();
  assert.deepEqual(removed, ['2']);
  page.emit('destroyed');
  glass.setEnabled(true);
  assert.equal(inserted.length, 2);
});

test('clearPartitionData tracks sessions for later clearProfile, clearProfile propagates failure, and recreated profile updates UA', async () => {
  const f = await createFixture(['work'], {
    apps: [{ id: 'a1', url: 'https://a.example.com/', profile: 'work', userAgent: 'embedded' }],
  });

  // Clearing partition data without opening a view still registers the session so clearProfile clears it.
  assert.equal(await f.host.clearPartitionData('work'), true);
  const workSes = f.sessions.get('persist:profile-work')!;
  assert.equal(workSes.storageCleared, 1);
  assert.equal(workSes.cacheCleared, 1);

  // If clearStorageData fails, clearProfile returns false and keeps the session tracked for retry.
  workSes.clearStorageData = async () => {
    throw new Error('locked');
  };
  assert.equal(await f.host.clearProfile('work'), false);
  assert.equal(workSes.cacheCleared, 2);

  // Retry succeeds and untracks the session; a subsequent clearProfile with no tracked session is a no-op returning true.
  workSes.clearStorageData = async () => {
    workSes.storageCleared++;
  };
  assert.equal(await f.host.clearProfile('work'), true);
  assert.equal(workSes.storageCleared, 2);
  assert.equal(workSes.cacheCleared, 3);
  assert.equal(await f.host.clearProfile('work'), true);
  assert.equal(workSes.storageCleared, 2, 'does not re-clear untracked session');

  // Reconfiguring a previously configured session after profile recreation with a new UA mode updates its UA.
  f.host.configureSession('persist:profile-work');
  assert.equal(workSes.getUserAgent(), f.host.userAgentFor('embedded'));
  assert.equal(await f.host.clearProfile('work'), true);
  f.setApps([]);
  f.profiles.sync();
  f.host.configureSession('persist:profile-work');
  assert.equal(workSes.getUserAgent(), f.host.userAgentFor('standard'));
});

test('persist:browser session stays uninstantiated until lazily needed by clearPartitionData or first view placement', async () => {
  const f = await createFixture([], { blockWebAuthn: true });
  assert.equal(f.sessions.size, 0, 'constructing BrowserHost and syncing profiles never eagerly opens persist:browser');

  // Registering a lazy browser view does not touch persist:browser yet.
  assert.deepEqual(f.host.create('main', { viewId: 'v-lazy', url: 'https://example.com/' }), { ok: true });
  assert.equal(f.sessions.size, 0);

  // Clearing the Default profile before any view was shown clears storage & cache lazily
  // without marking the session configured, so the first view still installs full policy.
  assert.equal(await f.host.clearPartitionData(''), true);
  const ses = f.sessions.get(BROWSER_PARTITION)!;
  assert.ok(ses);
  assert.equal(ses.storageCleared, 1);
  assert.equal(ses.cacheCleared, 1);
  assert.equal(f.host.isManagedSession(ses), false);
  assert.equal(ses.permReqHandler, undefined);

  // First non-null placement lazily configures permissions, UA, WebAuthn deny, downloads, and managed status.
  assert.equal(f.host.place('main', 'v-lazy', { x: 0, y: 0, width: 600, height: 400 }), true);
  assert.equal(f.host.isManagedSession(ses), true);
  assert.ok(ses.permReqHandler);
  assert.ok(ses.permCheckHandler);
  assert.ok(ses.headersReceived);
  assert.ok(ses.willDownloadHandler);
  assert.equal(ses.getUserAgent(), STANDARD_UA);
});

test('syncing ProfileWhitelist before WebAppIcons exists resolves custom profiles early while keeping persist:browser lazy', async () => {
  const f = await createFixture(['work'], { blockWebAuthn: true });
  f.setApps([{ id: 'app-work', name: 'Work Mail', url: 'https://work.example/', profile: 'work' }]);
  // Simulates lifecycle.ts calling profiles.sync() right after webApps.load() (before webAppIcons exists / post-ready sync).
  const synced = f.profiles.sync();
  assert.equal(synced.ok, true);
  assert.deepEqual(f.profiles.resolve('work'), { ok: true, partition: 'persist:profile-work', profile: 'work' });
  assert.equal(f.sessions.size, 0, 'profiles.sync() before post-ready icon sync never touches persist:browser or profile sessions');

  // An early restored Browser/Web App pane creating a custom-profile view succeeds immediately instead of returning unknown_profile.
  assert.deepEqual(f.host.create('main', { viewId: 'v-work', url: 'https://work.example/', profile: 'work' }), { ok: true });
  assert.equal(f.sessions.size, 0);
});
