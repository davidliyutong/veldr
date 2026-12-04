import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  MessageChannelMain,
  nativeTheme,
  net,
  Notification,
  powerMonitor,
  safeStorage,
  screen,
  session,
  shell,
  systemPreferences,
  WebContentsView,
  type BaseWindow,
  type BrowserWindowConstructorOptions,
  type Session,
  type WebContents,
  type WebContentsViewConstructorOptions,
} from 'electron';
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { electronPort, refuseChannel, type ElectronPort } from '../../backend/hosts/desktop/bridge';
import registry from '../../spec/generated/registry.json';
import tokens from '../../spec/tokens.json';
import { APP_NAME, APP_SLUG } from '../../web/src/brand';
import {
  isWebAppIcon,
  type CloseReason,
  type HubPairProgress,
  type OpenedFolders,
  type OpenTabWindowOptions,
  type ReparentTarget,
  type WebAppIconUpdate,
} from '../../web/src/host/contract';
import { detectLocale, translate } from '../../web/src/i18n';
import type { MessageKey } from '../../web/src/i18n/en';
import { channels } from './bridge';
import { BrowserCdpController } from './browserCdp';
import { BrowserExtractor } from './browserExtractor';
import {
  BrowserHost,
  buildBrowserViewOptions,
  type BrowserHostWindowLike,
  type BrowserSessionLike,
  type BrowserWebContentsLike,
  type BrowserWebContentsViewLike,
} from './browserHost';
import { DesktopBrowserBridge } from './hubBridge';
import { closeGuard, type CloseGuard } from './closeGuard';
import { hubSwitch } from './hubSwitch';
import {
  clampWindowBounds,
  DETACHED_COMMANDS,
  DETACHED_MIN_HEIGHT,
  DETACHED_MIN_WIDTH,
  detachedWindowUrl,
  MAX_DETACHED_WINDOWS,
  menuDisabledFor,
  nextQuitTarget,
  pointInBounds,
  type QuitWindow,
} from './detached';
import { createIpcRouter, type ResolvedIpcSender } from './ipcContract';
import {
  channelHead,
  HubHost,
  hubEnv,
  hubInstance,
  DesktopError,
  ENV_PREFIX,
  isChannelId,
  nodeInstance,
  resolveRtcBin,
  stdioChild,
  userHome,
  verifyKey,
  type HubSpawner,
} from './hub';
import { enclaveFor, helperPath, helperRunner, runBounded } from './enclave';
import { FolderQueue } from './folders';
import { followHub, type ShellSettings } from './follow';
import { DEFAULT_MATERIAL, materialsFor, TRANSPARENT, windowMaterial } from './material';
import { hapticPath, hapticsFor, loadHaptic } from './haptics';
import { menuCommands, menuTemplate, parseDisabled, type Binding } from './menu';
import { createNotifications } from './notifications';
import { APP_ORIGIN, parseRemoteHubOrigin, remoteHubOrigin, remoteHubPartition } from './origin';
import { APP_ID, hubResources, foldersOf, keyPlatform, quitsWithLastWindow, type Platform } from './platform';
import {
  allowPermission,
  APP_PARTITION,
  applyBrowserSwitches,
  appWindowPreferences,
  blocksWebAuthn,
  BROWSER_PARTITION,
  browserUserAgents,
  DEFAULT_BROWSER_USER_AGENT_MODE,
  detachedWindowPreferences,
  hostResolver,
  isExternal,
  isInternal,
  isTrustedTopFrame,
  mainWindowPreferences,
} from './policy';
import {
  createDevHubRestarter,
  createViteProxy,
  enforceDebugPort,
  readDevToolsEndpoint,
  resolveDevMode,
  watchBackendSources,
} from './devMode';
import { formatRemoteAgentNotification, isKnownAddressKind, RemoteHubManager } from './hubs';
import { serveApp, serveRemoteHub, windowChannelHead } from './protocol';
import { RemoteBrowserLinks } from './remoteBrowser';
import { RemoteForwardsManager } from './remoteForwards';
import { RemoteWindowRouter } from './remoteRouter';
import { RemoteVaultRouter } from './remoteVault';
import { bundleOf, privacyActions, terminalCoreExecutable } from './privacy';
import { applyScreenshotSwitches, applyScreenshotWindow, resolveScreenshotMode, screenshotWindowOptions } from './screenshotMode';
import { sameBindings, startupGate, type StartupGate } from './startup';
import { macTrafficLightPosition, windowFrameOptions } from './titlebar';
import { codeIdentity, instanceFiles, KEYCHAIN_RECORD, keychainMigration, runTool, safeStorageItem, securityKeychain } from './keychain';
import { UNLOCK_FILE, unlockStore, type Prepared } from './unlockStore';
import { verifier, type Verifier } from './verify';
import {
  DEFAULT_LOCAL_HUB_ID,
  VscodeHost,
  type VscodeHostWindowLike,
  type VscodeSessionLike,
  type VscodeWebContentsLike,
  type VscodeWebContentsViewLike,
} from './vscodeHost';
import { electronIconFetcher, WebAppIcons } from './webAppIcons';
import { FaviconCache, ProfileWhitelist } from './webApps';
import { helloFor, helloKeysFor, HELLO_TIMEOUT_MS, POWERSHELL_ARGS, powershellPath, type RunPowerShell } from './windowsHello';

const platform = process.platform as Platform;
app.setName(APP_NAME);
// Windows shows the notifications of an app under its AppUserModelID, the
// one its installer gives the Start menu shortcut.
if (platform === 'win32') app.setAppUserModelId(APP_ID);
app.enableSandbox();
applyBrowserSwitches(app.commandLine, platform);
// Electron's own user agent (with the app's name and Electron/…), which the
// app's own windows keep; the app-wide fallback becomes the browser views'
// standard one, the user agent of what Electron gives no session's (window.open
// popups, workers), so that a browser session's pages all say one (policy.ts).
const electronUserAgent = app.userAgentFallback;
const browserAgents = browserUserAgents(electronUserAgent, APP_NAME, APP_SLUG);
app.userAgentFallback = browserAgents[DEFAULT_BROWSER_USER_AGENT_MODE];
const screenshotMode = resolveScreenshotMode({
  env: process.env,
  argv: process.argv,
  commandLine: app.commandLine,
  envPrefix: ENV_PREFIX,
});
applyScreenshotSwitches(screenshotMode, app.commandLine);
const debugPort = enforceDebugPort({ isPackaged: app.isPackaged, argv: process.argv, commandLine: app.commandLine });
if (debugPort.kind === 'rejected') {
  process.stderr.write(`${APP_SLUG}: ${debugPort.reason}\n`);
  app.exit(1);
}
const devValue = process.env[`${ENV_PREFIX}DESKTOP_DEV`];
const dev = !app.isPackaged || !!devValue;
// The hub's instance; a name refused is reported once the app is ready.
let instance: string | DesktopError;
try {
  instance = hubInstance(dev, devValue);
} catch (error) {
  instance = error as DesktopError;
}
// Each instance has its own profile and single-instance lock (`dev`'s ends
// in -dev); an explicit --user-data-dir (isolated smoke tests) takes the
// place of both.
if (!app.commandLine.hasSwitch('user-data-dir')) {
  const suffix = typeof instance === 'string' && instance !== 'desktop' ? `-${instance}` : dev ? '-dev' : '';
  app.setPath('userData', join(app.getPath('appData'), `${APP_SLUG}-desktop${suffix}`));
}
// The arguments before the ones the user gave: the executable, and the
// app's directory when Electron runs it unpackaged.
const leadingArgs = process.defaultApp ? 2 : 1;

// The hub, once the app is ready (hub.ts).
let hub: HubHost | undefined;
let profileWhitelist: ProfileWhitelist | undefined;
let webAppIcons: WebAppIcons | undefined;
let browserHost: BrowserHost | undefined;
let browserCdp: BrowserCdpController | undefined;
let desktopBrowserBridge: DesktopBrowserBridge | undefined;
let remoteBrowserLinks: RemoteBrowserLinks | undefined;
let vscodeHost: VscodeHost | undefined;
let remoteHubs: RemoteHubManager | undefined;
let remoteForwards: RemoteForwardsManager | undefined;
let remoteVault: RemoteVaultRouter | undefined;
let devViteOrigin: string | undefined;
const remoteRouters = new Map<string, RemoteWindowRouter>();
const managedBrowserSessions = new WeakSet<Session>();
const managedVscodeSessions = new WeakSet<Session>();
const configuredHubSessions = new WeakSet<Session>();
const sessionOrigins = new WeakMap<Session, { origin: string; partition: string }>();
const rawViews = new WeakMap<object, WebContentsView>();
const windowAdapters = new WeakMap<BrowserWindow, BrowserHostWindowLike & VscodeHostWindowLike>();
const browserSessionAdapters = new WeakMap<Session, BrowserSessionLike>();
const vscodeSessionAdapters = new WeakMap<Session, VscodeSessionLike>();
const browserContentsAdapters = new WeakMap<WebContents, BrowserWebContentsLike>();
const vscodeContentsAdapters = new WeakMap<WebContents, VscodeWebContentsLike>();

let mainWindow: BrowserWindow | undefined;
let mainHubId: string = DEFAULT_LOCAL_HUB_ID;
let switchingMainWindow = false;
// The main window's page asks about unsaved changes before it closes.
let guard: CloseGuard | undefined;
interface DetachedEntry {
  key: string;
  hubId: string;
  win: BrowserWindow;
  guard: CloseGuard;
  docking: boolean;
  dockTimer?: ReturnType<typeof setTimeout>;
}
// Standalone detached tab windows (keyed by `${m}\n${pane}`), each with its own close guard.
const detachedWindows = new Map<string, DetachedEntry>();

const MAIN_WINDOW_ID = 'main';
const detachedWindowId = (key: string) => `detached:${key}`;

function windowOriginFor(hubId: string): string {
  return hubId === DEFAULT_LOCAL_HUB_ID ? origin : remoteHubOrigin(hubId);
}

