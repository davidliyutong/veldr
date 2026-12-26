import assert from 'node:assert/strict';
import test from 'node:test';
import { NAME, SLUG } from '../../backend/shared/lib/brand';
import {
  CONTRACT_LIMITS,
  HOST_ENDPOINT_LIST,
  HOST_ENDPOINTS,
  type EndpointSpec,
  type HostMode,
  type HostPlatform,
} from '@workspace/desktop-contract';
import {
  ALL_MODES,
  LOCAL_ONLY,
  MAC_ONLY,
  MAIN_ONLY,
  booleanSchema,
  intRangeSchema,
  voidSchema,
} from '@workspace/desktop-contract/contract/schema';
import { channels } from './bridge';
import {
  createIpcRouter,
  validateIpcCall,
  validateIpcSender,
  type IpcEventLike,
  type IpcMainLike,
  type IpcSenderPolicy,
  type IpcWebContentsLike,
} from './ipcContract';
import { APP_HOST, APP_ORIGIN, codeOriginForLabels } from './origin';
import {
  allowCodePermission,
  allowGuestPermission,
  allowPermission,
  APP_PARTITION,
  applyBrowserSwitches,
  appWindowPreferences,
  blocksWebAuthn,
  BROWSER_PARTITION,
  BROWSER_USER_AGENT_MODES,
  browserUserAgent,
  browserUserAgents,
  browserViewPreferences,
  DEFAULT_BROWSER_USER_AGENT_MODE,
  disabledBrowserFeatures,
  GUEST_PERMISSIONS,
  hostResolver,
  isBrowserPartition,
  isBrowserUserAgentMode,
  isExternal,
  isInternal,
  isTrustedTopFrame,
  mainWindowPreferences,
  POPUP_LIMIT,
  POPUP_WINDOW_MS,
  popupGate,
  profilePartition,
  safeWebUrl,
  vscodeViewPreferences,
  WEBAUTHN_DENY_POLICY,
  webPreferences,
  withWebAuthnDenied,
} from './policy';
import * as policy from './policy';
import appAddress from '../../spec/vectors/app-address.json';

const origin = APP_ORIGIN;
test('only the exact app origin may navigate or open native windows', () => {
  for (const path of ['/', '/m/local/gui/1', '/m/local/code/?folder=/tmp']) assert.ok(isInternal(origin + path, origin));
  for (const url of [
    `http://${APP_HOST}`,
    `https://${APP_HOST}:8443`,
    'http://127.0.0.1:7780',
    `${origin}.evil.test`,
    'https://example.com',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,test',
    'about:blank',
    `https://user@${APP_HOST}`,
    'invalid',
  ]) {
    assert.equal(isInternal(url, origin), false, url);
  }
});

test('OS external opens accept only credential-free HTTP(S)', () => {
  assert.ok(isExternal('https://example.com/path?q=1'));
  assert.ok(isExternal('http://localhost:3000'));
  for (const url of [
    'file:///tmp/run.sh',
    'javascript:alert(1)',
    'mailto:a@b.com',
    'vscode://file/a',
    'https://user:pass@example.com',
    'not a URL',
  ])
    assert.equal(isExternal(url), false, url);
});

test('permissions require both the requesting frame and top window to belong to the hub', () => {
  for (const permission of ['notifications', 'clipboard-read', 'clipboard-sanitized-write', 'fileSystem', 'local-fonts']) {
    assert.ok(allowPermission(permission, origin + '/m/local/code/', origin, origin));
    assert.equal(allowPermission(permission, 'https://example.com', origin, origin), false);
    assert.equal(allowPermission(permission, origin, 'https://example.com', origin), false);
    assert.equal(allowPermission(permission, '', origin, origin), false);
  }
  for (const permission of ['media', 'geolocation', 'clipboard-read-write', 'openExternal', 'unknown']) {
    assert.equal(allowPermission(permission, origin, origin, origin), false);
  }
  // Audio-only microphone capture is allowed ONLY for the app's top-level shell frame
  // (never video, never subframes, never VS Code / GUI subpaths, never foreign origins).
  assert.equal(allowPermission('media', `${origin}/`, `${origin}/`, origin, { isMainFrame: true, mediaTypes: ['audio'] }), true);
  assert.equal(allowPermission('media', `${origin}/`, `${origin}/`, origin, { isMainFrame: true, mediaType: 'audio' }), true);
  assert.equal(allowPermission('media', `${origin}/`, `${origin}/`, origin, { isMainFrame: true, mediaTypes: ['video'] }), false);
  assert.equal(allowPermission('media', `${origin}/`, `${origin}/`, origin, { isMainFrame: true, mediaTypes: ['audio', 'video'] }), false);
  assert.equal(allowPermission('media', `${origin}/`, `${origin}/`, origin, { isMainFrame: true, mediaType: 'video' }), false);
  assert.equal(allowPermission('media', `${origin}/`, `${origin}/`, origin, { isMainFrame: false, mediaTypes: ['audio'] }), false);
  assert.equal(
    allowPermission('media', `${origin}/m/local/code/`, `${origin}/`, origin, { isMainFrame: true, mediaTypes: ['audio'] }),
    false,
  );
  assert.equal(
    allowPermission('media', `${origin}/m/local/gui/1`, `${origin}/m/local/gui/1`, origin, { isMainFrame: true, mediaTypes: ['audio'] }),
    false,
  );
  // Even when setPermissionCheckHandler falls back to requestingOrigin (pathname '/'),
  // a top-level VS Code / GUI window URL under /m/ must still be denied.
  assert.equal(allowPermission('media', origin, `${origin}/m/local/code/`, origin, { isMainFrame: true, mediaType: 'audio' }), false);
  assert.equal(allowPermission('media', `${origin}/`, `${origin}/m/local/gui/1`, origin, { isMainFrame: true, mediaType: 'audio' }), false);
  assert.equal(allowPermission('media', `${origin}/`, `${origin}/`, origin, { isMainFrame: true, mediaTypes: [] }), false);
  assert.equal(allowPermission('media', `${origin}/`, `${origin}/`, origin, { isMainFrame: true, mediaType: 'unknown' }), false);
  assert.equal(allowPermission('media', 'https://example.com/', `${origin}/`, origin, { isMainFrame: true, mediaTypes: ['audio'] }), false);
  assert.equal(webPreferences.sandbox, true);
  assert.equal(webPreferences.contextIsolation, true);
  assert.equal(webPreferences.nodeIntegration, false);
  assert.equal(webPreferences.webSecurity, true);
  // The app's secondary windows (program/VS Code) keep subframe preload (frames.cjs).
  const app = appWindowPreferences('/app/frames.cjs');
  assert.deepEqual(app, { ...webPreferences, nodeIntegrationInSubFrames: true, partition: APP_PARTITION, preload: '/app/frames.cjs' });
  assert.equal(app.sandbox, true);
  assert.equal(app.nodeIntegration, false);
  assert.equal('backgroundThrottling' in app, false);
  // The main window keeps backgroundThrottling off (for shared-process detached
  // portals), disables subframe preload (first-party UI has no iframes), and
  // relaxes autoplay for notification sounds.
  const main = mainWindowPreferences('/app/preload.cjs');
  assert.deepEqual(main, {
    ...webPreferences,
    nodeIntegrationInSubFrames: false,
    backgroundThrottling: false,
    autoplayPolicy: 'no-user-gesture-required',
    partition: APP_PARTITION,
    preload: '/app/preload.cjs',
  });
  // Native WebContentsView replaces <webview>, so webviewTag is disabled everywhere.
  assert.equal(main.webviewTag, false);
  assert.equal(webPreferences.webviewTag, false);
  assert.equal(main.autoplayPolicy, 'no-user-gesture-required');
  assert.equal('autoplayPolicy' in webPreferences, false);
  assert.notEqual(APP_PARTITION, BROWSER_PARTITION);
});

