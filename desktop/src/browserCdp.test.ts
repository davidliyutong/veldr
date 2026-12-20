// Desktop P8 isolated `read_browser` extractor & P9 CDP automation tests
// (PLAN.md §9.3, §10):
//   - Isolated world execution (`executeJavaScriptInIsolatedWorld`, non-zero worldId)
//     running the real `READ_BROWSER_EXTRACTOR_SCRIPT` against a DOM with form
//     values, passwords, hidden inputs, hidden DOM, cookies, storage, and tokens.
//   - Bounded output size, execution timeout, refusal of untracked & Hub-origin views.
//   - On-demand `webContents.debugger.attach('1.3')` for all 8 CDP actions
//     (navigate, snapshot, click, type, press_key, scroll, wait_for_selector, screenshot),
//     `safeWebUrl` enforcement, and guaranteed detach on completion/error/close.
//   - Immediate user takeover via real pointer/keyboard input or explicit `takeOver(viewId)`
//     aborting in-flight CDP ops (`user_takeover`), detaching debugger, locking out
//     subsequent agent ops until `reauthorize(viewId)`, and emitting takeover events.
//   - `DesktopBrowserBridge` wiring over both local stdio and hublink RPC peers.
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import type { WindowOpenHandlerResponse } from 'electron';
import {
  desktopControlOverChannel,
  type DesktopControlChannel,
  type DesktopRpcEvent,
  type DesktopRpcRequest,
  type DesktopRpcResponse,
} from '../../backend/hosts/desktop/control';
import { serveHublinkChannel as serveChannel, type ChannelHead } from '../../backend/shared/proto/hublink/bridge';
import { NAME, SLUG } from '../../backend/shared/lib/brand';
import type { ViewRect } from '@workspace/desktop-contract';
import {
  BrowserCdpController,
  CDP_PROTOCOL_VERSION,
  MAX_SCREENSHOT_BYTES,
  type BrowserCdpHostLike,
  type CdpTakeoverEvent,
} from './browserCdp';
import { BrowserExtractor, EXTRACTOR_ISOLATED_WORLD_ID, MAX_EXTRACTED_TEXT_BYTES, READ_BROWSER_EXTRACTOR_SCRIPT } from './browserExtractor';
import {
  BrowserHost,
  type BrowserHostAutomationEvent,
  type BrowserHostWindowLike,
  type BrowserScriptSource,
  type BrowserSessionLike,
  type BrowserWebContentsLike,
  type BrowserWebContentsViewLike,
  type CreateBrowserViewOptions,
  type TrackedBrowserViewHandle,
} from './browserHost';
import {
  acceptServerSession,
  createMemoryTransportPair,
  generateX25519KeyPair,
  openClientSession,
  HUBLINK_API_VERSION,
  HUBLINK_PROTO_VERSION,
  type Hello,
  type HublinkSession,
} from '../../backend/shared/proto/hublink/index';
import { BROWSER_RPC_METHODS, BROWSER_TAKEOVER_EVENT, DesktopBrowserBridge } from './hubBridge';
import { APP_ORIGIN } from './origin';
import { FREEZE_AFTER_MS } from './viewLifecycle';
import { BROWSER_CONTROL_CAPABILITY, BROWSER_CONTROL_PATH, RemoteBrowserLinks } from './remoteBrowser';
import { HublinkStreamPort } from '../../backend/shared/proto/hublink/streamport';
import { openHublinkChannel as openHublinkChannelAt } from './remoteRouter';
import { FaviconCache, ProfileWhitelist } from './webApps';

// --- Lightweight DOM simulator to execute the real READ_BROWSER_EXTRACTOR_SCRIPT in node:vm ---

interface SimNode {
  nodeType: 1 | 3;
  nodeValue?: string;
  tagName?: string;
  parentElement: SimElement | null;
  childNodes: SimNode[];
}

interface SimElement extends SimNode {
  nodeType: 1;
  tagName: string;
  attributes: Record<string, string>;
  style: Record<string, string>;
  computedStyle?: Record<string, string>;
  disabled?: boolean;
  open?: boolean;
  href?: string;
  children: SimElement[];
  hasAttribute(name: string): boolean;
  getAttribute(name: string): string | null;
}

function makeText(text: string): SimNode {
  return { nodeType: 3, nodeValue: text, parentElement: null, childNodes: [] };
}

function makeEl(
  tag: string,
  opts: {
    attrs?: Record<string, string>;
    style?: Record<string, string>;
    computedStyle?: Record<string, string>;
    disabled?: boolean;
    open?: boolean;
    href?: string;
    trapProperties?: Record<string, () => never>;
    children?: Array<SimNode | string>;
  } = {},
): SimElement {
  const attrs: Record<string, string> = { ...(opts.attrs ?? {}) };
  const el: SimElement = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attributes: attrs,
    style: { ...(opts.style ?? {}) },
    computedStyle: opts.computedStyle,
    disabled: opts.disabled,
    open: opts.open,
    href: opts.href ?? attrs.href,
    parentElement: null,
    childNodes: [],
    children: [],
    hasAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(attrs, name.toLowerCase());
    },
    getAttribute(name: string) {
      const k = name.toLowerCase();
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k]! : null;
    },
  };
  for (const ch of opts.children ?? []) {
    const node = typeof ch === 'string' ? makeText(ch) : ch;
    node.parentElement = el;
    el.childNodes.push(node);
    if (node.nodeType === 1) el.children.push(node as SimElement);
  }
  if (opts.trapProperties) {
    for (const [prop, getter] of Object.entries(opts.trapProperties)) {
      Object.defineProperty(el, prop, { get: getter, enumerable: false, configurable: true });
    }
  }
  return el;
}

function runScriptInSimulatedDom(
  code: string,
  dom: { title: string; url: string; body: SimElement },
  traps: { accessed: string[] },
): unknown {
  const allElements: SimElement[] = [];
  const collect = (el: SimElement) => {
    allElements.push(el);
    for (const ch of el.children) collect(ch);
  };
  collect(dom.body);

  const documentObj = {
    title: dom.title,
    body: dom.body,
    documentElement: dom.body,
    querySelectorAll(sel: string) {
      const tag = sel.toUpperCase();
      return allElements.filter((e) => e.tagName === tag);
    },
    querySelector(sel: string) {
      const tag = sel.toUpperCase();
      return allElements.find((e) => e.tagName === tag) ?? null;
    },
  };
  Object.defineProperty(documentObj, 'cookie', {
    get() {
      traps.accessed.push('document.cookie');
      throw new Error('FORBIDDEN: document.cookie accessed');
    },
  });

  const makeStorageTrap = (name: string) =>
    new Proxy(
      {},
      {
        get(_t, prop) {
          traps.accessed.push(`${name}.${String(prop)}`);
          throw new Error(`FORBIDDEN: ${name} accessed`);
        },
      },
    );

  const sandbox: Record<string, unknown> = {
    document: documentObj,
    location: { href: dom.url },
    localStorage: makeStorageTrap('localStorage'),
    sessionStorage: makeStorageTrap('sessionStorage'),
    getComputedStyle: (el: SimElement) => el.computedStyle ?? el.style ?? {},
  };
  sandbox.window = sandbox;
  return vm.runInNewContext(code, sandbox, { timeout: 1000 });
}

// --- Fake Electron primitives wired into a real BrowserHost ---

class FakeCdpDebugger {
  attached = false;
  attachVersions: string[] = [];
  detachCount = 0;
  readonly commands: Array<{ method: string; params?: Record<string, unknown> }> = [];
  private readonly detachListeners = new Set<(event: unknown, reason: string) => void>();
  handler?: (method: string, params?: Record<string, unknown>) => Promise<unknown> | unknown;

  isAttached() {
    return this.attached;
  }
  attach(version = '1.3') {
    if (this.attached) throw new Error('already attached');
    this.attached = true;
    this.attachVersions.push(version);
  }
  detach() {
    if (!this.attached) return;
    this.attached = false;
    this.detachCount++;
  }
  on(event: 'detach', listener: (event: unknown, reason: string) => void) {
    if (event === 'detach') this.detachListeners.add(listener);
  }
  off(event: 'detach', listener: (event: unknown, reason: string) => void) {
    if (event === 'detach') this.detachListeners.delete(listener);
  }
  emitDetach(reason: string) {
    this.attached = false;
    for (const fn of [...this.detachListeners]) fn({}, reason);
  }
  async sendCommand(method: string, params?: Record<string, unknown>) {
    this.commands.push({ method, params });
    if (this.handler) return this.handler(method, params);
    return {};
  }
}