function windowPartitionFor(hubId: string): string {
  return hubId === DEFAULT_LOCAL_HUB_ID ? APP_PARTITION : remoteHubPartition(hubId);
}

function windowModeFor(hubId: string): 'local' | 'remote' {
  return hubId === DEFAULT_LOCAL_HUB_ID ? 'local' : 'remote';
}

/** The hub whose window windowId is (the views in it are that hub's). */
function hubOfWindow(windowId: string): string | undefined {
  if (windowId === MAIN_WINDOW_ID) return mainHubId;
  if (windowId.startsWith('detached:')) return detachedWindows.get(windowId.slice('detached:'.length))?.hubId;
  return undefined;
}

function hubIdOf(ctx: ResolvedIpcSender<DetachedEntry>): string {
  return ctx.window === 'detached' && ctx.detached ? ctx.detached.hubId : mainHubId;
}

function installWindowPermissions(ses: Session, winOrigin: string): void {
  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    const ok = allowPermission(permission, details.requestingUrl, contents.getURL(), winOrigin, details);
    if (!ok) {
      callback(false);
      return;
    }
    if (permission === 'media' && platform === 'darwin') {
      void systemPreferences
        .askForMediaAccess('microphone')
        .then((granted) => callback(granted))
        .catch(() => callback(false));
      return;
    }
    callback(true);
  });
  ses.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    return allowPermission(permission, details.requestingUrl || requestingOrigin, contents?.getURL() || '', winOrigin, details);
  });
}

function ensureRemoteHubRouter(hubId: string): RemoteWindowRouter | undefined {
  if (!hub || !remoteHubs || hubId === DEFAULT_LOCAL_HUB_ID) return undefined;
  let router = remoteRouters.get(hubId);
  if (!router) {
    router = new RemoteWindowRouter({
      hubId,
      localHub: hub,
      remote: remoteHubs,
      portOf: (end) => electronPort(end as ElectronPort),
    });
    remoteRouters.set(hubId, router);
  }
  const part = remoteHubPartition(hubId);
  const ses = session.fromPartition(part);
  if (!configuredHubSessions.has(ses)) {
    configuredHubSessions.add(ses);
    const hubOrigin = remoteHubOrigin(hubId);
    sessionOrigins.set(ses, { origin: hubOrigin, partition: part });
    serveRemoteHub(ses, router, hubOrigin, devViteOrigin ? { devProxy: createViteProxy(devViteOrigin) } : undefined);
    installWindowPermissions(ses, hubOrigin);
  }
  return router;
}

function broadcastHubStatus(ev: Parameters<NonNullable<ConstructorParameters<typeof RemoteHubManager>[0]['onStatus']>>[0]): void {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channels.hubsStatus, { ...ev, activeHubId: mainHubId });
  }
}

function broadcastPairProgress(p: HubPairProgress): void {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channels.hubsPairProgress, p);
  }
}

function broadcastForwardsChanged(
  ev: Parameters<NonNullable<ConstructorParameters<typeof RemoteForwardsManager>[0]['onChanged']>>[0],
): void {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed() && mainHubId === ev.hubId) {
    mainWindow.webContents.send(channels.forwardsChanged, ev);
  }
  for (const entry of detachedWindows.values()) {
    if (!entry.win.isDestroyed() && !entry.win.webContents.isDestroyed() && entry.hubId === ev.hubId) {
      entry.win.webContents.send(channels.forwardsChanged, ev);
    }
  }
}

/** Whether the main window may show hubId now. */
function canShowHub(hubId: string): boolean {
  if (!serving || quitting || reportingError) return false;
  if (hubId === DEFAULT_LOCAL_HUB_ID) return true;
  const rec = remoteHubs?.store.get(hubId);
  return !!rec && isKnownAddressKind(rec.address);
}

/** The close guards of the windows a hub switch replaces. */
function switchedGuards(): CloseGuard[] {
  const out: CloseGuard[] = [];
  for (const entry of detachedWindows.values()) if (!entry.win.isDestroyed()) out.push(entry.guard);
  if (mainWindow && !mainWindow.isDestroyed() && guard) out.push(guard);
  return out;
}

// The page's switches ask its windows' pages about unsaved changes first
// (hubSwitch.ts); a removed hub's windows go without asking (onRemoved).
const hubSwitcher = hubSwitch({
  canSwitch: canShowHub,
  current: () => (mainWindow && !mainWindow.isDestroyed() ? mainHubId : undefined),
  guards: switchedGuards,
  replace: switchMainWindowHub,
});

/** Replaces the main window (and closes the detached tab windows) with
 * targetHubId's, without asking their pages: callers ask first
 * (hubSwitcher), or the hub they show is gone. */
function switchMainWindowHub(targetHubId: string): boolean {
  if (!canShowHub(targetHubId)) return false;
  if (targetHubId !== DEFAULT_LOCAL_HUB_ID) ensureRemoteHubRouter(targetHubId);
  if (targetHubId === mainHubId && mainWindow && !mainWindow.isDestroyed()) return true;

  // Close detached windows belonging to the previous Hub before switching partitions.
  for (const entry of [...detachedWindows.values()]) {
    if (!entry.win.isDestroyed()) entry.win.destroy();
  }
  const prevWin = mainWindow;
  const prevBounds = prevWin && !prevWin.isDestroyed() ? prevWin.getBounds() : undefined;
  const prevMax = prevWin && !prevWin.isDestroyed() ? prevWin.isMaximized() : false;

  // Release native views and session attachment owned by the previous main window
  // before overwriting `mainWindow` with the new partition's window.
  browserHost?.destroyWindow(MAIN_WINDOW_ID);
  vscodeHost?.destroyWindow(MAIN_WINDOW_ID);
  folders.takenBy(undefined);
  notifications.takenBy(undefined);
  notifications.setBadgeCount(0);
  remoteHubs?.detachWindow(MAIN_WINDOW_ID);

  mainHubId = targetHubId;
  if (targetHubId !== DEFAULT_LOCAL_HUB_ID) {
    remoteHubs?.attachWindow(MAIN_WINDOW_ID, targetHubId);
  }

  switchingMainWindow = true;
  try {
    createWindow({ bounds: prevBounds, maximized: prevMax });
  } finally {
    switchingMainWindow = false;
  }
  // Destroy the replaced window on the next turn so an active `ipcMain.handle`
  // (`hubs.switchWindowHub`) resolves cleanly back to the caller first.
  if (prevWin && !prevWin.isDestroyed()) {
    setImmediate(() => {
      if (!prevWin.isDestroyed()) prevWin.destroy();
    });
  }
  return true;
}

function windowIdOf(ctx: ResolvedIpcSender<DetachedEntry>): string {
  return ctx.window === 'detached' && ctx.detached ? detachedWindowId(ctx.detached.key) : MAIN_WINDOW_ID;
}

function resolveTargetWindowId(callerWindowId: string, target: ReparentTarget): string {
  if (target.window === 'main') return MAIN_WINDOW_ID;
  if (target.window === 'self') return callerWindowId;
  return detachedWindowId(`${target.m}\n${target.pane}`);
}

function adaptHostWindow(id: string, win: BrowserWindow): BrowserHostWindowLike & VscodeHostWindowLike {
  let adapted = windowAdapters.get(win);
  if (!adapted) {
    adapted = {
      id,
      isDestroyed: () => win.isDestroyed(),
      getScaleFactor: () => (win.isDestroyed() || win.webContents.isDestroyed() ? 1 : win.webContents.getZoomFactor()),
      addChildView(view) {
        const raw = rawViews.get(view);
        if (raw && !win.isDestroyed()) win.contentView.addChildView(raw);
      },
      removeChildView(view) {
        const raw = rawViews.get(view);
        if (raw && !win.isDestroyed()) win.contentView.removeChildView(raw);
      },
      focusContents() {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.focus();
      },
      send(channel, payload) {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
      },
    };
    windowAdapters.set(win, adapted);
  }
  return adapted;
}

function getHostWindow(windowId: string): (BrowserHostWindowLike & VscodeHostWindowLike) | undefined {
  if (windowId === MAIN_WINDOW_ID) {
    return mainWindow && !mainWindow.isDestroyed() ? adaptHostWindow(MAIN_WINDOW_ID, mainWindow) : undefined;
  }
  if (!windowId.startsWith('detached:')) return undefined;
  const entry = detachedWindows.get(windowId.slice('detached:'.length));
  return entry && !entry.win.isDestroyed() ? adaptHostWindow(windowId, entry.win) : undefined;
}

function adaptBrowserContents(wc: WebContents): BrowserWebContentsLike {
  let adapted = browserContentsAdapters.get(wc);
  if (!adapted) {
    adapted = {
      isDestroyed: () => wc.isDestroyed(),
      isCurrentlyAudible: () => !wc.isDestroyed() && wc.isCurrentlyAudible(),
      isDevToolsOpened: () => !wc.isDestroyed() && wc.isDevToolsOpened(),
      debugger: wc.debugger,
      loadURL: (url) => wc.loadURL(url),
      getURL: () => (wc.isDestroyed() ? '' : wc.getURL()),
      getTitle: () => (wc.isDestroyed() ? '' : wc.getTitle()),
      canGoBack: () => !wc.isDestroyed() && wc.navigationHistory.canGoBack(),
      canGoForward: () => !wc.isDestroyed() && wc.navigationHistory.canGoForward(),
      goBack: () => {
        if (!wc.isDestroyed()) wc.navigationHistory.goBack();
      },
      goForward: () => {
        if (!wc.isDestroyed()) wc.navigationHistory.goForward();
      },
      reload: () => {
        if (!wc.isDestroyed()) wc.reload();
      },
      stop: () => {
        if (!wc.isDestroyed()) wc.stop();
      },
      focus: () => {
        if (!wc.isDestroyed()) wc.focus();
      },
      close: () => {
        if (!wc.isDestroyed()) wc.close();
      },
      setUserAgent: (ua) => {
        if (!wc.isDestroyed()) wc.setUserAgent(ua);
      },
      openDevTools: (opts) => {
        if (!wc.isDestroyed()) wc.openDevTools(opts);
      },
      findInPage: (text, opts) => (wc.isDestroyed() ? 0 : wc.findInPage(text, opts)),
      stopFindInPage: (action) => {
        if (!wc.isDestroyed()) wc.stopFindInPage(action);
      },
      executeJavaScriptInIsolatedWorld: (worldId, scripts, userGesture) =>
        wc.isDestroyed()
          ? Promise.reject(new Error('webContents destroyed'))
          : wc.executeJavaScriptInIsolatedWorld(
              worldId,
              scripts.map((s) => ({ code: s.code, ...(s.url ? { url: s.url } : {}) })),
              userGesture,
            ),
      setWindowOpenHandler: (handler) => wc.setWindowOpenHandler(handler),
      on: ((event: string, listener: (...args: unknown[]) => void) => {
        wc.on(event as never, listener as never);
      }) as BrowserWebContentsLike['on'],
      off: (event: string, listener: (...args: unknown[]) => void) => {
        wc.off(event as never, listener as never);
      },
    };
    browserContentsAdapters.set(wc, adapted);
  }
  return adapted;
}