test('browserViewPreferences and vscodeViewPreferences harden native WebContentsViews with validated partitions', () => {
  assert.equal(profilePartition('work'), 'persist:profile-work');
  assert.equal(profilePartition('Work_1-a'), 'persist:profile-Work_1-a');
  for (const bad of ['', '../x', 'bad id', '-leading', 'a'.repeat(65)]) {
    assert.equal(profilePartition(bad), undefined, bad);
    assert.equal(isBrowserPartition(`persist:profile-${bad}`), false, bad);
  }
  assert.equal(isBrowserPartition(BROWSER_PARTITION), true);
  assert.equal(isBrowserPartition(APP_PARTITION), false);
  assert.equal(isBrowserPartition('persist:other'), false);

  const defPrefs = browserViewPreferences(BROWSER_PARTITION);
  assert.deepEqual(defPrefs, {
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    plugins: false,
    experimentalFeatures: false,
    backgroundThrottling: false,
    partition: BROWSER_PARTITION,
  });
  assert.equal('preload' in defPrefs, false);
  assert.equal(browserViewPreferences('persist:profile-work').partition, 'persist:profile-work');
  assert.throws(() => browserViewPreferences(APP_PARTITION));
  assert.throws(() => browserViewPreferences('persist:profile-../escape'));

  const codePrefs = vscodeViewPreferences('persist:code-local_gpu-1', '/app/frames.cjs');
  assert.equal(codePrefs.partition, 'persist:code-local_gpu-1');
  assert.equal(codePrefs.preload, '/app/frames.cjs');
  assert.equal(codePrefs.nodeIntegrationInSubFrames, true);
  assert.equal(codePrefs.sandbox, true);
  assert.equal(codePrefs.contextIsolation, true);
  assert.equal(codePrefs.webviewTag, false);
  assert.throws(() => vscodeViewPreferences(APP_PARTITION, '/app/frames.cjs'));
  assert.throws(() => vscodeViewPreferences('persist:code-local-gpu-1', '/app/frames.cjs'));
  assert.throws(() => vscodeViewPreferences('persist:code-local_gpu_1', '/app/frames.cjs'));
  assert.throws(() => vscodeViewPreferences('persist:code-BAD', '/app/frames.cjs'));
});