class FakeWebContents implements BrowserWebContentsLike {
  readonly debugger = new FakeCdpDebugger();
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  destroyed = false;
  audible = false;
  devtoolsOpen = false;
  url = '';
  title = '';
  isolatedWorldCalls: Array<{ worldId: number; scripts: ReadonlyArray<BrowserScriptSource>; userGesture?: boolean }> = [];
  isolatedWorldHandler?: (
    worldId: number,
    scripts: ReadonlyArray<BrowserScriptSource>,
    userGesture?: boolean,
  ) => Promise<unknown> | unknown;
  executeJavaScriptInIsolatedWorld?: BrowserWebContentsLike['executeJavaScriptInIsolatedWorld'];

  constructor(withIsolatedWorld = true) {
    if (withIsolatedWorld) {
      this.executeJavaScriptInIsolatedWorld = async (worldId, scripts, userGesture) => {
        this.isolatedWorldCalls.push({ worldId, scripts, userGesture });
        if (this.isolatedWorldHandler) return this.isolatedWorldHandler(worldId, scripts, userGesture);
        return {};
      };
    }
  }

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
  }
  getURL() {
    return this.url;
  }
  getTitle() {
    return this.title;
  }
  canGoBack() {
    return false;
  }
  canGoForward() {
    return false;
  }
  goBack() {}
  goForward() {}
  reload() {}
  stop() {}
  focus() {}
  close() {
    if (!this.destroyed) {
      this.destroyed = true;
      this.emit('destroyed');
    }
  }
  setUserAgent() {}
  openDevTools() {
    this.devtoolsOpen = true;
    this.emit('devtools-opened');
  }
  setWindowOpenHandler(_h: (details: { url: string; frameName: string; disposition: string }) => WindowOpenHandlerResponse) {}
  on = ((event: string, listener: (...args: unknown[]) => void) => {
    if (!this.listeners.has(event)) this.listeners.set(event, []);
    this.listeners.get(event)!.push(listener);
  }) as BrowserWebContentsLike['on'];
  off(event: string, listener: (...args: unknown[]) => void) {
    const arr = this.listeners.get(event);
    if (!arr) return;
    const idx = arr.indexOf(listener);
    if (idx >= 0) arr.splice(idx, 1);
  }
  emit(event: string, ...args: unknown[]) {
    for (const fn of [...(this.listeners.get(event) ?? [])]) fn(...args);
  }
}

class FakeSession implements BrowserSessionLike {
  ua = `Mozilla/5.0 Chrome/136.0.0.0 ${NAME}/0.7.0 Electron/45.4.1 Safari/537.36`;
  getUserAgent() {
    return this.ua;
  }
  setUserAgent(ua: string) {
    this.ua = ua;
  }
  setPermissionRequestHandler() {}
  setPermissionCheckHandler() {}
  onBeforeSendHeaders() {}
  onWillDownload() {}
  async fetch() {
    return new Response(null, { status: 404 });
  }
  async clearStorageData() {}
  async clearCache() {}
}

class FakeHostWindow implements BrowserHostWindowLike {
  constructor(readonly id = 'main') {}
  readonly sent: Array<{ channel: string; payload: unknown }> = [];
  isDestroyed() {
    return false;
  }
  getScaleFactor() {
    return 1;
  }
  addChildView() {}
  removeChildView() {}
  focusContents() {}
  send(channel: string, payload: unknown) {
    this.sent.push({ channel, payload });
  }
}

function makeHarness(
  opts: {
    withIsolatedWorld?: boolean;
    now?: () => number;
    waitPollIntervalMs?: number;
    /** The hub each window shows (its views are that hub's); default: one main window of the local hub. */
    windowHubs?: Record<string, string>;
  } = {},
) {
  const windowHubs = new Map(Object.entries(opts.windowHubs ?? { main: 'local' }));
  const windows = new Map([...windowHubs.keys()].map((id) => [id, new FakeHostWindow(id)]));
  const ses = new FakeSession();
  const views = new Map<string, FakeWebContents>();
  const createdList: FakeWebContents[] = [];
  const profiles = new ProfileWhitelist({
    hub: { fetch: async () => new Response(JSON.stringify({ apps: [], profiles: [] }), { status: 200 }) },
    userDataDir: '/tmp/nonexistent-p9-test',
    platform: 'darwin',
  });
  const favicons = new FaviconCache({ dir: '/tmp/nonexistent-p9-favicons' });
  const host = new BrowserHost({
    origin: APP_ORIGIN,
    appName: NAME,
    appSlug: SLUG,
    profiles,
    favicons,
    getWindow: (id) => windows.get(id),
    getSession: () => ses,
    createView: (_o: CreateBrowserViewOptions): BrowserWebContentsViewLike => {
      const wc = new FakeWebContents(opts.withIsolatedWorld ?? true);
      createdList.push(wc);
      return {
        webContents: wc,
        setBounds(_r: ViewRect) {},
        setVisible() {},
      };
    },
    now: opts.now,
  });

  const openView = (viewId: string, url: string, title = 'Example Page', windowId = 'main') => {
    const res = host.create(windowId, { viewId, url });
    assert.equal(res.ok, true);
    assert.equal(host.place(windowId, viewId, { x: 0, y: 0, width: 800, height: 600 }), true);
    const wc = createdList[createdList.length - 1]!;
    wc.url = url;
    wc.title = title;
    views.set(viewId, wc);
    return wc;
  };

  const extractor = new BrowserExtractor({ host, origin: APP_ORIGIN, timeoutMs: 500 });
  const cdp = new BrowserCdpController({
    host,
    origin: APP_ORIGIN,
    now: opts.now,
    actionTimeoutMs: 2000,
    waitPollIntervalMs: opts.waitPollIntervalMs ?? 10,
  });
  const hubOf = (viewId: string) => {
    const view = host.getTrackedView(viewId);
    return view ? windowHubs.get(view.windowId) : undefined;
  };
  const bridge = new DesktopBrowserBridge({ extractor, cdp, hubOf });

  return { host, extractor, cdp, bridge, openView, views, windowHubs };
}

// ============================================================================
// 1. Desktop Isolated `read_browser` Document Extractor
// ============================================================================