function adaptBrowserSession(ses: Session): BrowserSessionLike {
  managedBrowserSessions.add(ses);
  let adapted = browserSessionAdapters.get(ses);
  if (!adapted) {
    adapted = {
      getUserAgent: () => ses.getUserAgent(),
      setUserAgent: (ua) => ses.setUserAgent(ua),
      setPermissionRequestHandler: (handler) => ses.setPermissionRequestHandler(handler),
      setPermissionCheckHandler: (handler) => ses.setPermissionCheckHandler(handler),
      onHeadersReceived: (listener) => ses.webRequest.onHeadersReceived((details, callback) => listener(details, callback)),
      onWillDownload: (listener) => {
        ses.on('will-download', (_ev, item, wc) => listener(item, adaptBrowserContents(wc)));
      },
      fetch: (url, init) => ses.fetch(url, init),
      clearStorageData: () => ses.clearStorageData(),
      clearCache: () => ses.clearCache(),
    };
    browserSessionAdapters.set(ses, adapted);
  }
  return adapted;
}

function adaptBrowserView(raw: WebContentsView): BrowserWebContentsViewLike {
  const wrapper: BrowserWebContentsViewLike = {
    webContents: adaptBrowserContents(raw.webContents),
    rawWebContents: raw.webContents,
    setBounds: (rect) => raw.setBounds(rect),
    setVisible: (visible) => raw.setVisible(visible),
  };
  rawViews.set(wrapper, raw);
  return wrapper;
}

function adaptVscodeContents(wc: WebContents): VscodeWebContentsLike {
  let adapted = vscodeContentsAdapters.get(wc);
  if (!adapted) {
    adapted = {
      isDestroyed: () => wc.isDestroyed(),
      isCurrentlyAudible: () => !wc.isDestroyed() && wc.isCurrentlyAudible(),
      isDevToolsOpened: () => !wc.isDestroyed() && wc.isDevToolsOpened(),
      debugger: wc.debugger,
      loadURL: (url) => wc.loadURL(url),
      getURL: () => (wc.isDestroyed() ? '' : wc.getURL()),
      focus: () => {
        if (!wc.isDestroyed()) wc.focus();
      },
      close: () => {
        if (!wc.isDestroyed()) wc.close();
      },
      setZoomFactor: (factor) => {
        if (!wc.isDestroyed()) wc.setZoomFactor(factor);
      },
      setWindowOpenHandler: (handler) => wc.setWindowOpenHandler(handler),
      on: ((event: string, listener: (...args: unknown[]) => void) => {
        wc.on(event as never, listener as never);
      }) as VscodeWebContentsLike['on'],
    };
    vscodeContentsAdapters.set(wc, adapted);
  }
  return adapted;
}

function adaptVscodeSession(ses: Session): VscodeSessionLike {
  managedVscodeSessions.add(ses);
  let adapted = vscodeSessionAdapters.get(ses);
  if (!adapted) {
    adapted = {
      protocol: ses.protocol,
      fetch: (req, init) => ses.fetch(req, init),
      setPermissionRequestHandler: (handler) => ses.setPermissionRequestHandler(handler),
      setPermissionCheckHandler: (handler) => ses.setPermissionCheckHandler(handler),
      onWillDownload: (listener) => {
        ses.on('will-download', (_ev, item, wc) => listener(item, adaptVscodeContents(wc)));
      },
    };
    vscodeSessionAdapters.set(ses, adapted);
  }
  return adapted;
}

function adaptVscodeView(raw: WebContentsView): VscodeWebContentsViewLike {
  const wrapper: VscodeWebContentsViewLike = {
    webContents: adaptVscodeContents(raw.webContents),
    setBounds: (rect) => raw.setBounds(rect),
    setVisible: (visible) => raw.setVisible(visible),
  };
  rawViews.set(wrapper, raw);
  return wrapper;
}

function detachedForContents(contents: WebContents) {
  for (const entry of detachedWindows.values()) {
    if (!entry.win.isDestroyed() && entry.win.webContents === contents) return entry;
  }
  return undefined;
}

function detachedForWindow(win: BaseWindow | undefined) {
  if (!win) return undefined;
  for (const entry of detachedWindows.values()) {
    if (!entry.win.isDestroyed() && entry.win === win) return entry;
  }
  return undefined;
}

function trackedQuitWindows(): QuitWindow<BrowserWindow>[] {
  const out: QuitWindow<BrowserWindow>[] = [];
  for (const entry of detachedWindows.values()) {
    if (!entry.win.isDestroyed()) out.push({ window: entry.win, kind: 'detached', unsaved: entry.guard.hasUnsaved() });
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    out.push({ window: mainWindow, kind: 'main', unsaved: guard?.hasUnsaved() ?? false });
  }
  return out;
}

function hasOpenTrackedWindow(): boolean {
  return trackedQuitWindows().length > 0;
}
// The origin of the app's pages, which only its session serves.
const origin = APP_ORIGIN;
// The hub served once: windows may open.
let serving = false;
// Coordinates parallel hub startup and first window paint (startup.ts).
let bootGate: StartupGate | undefined;
let quitting = false;
// Quit was chosen while tracked windows were open: they close sequentially (dirty first).
let quitAfterClose = false;
let quitTarget: BrowserWindow | undefined;
let stopped = false;
let systemShutdown = false;
let reportingError = false;
let stopFollowing = () => {};
let stopDevWatch = () => {};
// The keybindings of this platform: its defaults until the hub's are read.
const keys = keyPlatform(platform);
let bindings = registry.keybindings[keys] as Binding[];
// appearance.language: "auto" follows the system's languages.
let language = 'auto';
// window.zoom as a factor: the main window's zoom, which Chromium keeps per
// origin, so the app's other windows (program windows, VS Code's own) share
// it. The setting is the only place it is kept.
let zoomFactor = 1;
// appearance.uiFontSize in CSS pixels: paired with zoomFactor to keep the
// macOS traffic lights vertically centered in the integrated header row.
let uiFontSize = tokens.font.root;
// window.material: what the windows show behind their pages (material.ts).
let material = DEFAULT_MATERIAL;
// The commands whose menu items are disabled, as the main page last said.
let mainDisabled = new Set<string>();

function cancelQuit() {
  quitAfterClose = false;
  quitTarget = undefined;
}

function advanceQuit() {
  if (!quitAfterClose || reportingError) return;
  const next = nextQuitTarget(trackedQuitWindows());
  if (!next) {
    quitTarget = undefined;
    app.quit();
    return;
  }
  quitTarget = next.window;
  next.window.close();
}
// Folders opened with the app, until the page takes them.
const folders = new FolderQueue();
// Native OS notifications (Electron Notification API), queued click routing.
const notifications = createNotifications({
  isSupported: () => Notification.isSupported(),
  create: (opts) => new Notification(opts),
  showMain,
  setBadgeCount: (count) => {
    app.setBadgeCount(count);
    if (platform === 'darwin') app.dock?.setBadge(count > 0 ? String(count) : '');
  },
});

/** macOS: the step that gives safeStorage's keychain item to this build
 * when another build made it, before the vault's unlock store first uses
 * safeStorage (keychain.ts). A development run (Electron's own executable,
 * which rebuilding the app does not change) only records that it made the
 * item, so that a packaged build moves it; an explicit --user-data-dir
 * (isolated runs) leaves the item and the instances' files alone. */
function keychainStep(): (() => Promise<Prepared>) | undefined {
  if (platform !== 'darwin' || app.commandLine.hasSwitch('user-data-dir')) return undefined;
  const appData = app.getPath('appData');
  return keychainMigration({
    move: app.isPackaged,
    safe: safeStorage,
    // The bundle of Contents/MacOS/<executable>, which a restored item trusts.
    keychain: securityKeychain(safeStorageItem(app.getName()), join(process.execPath, '..', '..', '..'), runTool),
    identity: () => codeIdentity(runTool, process.pid),
    own: join(app.getPath('userData'), UNLOCK_FILE),
    files: () => instanceFiles(appData),
    record: join(appData, KEYCHAIN_RECORD),
  });
}

function t(key: MessageKey, vars?: Record<string, string>): string {
  return translate(detectLocale(language === 'auto' ? null : language, app.getPreferredSystemLanguages()), key, vars);
}

function describe(error: unknown): string {
  if (error instanceof DesktopError) return t(error.key) + (error.detail ? ` (${error.detail})` : '');
  return String(error);
}