test('browserUserAgent: standard strips Electron/ and the app name, embedded keeps Electron/ only; nothing else changes, whatever the address', () => {
  const base = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ${NAME}/0.7.0 Chrome/136.0.0.0 Electron/45.4.1 Safari/537.36`;
  const standard = browserUserAgent(base, 'standard', NAME, SLUG);
  assert.equal(
    standard,
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
  );
  const embedded = browserUserAgent(base, 'embedded', NAME, SLUG);
  assert.equal(
    embedded,
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Electron/45.4.1 Safari/537.36',
  );
  // The slug spelling and a leading app token go too; the Chrome version and platform stay (Sec-CH-UA agrees).
  assert.equal(
    browserUserAgent(
      `${SLUG}/1.2.3 Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0.0.0 Electron/38.0.0 Safari/537.36`,
      'standard',
      NAME,
      SLUG,
    ),
    'Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0.0.0 Safari/537.36',
  );
  assert.deepEqual(browserUserAgents(base, NAME, SLUG), { standard, embedded });
  assert.equal(DEFAULT_BROWSER_USER_AGENT_MODE, 'standard');
  assert.deepEqual([...BROWSER_USER_AGENT_MODES], ['standard', 'embedded']);
  assert.equal(isBrowserUserAgentMode('embedded'), true);
  assert.equal(isBrowserUserAgentMode('google'), false);
  // There is no rule per address any more (the accounts.google.com exception is gone).
  assert.equal('isGoogleAccountsUrl' in policy, false);
});

test('WebAuthn: refused at once by a Permissions-Policy on macOS and Linux (no UI in Electron), left to the system dialog on Windows', () => {
  assert.equal(blocksWebAuthn('darwin'), true);
  assert.equal(blocksWebAuthn('linux'), true);
  assert.equal(blocksWebAuthn('win32'), false);
  assert.equal(WEBAUTHN_DENY_POLICY, 'publickey-credentials-get=(), publickey-credentials-create=()');
  // Appended after the site's own policy, whose same keys it overrides (last value wins).
  assert.deepEqual(
    withWebAuthnDenied({ 'content-type': ['text/html'], 'permissions-policy': ['publickey-credentials-get=(self), camera=()'] }),
    {
      'content-type': ['text/html'],
      'permissions-policy': ['publickey-credentials-get=(self), camera=()', WEBAUTHN_DENY_POLICY],
    },
  );
  assert.deepEqual(withWebAuthnDenied(undefined), { 'Permissions-Policy': [WEBAUTHN_DENY_POLICY] });
  const original = { 'Permissions-Policy': ['geolocation=()'] };
  withWebAuthnDenied(original);
  assert.deepEqual(original, { 'Permissions-Policy': ['geolocation=()'] }, 'the input is left as it was');
});

test('browser switches disable FedCM + macOS passkeys', () => {
  assert.deepEqual(disabledBrowserFeatures('linux'), ['FedCm']);
  assert.deepEqual(disabledBrowserFeatures('win32'), ['FedCm']);
  assert.ok(disabledBrowserFeatures('darwin').includes('FedCm'));
  assert.ok(disabledBrowserFeatures('darwin').includes('WebAuthenticationMacOsPasskeys'));
  assert.ok(disabledBrowserFeatures('darwin').includes('WebAuthenticationTouchIdAuthenticator'));

  const switches = new Map<string, string>([['disable-features', 'ExistingFeature']]);
  const mergedMac = applyBrowserSwitches(
    {
      getSwitchValue: (k) => switches.get(k) ?? '',
      appendSwitch: (k, v = '') => switches.set(k, v),
    },
    'darwin',
  );
  assert.equal(mergedMac, 'ExistingFeature,FedCm,WebAuthenticationMacOsPasskeys,WebAuthenticationTouchIdAuthenticator');
});

test('allowCodePermission scopes VS Code permissions strictly to its isolated origin and denies media/local-fonts', () => {
  const codeOrigin = codeOriginForLabels('local', 'gpu-1');
  for (const perm of ['notifications', 'clipboard-read', 'clipboard-sanitized-write', 'fileSystem']) {
    assert.equal(allowCodePermission(perm, `${codeOrigin}/m/gpu-1/code/`, `${codeOrigin}/m/gpu-1/code/`, codeOrigin), true, perm);
    assert.equal(allowCodePermission(perm, `${APP_ORIGIN}/`, `${codeOrigin}/m/gpu-1/code/`, codeOrigin), false, perm);
    assert.equal(allowCodePermission(perm, 'https://example.com/', `${codeOrigin}/m/gpu-1/code/`, codeOrigin), false, perm);
  }
  for (const denied of ['media', 'local-fonts', 'geolocation', 'openExternal']) {
    assert.equal(allowCodePermission(denied, `${codeOrigin}/m/gpu-1/code/`, `${codeOrigin}/m/gpu-1/code/`, codeOrigin), false, denied);
  }
});

test('a guest navigates to http(s) addresses without credentials only', () => {
  assert.ok(safeWebUrl('https://example.com/x?y#z', origin));
  assert.ok(safeWebUrl('http://127.0.0.1:8080/', origin));
  for (const url of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,x',
    'about:blank',
    'ssh://host',
    'https://u:p@example.com/',
    '',
    'x',
  ]) {
    assert.equal(safeWebUrl(url, origin), false, url);
  }
});

test("a guest never navigates to the app's own host or reserved subdomains", () => {
  // The app's session and isolated VS Code / remote hub partitions own
  // `<slug>.localhost` and `*.<slug>.localhost`: no browser pane may load them.
  for (const url of [
    origin,
    `${origin}/`,
    `${origin}/api/m/local/hc/stop`,
    `http://${APP_HOST}/`,
    `https://${APP_HOST}:7781/m/local/code/`,
    `https://${APP_HOST}./`,
    `http://${APP_HOST}.:8080/api/x`,
    `https://${APP_HOST.toUpperCase()}../`,
    `https://local.code.local.${APP_HOST}/m/local/code/`,
    `https://h1.hub.${APP_HOST}/`,
    `https://x.${APP_HOST}/`,
  ]) {
    assert.equal(safeWebUrl(url, origin), false, url);
  }
  // Every other address is another program's, the loopback's too.
  for (const url of [
    'http://127.0.0.1:7780/',
    'http://localhost/',
    'https://localhost/',
    'http://[::1]:3000/',
    'https://app.localhost/',
    'http://192.168.1.5:7781/',
  ]) {
    assert.equal(safeWebUrl(url, origin), true, url);
  }
  // An origin that does not read is nobody's: nothing is allowed by it.
  for (const bad of ['', 'not an origin']) assert.equal(safeWebUrl('https://example.com/', bad), false, bad);
});

test('the app’s own address is the same as the UI’s and the hub’s (spec/vectors/app-address.json)', () => {
  const fill = (s: string) => s.replaceAll('{slug}', SLUG).replaceAll('{SLUG}', SLUG.toUpperCase());
  for (const w of appAddress.windows) {
    const at = fill(w.origin);
    for (const url of w.own) assert.equal(policy.leadsToHub(fill(url), at), true, `${url} from ${w.origin}`);
    for (const url of w.other) assert.equal(policy.leadsToHub(fill(url), at), false, `${url} from ${w.origin}`);
  }
});