test('read_browser isolated extractor extracts clean content while strictly excluding form values, hidden DOM, cookies/storage & tokens', async () => {
  const { extractor, openView, bridge, cdp, host } = makeHarness();
  try {
    const wc = openView('bv_docs', 'https://docs.example.com/guide?token=secret_q_token&api_key=leak123&page=2', 'API Reference');
    const traps = { accessed: [] as string[] };
    const valueTrap = () => {
      traps.accessed.push('form.value');
      throw new Error('FORBIDDEN: form value accessed');
    };
    const checkedTrap = () => {
      traps.accessed.push('form.checked');
      throw new Error('FORBIDDEN: form checked accessed');
    };

    const body = makeEl('body', {
      children: [
        makeEl('h1', { children: ['Public Documentation'] }),
        makeEl('p', { children: ['Welcome to the API guide.'] }),
        makeEl('p', { children: ['Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdef123456'] }),
        makeEl('p', { children: ['Cookie: session_id=supersecretcookie'] }),
        // Form fields whose values MUST be excluded and NEVER read
        makeEl('label', { attrs: { for: 'email-field' }, children: ['Email Address'] }),
        makeEl('input', {
          attrs: { id: 'email-field', type: 'email', value: 'user@private.example' },
          trapProperties: { value: valueTrap, defaultValue: valueTrap },
        }),
        makeEl('input', {
          attrs: { type: 'password', name: 'pwd', value: 'hunter2-secret-password' },
          trapProperties: { value: valueTrap },
        }),
        makeEl('input', {
          attrs: { type: 'hidden', name: 'csrf_token', value: 'hidden-csrf-value' },
          trapProperties: { value: valueTrap },
        }),
        makeEl('input', {
          attrs: { type: 'checkbox', 'aria-label': 'Remember me' },
          trapProperties: { checked: checkedTrap, value: valueTrap },
        }),
        makeEl('textarea', {
          attrs: { 'aria-label': 'Notes' },
          trapProperties: { value: valueTrap },
          children: ['SECRET_TEXTAREA_DRAFT_CONTENT'],
        }),
        makeEl('select', {
          attrs: { 'aria-label': 'Plan' },
          trapProperties: { value: valueTrap },
          children: [makeEl('option', { children: ['SECRET_SELECTED_OPTION'] })],
        }),
        // Hidden DOM content that MUST be strictly excluded
        makeEl('div', { style: { display: 'none' }, children: ['HIDDEN_DISPLAY_NONE_SECRET'] }),
        makeEl('span', { computedStyle: { visibility: 'hidden' }, children: ['HIDDEN_VISIBILITY_SECRET'] }),
        makeEl('p', { attrs: { 'aria-hidden': 'true' }, children: ['HIDDEN_ARIA_SECRET'] }),
        makeEl('section', { attrs: { hidden: '' }, children: ['HIDDEN_ATTR_SECRET'] }),
        makeEl('script', { children: ['const SECRET_INLINE_SCRIPT = "nope";'] }),
        makeEl('template', { children: ['HIDDEN_TEMPLATE_SECRET'] }),
        // Safe visible interactive elements & links
        makeEl('a', {
          attrs: { href: 'https://docs.example.com/next?access_token=stripme&tab=overview' },
          children: ['Next Page'],
        }),
        makeEl('button', { attrs: { type: 'button' }, children: ['Copy Snippet'] }),
      ],
    });

    wc.isolatedWorldHandler = (_worldId, scripts) =>
      runScriptInSimulatedDom(scripts[0]!.code, { title: wc.title, url: wc.url, body }, traps);

    const res = await extractor.readView('bv_docs');
    assert.equal(res.status, 'ok');
    assert.equal(res.viewId, 'bv_docs');

    // Verified isolated world execution (non-zero world ID, userGesture === false, fixed script)
    assert.equal(wc.isolatedWorldCalls.length, 1);
    assert.equal(wc.isolatedWorldCalls[0]!.worldId, EXTRACTOR_ISOLATED_WORLD_ID);
    assert.notEqual(wc.isolatedWorldCalls[0]!.worldId, 0);
    assert.equal(wc.isolatedWorldCalls[0]!.userGesture, false);
    assert.equal(wc.isolatedWorldCalls[0]!.scripts[0]!.code, READ_BROWSER_EXTRACTOR_SCRIPT);

    // Zero forbidden property accesses (cookie, localStorage, sessionStorage, .value, .checked)
    assert.deepEqual(traps.accessed, []);

    // Clean visible document extracted
    assert.equal(res.title, 'API Reference');
    assert.equal(res.url, 'https://docs.example.com/guide?page=2');
    assert.deepEqual(res.headings, ['Public Documentation']);
    assert.ok(res.text!.includes('Public Documentation'));
    assert.ok(res.text!.includes('Welcome to the API guide.'));

    // Strictly excluded form values, hidden DOM, cookies, tokens, and sensitive query params
    for (const forbidden of [
      'secret_q_token',
      'leak123',
      'user@private.example',
      'hunter2-secret-password',
      'hidden-csrf-value',
      'SECRET_TEXTAREA_DRAFT_CONTENT',
      'SECRET_SELECTED_OPTION',
      'HIDDEN_DISPLAY_NONE_SECRET',
      'HIDDEN_VISIBILITY_SECRET',
      'HIDDEN_ARIA_SECRET',
      'HIDDEN_ATTR_SECRET',
      'SECRET_INLINE_SCRIPT',
      'HIDDEN_TEMPLATE_SECRET',
      'supersecretcookie',
      'eyJhbGci',
      'stripme',
    ]) {
      assert.equal(res.text!.includes(forbidden), false, `leaked in text: ${forbidden}`);
      assert.equal(JSON.stringify(res).includes(forbidden), false, `leaked in payload: ${forbidden}`);
    }

    // Sanitized link & interactive element descriptors (no password/hidden inputs, no values!)
    assert.deepEqual(res.links, [{ text: 'Next Page', href: 'https://docs.example.com/next?tab=overview' }]);
    const elTags = res.elements!.map((e) => `${e.tag}:${e.type ?? ''}:${e.name ?? ''}`);
    assert.ok(elTags.includes('input:email:Email Address'));
    assert.ok(elTags.includes('input:checkbox:Remember me'));
    assert.ok(elTags.includes('textarea::Notes'));
    assert.ok(elTags.includes('select::Plan'));
    assert.ok(elTags.includes('a::Next Page'));
    assert.ok(elTags.includes('button:button:Copy Snippet'));
    assert.equal(
      res.elements!.some((e) => e.type === 'password' || e.type === 'hidden'),
      false,
    );
  } finally {
    bridge.dispose();
    cdp.dispose();
    host.dispose();
  }
});

test('read_browser enforces output byte bounds, timeout, untracked view refusal, Hub-origin refusal, and isolated CDP fallback', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { extractor, openView, bridge, cdp, host } = makeHarness();
  try {
    // 1. Refuses untracked view
    const missing = await extractor.readView('untracked-view');
    assert.equal(missing.status, 'unavailable');
    assert.equal(missing.code, 'not_found');

    // 2. Bounded output truncation
    const wcBig = openView('bv_big', 'https://example.com/big', 'Big Doc');
    wcBig.isolatedWorldHandler = () => ({
      title: 'Big Doc',
      url: 'https://example.com/big',
      text: 'A'.repeat(MAX_EXTRACTED_TEXT_BYTES + 10_000),
      headings: [],
      links: [],
      elements: [],
    });
    const bigRes = await extractor.readView('bv_big');
    assert.equal(bigRes.status, 'ok');
    assert.equal(bigRes.truncated, true);
    assert.ok(Buffer.byteLength(bigRes.text!, 'utf8') <= MAX_EXTRACTED_TEXT_BYTES);

    // 3. Execution timeout
    const wcSlow = openView('bv_slow', 'https://example.com/slow', 'Slow');
    wcSlow.isolatedWorldHandler = () => new Promise(() => {});
    const slowResP = extractor.readView('bv_slow', { timeoutMs: 60 });
    t.mock.timers.tick(60);
    const slowRes = await slowResP;
    assert.equal(slowRes.status, 'unavailable');
    assert.equal(slowRes.code, 'timeout');

    // 4. Refuses view navigated to Hub origin
    const wcHub = openView('bv_hub', 'https://example.com/ok', 'Ok');
    wcHub.url = `${APP_ORIGIN}/settings`;
    const hubRes = await extractor.readView('bv_hub');
    assert.equal(hubRes.status, 'unavailable');
    assert.equal(hubRes.code, 'invalid_url');
  } finally {
    bridge.dispose();
    cdp.dispose();
    host.dispose();
  }

  // 5. Isolated CDP world fallback when executeJavaScriptInIsolatedWorld is absent (detaches cleanly!)
  const fallbackHarness = makeHarness({ withIsolatedWorld: false });
  try {
    const wc = fallbackHarness.openView('bv_cdp_fb', 'https://example.com/fb', 'Fallback');
    wc.debugger.handler = (method, params) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F1' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 77 };
      if (method === 'Runtime.evaluate') {
        assert.equal(params?.contextId, 77);
        return { result: { value: { title: 'Fallback', url: wc.url, text: 'Isolated CDP text', headings: [], links: [], elements: [] } } };
      }
      return {};
    };
    const res = await fallbackHarness.extractor.readView('bv_cdp_fb');
    assert.equal(res.status, 'ok');
    assert.equal(res.text, 'Isolated CDP text');
    assert.deepEqual(wc.debugger.attachVersions, ['1.3']);
    assert.equal(wc.debugger.isAttached(), false);

    // A hung fallback command must release the debugger at the deadline.
    const count = wc.debugger.commands.length;
    let finish!: () => void;
    wc.debugger.handler = () =>
      new Promise((resolve) => {
        finish = () => resolve({ frameTree: { frame: { id: 'late' } } });
      });
    const slow = fallbackHarness.extractor.readView('bv_cdp_fb', { timeoutMs: 60 });
    t.mock.timers.tick(60);
    assert.equal((await slow).code, 'timeout');
    assert.equal(wc.debugger.isAttached(), false);
    finish();
    await new Promise((r) => setImmediate(r));
    assert.equal(wc.debugger.commands.length, count + 1);
  } finally {
    fallbackHarness.bridge.dispose();
    fallbackHarness.cdp.dispose();
    fallbackHarness.host.dispose();
  }
});