async function fail(error: unknown) {
  if (reportingError || quitting) return;
  reportingError = true;
  bootGate?.abort();
  console.error(error);
  // Stop before showing a modal dialog, including after a startup timeout.
  stopDevWatch();
  stopFollowing();
  remoteBrowserLinks?.dispose();
  desktopBrowserBridge?.dispose();
  browserCdp?.dispose();
  remoteForwards?.closeAll();
  remoteHubs?.dispose();
  browserHost?.dispose();
  vscodeHost?.dispose();
  if (!serving && mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
  await hub?.stop();
  if (quitting) return;
  await dialog.showMessageBox({
    type: 'error',
    title: APP_NAME,
    message: t('desktop.failed'),
    detail: `${t('desktop.failureHelp')}\n\n${describe(error)}\n${hub?.diagnostics ?? ''}`,
    buttons: [t('desktop.quit')],
  });
  app.quit();
}

function openExternal(url: string) {
  if (isExternal(url)) void shell.openExternal(url).catch(console.error);
}

// Install on every app window (program windows, standalone windows); native
// browser WebContentsViews and isolated VS Code WebContentsViews install their
// own stricter handlers in browserHost.ts / vscodeHost.ts.
app.on('web-contents-created', (_event, contents) => {
  if (managedBrowserSessions.has(contents.session) || managedVscodeSessions.has(contents.session)) return;
  // The app's own windows keep Electron's user agent (the fallback is the browser views').
  contents.setUserAgent(electronUserAgent);
  const info = sessionOrigins.get(contents.session) ?? { origin, partition: APP_PARTITION };
  contents.on('will-navigate', (event, url) => {
    if (!isInternal(url, info.origin)) {
      event.preventDefault();
      openExternal(url);
    }
  });
  contents.on('will-redirect', (event, url, _inPlace, isMainFrame) => {
    if (isMainFrame && !isInternal(url, info.origin)) event.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    // The app's other windows (program windows, standalone windows): its
    // session, and the channels to the hub in each frame.
    if (isInternal(url, info.origin)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: { webPreferences: appWindowPreferences(join(__dirname, 'frames.cjs'), info.partition) },
      };
    }
    openExternal(url);
    return { action: 'deny' };
  });
});

/** Brings the main window forward; on macOS, where closing it leaves the app
 * running, opens it again. */
function showMain() {
  if (!mainWindow) {
    if (serving && !quitting) createWindow();
    return;
  }
  if (!serving) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/** A command of the menu, for the focused app window's page. In a detached tab
 * window, pane/find/zoom/palette commands act on that window and tab.close
 * closes it (running its close guard); in other secondary windows (program
 * windows, standalone VS Code) closing a pane or tab closes that window. */
function runCommand(command: string, focused: BaseWindow | undefined) {
  const det = detachedForWindow(focused);
  if (det) {
    if (command === 'tab.close') {
      det.win.close();
      return;
    }
    if (DETACHED_COMMANDS.has(command)) {
      det.win.webContents.send(channels.command, command);
      return;
    }
  }
  if (focused && focused !== mainWindow && (command === 'pane.close' || command === 'tab.close')) {
    focused.close();
    return;
  }
  if (!mainWindow) return showMain();
  if (!mainWindow.isFocused()) showMain();
  mainWindow.webContents.send(channels.command, command);
}

function effectiveDisabled(): Set<string> {
  const focused = BrowserWindow.getFocusedWindow() ?? undefined;
  return menuDisabledFor(menuCommands(), mainDisabled, !!detachedForWindow(focused));
}

function syncMenuEnabled() {
  const menu = Menu.getApplicationMenu();
  if (!menu) return;
  const eff = effectiveDisabled();
  for (const id of menuCommands()) {
    const item = menu.getMenuItemById(id);
    if (item) item.enabled = !eff.has(id);
  }
}

function buildMenu() {
  const template = menuTemplate(
    bindings,
    APP_NAME,
    t,
    (command) => (_item, focused) => runCommand(command, focused),
    platform,
    effectiveDisabled(),
  );
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** Disables the menu items of the commands the main page says cannot run now. */
function applyDisabled(next: Set<string>) {
  mainDisabled = next;
  syncMenuEnabled();
}

/** Zooms the main window, detached tab windows, and isolated VS Code views to the zoom setting. */
function applyZoom() {
  const apply = (contents: WebContents | undefined) => {
    if (contents && !contents.isDestroyed() && contents.getZoomFactor() !== zoomFactor) contents.setZoomFactor(zoomFactor);
  };
  apply(mainWindow?.webContents);
  for (const entry of detachedWindows.values()) apply(entry.win.webContents);
  vscodeHost?.applyZoom(zoomFactor);
}

/** Keeps the macOS traffic lights vertically centered in the integrated header
 * row as the UI font size or window zoom changes. */
function applyWindowButtons() {
  if (platform === 'darwin' && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setWindowButtonPosition(macTrafficLightPosition(uiFontSize, zoomFactor));
  }
}

// The hub's settings and keybindings: the theme becomes the title bar's and
// native controls' (also when it differs from the system's appearance), the
// language the menu's, the zoom and the material the windows'.
function applySettings(s: ShellSettings) {
  nativeTheme.themeSource = s.theme;
  zoomFactor = s.zoom;
  uiFontSize = s.uiFontSize;
  applyZoom();
  applyWindowButtons();
  const nextMaterial = screenshotMode.disableMaterial ? DEFAULT_MATERIAL : s.material;
  if (nextMaterial !== material) {
    material = nextMaterial;
    if (mainWindow) applyMaterial(mainWindow);
    for (const entry of detachedWindows.values()) applyMaterial(entry.win);
  }
  if (s.language === language) return;
  language = s.language;
  buildMenu();
}

function applyBindings(b: Binding[]) {
  if (sameBindings(bindings, b)) return;
  bindings = b;
  buildMenu();
}

// All desktopShell IPC endpoints go through the allowlisted contract router:
// sender top-level frame + window/mode/platform check, parameter schema & limit
// decoding, and unlisted channel denial (ipcContract.ts, web/src/host/contract.ts).
const ipc = createIpcRouter<DetachedEntry>(ipcMain, {
  origin,
  platform,
  resolveWindow(sender) {
    if (mainWindow && !mainWindow.isDestroyed() && sender === mainWindow.webContents) {
      return { window: 'main', mode: windowModeFor(mainHubId) };
    }
    const det = detachedForContents(sender as WebContents);
    return det ? { window: 'detached', mode: windowModeFor(det.hubId), detached: det } : undefined;
  },
  allowOrigin(frame, mainFrame, resolved) {
    return isTrustedTopFrame(frame, mainFrame, windowOriginFor(hubIdOf(resolved)));
  },
});

ipc.on('menu.setDisabled', (_ctx, value) => {
  const next = parseDisabled(value);
  if (next) applyDisabled(next);
});

ipc.on('closeConfirm.setUnsaved', (ctx, n) => {
  if (ctx.window === 'main') guard?.setUnsaved(n);
  else ctx.detached?.guard.setUnsaved(n);
});

ipc.on('closeConfirm.answer', (ctx, value) => {
  if (ctx.window === 'main') guard?.answer(value);
  else ctx.detached?.guard.answer(value);
});

ipc.handle('windows.openTab', (ctx, req) => openDetachedTabWindow(req, hubIdOf(ctx)));

ipc.on('windows.focusMain', (ctx) => {
  const det = ctx.detached;
  if (det) {
    // Detached window is docking back into main: skip its close guard so
    // window.close() does not steal focus back from mainWindow.
    det.docking = true;
    clearTimeout(det.dockTimer);
    det.dockTimer = setTimeout(() => {
      det.docking = false;
      det.dockTimer = undefined;
    }, 2000);
    showMain();
    return;
  }
  showMain();
});

ipc.handle('windows.isOverMain', (_ctx, { x, y }) => {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return false;
  return pointInBounds(x, y, mainWindow.getBounds());
});

ipc.on('folderQueue.wanted', (ctx, wanted) => {
  const contents = ctx.sender as WebContents;
  folders.takenBy(wanted ? (opened) => contents.send(channels.openFolders, opened) : undefined);
});

ipc.on('titlebar.fullScreenQuery', (ctx) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    (ctx.sender as WebContents).send(channels.fullScreen, mainWindow.isFullScreen());
  }
});

ipc.handle('notifications.supported', () => notifications.supported());
ipc.handle('notifications.show', (_ctx, opts) => notifications.show(opts));
ipc.on('notifications.close', (_ctx, tag) => notifications.close(tag));
ipc.on('notifications.setBadgeCount', (_ctx, count) => notifications.setBadgeCount(count));
ipc.on('notifications.clickWanted', (ctx, wanted) => {
  const contents = ctx.sender as WebContents;
  notifications.takenBy(wanted ? (target) => contents.send(channels.notifyClick, target) : undefined);
});

// Full Disk Access (macOS): the page asks; what opens is the shell's own.
const privacy = privacyActions(
  {
    platform,
    // Looked up at each request: the agent installs it after the app started.
    get executable() {
      return terminalCoreExecutable(
        userHome(process.env, app.getPath('home'), platform),
        typeof instance === 'string' ? nodeInstance(instance) : '',
      );
    },
    bundle: app.isPackaged ? bundleOf(process.execPath) : '',
    pid: process.pid,
    dev,
    log: dev && process.env[`${ENV_PREFIX}DESKTOP_NO_OPEN`] ? (line) => process.stderr.write(`no-open: ${line}\n`) : undefined,
  },
  {
    openExternal: (url) => void shell.openExternal(url).catch(console.error),
    showItemInFolder: (path) => shell.showItemInFolder(path),
    exists: (path) => existsSync(path),
    spawnDetached: (file, args) => spawn(file, args, { detached: true, stdio: 'ignore' }).unref(),
    relaunch: () => app.relaunch(),
    quit: () => app.quit(),
  },
);
ipc.on('fullDiskAccess.open', () => privacy.openFullDiskAccess());
ipc.on('fullDiskAccess.revealTerminalCore', () => privacy.revealTerminalCore());
ipc.on('fullDiskAccess.relaunch', () => privacy.relaunch());