test('a guest gets full screen and clipboard writes, and never reads the clipboard', () => {
  // What a browser grants every page without asking: a site's Copy button
  // (navigator.clipboard.writeText / write() of sanitized formats).
  assert.deepEqual([...GUEST_PERMISSIONS].sort(), ['clipboard-sanitized-write', 'fullscreen']);
  assert.equal(allowGuestPermission('fullscreen'), true);
  assert.equal(allowGuestPermission('clipboard-sanitized-write'), true);
  for (const permission of [
    'media',
    'geolocation',
    'notifications',
    // readText(), read() and writes of unsanitized custom formats; execCommand('paste').
    'clipboard-read',
    'deprecated-sync-clipboard-read',
    'midi',
    'pointerLock',
    'openExternal',
    'fileSystem',
    'hid',
    'serial',
    'usb',
    'unknown',
  ]) {
    assert.equal(allowGuestPermission(permission), false, permission);
  }
});

test('a guest opens a few popups at a time, and more once time has passed', () => {
  let at = 1_000;
  const may = popupGate(() => at);
  for (let i = 0; i < POPUP_LIMIT; i++) assert.equal(may(), true, `popup ${i + 1}`);
  // A script that keeps asking gets none, and its refused tries do not
  // push the next allowed one further away.
  for (let i = 0; i < 50; i++) assert.equal(may(), false);
  at += POPUP_WINDOW_MS - 1;
  assert.equal(may(), false);
  at += 1;
  assert.equal(may(), true);
  // Each guest has a gate of its own.
  assert.equal(popupGate(() => at)(), true);
});

test('names resolve with the system’s resolver, DNS over HTTPS as by default', () => {
  // Chromium's built-in resolver, Electron's default on macOS, asks the
  // DNS servers itself; the system's honors what it is set up with.
  assert.deepEqual(hostResolver, { enableBuiltInResolver: false });
});

test('isTrustedTopFrame requires the top-level frame with exact document origin and internal URL', () => {
  const top = { origin, url: `${origin}/` };
  const sub = { origin, url: `${origin}/m/local/code/` };
  assert.equal(isTrustedTopFrame(top, top, origin), true);
  assert.equal(isTrustedTopFrame(sub, top, origin), false, 'subframe is rejected even on internal origin');
  assert.equal(isTrustedTopFrame({ origin: 'null', url: `${origin}/` }, top, origin), false);
  const opaqueTop = { origin: 'null', url: `${origin}/` };
  assert.equal(isTrustedTopFrame(opaqueTop, opaqueTop, origin), false, 'sandboxed opaque origin rejected');
  const foreignTop = { origin: 'https://example.com', url: 'https://example.com/' };
  assert.equal(isTrustedTopFrame(foreignTop, foreignTop, origin), false);
  const credTop = { origin, url: `https://user@${APP_HOST}/` };
  assert.equal(isTrustedTopFrame(credTop, credTop, origin), false);
  assert.equal(isTrustedTopFrame(null, top, origin), false);
  assert.equal(isTrustedTopFrame(top, undefined, origin), false);
});

function ipcFixture(opts: { mode?: HostMode; platform?: HostPlatform } = {}) {
  const mainFrame = { origin, url: `${origin}/` };
  const mainContents: IpcWebContentsLike = { mainFrame };
  const detachedFrame = { origin, url: 'about:blank' };
  const detachedContents: IpcWebContentsLike = { mainFrame: detachedFrame };
  const untrackedFrame = { origin, url: `${origin}/m/local/code/` };
  const untrackedContents: IpcWebContentsLike = { mainFrame: untrackedFrame };

  const policy: IpcSenderPolicy<string> = {
    origin,
    platform: opts.platform ?? 'darwin',
    mainMode: (sender) => (sender === mainContents ? (opts.mode ?? 'local') : undefined),
    resolveTarget: (id) => (id === 'det-1' ? id : undefined),
  };

  return {
    policy,
    forChild: (payload?: unknown) => [payload, { id: 'det-1' }],
    mainEvent: { sender: mainContents, senderFrame: mainFrame } satisfies IpcEventLike,
    mainSubframeEvent: { sender: mainContents, senderFrame: { origin, url: `${origin}/m/local/code/` } } satisfies IpcEventLike,
    detachedEvent: { sender: detachedContents, senderFrame: detachedFrame } satisfies IpcEventLike,
    detachedSubframeEvent: { sender: detachedContents, senderFrame: { origin, url: `${origin}/m/local/code/` } } satisfies IpcEventLike,
    untrackedEvent: { sender: untrackedContents, senderFrame: untrackedFrame } satisfies IpcEventLike,
    opaqueMainEvent: (() => {
      const f = { origin: 'null', url: `${origin}/` };
      const c: IpcWebContentsLike = { mainFrame: f };
      const p: IpcSenderPolicy<string> = {
        ...policy,
        mainMode: (s) => (s === c ? 'local' : undefined),
      };
      return { event: { sender: c, senderFrame: f } satisfies IpcEventLike, policy: p };
    })(),
  };
}

test('IPC endpoint table defines valid window, mode, platform, and schema rules for every endpoint', () => {
  assert.ok(HOST_ENDPOINT_LIST.length >= 30);
  const names = new Set<string>();
  const chans = new Set<string>();
  for (const ep of HOST_ENDPOINT_LIST) {
    assert.equal(names.has(ep.name), false, `duplicate endpoint name ${ep.name}`);
    assert.equal(chans.has(ep.channel), false, `duplicate channel ${ep.channel}`);
    names.add(ep.name);
    chans.add(ep.channel);
    assert.ok(['call', 'send', 'event'].includes(ep.kind), ep.name);
    assert.ok(ep.windows.length > 0, ep.name);
    assert.ok(ep.modes.length > 0, ep.name);
  }
  // Local-only endpoints never allow remote mode.
  for (const name of [
    'folderQueue.open',
    'folderQueue.wanted',
    'fullDiskAccess.open',
    'fullDiskAccess.revealTerminalCore',
    'fullDiskAccess.relaunch',
  ] as const) {
    assert.deepEqual(HOST_ENDPOINTS[name].modes, ['local'], name);
  }
  // Detached-only endpoint excludes main window.
  assert.deepEqual(HOST_ENDPOINTS['windows.isOverMain'].windows, ['detached']);
});