// ============================================================================
// 2. Desktop CDP Automation Controller (`debugger.attach('1.3')`, 8 actions, safeWebUrl, detach)
// ============================================================================

test('CDP controller attaches 1.3 on demand, runs all 8 structured actions, enforces safeWebUrl, and always detaches on completion/error', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { cdp, openView, bridge, host } = makeHarness();
  try {
    const wc = openView('bv_auto', 'https://app.example.com/start', 'Start');
    let selectorPollCount = 0;
    const { promise: firstPollDone, resolve: resolveFirstPoll } = Promise.withResolvers<void>();

    wc.debugger.handler = (method, params) => {
      if (method === 'Page.enable') return {};
      if (method === 'Page.navigate') {
        wc.url = String(params?.url ?? '');
        wc.title = 'Navigated Page';
        return { frameId: 'frame-main' };
      }
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-main' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 };
      if (method === 'Accessibility.getFullAXTree') {
        return { nodes: [{ nodeId: '1', role: { value: 'button' }, value: { value: 'MUST_NEVER_LEAK' } }] };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('INTERACTIVE_ROLES')) {
          return {
            result: {
              value: {
                url: wc.url,
                title: wc.title,
                text: 'Click Go',
                elements: [
                  { ref: 'e1', tag: 'button', name: 'Go', selector: '#go-btn', x: 120, y: 240 },
                  { ref: 'e2', tag: 'input', type: 'password', name: 'Secret', selector: '#pw' },
                  { ref: 'e3', tag: 'input', type: 'text', name: 'Query', selector: '#q', x: 100, y: 80 },
                ],
              },
            },
          };
        }
        if (expr.includes('scrollIntoView')) {
          return { result: { value: { ok: true, x: 120, y: 240, width: 80, height: 32 } } };
        }
        if (expr.includes('return { found:')) {
          selectorPollCount++;
          if (selectorPollCount === 1) resolveFirstPoll();
          return { result: { value: { found: selectorPollCount >= 2 } } };
        }
      }
      if (method === 'Input.dispatchMouseEvent') {
        // Simulate Chromium echoing synthetic input back to WebContents during our own CDP dispatch!
        if (params?.type === 'mousePressed') wc.emit('input-event', {}, { type: 'mouseDown' });
        if (params?.type === 'mouseReleased') wc.emit('input-event', {}, { type: 'mouseUp' });
        if (params?.type === 'mouseWheel') wc.emit('input-event', {}, { type: 'mouseWheel' });
        return {};
      }
      if (method === 'Input.insertText') {
        wc.emit(
          'before-input-event',
          { preventDefault() {} },
          { type: 'char', key: 'a', code: 'KeyA', meta: false, control: false, alt: false, shift: false },
        );
        return {};
      }
      if (method === 'Input.dispatchKeyEvent') {
        if (params?.type === 'keyDown') {
          wc.emit(
            'before-input-event',
            { preventDefault() {} },
            { type: 'keyDown', key: String(params.key), code: String(params.code), meta: false, control: false, alt: false, shift: false },
          );
        }
        return {};
      }
      if (method === 'Page.captureScreenshot') {
        if (params?.fullPage || params?.captureBeyondViewport) {
          return { data: Buffer.alloc(MAX_SCREENSHOT_BYTES + 128).toString('base64') };
        }
        return { data: Buffer.from('fake-png-bytes').toString('base64') };
      }
      return {};
    };

    // Never attached while idle!
    assert.equal(wc.debugger.isAttached(), false);

    // 1. safeWebUrl enforcement on navigate (refuses Hub origins, javascript:, file:, credentials WITHOUT attaching!)
    for (const badUrl of [
      `${APP_ORIGIN}/api/backend/settings`,
      `https://local.code.local.${SLUG}.localhost/`,
      'javascript:alert(1)',
      'file:///etc/passwd',
      'https://user:pass@example.com/',
    ]) {
      const bad = await cdp.act('bv_auto', 'navigate', { url: badUrl });
      assert.equal(bad.status, 'error');
      assert.equal(bad.code, 'invalid_url');
      assert.equal(wc.debugger.attachVersions.length, 0);
      assert.equal(wc.debugger.isAttached(), false);
    }

    // 2. navigate (valid http(s))
    const nav = await cdp.act('bv_auto', 'navigate', { url: 'https://app.example.com/dashboard?token=hide&tab=1' });
    assert.equal(nav.status, 'ok');
    assert.equal(nav.data?.url, 'https://app.example.com/dashboard?tab=1');
    assert.equal(wc.debugger.isAttached(), false);

    // 3. snapshot (filters out password input, caches e1 -> #go-btn, never leaks AX value)
    const snap = await cdp.act('bv_auto', 'snapshot', {});
    assert.equal(snap.status, 'ok');
    assert.equal(JSON.stringify(snap).includes('MUST_NEVER_LEAK'), false);
    const snapEls = snap.data?.elements as Array<{ ref: string; tag: string; type?: string }>;
    assert.equal(snapEls.length, 2);
    assert.equal(
      snapEls.some((e) => e.type === 'password'),
      false,
    );
    assert.equal(wc.debugger.isAttached(), false);

    // 4. click (by snapshot ref `e1`, does NOT self-trigger takeover from synthetic mouse echo!)
    const click = await cdp.act('bv_auto', 'click', { ref: 'e1' });
    assert.equal(click.status, 'ok');
    assert.equal(click.data?.clicked, true);
    assert.equal(click.data?.selector, '#go-btn');
    assert.equal(wc.debugger.isAttached(), false);

    // 5. type (by ref `e3`)
    const typed = await cdp.act('bv_auto', 'type', { ref: 'e3', text: 'hello' });
    assert.equal(typed.status, 'ok');
    assert.equal(typed.data?.typed, true);
    assert.equal(wc.debugger.isAttached(), false);

    // 6. pressKey / press_key
    const keyRes = await cdp.act('bv_auto', 'pressKey', { key: 'Enter', modifiers: ['Shift'] });
    assert.equal(keyRes.status, 'ok');
    assert.equal(keyRes.action, 'press_key');
    assert.equal(wc.debugger.isAttached(), false);

    // 7. scroll
    const scrollRes = await cdp.act('bv_auto', 'scroll', { deltaY: 250 });
    assert.equal(scrollRes.status, 'ok');
    assert.equal(scrollRes.data?.deltaY, 250);
    assert.equal(wc.debugger.isAttached(), false);

    // 8. waitForSelector / wait_for_selector
    const waitResP = cdp.act('bv_auto', 'waitForSelector', { selector: '#ready', timeoutMs: 500 });
    await firstPollDone;
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(10);
    const waitRes = await waitResP;
    assert.equal(waitRes.status, 'ok');
    assert.equal(waitRes.data?.found, true);
    assert.equal(selectorPollCount, 2);
    assert.equal(wc.debugger.isAttached(), false);

    // 9. screenshot (bounded PNG/JPEG; oversized fails cleanly and still detaches!)
    const shot = await cdp.act('bv_auto', 'screenshot', { format: 'png' });
    assert.equal(shot.status, 'ok');
    assert.equal(shot.data?.format, 'png');
    assert.equal(shot.data?.byteLength, 'fake-png-bytes'.length);
    assert.equal(wc.debugger.isAttached(), false);

    const tooBig = await cdp.act('bv_auto', 'screenshot', { format: 'png', fullPage: true });
    assert.equal(tooBig.status, 'error');
    assert.equal(tooBig.code, 'screenshot_too_large');
    assert.equal(wc.debugger.isAttached(), false);

    // Every single attach used protocol version '1.3' and was detached after use.
    assert.ok(wc.debugger.attachVersions.every((v) => v === CDP_PROTOCOL_VERSION));
    assert.equal(wc.debugger.detachCount, wc.debugger.attachVersions.length);

    // Untracked view refused without crashing
    const untracked = await cdp.act('does-not-exist', 'snapshot', {});
    assert.equal(untracked.status, 'error');
    assert.equal(untracked.code, 'not_found');
  } finally {
    bridge.dispose();
    cdp.dispose();
    host.dispose();
  }
});