// macOS: a tick of the trackpad for each step of a swipe through the
// sidebar's tools; the module is loaded at the first.
const haptics = hapticsFor(() =>
  platform === 'darwin' ? loadHaptic(hapticPath(app.isPackaged ? process.resourcesPath : undefined, app.getAppPath())) : undefined,
);
ipc.on('haptics.tick', () => haptics.tick());

// What the app's processes use, for the page's Performance settings: the
// kind of each process, its share of a processor since the last asking and
// its memory. Nothing of what the processes hold.
ipc.handle('metrics.sample', () =>
  app.getAppMetrics().map((p) => ({
    type: p.type,
    name: p.name ?? p.serviceName ?? '',
    cpu: p.cpu.percentCPUUsage,
    memory: p.memory.workingSetSize * 1024,
  })),
);

// The system's prompt for the variable vault (verify.ts, remoteVault.ts).
// Local mode uses the launch stdio-hello verify key; remote mode derives the
// verify key from the active hublink Noise IK handshake hash per session.
let verify: Verifier | undefined;
ipc.handle('vault.available', async (ctx) =>
  remoteVault ? await remoteVault.available(hubIdOf(ctx)) : verify ? await verify.available() : null,
);
ipc.handle('vault.prove', async (ctx, nonce) =>
  remoteVault ? await remoteVault.prove(hubIdOf(ctx), nonce) : verify ? await verify.prove(nonce) : null,
);
ipc.handle('vault.canUnlock', async (ctx) =>
  remoteVault ? await remoteVault.canUnlock(hubIdOf(ctx)) : verify ? await verify.canUnlock() : false,
);
ipc.handle('vault.unlock', async (ctx, nonce) =>
  remoteVault ? await remoteVault.unlock(hubIdOf(ctx), nonce) : verify ? await verify.unlock(nonce) : null,
);
ipc.handle('vault.enroll', async (ctx, nonce) =>
  remoteVault ? await remoteVault.enroll(hubIdOf(ctx), nonce) : verify ? await verify.enroll(nonce) : null,
);

// Native browser WebContentsView endpoints (browserHost.ts)
ipc.handle('browser.create', (ctx, opts) =>
  browserHost ? browserHost.create(windowIdOf(ctx), opts) : ({ ok: false, error: 'unavailable' } as const),
);
ipc.on('browser.place', (ctx, { viewId, rect }) => browserHost?.place(windowIdOf(ctx), viewId, rect));
ipc.handle('browser.navigate', (ctx, { viewId, url }) =>
  browserHost ? browserHost.navigate(windowIdOf(ctx), viewId, url) : ({ ok: false, error: 'unavailable' } as const),
);
ipc.on('browser.goBack', (ctx, viewId) => browserHost?.goBack(windowIdOf(ctx), viewId));
ipc.on('browser.goForward', (ctx, viewId) => browserHost?.goForward(windowIdOf(ctx), viewId));
ipc.on('browser.reload', (ctx, viewId) => browserHost?.reload(windowIdOf(ctx), viewId));
ipc.on('browser.stop', (ctx, viewId) => browserHost?.stop(windowIdOf(ctx), viewId));
ipc.handle('browser.devtools', (ctx, viewId) => (browserHost ? browserHost.openDevTools(windowIdOf(ctx), viewId) : false));
ipc.on('browser.setShortcuts', (ctx, shortcuts) => browserHost?.setShortcuts(windowIdOf(ctx), shortcuts));
ipc.handle('browser.reparent', (ctx, { viewId, target }) => {
  const caller = windowIdOf(ctx);
  return browserHost ? browserHost.reparent(caller, viewId, resolveTargetWindowId(caller, target)) : false;
});
ipc.on('browser.destroy', (ctx, viewId) => browserHost?.destroy(windowIdOf(ctx), viewId));
ipc.on('browser.closePopup', (ctx, viewId) => browserHost?.closePopup(windowIdOf(ctx), viewId));
ipc.on('browser.focus', (ctx, viewId) => browserHost?.focus(windowIdOf(ctx), viewId));
ipc.on('browser.findInPage', (ctx, args) => browserHost?.findInPage(windowIdOf(ctx), args));
ipc.on('browser.stopFindInPage', (ctx, args) => browserHost?.stopFindInPage(windowIdOf(ctx), args));

// Browser identity profile partition endpoints (webApps.ts)
ipc.handle('profiles.deletePartition', async (_ctx, profileId) =>
  profileWhitelist ? await profileWhitelist.deletePartition(profileId) : false,
);
ipc.handle('profiles.sync', async () => (profileWhitelist ? await profileWhitelist.sync() : { ok: false, profiles: [] }));
// Detected Web App icons (webAppIcons.ts): raster data URLs of at most 32 KiB only.
ipc.handle('profiles.appIcons', () => ({ icons: (webAppIcons?.list() ?? []).filter((u) => isWebAppIcon(u.icon)) }));

/** Tells every window of the app that a Web App's detected icon changed. */
function broadcastAppIcon(update: WebAppIconUpdate): void {
  if (!isWebAppIcon(update.icon)) return;
  const wins = [mainWindow, ...[...detachedWindows.values()].map((e) => e.win)];
  for (const win of wins) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channels.profilesAppIcon, update);
  }
}

// Isolated-origin VS Code WebContentsView endpoints (vscodeHost.ts):
// strictly bind each view to the calling window's active hubId so remote
// windows route VS Code panes over their remote hublink session only.
ipc.handle('vscode.open', (ctx, opts) => (vscodeHost ? vscodeHost.open(windowIdOf(ctx), { ...opts, hubId: hubIdOf(ctx) }) : false));
ipc.on('vscode.place', (ctx, { viewId, rect }) => vscodeHost?.place(windowIdOf(ctx), viewId, rect));
ipc.on('vscode.destroy', (ctx, viewId) => vscodeHost?.destroy(windowIdOf(ctx), viewId));
ipc.on('vscode.focus', (ctx, viewId) => vscodeHost?.focus(windowIdOf(ctx), viewId));
ipc.handle('vscode.reparent', (ctx, { viewId, target }) => {
  const caller = windowIdOf(ctx);
  return vscodeHost ? vscodeHost.reparent(caller, viewId, resolveTargetWindowId(caller, target)) : false;
});

// Paired remote Hubs management & window switching (hubs.ts)
ipc.handle('hubs.list', async () =>
  remoteHubs ? await remoteHubs.listSnapshot(mainHubId) : { activeHubId: mainHubId, devicePubkey: '', hubs: [] },
);
ipc.handle('hubs.pairSsh', async (_ctx, args) =>
  remoteHubs ? await remoteHubs.pairSsh(args) : ({ ok: false, error: 'unavailable' } as const),
);
ipc.handle('hubs.pairOffer', async (_ctx, args) =>
  remoteHubs ? await remoteHubs.pairOffer(args) : ({ ok: false, error: 'unavailable' } as const),
);
ipc.handle('hubs.cancelPair', () => (remoteHubs ? remoteHubs.cancelPair() : false));
ipc.handle('hubs.remove', async (_ctx, hubId) => (remoteHubs ? await remoteHubs.removeHub(hubId) : false));
ipc.handle('hubs.switchWindowHub', (_ctx, hubId) => hubSwitcher.request(hubId));
ipc.handle('hubs.reconnect', async (_ctx, hubId) => (remoteHubs ? await remoteHubs.reconnect(hubId) : false));
ipc.handle('hubs.setNotifications', async (_ctx, { hubId, enabled }) =>
  remoteHubs ? await remoteHubs.setNotifications(hubId, enabled) : false,
);

// Remote loopback port forwarding (remoteForwards.ts, remote windows only)
ipc.handle('forwards.open', async (ctx, args) =>
  remoteForwards ? await remoteForwards.open(hubIdOf(ctx), args) : ({ ok: false, error: 'unavailable' } as const),
);
ipc.handle('forwards.set', async (ctx, args) =>
  remoteForwards ? await remoteForwards.set(hubIdOf(ctx), args) : ({ ok: false, error: 'unavailable' } as const),
);
ipc.handle('forwards.stop', (ctx, { m, port }) => (remoteForwards ? remoteForwards.stop(hubIdOf(ctx), m, port) : false));
ipc.handle('forwards.list', (ctx) =>
  remoteForwards ? remoteForwards.list(hubIdOf(ctx)) : { ok: false, available: false, rev: 0, forwards: [], error: 'unavailable' as const },
);

const unwiredIpc = ipc.missingEndpoints();
if (unwiredIpc.length > 0) throw new Error(`unwired IPC endpoints: ${unwiredIpc.join(', ')}`);

/** Runs PowerShell with the script on stdin (Windows Hello). */
const runPowerShell: RunPowerShell = (script, env) =>
  runBounded(powershellPath(process.env.SystemRoot), POWERSHELL_ARGS, script, {
    env: { ...process.env, ...env },
    timeoutMs: HELLO_TIMEOUT_MS,
    maxOutput: 64 * 1024,
  });

/** What the hub says a nonce of the vault's proofs is for: asked of the
 * hub directly, as the desktop client. */
async function proofPurpose(nonce: string): Promise<unknown> {
  if (!hub) return undefined;
  const res = await hub.fetch(`/api/p/vault/proof/${encodeURIComponent(nonce)}`, { signal: AbortSignal.timeout(5000) });
  return res.ok ? await res.json() : undefined;
}