test('IPC validation checks sender top-level frame, window allowlist, mode, and platform in order', () => {
  const f = ipcFixture({ mode: 'local', platform: 'darwin' });

  assert.equal(validateIpcSender(f.mainEvent, f.policy)?.sender, f.mainEvent.sender);
  // An inherited origin does not make a child a sender.
  for (const badEvent of [f.mainSubframeEvent, f.detachedEvent, f.detachedSubframeEvent, f.untrackedEvent]) {
    assert.equal(validateIpcSender(badEvent, f.policy), undefined);
    const res = validateIpcCall(channels.unsaved, 'send', badEvent, [1], f.policy);
    assert.deepEqual(res, { ok: false, code: 'invalid_sender' });
  }
  assert.deepEqual(validateIpcCall(channels.unsaved, 'send', f.opaqueMainEvent.event, [1], f.opaqueMainEvent.policy), {
    ok: false,
    code: 'invalid_sender',
  });

  // The opener reports the menu state for each child separately.
  assert.equal(validateIpcCall(channels.menuState, 'send', f.mainEvent, f.forChild(['pane.zoom']), f.policy).ok, true);
  assert.equal(validateIpcCall(channels.menuState, 'send', f.mainEvent, f.forChild(['not valid']), f.policy).ok, false);

  // Main-only endpoints reject detached windows.
  for (const [ch, kind, args] of [
    [channels.foldersWanted, 'send', [true]],
    [channels.openFullDiskAccess, 'send', []],
    [channels.haptic, 'send', []],
    [channels.notifySupported, 'call', []],
    [channels.notifyShow, 'call', [{ title: 'hi' }]],
    [channels.metrics, 'call', []],
    [channels.verifyAvailable, 'call', []],
    [channels.verifyProve, 'call', ['n'.repeat(43)]],
  ] as const) {
    assert.deepEqual(validateIpcCall(ch, kind, f.mainEvent, f.forChild(args[0]), f.policy), { ok: false, code: 'window_not_allowed' }, ch);
  }

  // Only a request targeting a registered child can ask about its position.
  assert.deepEqual(validateIpcCall(channels.windowIsOverMain, 'call', f.mainEvent, [{ x: 10, y: 20 }], f.policy), {
    ok: false,
    code: 'window_not_allowed',
  });
  const okOver = validateIpcCall(channels.windowIsOverMain, 'call', f.mainEvent, f.forChild({ x: 10, y: 20 }), f.policy);
  assert.equal(okOver.ok, true);

  // windows.ready is allowed for main and detached targets across local and remote modes, with void params.
  assert.equal(validateIpcCall(channels.windowReady, 'send', f.mainEvent, [], f.policy).ok, true);
  assert.equal(validateIpcCall(channels.windowReady, 'send', f.mainEvent, f.forChild(), f.policy).ok, true);
  assert.equal(validateIpcCall(channels.windowReady, 'send', f.mainEvent, ['extra'], f.policy).ok, false);
  assert.deepEqual(validateIpcCall(channels.windowReady, 'send', f.mainSubframeEvent, [], f.policy), {
    ok: false,
    code: 'invalid_sender',
  });

  // Remote mode denies local-only endpoints while permitting remote-capable endpoints.
  const remote = ipcFixture({ mode: 'remote', platform: 'darwin' });
  for (const [ch, args] of [
    [channels.foldersWanted, [true]],
    [channels.openFullDiskAccess, []],
    [channels.revealTerminalCore, ['internal']],
    [channels.relaunch, []],
  ] as const) {
    assert.deepEqual(validateIpcCall(ch, 'send', remote.mainEvent, [...args], remote.policy), { ok: false, code: 'mode_not_allowed' }, ch);
  }
  assert.equal(validateIpcCall(channels.verifyProve, 'call', remote.mainEvent, ['n'.repeat(43)], remote.policy).ok, true);
  assert.equal(validateIpcCall(channels.notifyShow, 'call', remote.mainEvent, [{ title: 'remote alert' }], remote.policy).ok, true);
  assert.equal(validateIpcCall(channels.haptic, 'send', remote.mainEvent, [], remote.policy).ok, true);
  assert.equal(validateIpcCall(channels.windowReady, 'send', remote.mainEvent, [], remote.policy).ok, true);
  assert.equal(validateIpcCall(channels.windowReady, 'send', remote.mainEvent, remote.forChild(), remote.policy).ok, true);

  // Platform restrictions deny macOS-only channels on Linux and Windows.
  for (const plat of ['linux', 'win32'] as const) {
    const nonMac = ipcFixture({ mode: 'local', platform: plat });
    for (const ch of [
      channels.haptic,
      channels.openFullDiskAccess,
      channels.revealTerminalCore,
      channels.relaunch,
      channels.fullScreenQuery,
    ]) {
      assert.deepEqual(
        validateIpcCall(ch, 'send', nonMac.mainEvent, [], nonMac.policy),
        { ok: false, code: 'platform_not_allowed' },
        `${plat}:${ch}`,
      );
    }
  }
});