// ============================================================================
// 3. Immediate User Takeover (keyboard, pointer, explicit) & View Teardown
// ============================================================================

test('real user keyboard/pointer input or explicit takeOver immediately aborts in-flight CDP op, detaches debugger, locks view until reauthorize, and emits event', async () => {
  const { cdp, openView, bridge, host } = makeHarness();
  const events: CdpTakeoverEvent[] = [];
  cdp.onEvent((ev) => events.push(ev));

  try {
    const wc = openView('bv_take', 'https://example.com/form', 'Form');
    let onEvalStarted: (() => void) | undefined;
    const waitEvalStarted = () => new Promise<void>((r) => (onEvalStarted = r));
    wc.debugger.handler = (method) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 11 };
      if (method === 'Runtime.evaluate') {
        onEvalStarted?.();
        onEvalStarted = undefined;
        // Never resolves on its own — simulates a long in-flight CDP command.
        return new Promise(() => {});
      }
      return {};
    };

    // Start an in-flight CDP op; debugger attaches immediately.
    const started1 = waitEvalStarted();
    const inFlight = cdp.act('bv_take', 'wait_for_selector', { selector: '#slow', timeoutMs: 10_000 });
    await started1;
    assert.equal(wc.debugger.isAttached(), true);

    // Real user presses a key inside the WebContentsView -> IMMEDIATE takeover!
    wc.emit(
      'before-input-event',
      { preventDefault() {} },
      { type: 'keyDown', key: 'Escape', code: 'Escape', meta: false, control: false, alt: false, shift: false },
    );

    const aborted = await inFlight;
    assert.equal(aborted.status, 'user_takeover');
    assert.equal(aborted.code, 'user_takeover');
    // Debugger detached IMMEDIATELY
    assert.equal(wc.debugger.isAttached(), false);
    // Takeover event emitted
    assert.equal(events.length, 1);
    assert.equal(events[0]!.kind, 'user_takeover');
    assert.equal(events[0]!.viewId, 'bv_take');
    assert.equal(events[0]!.reason, 'user_input');

    // View is now LOCKED OUT: subsequent agent op is immediately rejected WITHOUT attaching debugger!
    const attachBefore = wc.debugger.attachVersions.length;
    const lockedOut = await cdp.act('bv_take', 'snapshot', {});
    assert.equal(lockedOut.status, 'user_takeover');
    assert.equal(lockedOut.code, 'user_takeover');
    assert.equal(wc.debugger.attachVersions.length, attachBefore);
    assert.equal(cdp.takeoverStatus('bv_take').takenOver, true);

    // Explicit reauthorize clears lock and emits takeover_cleared!
    const reauth = cdp.reauthorize('bv_take');
    assert.equal(reauth.status, 'ok');
    assert.equal(reauth.takenOver, false);
    assert.equal(events[events.length - 1]!.kind, 'takeover_cleared');

    // Real user mouseDown after re-authorization (while idle on agent-controlled view) locks out again!
    wc.emit('input-event', {}, { type: 'mouseDown' });
    assert.equal(cdp.takeoverStatus('bv_take').takenOver, true);
    const lockedAgain = await cdp.act('bv_take', 'scroll', { deltaY: 100 });
    assert.equal(lockedAgain.status, 'user_takeover');

    // Reauthorize again, start another in-flight op, and test explicit `takeOver(viewId)`
    cdp.reauthorize('bv_take');
    const started2 = waitEvalStarted();
    const inFlight2 = cdp.act('bv_take', 'snapshot', {});
    await started2;
    assert.equal(wc.debugger.isAttached(), true);
    cdp.takeOver('bv_take', 'explicit');
    assert.equal(wc.debugger.isAttached(), false);

    // Immediately reauthorize. The previous operation's finally must
    // not detach the replacement or clear its active status.
    cdp.reauthorize('bv_take');
    const started3 = waitEvalStarted();
    const inFlight3 = cdp.act('bv_take', 'snapshot', {});
    const aborted2 = await inFlight2;
    assert.equal(aborted2.status, 'user_takeover');
    assert.equal(aborted2.code, 'user_takeover');
    await started3;
    assert.equal(wc.debugger.isAttached(), true);
    assert.equal(cdp.takeoverStatus('bv_take').activeAction, 'snapshot');
    host.destroy('main', 'bv_take');
    const aborted3 = await inFlight3;
    assert.equal(aborted3.status, 'error');
    assert.equal(aborted3.code, 'not_found');
    assert.equal(wc.debugger.isAttached(), false);
    assert.equal(events[events.length - 1]!.kind, 'view_closed');

    openView('bv_take', 'https://example.com/new');
    assert.equal((await cdp.act('bv_take', 'scroll', { deltaY: 5 })).status, 'ok');
    cdp.takeOver('bv_take');
    host.destroy('main', 'bv_take');
    const replacement = openView('bv_take', 'https://example.com/replaced');
    replacement.emit('input-event', {}, { type: 'mouseDown' });
    assert.equal(cdp.takeoverStatus('bv_take').takenOver, false);
  } finally {
    bridge.dispose();
    cdp.dispose();
    host.dispose();
  }
});

// ============================================================================
// 4. Desktop <-> Hub Bridge Wiring (stdio & hublink peers)
// ============================================================================

test('DesktopBrowserBridge dispatches list/read/act/takeover/reauthorize/cancel and forwards takeover events on stdio & hublink peers', async () => {
  const { bridge, cdp, openView, host } = makeHarness();
  try {
    const wc = openView('bv_rpc', 'https://example.com/rpc', 'RPC Page');
    wc.isolatedWorldHandler = () => ({
      title: 'RPC Page',
      url: 'https://example.com/rpc',
      text: 'Hello over bridge',
      headings: ['RPC Page'],
      links: [],
      elements: [],
    });
    wc.debugger.handler = (method) => {
      if (method === 'Page.captureScreenshot') return { data: Buffer.from('shot').toString('base64') };
      return {};
    };

    const responses: DesktopRpcResponse[] = [];
    const pending = new Map<string, (res: DesktopRpcResponse) => void>();
    const pushedEvents: DesktopRpcEvent[] = [];
    let rpcHandler: ((req: DesktopRpcRequest) => void) | undefined;

    const detach = bridge.attachHublinkPeer(
      {
        onRpc(fn) {
          rpcHandler = fn;
          return () => {
            rpcHandler = undefined;
          };
        },
        sendRpcResponse(res) {
          responses.push(res);
          const resolve = pending.get(res.id);
          if (resolve) {
            pending.delete(res.id);
            resolve(res);
          }
        },
        sendRpcEvent(ev) {
          pushedEvents.push(ev);
        },
      },
      'local',
    );

    const invoke = (id: string, method: string, params: Record<string, unknown> = {}) =>
      new Promise<DesktopRpcResponse>((resolve) => {
        pending.set(id, resolve);
        rpcHandler!({ id, method, params });
      });

    const listRes = await invoke('r1', BROWSER_RPC_METHODS.list);
    assert.equal(listRes.ok, true);
    assert.equal((listRes.result as { views: Array<{ viewId: string }> }).views[0]!.viewId, 'bv_rpc');

    const readRes = await invoke('r2', BROWSER_RPC_METHODS.read, { viewId: 'bv_rpc' });
    assert.equal(readRes.ok, true);
    assert.equal((readRes.result as { text: string }).text, 'Hello over bridge');

    const actRes = await invoke('r3', BROWSER_RPC_METHODS.act, { viewId: 'bv_rpc', action: 'screenshot', params: { format: 'png' } });
    assert.equal(actRes.ok, true);
    assert.equal((actRes.result as { status: string }).status, 'ok');

    // User takeover pushes unsolicited event over hublink peer
    cdp.takeOver('bv_rpc', 'explicit');
    assert.equal(pushedEvents.length, 1);
    assert.equal(pushedEvents[0]!.event, BROWSER_TAKEOVER_EVENT);
    assert.equal(pushedEvents[0]!.data.kind, 'user_takeover');
    assert.equal(pushedEvents[0]!.data.viewId, 'bv_rpc');

    const statusRes = await invoke('r4', BROWSER_RPC_METHODS.takeoverStatus, { viewId: 'bv_rpc' });
    assert.equal(statusRes.ok, true);
    assert.equal((statusRes.result as { takenOver: boolean }).takenOver, true);

    const reauthRes = await invoke('r5', BROWSER_RPC_METHODS.reauthorize, { viewId: 'bv_rpc' });
    assert.equal(reauthRes.ok, true);
    assert.equal((reauthRes.result as { takenOver: boolean }).takenOver, false);

    detach();
  } finally {
    bridge.dispose();
    cdp.dispose();
    host.dispose();
  }
});