// A channel to the hub for a frame of the app's origin, a remote hub's origin,
// or an isolated VS Code view's origin (frames.ts): the main process checks the
// frame (and for remote windows dispatches `ui` WS to local Hub and `backend`
// WS over hublink; for VS Code views restricts paths strictly to that bound
// machine's `/m/<id>/code/*`). A request it refuses gets a channel closed at once.
ipcMain.on(channels.openChannel, (event, id: unknown, path: unknown, protocols: unknown) => {
  const frame = event.senderFrame;
  if (!frame || !isChannelId(id)) return;
  const { port1, port2 } = new MessageChannelMain();
  const appHead = channelHead(frame.origin, path, protocols);
  if (appHead && hub) {
    void hub.connect(appHead, port1);
  } else {
    const remoteParsed = parseRemoteHubOrigin(frame.origin);
    if (remoteParsed) {
      const remoteOrigin = remoteHubOrigin(remoteParsed.hubId);
      const remoteHead = windowChannelHead(frame.origin, remoteOrigin, path, protocols);
      const router = remoteHead ? ensureRemoteHubRouter(remoteParsed.hubId) : undefined;
      if (remoteHead && router) void router.connectChannel(remoteHead, port1);
      else refuseChannel(electronPort(port1), 'refused');
    } else {
      const codeResolved = vscodeHost?.resolveChannelHead(frame.origin, path, protocols);
      if (codeResolved && codeResolved.hubId === DEFAULT_LOCAL_HUB_ID && hub) {
        void hub.connect(codeResolved.head, port1);
      } else if (codeResolved) {
        const router = ensureRemoteHubRouter(codeResolved.hubId);
        if (router) void router.dispatchBackendChannel(codeResolved.head, port1);
        else refuseChannel(electronPort(port1), 'refused');
      } else {
        refuseChannel(electronPort(port1), 'refused');
      }
    }
  }
  frame.postMessage(channels.channelPort, id, [port2]);
});

/** What the shell draws behind a window's page for the material setting;
 * undefined when it is opaque, disabled in screenshot mode, or this system
 * has no such material. */
function drawnMaterial() {
  return windowMaterial(platform, process.getSystemVersion(), material, { disabled: screenshotMode.disableMaterial });
}

/** The page's background (color.background in spec/tokens.json), shown
 * before it paints; transparent over a material. */
function windowBackground(): string {
  if (drawnMaterial()) return TRANSPARENT;
  return tokens.color.background[nativeTheme.shouldUseDarkColors ? 'dark' : 'light'];
}

/** Draws the material behind a window's page, or takes it away, and the
 * page's background with it. */
function applyMaterial(win: BrowserWindow) {
  if (win.isDestroyed()) return;
  const m = drawnMaterial();
  if (platform === 'darwin') win.setVibrancy(m?.vibrancy ?? null);
  else if (materialsFor(platform, process.getSystemVersion()).length > 0) win.setBackgroundMaterial(m?.backdrop ?? 'none');
  win.setBackgroundColor(windowBackground());
}

/** The options of a window for its material: on macOS the vibrancy stays
 * vivid while another app is in front, as a terminal's background does. */
function materialOptions(): Pick<BrowserWindowConstructorOptions, 'visualEffectState'> {
  if (screenshotMode.disableMaterial) return {};
  return platform === 'darwin' ? { visualEffectState: 'active' } : {};
}

/** A page that did not take a hub switch's question (one that hangs):
 * whether its unsaved changes may go, asked natively over its window. */
async function leaveNatively(win: BrowserWindow): Promise<boolean> {
  if (win.isDestroyed()) return false;
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: [t('unsaved.leave'), t('dialog.cancel')],
    defaultId: 1,
    cancelId: 1,
    message: t('unsaved.title'),
    detail: t('unsaved.leaveDetail'),
  });
  return response === 0 && !win.isDestroyed();
}

function createWindow(opts?: { bounds?: Electron.Rectangle; maximized?: boolean }) {
  // When reopening on macOS (`showMain()`), verify the selected remote Hub still
  // exists and re-attach this window so its hublink session resumes/stays active.
  if (mainHubId !== DEFAULT_LOCAL_HUB_ID) {
    const rec = remoteHubs?.store.get(mainHubId);
    if (!rec || !isKnownAddressKind(rec.address)) {
      mainHubId = DEFAULT_LOCAL_HUB_ID;
    } else {
      ensureRemoteHubRouter(mainHubId);
      remoteHubs?.attachWindow(MAIN_WINDOW_ID, mainHubId);
    }
  }
  const winOrigin = windowOriginFor(mainHubId);
  const winPartition = windowPartitionFor(mainHubId);
  const win = new BrowserWindow({
    title: APP_NAME,
    ...(!screenshotMode.enabled && { x: opts?.bounds?.x, y: opts?.bounds?.y }),
    width: screenshotMode.enabled ? screenshotMode.width : (opts?.bounds?.width ?? 1440),
    height: screenshotMode.enabled ? screenshotMode.height : (opts?.bounds?.height ?? 900),
    minWidth: 800,
    minHeight: 500,
    show: false,
    backgroundColor: windowBackground(),
    ...materialOptions(),
    ...windowFrameOptions(platform, uiFontSize, zoomFactor),
    ...screenshotWindowOptions(screenshotMode, platform),
    // Linux takes the window's icon from the window (macOS and Windows from
    // the application).
    ...(platform === 'linux' && { icon: join(app.getAppPath(), 'assets', 'icon.png') }),
    webPreferences: mainWindowPreferences(join(__dirname, 'preload.cjs'), winPartition),
  });
  if (screenshotMode.enabled) applyScreenshotWindow(win, screenshotMode, platform);
  else if (opts?.maximized) win.maximize();
  mainWindow = win;
  if (drawnMaterial()) applyMaterial(win);
  const g = closeGuard({
    ask: (purpose) => {
      // The question shows in the window: in front, also from the Dock's Quit.
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      win.webContents.send(channels.closeRequest, purpose === 'switch' ? 'switch' : undefined);
    },
    close: () => {
      if (!win.isDestroyed()) win.close();
    },
    cancelled: cancelQuit,
    confirmNative: () => leaveNatively(win),
    setTimer: (fn, ms) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
  });
  guard = g;
  const onTheme = () => win.setBackgroundColor(windowBackground());
  nativeTheme.on('updated', onTheme);
  win.on('focus', syncMenuEnabled);
  win.on('blur', syncMenuEnabled);
  // Folders opened from now on wait for the next page, which asks for them;
  // this runs before that page can.
  win.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      folders.takenBy(undefined);
      notifications.takenBy(undefined);
      notifications.setBadgeCount(0);
    }
  });
  // What a page said of its unsaved changes goes with it, once another one
  // is there (a navigation that never commits keeps it).
  win.webContents.on('did-navigate', () => g.reset());
  // Closing (also quitting) with unsaved changes: the page lists them and
  // asks; a system shutdown never waits.
  win.on('close', (event) => {
    if (!g.onClose(systemShutdown)) event.preventDefault();
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    folders.takenBy(undefined);
    notifications.takenBy(undefined);
    notifications.setBadgeCount(0);
    g.reset();
    if (!quitting) void fail(new DesktopError('desktop.rendererGone', details.reason));
  });
  // A frame objects to unloading (the page with unsaved changes it did not
  // ask about: a reload, a page that did not answer; a VS Code window): the
  // user decides, natively; a system shutdown never waits.
  win.webContents.on('will-prevent-unload', (event) => {
    if (systemShutdown) return event.preventDefault();
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      buttons: [t('unsaved.leave'), t('dialog.cancel')],
      defaultId: 1,
      cancelId: 1,
      message: t('unsaved.title'),
      detail: t('unsaved.leaveDetail'),
    });
    // preventDefault here ignores the page's objection: the window goes.
    if (choice === 0) event.preventDefault();
    else cancelQuit();
  });
  // Windows ends a session (log off, restart, shut down) with this.
  win.on('session-end', () => {
    systemShutdown = true;
  });
  // Each page loaded (also after a reload) gets the zoom.
  win.webContents.on('did-finish-load', applyZoom);
  if (platform === 'darwin') {
    const sendFullScreen = (full: boolean) => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channels.fullScreen, full);
    };
    win.on('enter-full-screen', () => sendFullScreen(true));
    win.on('leave-full-screen', () => {
      // macOS resets custom traffic light coordinates after exiting full screen.
      applyWindowButtons();
      sendFullScreen(false);
    });
  }
  win.once('ready-to-show', () => {
    if (bootGate) bootGate.windowReady();
    else if (!reportingError && !quitting && !win.isDestroyed()) win.show();
  });
  win.on('closed', () => {
    const isCurrentMain = mainWindow === win;
    if (isCurrentMain) {
      browserHost?.destroyWindow(MAIN_WINDOW_ID);
      vscodeHost?.destroyWindow(MAIN_WINDOW_ID);
      remoteHubs?.detachWindow(MAIN_WINDOW_ID);
    }
    g.reset();
    if (guard === g) guard = undefined;
    nativeTheme.off('updated', onTheme);
    if (isCurrentMain) {
      folders.takenBy(undefined);
      notifications.takenBy(undefined);
      notifications.setBadgeCount(0);
      mainWindow = undefined;
    }
    if (quitTarget === win) quitTarget = undefined;
    syncMenuEnabled();
    // Program windows do not keep the app open; on Windows/Linux closing the
    // main window quits the app (closing detached windows cleanly as part of quit).
    if (!reportingError && !switchingMainWindow && isCurrentMain) {
      if (quitAfterClose) {
        advanceQuit();
      } else if (quitsWithLastWindow(platform)) {
        app.quit();
      }
    }
  });
  void win.loadURL(`${winOrigin}/`).catch(fail);
}

/** Opens (or focuses) a standalone native-frame window showing only the core
 * pane(s) of a detached tab. Closing it directly asks its page to check
 * unsaved changes and close the tab; quitting the app preserves tabs. */