test('IPC validation enforces parameter limits and rejects extra arguments and unlisted channels', () => {
  const f = ipcFixture({ mode: 'local', platform: 'darwin' });

  // Unlisted channels and wrong kind / event channels are always denied.
  for (const ch of ['desktop:evil', 'shell:exec', '', channels.openChannel, channels.command, channels.openFolders]) {
    assert.deepEqual(validateIpcCall(ch, 'call', f.mainEvent, [], f.policy), { ok: false, code: 'unlisted_channel' }, `call:${ch}`);
    assert.deepEqual(validateIpcCall(ch, 'send', f.mainEvent, [], f.policy), { ok: false, code: 'unlisted_channel' }, `send:${ch}`);
  }
  // Direction mismatch: send endpoint invoked via call, call endpoint invoked via send.
  assert.deepEqual(validateIpcCall(channels.unsaved, 'call', f.mainEvent, [1], f.policy), { ok: false, code: 'unlisted_channel' });
  assert.deepEqual(validateIpcCall(channels.metrics, 'send', f.mainEvent, [], f.policy), { ok: false, code: 'unlisted_channel' });

  // Extra arguments are rejected on every endpoint.
  assert.equal(validateIpcCall(channels.unsaved, 'send', f.mainEvent, [1, 'extra'], f.policy).ok, false);
  assert.equal(validateIpcCall(channels.haptic, 'send', f.mainEvent, ['unexpected'], f.policy).ok, false);

  // Parameter limits: unsaved count, badge count, disabled commands, notification sizes, nonces, openTab, screen point.
  assert.equal(validateIpcCall(channels.unsaved, 'send', f.mainEvent, [CONTRACT_LIMITS.maxUnsavedCount], f.policy).ok, true);
  assert.equal(validateIpcCall(channels.unsaved, 'send', f.mainEvent, [CONTRACT_LIMITS.maxUnsavedCount + 1], f.policy).ok, false);
  assert.equal(validateIpcCall(channels.unsaved, 'send', f.mainEvent, [-1], f.policy).ok, false);

  assert.equal(validateIpcCall(channels.notifyBadge, 'send', f.mainEvent, [CONTRACT_LIMITS.maxBadgeCount], f.policy).ok, true);
  assert.equal(validateIpcCall(channels.notifyBadge, 'send', f.mainEvent, [CONTRACT_LIMITS.maxBadgeCount + 1], f.policy).ok, false);

  assert.equal(validateIpcCall(channels.menuState, 'send', f.mainEvent, [['tab.close', 'view.panel.files']], f.policy).ok, true);
  assert.equal(
    validateIpcCall(channels.menuState, 'send', f.mainEvent, [Array(CONTRACT_LIMITS.maxDisabledCommands + 1).fill('tab.close')], f.policy)
      .ok,
    false,
  );
  assert.equal(validateIpcCall(channels.menuState, 'send', f.mainEvent, [['rm -rf']], f.policy).ok, false);

  assert.equal(
    validateIpcCall(channels.notifyShow, 'call', f.mainEvent, [{ title: 'a'.repeat(CONTRACT_LIMITS.maxNotifyTitle + 1) }], f.policy).ok,
    false,
  );
  assert.equal(
    validateIpcCall(
      channels.notifyShow,
      'call',
      f.mainEvent,
      [{ title: 'ok', body: 'b'.repeat(CONTRACT_LIMITS.maxNotifyBody + 1) }],
      f.policy,
    ).ok,
    false,
  );
  assert.equal(validateIpcCall(channels.notifyShow, 'call', f.mainEvent, [{ title: 'ok', extra: 1 }], f.policy).ok, false);
  assert.equal(validateIpcCall(channels.notifyClose, 'send', f.mainEvent, ['bad\ntag'], f.policy).ok, false);

  assert.equal(validateIpcCall(channels.verifyProve, 'call', f.mainEvent, ['n'.repeat(19)], f.policy).ok, false);
  assert.equal(validateIpcCall(channels.verifyProve, 'call', f.mainEvent, ['n'.repeat(129)], f.policy).ok, false);
  assert.equal(validateIpcCall(channels.verifyProve, 'call', f.mainEvent, ['n'.repeat(43)], f.policy).ok, true);

  assert.equal(
    validateIpcCall(
      channels.windowOpenTab,
      'call',
      f.mainEvent,
      [{ m: 'local', pane: 't1', width: CONTRACT_LIMITS.minTabWidth - 1 }],
      f.policy,
    ).ok,
    false,
  );
  assert.equal(
    validateIpcCall(
      channels.windowOpenTab,
      'call',
      f.mainEvent,
      [{ m: 'local', pane: 't1', width: CONTRACT_LIMITS.maxTabWidth + 1 }],
      f.policy,
    ).ok,
    false,
  );
  assert.equal(
    validateIpcCall(
      channels.windowOpenTab,
      'call',
      f.mainEvent,
      [{ m: 'local', pane: 't1', title: 'x'.repeat(CONTRACT_LIMITS.maxTabTitleLen + 1) }],
      f.policy,
    ).ok,
    false,
  );
  assert.equal(
    validateIpcCall(channels.windowOpenTab, 'call', f.mainEvent, [{ m: 'local', pane: 't1', unknown: true }], f.policy).ok,
    false,
  );
  assert.equal(
    validateIpcCall(
      channels.windowOpenTab,
      'call',
      f.mainEvent,
      [{ m: 'local', pane: 't1', width: 800, height: 600, title: 'Shell' }],
      f.policy,
    ).ok,
    true,
  );

  assert.equal(
    validateIpcCall(channels.windowIsOverMain, 'call', f.mainEvent, f.forChild({ x: CONTRACT_LIMITS.maxScreenCoord + 1, y: 0 }), f.policy)
      .ok,
    false,
  );
  assert.equal(validateIpcCall(channels.windowIsOverMain, 'call', f.mainEvent, f.forChild({ x: 1, y: 2, z: 3 }), f.policy).ok, false);

  const viewId = 'local|v1';
  assert.equal(validateIpcCall(channels.windowDock, 'call', f.mainEvent, [], f.policy).ok, false);
  assert.equal(validateIpcCall(channels.windowDock, 'call', f.mainEvent, f.forChild(), f.policy).ok, true);
  assert.equal(validateIpcCall(channels.windowDock, 'call', f.mainEvent, f.forChild({ viewId }), f.policy).ok, false);
  const page = { viewId, url: 'https://example.org', adopt: true };
  assert.equal(validateIpcCall(channels.browserCreate, 'call', f.mainEvent, [page], f.policy).ok, true);
  assert.equal(validateIpcCall(channels.browserCreate, 'call', f.mainEvent, [{ ...page, adopt: 'true' }], f.policy).ok, false);

  // Step 2 endpoints: shortcuts cap (64), view placement bounds, profiles.deletePartition main-only, vscode.open validation.
  assert.equal(validateIpcCall(channels.browserSetShortcuts, 'send', f.mainEvent, [Array(64).fill('cmd+l')], f.policy).ok, true);
  assert.equal(validateIpcCall(channels.browserSetShortcuts, 'send', f.mainEvent, [Array(65).fill('cmd+l')], f.policy).ok, false);
  assert.equal(validateIpcCall(channels.browserSetShortcuts, 'send', f.mainEvent, [['BAD SHORTCUT']], f.policy).ok, false);
  assert.equal(
    validateIpcCall(
      channels.browserPlace,
      'send',
      f.mainEvent,
      [{ viewId: 'local|v1', rect: { x: 0, y: 0, width: 500, height: 400 } }],
      f.policy,
    ).ok,
    true,
  );
  assert.equal(validateIpcCall(channels.browserPlace, 'send', f.mainEvent, [{ viewId: 'local|v1', rect: null }], f.policy).ok, true);
  assert.equal(
    validateIpcCall(
      channels.browserPlace,
      'send',
      f.mainEvent,
      [{ viewId: 'local|v1', rect: { x: 0, y: 0, width: -1, height: 10 } }],
      f.policy,
    ).ok,
    false,
  );
  const clear = { profileId: 'work', digest: 'a'.repeat(64), rev: 0 };
  for (const target of ['', clear]) {
    assert.equal(validateIpcCall(channels.profilesClearData, 'call', f.mainEvent, [target], f.policy).ok, true);
    assert.equal(validateIpcCall(channels.profilesClearData, 'call', f.mainEvent, f.forChild(target), f.policy).ok, false);
  }
  for (const target of ['work', { ...clear, digest: 'bad' }, { ...clear, rev: -1 }])
    assert.equal(validateIpcCall(channels.profilesClearData, 'call', f.mainEvent, [target], f.policy).ok, false);
  const removal = { profileId: 'work', removalId: 'a'.repeat(64) };
  assert.deepEqual(validateIpcCall(channels.profilesDeletePartition, 'call', f.mainEvent, f.forChild(removal), f.policy), {
    ok: false,
    code: 'window_not_allowed',
  });
  assert.equal(validateIpcCall(channels.profilesDeletePartition, 'call', f.mainEvent, [removal], f.policy).ok, true);
  for (const invalid of ['work', { ...removal, removalId: 'bad' }, { ...removal, profileId: '../work' }, { ...removal, extra: true }])
    assert.equal(validateIpcCall(channels.profilesDeletePartition, 'call', f.mainEvent, [invalid], f.policy).ok, false);
  assert.equal(validateIpcCall(channels.profilesDeletePartition, 'call', f.mainEvent, ['../escape'], f.policy).ok, false);
  assert.equal(
    validateIpcCall(channels.vscodeOpen, 'call', f.mainEvent, [{ viewId: 'local|c1', machineId: 'local', folder: '/tmp' }], f.policy).ok,
    true,
  );
  assert.equal(
    validateIpcCall(channels.vscodeOpen, 'call', f.mainEvent, [{ viewId: 'local|c1', machineId: 'bad id' }], f.policy).ok,
    false,
  );
});