test("DesktopBrowserBridge gives each hub the views of its own windows only: another hub's view is one it does not know", async () => {
  const { bridge, cdp, openView, host } = makeHarness({
    windowHubs: { main: 'local', 'detached:a': 'hub-a', 'detached:b': 'hub-b' },
  });
  type Peer = {
    responses: DesktopRpcResponse[];
    events: DesktopRpcEvent[];
    call(id: string, method: string, params?: Record<string, unknown>): Promise<DesktopRpcResponse>;
  };
  const peer = (hubId: string, local = false): Peer => {
    const responses: DesktopRpcResponse[] = [];
    const pending = new Map<string, (res: DesktopRpcResponse) => void>();
    const events: DesktopRpcEvent[] = [];
    let handler: ((req: DesktopRpcRequest) => void) | undefined;
    const rpcPeer = {
      onRpc(fn: (req: DesktopRpcRequest) => void) {
        handler = fn;
        return () => (handler = undefined);
      },
      sendRpcResponse: (res: DesktopRpcResponse) => {
        responses.push(res);
        const resolve = pending.get(res.id);
        if (resolve) {
          pending.delete(res.id);
          resolve(res);
        }
      },
      sendRpcEvent: (ev: DesktopRpcEvent) => void events.push(ev),
    };
    if (local) bridge.attachLocalHub(rpcPeer, hubId);
    else bridge.attachHublinkPeer(rpcPeer, hubId);
    return {
      responses,
      events,
      call(id, method, params = {}) {
        return new Promise<DesktopRpcResponse>((resolve) => {
          pending.set(id, resolve);
          handler!({ id, method, params });
        });
      },
    };
  };
  try {
    const page = (wc: ReturnType<typeof openView>, text: string) => {
      wc.isolatedWorldHandler = () => ({ title: text, url: wc.url, text, headings: [], links: [], elements: [] });
      wc.debugger.handler = (method) => (method === 'Page.captureScreenshot' ? { data: Buffer.from('shot').toString('base64') } : {});
      return wc;
    };
    const wcLocal = page(openView('bv_local', 'https://local.example.com/', 'Local', 'main'), 'local page');
    page(openView('bv_a', 'https://a.example.com/', 'A', 'detached:a'), 'hub a page');
    const wcB = page(openView('bv_b', 'https://b.example.com/', 'B', 'detached:b'), 'hub b page');
    const local = peer('local', true);
    const a = peer('hub-a');
    const b = peer('hub-b');

    // Listing: each hub its own.
    const ids = (r: DesktopRpcResponse) => (r.result as { views: Array<{ viewId: string }> }).views.map((v) => v.viewId);
    assert.deepEqual(ids(await local.call('l1', BROWSER_RPC_METHODS.list)), ['bv_local']);
    assert.deepEqual(ids(await a.call('a1', BROWSER_RPC_METHODS.list)), ['bv_a']);
    assert.deepEqual(ids(await b.call('b1', BROWSER_RPC_METHODS.list)), ['bv_b']);

    // Reading: its own view; another hub's (or the local hub's) is not found.
    assert.equal(((await a.call('a2', BROWSER_RPC_METHODS.read, { viewId: 'bv_a' })).result as { text: string }).text, 'hub a page');
    for (const viewId of ['bv_b', 'bv_local', 'bv_none']) {
      assert.deepEqual((await a.call(`a3-${viewId}`, BROWSER_RPC_METHODS.read, { viewId })).result, {
        status: 'unavailable',
        code: 'not_found',
        message: 'browser view is not tracked by BrowserHost',
      });
    }
    assert.equal(((await local.call('l2', BROWSER_RPC_METHODS.read, { viewId: 'bv_a' })).result as { code: string }).code, 'not_found');

    // Driving another hub's view: refused before the debugger attaches.
    const act = await a.call('a4', BROWSER_RPC_METHODS.act, { viewId: 'bv_local', action: 'screenshot' });
    assert.deepEqual(act.result, {
      status: 'error',
      code: 'not_found',
      message: 'browser view is not tracked by BrowserHost',
      viewId: 'bv_local',
      action: 'screenshot',
    });
    assert.deepEqual(wcLocal.debugger.attachVersions, []);
    assert.equal(
      ((await a.call('a5', BROWSER_RPC_METHODS.act, { viewId: 'bv_a', action: 'screenshot' })).result as { status: string }).status,
      'ok',
    );

    // Locking or unlocking another hub's view: nothing happens to it.
    assert.deepEqual((await a.call('a6', BROWSER_RPC_METHODS.takeover, { viewId: 'bv_b' })).result, {
      status: 'unavailable',
      code: 'not_found',
      viewId: 'bv_b',
      takenOver: false,
    });
    assert.equal(cdp.takeoverStatus('bv_b').takenOver, false);
    await b.call('b2', BROWSER_RPC_METHODS.takeover, { viewId: 'bv_b' });
    assert.equal(cdp.takeoverStatus('bv_b').takenOver, true);
    await a.call('a7', BROWSER_RPC_METHODS.reauthorize, { viewId: 'bv_b' });
    assert.equal(cdp.takeoverStatus('bv_b').takenOver, true, "another hub cannot lift the user's takeover");
    assert.equal(
      ((await a.call('a8', BROWSER_RPC_METHODS.takeoverStatus, { viewId: 'bv_b' })).result as { takenOver: boolean }).takenOver,
      false,
    );

    // Takeover events go to the view's hub only.
    for (const p of [local, a, b]) p.events.length = 0;
    await b.call('b3', BROWSER_RPC_METHODS.reauthorize, { viewId: 'bv_b' });
    cdp.takeOver('bv_b', 'user_input');
    assert.deepEqual(
      b.events.map((e) => e.data.kind),
      ['takeover_cleared', 'user_takeover'],
    );
    assert.deepEqual([...local.events, ...a.events], []);
    assert.equal(wcB.debugger.attached, false);

    // A view closing with its window: its hub hears it, no other.
    for (const p of [local, a, b]) p.events.length = 0;
    host.destroyWindow('detached:a');
    assert.deepEqual(
      a.events.map((e) => [e.data.kind, e.data.viewId]),
      [['view_closed', 'bv_a']],
    );
    assert.deepEqual([...local.events, ...b.events], []);
  } finally {
    bridge.dispose();
    cdp.dispose();
    host.dispose();
  }
});

/** A paired remote hub over a real hublink session (memory transport, Noise
 * IK, mux): it serves BROWSER_CONTROL_PATH as its `GET
 * /api/p/collab/desktop` route does, taking the channel as the hub's
 * DesktopControlChannel (desktopControlOverChannel), and refuses any other
 * channel; call() is a browser call of the hub's, events what the app pushed. */