function openDetachedTabWindow(req: OpenTabWindowOptions, callerHubId: string = mainHubId): boolean {
  if (!serving || quitting || reportingError) return false;
  const key = `${req.m}\n${req.pane}`;
  const existing = detachedWindows.get(key);
  if (existing && !existing.win.isDestroyed()) {
    if (existing.win.isMinimized()) existing.win.restore();
    existing.win.show();
    existing.win.focus();
    return true;
  }
  if (detachedWindows.size >= MAX_DETACHED_WINDOWS) return false;
  const display =
    req.x !== undefined && req.y !== undefined ? screen.getDisplayNearestPoint({ x: req.x, y: req.y }) : screen.getPrimaryDisplay();
  const bounds = clampWindowBounds(req, display.workArea);
  const detOrigin = windowOriginFor(callerHubId);
  const detPartition = windowPartitionFor(callerHubId);
  if (callerHubId !== DEFAULT_LOCAL_HUB_ID) ensureRemoteHubRouter(callerHubId);
  const win = new BrowserWindow({
    title: req.title || APP_NAME,
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: DETACHED_MIN_WIDTH,
    minHeight: DETACHED_MIN_HEIGHT,
    show: false,
    backgroundColor: windowBackground(),
    ...materialOptions(),
    ...(platform === 'linux' && { icon: join(app.getAppPath(), 'assets', 'icon.png') }),
    webPreferences: detachedWindowPreferences(join(__dirname, 'preload.cjs'), detPartition),
  });
  if (drawnMaterial()) applyMaterial(win);
  const g = closeGuard({
    ask: (purpose) => {
      // Only bring the detached window in front when it actually has unsaved
      // edits to ask about (avoiding focus flashes during clean close/dock).
      if (g.hasUnsaved()) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
      // A switch keeps the window's tab (as a quit does) and leaves it
      // detached should the switch not happen.
      const reason: CloseReason = purpose === 'switch' ? 'switch' : quitting || quitAfterClose ? 'quit' : 'close';
      win.webContents.send(channels.closeRequest, reason);
    },
    close: () => {
      if (!win.isDestroyed()) win.close();
    },
    cancelled: cancelQuit,
    confirmNative: () => leaveNatively(win),
    setTimer: (fn, ms) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
  });
  const entry: DetachedEntry = { key, hubId: callerHubId, win, guard: g, docking: false };
  detachedWindows.set(key, entry);
  if (callerHubId !== DEFAULT_LOCAL_HUB_ID) {
    remoteHubs?.attachWindow(detachedWindowId(key), callerHubId);
  }
  const onTheme = () => {
    if (!win.isDestroyed()) win.setBackgroundColor(windowBackground());
  };
  nativeTheme.on('updated', onTheme);
  win.on('focus', syncMenuEnabled);
  win.on('blur', syncMenuEnabled);
  win.webContents.on('did-navigate', () => g.reset());
  win.webContents.on('did-finish-load', applyZoom);
  win.on('close', (event) => {
    if (entry.docking) return;
    // Direct close asks the detached page so it can confirm unsaved changes
    // and close the tab; app quit asks only when unsaved > 0 (keeping tabs).
    const directClose = !quitting && !quitAfterClose;
    if (!g.onClose(systemShutdown, directClose)) event.preventDefault();
  });
  win.webContents.on('will-prevent-unload', (event) => {
    if (systemShutdown) return event.preventDefault();
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      buttons: [t('unsaved.leave'), t('dialog.cancel')],
      defaultId: 1,
      cancelId: 1,
      message: t('unsaved.title'),
      detail: t('unsaved.leaveDetail'),
    });
    if (choice === 0) event.preventDefault();
    else cancelQuit();
  });
  win.webContents.on('render-process-gone', () => {
    g.reset();
    if (!win.isDestroyed()) win.destroy();
  });
  win.on('session-end', () => {
    systemShutdown = true;
  });
  win.once('ready-to-show', () => {
    if (!reportingError && !quitting && !win.isDestroyed()) win.show();
  });
  win.on('closed', () => {
    const winId = detachedWindowId(key);
    browserHost?.destroyWindow(winId);
    vscodeHost?.destroyWindow(winId);
    remoteHubs?.detachWindow(winId);
    clearTimeout(entry.dockTimer);
    g.reset();
    nativeTheme.off('updated', onTheme);
    if (detachedWindows.get(key)?.win === win) detachedWindows.delete(key);
    if (quitTarget === win) quitTarget = undefined;
    syncMenuEnabled();
    if (!reportingError && quitAfterClose) advanceQuit();
  });
  void win.loadURL(detachedWindowUrl(detOrigin, req.m, req.pane)).catch(() => {
    if (!win.isDestroyed()) win.destroy();
  });
  return true;
}

app.on('before-quit', (event) => {
  // Close tracked windows sequentially (dirty windows first) so cancelling quit
  // on any window with unsaved changes never destroys clean windows.
  if (!stopped && !systemShutdown && hasOpenTrackedWindow()) {
    event.preventDefault();
    if (quitAfterClose && quitTarget && !quitTarget.isDestroyed()) {
      quitTarget.close();
      return;
    }
    quitAfterClose = true;
    advanceQuit();
    return;
  }
  quitting = true;
  bootGate?.abort();
  stopDevWatch();
  stopFollowing();
  remoteBrowserLinks?.dispose();
  desktopBrowserBridge?.dispose();
  browserCdp?.dispose();
  remoteForwards?.closeAll();
  remoteHubs?.dispose();
  browserHost?.dispose();
  vscodeHost?.dispose();
  notifications.closeAll();
  if (stopped) return;
  if (systemShutdown) {
    // Delaying a logout, restart or shutdown would cancel it. Stop the hub
    // and let it clean up on its own.
    void hub?.stop();
    return;
  }
  event.preventDefault();
  void (hub?.stop() ?? Promise.resolve()).then(() => {
    stopped = true;
    app.quit();
  });
});
// On macOS the app stays in the Dock when its windows close, as Mac apps do;
// elsewhere closing the main window quits (its 'closed' handler).
app.on('window-all-closed', () => {
  if (quitsWithLastWindow(platform)) app.quit();
});
app.on('activate', showMain);

/** Opened folders go to the page together, with the number of items that
 * are not folders, which the page skips with a note. */
function openFolders(opened: OpenedFolders) {
  if (opened.folders.length || opened.skipped) folders.add(opened);
  showMain();
}

// A second launch brings the window forward; on Linux it may name folders
// (a file manager's Open With), as the first launch's command line may.
// Windows opens none: no agent runs on its local machine.
app.on('second-instance', (_event, argv, cwd) => {
  if (platform === 'linux') openFolders(foldersOf(argv, leadingArgs, cwd));
  else showMain();
});
if (platform === 'linux') {
  const first = foldersOf(process.argv, leadingArgs, process.cwd());
  if (first.folders.length || first.skipped) folders.add(first);
}

// macOS: folders dropped on the Dock icon or opened with the app, also those
// it was launched with (before ready). macOS reports each item of one
// request in a row; `open -a` passes any file.
let opening: OpenedFolders | undefined;
app.on('open-file', (event, path) => {
  event.preventDefault();
  if (!opening) {
    const batch: OpenedFolders = (opening = { folders: [], skipped: 0 });
    setImmediate(() => {
      opening = undefined;
      openFolders(batch);
    });
  }
  let folder = false;
  try {
    folder = statSync(path).isDirectory();
  } catch {}
  if (folder) opening.folders.push(path);
  else opening.skipped++;
});
process.on('SIGINT', () => app.quit());
process.on('SIGTERM', () => app.quit());