test('createIpcRouter guards ipcMain listeners, rejects unlisted/duplicate registrations, and tracks completeness', async () => {
  const f = ipcFixture({ mode: 'local', platform: 'darwin' });
  const handles = new Map<string, (event: IpcEventLike, ...args: unknown[]) => unknown>();
  const ons = new Map<string, (event: IpcEventLike, ...args: unknown[]) => void>();
  const fakeIpc: IpcMainLike = {
    handle(channel, listener) {
      handles.set(channel, listener);
    },
    on(channel, listener) {
      ons.set(channel, listener);
    },
  };
  const router = createIpcRouter(fakeIpc, f.policy);

  // Unlisted and wrong-kind registrations throw immediately.
  assert.throws(() => router.handle('desktop:unlisted' as never, async () => false), /unlisted IPC call endpoint/);
  assert.throws(() => router.on('menu.command' as never, () => {}), /unlisted IPC send endpoint/);

  let unsavedCalls = 0;
  let lastUnsaved = -1;
  router.on('closeConfirm.setUnsaved', (_ctx, count) => {
    unsavedCalls++;
    lastUnsaved = count;
  });
  assert.throws(() => router.on('closeConfirm.setUnsaved', () => {}), /duplicate IPC handler/);

  let overMainCalls = 0;
  router.handle('windows.isOverMain', (_ctx, pt) => {
    overMainCalls++;
    return pt.x > 0 && pt.y > 0;
  });

  // Guarded ipcMain.on drops invalid senders and out-of-range params without calling the handler.
  ons.get(channels.unsaved)!(f.mainSubframeEvent, 5);
  ons.get(channels.unsaved)!(f.mainEvent, 99999);
  assert.equal(unsavedCalls, 0);
  ons.get(channels.unsaved)!(f.mainEvent, 3);
  assert.equal(unsavedCalls, 1);
  assert.equal(lastUnsaved, 3);

  // Guarded ipcMain.handle returns endpoint fallback on denial without invoking handler.
  assert.equal(await handles.get(channels.windowIsOverMain)!(f.mainEvent, { x: 10, y: 20 }), false);
  assert.equal(overMainCalls, 0);
  assert.equal(await handles.get(channels.windowIsOverMain)!(f.mainEvent, ...f.forChild({ x: 10, y: 20 })), true);
  assert.equal(overMainCalls, 1);

  // Direct dispatch rejects unlisted channels even from a valid main window.
  assert.deepEqual(await router.dispatch('desktop:not-in-contract', 'call', f.mainEvent), {
    allowed: false,
    code: 'unlisted_channel',
  });
  const remaining = router.missingEndpoints();
  assert.ok(remaining.length > 0);
  // Registering every remaining inbound endpoint empties missingEndpoints().
  for (const ep of HOST_ENDPOINT_LIST) {
    if (!remaining.includes(ep.name as never)) continue;
    if (ep.kind === 'call') router.handle(ep.name as never, async () => ('fallback' in ep ? ep.fallback : undefined) as never);
    else if (ep.kind === 'send') router.on(ep.name as never, () => {});
  }
  assert.deepEqual(router.missingEndpoints(), []);
});