async function remoteHub(caps: string[] = [BROWSER_CONTROL_CAPABILITY]) {
  const clientKeys = generateX25519KeyPair();
  const serverKeys = generateX25519KeyPair();
  const { client, server } = createMemoryTransportPair();
  const hello: Hello = {
    proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
    api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
    caps,
    build: 'desktop-test',
  };
  let control: DesktopControlChannel | undefined;
  const events: DesktopRpcEvent[] = [];
  const stateWaiters = new Set<() => void>();
  const notify = () => {
    for (const fn of [...stateWaiters]) fn();
  };
  const wait = (ok: () => boolean): Promise<void> => {
    if (ok()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const check = () => {
        if (!ok()) return;
        stateWaiters.delete(check);
        resolve();
      };
      stateWaiters.add(check);
    });
  };
  const [desktopSession, hubSession] = await Promise.all([
    openClientSession(client, { hello, staticKeyPair: clientKeys, serverStaticPubKey: serverKeys.publicKey }),
    acceptServerSession(server, {
      hello,
      staticKeyPair: serverKeys,
      lookupDevice: () => ({ status: 'ok', deviceId: 'dev_desktop' }),
      mux: {
        onStream(stream) {
          const envelope = JSON.parse(Buffer.from(stream.openPayload).toString('utf8')) as { t: string; head: ChannelHead };
          if (stream.kind !== 'channel' || envelope.t !== 'channel') return;
          void serveChannel(new HublinkStreamPort('server', stream), envelope.head, async (req, upgrade) => {
            if (new URL(req.url).pathname !== BROWSER_CONTROL_PATH) return new Response(null, { status: 404 });
            return upgrade((ch) => {
              const adopted = desktopControlOverChannel(ch);
              control = adopted.control;
              control.onEvent((ev) => {
                events.push(ev);
                notify();
              });
              control.onDisconnect(() => notify());
              notify();
              return adopted.handlers;
            });
          });
        },
      },
    }),
  ]);
  let seq = 0;
  const call = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<DesktopRpcResponse>((resolve, reject) => {
      if (!control?.connected) return reject(new Error('no desktop'));
      const id = `hub-${++seq}`;
      const off = control.onRpcResponse((res) => {
        if (res.id !== id) return;
        off();
        resolve(res);
      });
      control.sendRpc({ id, method, params });
    });
  return { desktopSession, hubSession, connected: () => Boolean(control?.connected), wait, call, events };
}

test("a remote hub's browser calls reach the app over a real hublink session, for the views of its own windows only", async () => {
  const { bridge, cdp, openView, host } = makeHarness({
    windowHubs: { main: 'hub-a', 'detached:local': 'local', 'detached:b': 'hub-b' },
  });
  const hub = await remoteHub();
  const { promise: linkClosed, resolve: resolveLinkClosed } = Promise.withResolvers<void>();
  const links = new RemoteBrowserLinks({
    bridge,
    open: (session, path, on) =>
      openHublinkChannelAt(session, path, {
        ...on,
        close: (code, reason) => {
          on.close?.(code, reason);
          resolveLinkClosed();
        },
      }),
  });
  const result = async (method: string, params: Record<string, unknown> = {}) => {
    const res = await hub.call(method, params);
    assert.equal(res.ok, true);
    return res.result as Record<string, unknown>;
  };
  try {
    const page = (wc: ReturnType<typeof openView>, text: string) => {
      wc.isolatedWorldHandler = () => ({ title: text, url: wc.url, text, headings: [text], links: [], elements: [] });
      wc.debugger.handler = (method) => (method === 'Page.captureScreenshot' ? { data: Buffer.from('shot').toString('base64') } : {});
      return wc;
    };
    const wcA = page(openView('bv_a', 'https://docs.example.com/a', 'Docs A', 'main'), 'hub a docs');
    const wcLocal = page(openView('bv_local', 'https://local.example.com/', 'Local', 'detached:local'), 'local page');
    page(openView('bv_b', 'https://b.example.com/', 'B', 'detached:b'), 'hub b page');

    // The session is up: the app opens hub-a's control channel on it.
    assert.equal(hub.connected(), false);
    links.connect('hub-a', hub.desktopSession);
    await hub.wait(() => hub.connected());
    assert.equal(links.has('hub-a'), true);

    // list_browser: hub-a's views only.
    const listed = await result(BROWSER_RPC_METHODS.list);
    assert.deepEqual(
      (listed.views as Array<{ viewId: string }>).map((v) => v.viewId),
      ['bv_a'],
    );

    // read_browser: extraction of its own view; another hub's view is not found.
    const read = await result(BROWSER_RPC_METHODS.read, { viewId: 'bv_a' });
    assert.equal(read.status, 'ok');
    assert.equal(read.text, 'hub a docs');
    for (const viewId of ['bv_local', 'bv_b']) {
      const other = await result(BROWSER_RPC_METHODS.read, { viewId });
      assert.deepEqual([other.status, other.code], ['unavailable', 'not_found']);
    }

    // browser_act (the call the hub makes once an action is approved): its
    // own view only; the local hub's view is never attached to.
    const shot = await result(BROWSER_RPC_METHODS.act, { viewId: 'bv_a', action: 'screenshot', params: {} });
    assert.equal(shot.status, 'ok');
    assert.equal(wcA.debugger.attached, false, 'detached after the action');
    const refused = await result(BROWSER_RPC_METHODS.act, { viewId: 'bv_local', action: 'screenshot', params: {} });
    assert.deepEqual([refused.status, refused.code], ['error', 'not_found']);
    assert.deepEqual(wcLocal.debugger.attachVersions, []);
    const lockOther = await result(BROWSER_RPC_METHODS.takeover, { viewId: 'bv_local' });
    assert.equal(lockOther.status, 'unavailable');
    assert.equal(cdp.takeoverStatus('bv_local').takenOver, false, "the hub cannot lock another hub's view");

    // The user takes over hub-a's view: the hub hears it over hublink, and
    // its next action is refused; another hub's takeover is not its to hear.
    cdp.takeOver('bv_b', 'user_input');
    cdp.takeOver('bv_a', 'user_input');
    await hub.wait(() => hub.events.length > 0);
    assert.deepEqual(
      hub.events.map((e) => [e.event, e.data.kind, e.data.viewId, e.data.reason]),
      [[BROWSER_TAKEOVER_EVENT, 'user_takeover', 'bv_a', 'user_input']],
    );
    const locked = await result(BROWSER_RPC_METHODS.act, { viewId: 'bv_a', action: 'snapshot', params: {} });
    assert.equal(locked.status, 'user_takeover');
    assert.equal((await result(BROWSER_RPC_METHODS.takeoverStatus, { viewId: 'bv_a' })).takenOver, true);
    assert.equal((await result(BROWSER_RPC_METHODS.reauthorize, { viewId: 'bv_a' })).takenOver, false);

    // The session goes: the channel closes on both sides.
    hub.hubSession.close('bye');
    await Promise.all([hub.wait(() => !hub.connected()), linkClosed]);
    assert.equal(hub.connected(), false);
    assert.equal(links.has('hub-a'), false);
  } finally {
    links.dispose();
    hub.desktopSession.close('done');
    hub.hubSession.close('done');
    bridge.dispose();
    cdp.dispose();
    host.dispose();
  }
});

test('a hub without the capability gets no channel; one that refuses it gets it detached, once', async () => {
  const { bridge, cdp, host } = makeHarness({ windowHubs: { main: 'hub-a' } });
  const earlier = await remoteHub([]);
  const plain = new RemoteBrowserLinks({
    bridge,
    open: () => {
      throw new Error('opened a channel on a hub without the capability');
    },
  });
  plain.connect('hub-a', earlier.desktopSession);
  assert.equal(plain.has('hub-a'), false);
  earlier.desktopSession.close('done');
  earlier.hubSession.close('done');
  const { desktopSession, hubSession } = await remoteHub();
  let opened = 0;
  const { promise: refusedClosed, resolve: resolveRefused } = Promise.withResolvers<void>();
  const links = new RemoteBrowserLinks({
    bridge,
    // A hub that refuses the channel (as it does a user below operate).
    open: (session: HublinkSession, _path, on) => {
      opened++;
      return openHublinkChannelAt(session, '/api/p/collab/none', {
        ...on,
        close: (code, reason) => {
          on.close?.(code, reason);
          resolveRefused();
        },
      });
    },
  });
  try {
    links.connect('hub-a', desktopSession);
    assert.equal(links.has('hub-a'), true);
    await refusedClosed;
    assert.equal(links.has('hub-a'), false, 'refused and detached');
    await new Promise((r) => setImmediate(r));
    assert.equal(opened, 1, 'not retried within the session');
  } finally {
    links.dispose();
    desktopSession.close('done');
    hubSession.close('done');
    bridge.dispose();
    cdp.dispose();
    host.dispose();
  }
});