if (debugPort.kind === 'rejected') {
  // Remote debugging is rejected in packaged builds (or non-loopback in dev).
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void app
    .whenReady()
    .then(async () => {
      if (quitting) return;
      if (typeof instance !== 'string') throw instance;
      // Before anything loads: names resolve as in the system's browser.
      app.configureHostResolver(hostResolver);
      // Linux and macOS report a logout, restart or shutdown here.
      powerMonitor.on('shutdown', () => {
        systemShutdown = true;
      });
      // The key of the system's prompts: to the hub in its start
      // message, and to nothing else.
      const key = verifyKey();
      const home = userHome(process.env, app.getPath('home'), platform);
      const repoRoot = join(app.getAppPath(), '..');
      const resources = hubResources(app.isPackaged ? process.resourcesPath : undefined, repoRoot, platform, process.arch);
      // Development only: overrides for the hub executable, payloads,
      // machine builds and code-server seed of a test run.
      const devPath = (name: string) => (dev ? process.env[`${ENV_PREFIX}${name}`] || undefined : undefined);
      const seed = devPath('SEED_DIR');
      const hubBin = devPath('HUB_BIN') ?? resources.hub;
      const devMode = resolveDevMode({
        isPackaged: app.isPackaged,
        env: process.env,
        repoRoot,
        defaultHubBin: hubBin,
      });
      const rtcBin = resolveRtcBin({
        env: process.env,
        hubBin,
        repoRoot,
        isPackaged: app.isPackaged,
        platform,
      });
      const spawner: HubSpawner = {
        fork: () =>
          stdioChild(
            spawn(devMode.hubCommand, [...devMode.hubArgs], {
              stdio: ['pipe', 'pipe', 'pipe'],
              env: hubEnv(process.env, home, platform),
              cwd: home,
              windowsHide: true,
            }),
            (end) => electronPort(end as ElectronPort),
          ),
        pair: () => {
          const { port1, port2 } = new MessageChannelMain();
          return [port1, port2];
        },
        port: (end) => electronPort(end as ElectronPort),
      };
      const host = new HubHost({
        spawner,
        start: {
          instance,
          nodeInstance: nodeInstance(instance),
          localOnly: instance !== 'desktop',
          origin,
          verifyKey: key,
          payload: devPath('DESKTOP_PAYLOAD'),
          web: devPath('WEB_DIR'),
          agentDir: devPath('AGENT_DIR') ?? resources.machines,
          aiRuntimeDir: devPath('AI_RUNTIME_DIR') ?? resources.aiRuntime,
          ...(rtcBin ? { rtcBin } : {}),
          seedDirs: seed ? [seed] : undefined,
        },
        lost: (error) => void fail(error),
        log: (text) => process.stderr.write(text),
      });
      hub = host;
      (globalThis as { __hubPid?: () => number | undefined }).__hubPid = () => hub?.pid;
      // Spawn the hub first so its process initialization overlaps setting up
      // Electron sessions, menus and creating the main renderer window; any
      // request or channel waits on HubHost.serving() until the hub is ready.
      const starting = host.start();
      // The app's windows live in a session of their own, where the app's
      // origin is the hub's: protocol and permission handlers are installed
      // before any window is created.
      devViteOrigin = devMode.viteOrigin;
      const ses = session.fromPartition(APP_PARTITION);
      sessionOrigins.set(ses, { origin, partition: APP_PARTITION });
      serveApp(ses, host, devMode.viteOrigin ? { devProxy: createViteProxy(devMode.viteOrigin) } : undefined);
      installWindowPermissions(ses, origin);
      // Native browser views live in isolated partitions (`persist:browser` and
      // whitelisted `persist:profile-<id>`), configured uniformly with fullscreen
      // permission only, system DNS/proxy, default Chromium cert checks, no preload,
      // and one User-Agent per partition (its Web Apps' option, standard by default).
      const userDataDir = app.getPath('userData');
      const prepareKeychain = keychainStep();
      const hubsManager = new RemoteHubManager({
        userDataDir,
        safeStorage,
        appVersion: app.getVersion(),
        platform,
        prepareKeychain,
        clearHubSession: async (part) => {
          const hubSes = session.fromPartition(part);
          await hubSes.clearStorageData();
          await hubSes.clearCache();
        },
        onStatus: broadcastHubStatus,
        onPairProgress: broadcastPairProgress,
        onConnected: (hubId, sess) => {
          remoteVault?.invalidate(hubId);
          remoteForwards?.onHubReconnected(hubId, sess);
          // The hub's agents reach the browser views of its windows (remoteBrowser.ts).
          remoteBrowserLinks?.connect(hubId, sess);
        },
        onDisconnected: (hubId) => {
          remoteVault?.invalidate(hubId);
          remoteForwards?.onHubDisconnected(hubId);
          remoteBrowserLinks?.disconnect(hubId);
        },
        onRevoked: (hubId) => {
          remoteVault?.invalidate(hubId);
          remoteForwards?.onHubRevoked(hubId);
          remoteBrowserLinks?.disconnect(hubId);
        },
        onRemoved: async (hubId) => {
          remoteVault?.invalidate(hubId);
          remoteForwards?.onHubRemoved(hubId);
          remoteBrowserLinks?.disconnect(hubId);
          for (const entry of [...detachedWindows.values()]) {
            if (entry.hubId === hubId && !entry.win.isDestroyed()) entry.win.destroy();
          }
          const switched = mainHubId === hubId && switchMainWindowHub(DEFAULT_LOCAL_HUB_ID);
          if (switched) {
            // Let the replaced remote window's scheduled `setImmediate` destruction
            // finish before `removeHub()` clears and deletes `persist:hub-<hubId>`.
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
          remoteRouters.delete(hubId);
          const hubSes = session.fromPartition(remoteHubPartition(hubId));
          if (configuredHubSessions.has(hubSes)) {
            try {
              hubSes.protocol.unhandle('https');
            } catch {
              // ignore if protocol was not registered
            }
            configuredHubSessions.delete(hubSes);
          }
        },
        onAgentEvent: (ev) => {
          if (ev.hubId === mainHubId) return;
          const formatted = formatRemoteAgentNotification(ev, (status, who) =>
            t(status === 'blocked' ? 'notify.blocked' : 'notify.done', { who: who || t('notify.anAgent') }),
          );
          if (!formatted) return;
          notifications.show({
            title: formatted.title,
            body: formatted.body,
            tag: formatted.tag,
            urgency: formatted.urgency,
            silent: formatted.silent,
          });
        },
      });
      remoteHubs = hubsManager;
      const forwardsManager = new RemoteForwardsManager({
        sessions: hubsManager,
        getDeviceId: (hubId) => hubsManager.store.get(hubId)?.deviceId || hubsManager.deviceKeys.cachedPublicKeyHex(),
        onChanged: broadcastForwardsChanged,
      });
      forwardsManager.startReaper();
      remoteForwards = forwardsManager;

      const profiles = new ProfileWhitelist({
        hub: host,
        userDataDir,
        platform,
        onProfileRemoved: (profileId) => browserHost?.clearProfile(profileId),
        onAppsSynced: (apps) => {
          browserHost?.applyUserAgentModes();
          webAppIcons?.sync(apps);
        },
      });
      profileWhitelist = profiles;
      const favicons = new FaviconCache({ dir: join(userDataDir, 'browser-favicons') });
      webAppIcons = new WebAppIcons({
        origin,
        cache: new FaviconCache({ dir: join(userDataDir, 'web-app-icons'), iconsOnly: true }),
        // Through the session of the app's own profile, once it is whitelisted.
        fetcherFor: (profile) => {
          const part = profiles.resolve(profile);
          if (!part.ok || !browserHost) return undefined;
          browserHost.configureSession(part.partition);
          const ses = session.fromPartition(part.partition);
          return electronIconFetcher((o) => net.request({ ...o, session: ses }));
        },
        onIcon: broadcastAppIcon,
      });
      browserHost = new BrowserHost({
        origin,
        appName: APP_NAME,
        appSlug: APP_SLUG,
        userAgents: browserAgents,
        blockWebAuthn: blocksWebAuthn(platform),
        onAppFavicon: (app, dataUrl) => webAppIcons?.noteFavicon(app, dataUrl),
        profiles,
        favicons,
        getWindow: getHostWindow,
        getSession: (part) => adaptBrowserSession(session.fromPartition(part)),
        createView: (opts) => {
          const raw = new WebContentsView(buildBrowserViewOptions(opts) as WebContentsViewConstructorOptions);
          return adaptBrowserView(raw);
        },
      });
      browserHost.configureSession(BROWSER_PARTITION);
      const browserExtractor = new BrowserExtractor({ host: browserHost, origin });
      browserCdp = new BrowserCdpController({ host: browserHost, origin });
      // Each hub reaches only the browser views of its own windows.
      const tracked = browserHost;
      desktopBrowserBridge = new DesktopBrowserBridge({
        extractor: browserExtractor,
        cdp: browserCdp,
        hubOf: (viewId) => {
          const view = tracked.getTrackedView(viewId);
          return view ? hubOfWindow(view.windowId) : undefined;
        },
      });
      desktopBrowserBridge.attachLocalHub(host, DEFAULT_LOCAL_HUB_ID);
      remoteBrowserLinks = new RemoteBrowserLinks({ bridge: desktopBrowserBridge });
      vscodeHost = new VscodeHost({
        framePreloadPath: join(__dirname, 'frames.cjs'),
        getHub: (hubId) => (hubId === DEFAULT_LOCAL_HUB_ID ? host : ensureRemoteHubRouter(hubId)?.asVscodeHubEndpoint()),
        getWindow: getHostWindow,
        getSession: (part) => adaptVscodeSession(session.fromPartition(part)),
        createView: (webPreferences) => adaptVscodeView(new WebContentsView({ webPreferences })),
        openExternal,
        getZoomFactor: () => zoomFactor,
      });
      const sharedVerifyDeps = {
        platform,
        canPromptTouchID: () => platform === 'darwin' && systemPreferences.canPromptTouchID(),
        promptTouchID: (reason: string) => systemPreferences.promptTouchID(reason),
        hello: helloFor(runPowerShell),
        t,
        // The vault's unlock key: the Secure Enclave helper inside the app
        // on macOS, Hello keys on Windows, and this install's secret in the
        // user data.
        ...(platform === 'darwin' && {
          enclave: enclaveFor(helperRunner(helperPath(app.isPackaged ? process.resourcesPath : undefined, app.getAppPath()))),
        }),
        ...(platform === 'win32' && { helloKeys: helloKeysFor(runPowerShell) }),
        unlockStore: unlockStore(userDataDir, safeStorage, { prepare: prepareKeychain }),
      };
      verify = verifier(key, {
        ...sharedVerifyDeps,
        purpose: proofPurpose,
      });
      remoteVault = new RemoteVaultRouter({
        localVerifier: () => verify,
        sessions: hubsManager,
        baseDeps: sharedVerifyDeps,
      });
      if (!app.isPackaged) app.dock?.setIcon(join(app.getAppPath(), 'assets', 'icon.png'));
      // Windows and Linux show these in About (macOS reads its bundle).
      app.setAboutPanelOptions({ applicationName: APP_NAME, applicationVersion: app.getVersion() });
      buildMenu();
      const gate = startupGate(() => {
        bootGate = undefined;
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
      });
      bootGate = gate;
      const syncWebApps = () => {
        void profiles.sync();
      };
      stopFollowing = followHub(host, keys, { bindings: applyBindings, settings: applySettings, webApps: syncWebApps });
      createWindow();
      await starting;
      serving = true;
      if (quitting || reportingError) return;
      // Sync whitelisted profile partitions from the built-in Hub and sweep
      // orphaned `profile-*` and `hub-*` directories on startup.
      void profiles.sync();
      void hubsManager.start();
      if (debugPort.kind === 'enabled') {
        const endpoint = readDevToolsEndpoint(userDataDir);
        if (endpoint) process.stderr.write(`[dev] CDP endpoint: ${endpoint.httpUrl}\n`);
      }
      if (devMode.watchBackendDir) {
        const restarter = createDevHubRestarter({
          hub: host,
          getWindows: () => [
            ...(mainWindow && !mainWindow.isDestroyed() ? [mainWindow] : []),
            ...[...detachedWindows.values()].map((e) => e.win).filter((w) => !w.isDestroyed()),
          ],
          onReattached: () => {
            stopFollowing();
            stopFollowing = followHub(host, keys, { bindings: applyBindings, settings: applySettings, webApps: syncWebApps });
          },
          log: (line) => process.stderr.write(line),
        });
        const unwatch = watchBackendSources(devMode.watchBackendDir, (file) => restarter.schedule(file), {
          log: (line) => process.stderr.write(line),
        });
        stopDevWatch = () => {
          unwatch();
          restarter.dispose();
        };
      }
      gate.hubReady();
    })
    .catch(fail);
}