test('plugin IPC endpoints share main-process validation, scope registration per plugin, and track installed plugins only', async () => {
  const sampleEndpoints = {
    ping: {
      name: 'sample.ping',
      channel: 'desktop:plugin:sample:ping',
      kind: 'call',
      windows: MAIN_ONLY,
      modes: LOCAL_ONLY,
      platforms: MAC_ONLY,
      params: intRangeSchema(1, 10),
      result: booleanSchema,
      fallback: false,
    },
    stop: {
      name: 'sample.stop',
      channel: 'desktop:plugin:sample:stop',
      kind: 'send',
      windows: MAIN_ONLY,
      modes: ALL_MODES,
      params: voidSchema,
    },
  } as const satisfies Record<string, EndpointSpec<unknown, unknown>>;

  const makeRouter = (
    opts: { mode?: HostMode; platform?: HostPlatform } = {},
    plugins: Record<string, Record<string, EndpointSpec<unknown, unknown>>> = { sample: sampleEndpoints },
  ) => {
    const f = ipcFixture(opts);
    const handles = new Map<string, (event: IpcEventLike, ...args: unknown[]) => unknown>();
    const ons = new Map<string, (event: IpcEventLike, ...args: unknown[]) => void>();
    const fakeIpc: IpcMainLike = {
      handle(channel, listener) {
        handles.set(channel, listener);
      },
      on(channel, listener) {
        ons.set(channel, listener);
      },
    };
    return { f, handles, ons, router: createIpcRouter(fakeIpc, f.policy, plugins) };
  };

  // Without sample installed, missingEndpoints() covers core endpoints only (no absent plugin errors).
  const withoutPlugin = makeRouter({}, {});
  assert.equal(withoutPlugin.router.missingEndpoints().includes('sample.ping'), false);
  assert.throws(() => withoutPlugin.router.plugin('sample').handle('ping', () => true), /unlisted IPC call endpoint/);

  // With sample installed, missingEndpoints() includes sample's endpoints until registered.
  const { f, handles, router } = makeRouter({ mode: 'local', platform: 'darwin' });
  assert.ok(router.missingEndpoints().includes('sample.ping'));
  assert.ok(router.missingEndpoints().includes('sample.stop'));

  // Plugin registrar cannot register undeclared endpoints, core endpoints, or another plugin's endpoints.
  const sampleIpc = router.plugin<typeof sampleEndpoints>('sample');
  assert.throws(() => sampleIpc.handle('undeclared' as never, () => true as never), /unlisted IPC call endpoint/);
  assert.throws(() => sampleIpc.handle('metrics.sample' as never, () => [] as never), /unlisted IPC call endpoint/);
  assert.throws(() => router.plugin('other').handle('ping', () => true), /unlisted IPC call endpoint/);

  let pingCalls = 0;
  sampleIpc.handle('ping', (_ctx, n) => {
    pingCalls++;
    return n > 5;
  });
  let stops = 0;
  sampleIpc.on('stop', () => {
    stops++;
  });
  assert.equal(router.missingEndpoints().includes('sample.ping'), false);
  assert.equal(router.missingEndpoints().includes('sample.stop'), false);

  // Guarded plugin handle enforces sender, window, params, and returns fallback on denial.
  assert.equal(await handles.get('desktop:plugin:sample:ping')!(f.mainEvent, ...f.forChild(7)), false);
  assert.equal(await handles.get('desktop:plugin:sample:ping')!(f.mainSubframeEvent, 7), false);
  assert.equal(await handles.get('desktop:plugin:sample:ping')!(f.mainEvent, 99), false);
  assert.equal(await handles.get('desktop:plugin:sample:ping')!(f.mainEvent, 7, 'extra'), false);
  assert.equal(pingCalls, 0);
  assert.equal(await handles.get('desktop:plugin:sample:ping')!(f.mainEvent, 7), true);
  assert.equal(pingCalls, 1);

  // Undeclared plugin channels are rejected.
  assert.deepEqual(await router.dispatch('desktop:plugin:sample:undeclared', 'call', f.mainEvent), {
    allowed: false,
    code: 'unlisted_channel',
  });
  assert.deepEqual(await router.dispatch('desktop:plugin:sample:stop', 'send', f.mainEvent), { allowed: true });
  assert.equal(stops, 1);

  // Remote mode and non-macOS platforms are rejected via the same validation path.
  const remote = makeRouter({ mode: 'remote', platform: 'darwin' });
  remote.router.plugin<typeof sampleEndpoints>('sample').handle('ping', () => true);
  assert.deepEqual(await remote.router.dispatch('desktop:plugin:sample:ping', 'call', remote.f.mainEvent, 7), {
    allowed: false,
    code: 'mode_not_allowed',
  });

  const linux = makeRouter({ mode: 'local', platform: 'linux' });
  linux.router.plugin<typeof sampleEndpoints>('sample').handle('ping', () => true);
  assert.deepEqual(await linux.router.dispatch('desktop:plugin:sample:ping', 'call', linux.f.mainEvent, 7), {
    allowed: false,
    code: 'platform_not_allowed',
  });
});