test('an interrupted native wake cannot detach a reauthorized action on the same page', async (t) => {
  let now = 0;
  const { openView, host, cdp, bridge } = makeHarness({ now: () => now });
  t.after(() => {
    bridge.dispose();
    cdp.dispose();
    host.dispose();
  });
  const id = 'wake';
  const wc = openView(id, 'https://example.com/wake');
  host.place('main', id, null);
  now += FREEZE_AFTER_MS;
  host.sweepLifecycle();
  assert.equal(host.inspect(id)?.state, 'frozen');
  // Keep the next sweep from immediately refreezing the page on release.
  wc.audible = true;
  let wake!: () => void;
  let complete!: () => void;
  wc.debugger.handler = (method) =>
    new Promise((resolve) => {
      if (method === 'Page.setWebLifecycleState') wake = () => resolve({});
      if (method === 'Page.captureScreenshot') complete = () => resolve({ data: 'eA==' });
    });
  const first = cdp.act(id, 'screenshot');
  cdp.takeOver(id);
  assert.equal(wc.debugger.isAttached(), false);
  cdp.reauthorize(id);
  const next = cdp.act(id, 'screenshot');
  wake();
  assert.equal((await first).status, 'user_takeover');
  await new Promise((r) => setImmediate(r));
  assert.equal(wc.debugger.isAttached(), true);
  complete();
  assert.equal((await next).status, 'ok');
  assert.equal(wc.debugger.isAttached(), false);
});

function frozenPage() {
  const id = 'bv_frozen';
  const makePage = () => {
    const wc = new FakeWebContents();
    wc.url = 'https://example.com/frozen';
    wc.debugger.handler = () => ({ data: 'eA==' });
    return wc;
  };
  let page = makePage();
  let startCount = 0;
  const { promise: pending, resolve: finish } = Promise.withResolvers<void>();
  const listeners = new Set<(ev: BrowserHostAutomationEvent) => void>();
  const host: BrowserCdpHostLike = {
    listViews: () => [],
    getTrackedView(viewId): TrackedBrowserViewHandle | undefined {
      if (viewId !== id) return;
      return {
        viewId,
        windowId: 'main',
        url: page.url,
        title: page.title,
        state: startCount ? 'loaded' : 'frozen',
        isApp: false,
        visible: false,
        hasLiveView: true,
        webContents: page,
        ensureUnfrozen() {
          // Like BrowserHost, report loaded before the debugger is released.
          startCount++;
          return pending;
        },
      };
    },
    onAutomationEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const cdp = new BrowserCdpController({ host, origin: APP_ORIGIN });
  const read = new BrowserExtractor({ host, origin: APP_ORIGIN });
  return {
    cdp,
    id,
    original: page,
    finish,
    starts: () => startCount,
    replace: () => (page = makePage()),
    emit: (ev: BrowserHostAutomationEvent) => {
      for (const fn of [...listeners]) fn(ev);
    },
    request: (action: 'act' | 'read', signal?: AbortSignal) =>
      action === 'act' ? cdp.act(id, 'screenshot', {}, { signal, timeoutMs: 60 }) : read.readView(id, { signal, timeoutMs: 60 }),
  };
}

test('a frozen view belongs to a single action through unfreeze and debugger release', async (t) => {
  const p = frozenPage();
  t.after(() => p.cdp.dispose());
  const first = p.request('act');
  assert.equal((await p.request('act')).code, 'view_busy');
  assert.equal(p.starts(), 1);
  assert.equal(p.original.debugger.attachVersions.length, 0);
  p.finish();
  assert.equal((await first).status, 'ok');
  assert.equal(p.original.debugger.attachVersions.length, 1);
  assert.equal(p.original.debugger.detachCount, 1);
  assert.equal(p.original.debugger.isAttached(), false);
});

test('browser reads and actions bound the wake and never follow a reused view id', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const kind of ['act', 'read'] as const) {
    for (const end of ['abort', 'timeout', 'replace', 'close'] as const) {
      const p = frozenPage();
      t.after(() => p.cdp.dispose());
      const cancel = new AbortController();
      const work = p.request(kind, cancel.signal);
      const replacement = end === 'replace' ? p.replace() : undefined;
      if (end === 'abort') cancel.abort();
      if (end === 'timeout') t.mock.timers.tick(60);
      if (end === 'replace') p.finish();
      if (end === 'close') p.emit({ kind: 'view_destroyed', viewId: p.id });
      const result = await work;
      assert.equal(
        result.code,
        end === 'abort' ? (kind === 'read' ? 'extract_failed' : 'action_failed') : end === 'timeout' ? 'timeout' : 'not_found',
      );
      p.finish();
      await new Promise((r) => setImmediate(r));
      for (const wc of [p.original, replacement]) {
        if (!wc) continue;
        assert.equal(wc.debugger.attachVersions.length, 0);
        assert.equal(wc.isolatedWorldCalls.length, 0);
      }
    }
  }
});

test('takeover or disposal while waking ends the original request even before wake completes', async (t) => {
  for (const end of ['takeover', 'dispose']) {
    const p = frozenPage();
    t.after(() => p.cdp.dispose());
    const work = p.request('act');
    if (end === 'dispose') p.cdp.dispose();
    else {
      p.emit({ kind: 'before_input', viewId: p.id, inputType: 'keyDown', key: 'Escape', code: 'Escape' });
      p.cdp.reauthorize(p.id);
    }
    assert.equal((await work).code, end === 'dispose' ? 'unavailable' : 'user_takeover');
    p.finish();
    await new Promise((r) => setImmediate(r));
    assert.equal(p.original.debugger.attachVersions.length, 0);
    const next = await p.request('act');
    assert.equal(next.status, end === 'dispose' ? 'error' : 'ok');
  }
});

test('DesktopBrowserBridge attachLocalHub and attachHublinkPeer delegate class-instance prototype methods', async () => {
  const { bridge, cdp, host } = makeHarness();

  // Prototype-defined methods (as on `class HubHost`), with no own method properties.
  class ClassRpcPeer {
    handler?: (req: DesktopRpcRequest) => void;
    readonly responses: DesktopRpcResponse[] = [];
    readonly events: DesktopRpcEvent[] = [];
    private waiters: Array<(res: DesktopRpcResponse) => void> = [];
    onRpc(fn: (req: DesktopRpcRequest) => void): () => void {
      this.handler = fn;
      return () => {
        if (this.handler === fn) this.handler = undefined;
      };
    }
    sendRpcResponse(res: DesktopRpcResponse): void {
      this.responses.push(res);
      const next = this.waiters.shift();
      next?.(res);
    }
    sendRpcEvent(ev: DesktopRpcEvent): void {
      this.events.push(ev);
    }
    waitResponse(): Promise<DesktopRpcResponse> {
      if (this.responses.length > 0) return Promise.resolve(this.responses[0]!);
      return new Promise<DesktopRpcResponse>((resolve) => this.waiters.push(resolve));
    }
  }

  try {
    const localPeer = new ClassRpcPeer();
    const remotePeer = new ClassRpcPeer();
    assert.equal(Object.hasOwn(localPeer, 'onRpc'), false);
    const detachLocal = bridge.attachLocalHub(localPeer, 'local');
    const detachRemote = bridge.attachHublinkPeer(remotePeer, 'hub-b');

    const localResP = localPeer.waitResponse();
    const remoteResP = remotePeer.waitResponse();
    localPeer.handler!({ id: 'cls-local-1', method: BROWSER_RPC_METHODS.list, params: {} });
    remotePeer.handler!({ id: 'cls-remote-1', method: BROWSER_RPC_METHODS.list, params: {} });
    await Promise.all([localResP, remoteResP]);
    assert.equal(localPeer.responses[0]?.id, 'cls-local-1');
    assert.equal(localPeer.responses[0]?.ok, true);
    assert.equal(remotePeer.responses[0]?.id, 'cls-remote-1');
    assert.equal(remotePeer.responses[0]?.ok, true);

    detachLocal();
    detachRemote();
    assert.equal(localPeer.handler, undefined);
    assert.equal(remotePeer.handler, undefined);
  } finally {
    bridge.dispose();
    cdp.dispose();
    host.dispose();
  }
});
