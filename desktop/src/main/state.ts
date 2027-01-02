// Shared runtime state and window/hub lookup helpers for the desktop main process.
import { AuxiliaryWindows } from './auxiliary';
import type { DownloadRecords } from '../downloads';
import type { BaseWindow, BrowserWindow, Session, WebContents } from 'electron';
import registry from '../../../spec/generated/registry.json';
import tokens from '../../../spec/tokens.json';
import {
  isWebAppIcon,
  type DesktopPresenceState,
  type HubPairProgress,
  type ShellDiagnosticEntry,
  type WebAppIconUpdate,
} from '@workspace/desktop-contract';
import { channels } from '../bridge';
import { ShellDiagnostics } from '../diagnostics';
import type { BrowserCdpController } from '../browserCdp';
import type { BrowserHost } from '../browserHost';
import type { CloseGuard } from '../closeGuard';

import { hubSwitch } from '../hubSwitch';
import type { FolderQueue } from '../folders';
import type { DesktopError, HubHost } from '../hub';
import type { DesktopBrowserBridge } from '../hubBridge';
import type { RemoteHubManager } from '../hubs';
import type { ResolvedIpcSender } from '../ipcContract';
import type { LocalExtensions } from './extensions';
import type { DesktopPluginController } from '../pluginHost';
import { DEFAULT_MATERIAL } from '../material';
import type { Binding } from '../menu';
import type { createNotifications } from '../notifications';
import type { DesktopPresenceMonitor } from '../presence';
import { APP_ORIGIN, remoteHubOrigin, remoteHubPartition } from '../origin';
import { keyPlatform, type Platform } from '../platform';
import { APP_PARTITION, type BrowserUserAgents } from '../policy';
import type { RemoteBrowserLinks } from '../remoteBrowser';
import type { RemoteForwardsManager } from '../remoteForwards';
import type { RemoteWindowRouter } from '../remoteRouter';
import type { RemoteVaultRouter } from '../remoteVault';
import type { ScreenshotModeConfig } from '../screenshotMode';
import type { StartupGate } from '../startup';
import type { StartupBounds, StartupStateStore, StartupTheme } from '../startupState';
import type { ShellAssets } from '../uiAssets';
import type { Verifier } from '../verify';
import { DEFAULT_LOCAL_HUB_ID, type VscodeHost } from '../vscodeHost';
import type { WebAppIcons } from '../webAppIcons';
import type { ProfileWhitelist } from '../webApps';
import type { Updates } from '../updates';
import type { WebAppsCatalog } from '../webAppsCatalog';
import type { BrowserProxy } from '../browser/proxy';
import type { ElectronAdapters } from './adapters';

export const MAIN_WINDOW_ID = 'main';
export const detachedWindowId = (key: string) => `detached:${key}`;

interface WindowEntry {
  readonly id: string;
  readonly hubId: string;
  readonly win: BrowserWindow;
  disabledCommands: Set<string>;
  revealPage?: () => void;
  cancelReveal?: () => void;
}

export interface DetachedEntry extends WindowEntry {
  readonly kind: 'detached';
  closeRequest?: string;
  transferred?: boolean;
}

export type TrackedWindow =
  (WindowEntry & { readonly kind: 'main'; readonly guard: CloseGuard; showWindow?: () => void; revealed?: boolean }) | DetachedEntry;

export interface MainState {
  readonly platform: Platform;
  readonly origin: string;
  readonly dev: boolean;
  readonly instance: string | DesktopError;
  readonly leadingArgs: number;
  readonly electronUserAgent: string;
  readonly browserAgents: BrowserUserAgents;
  readonly screenshotMode: ScreenshotModeConfig;
  readonly preloadPath: string;
  readonly framePreloadPath: string;
  readonly keys: ReturnType<typeof keyPlatform>;
  readonly adapters: ElectronAdapters;
  readonly folders: FolderQueue;
  readonly notifications: ReturnType<typeof createNotifications>;
  readonly diagnostics: ShellDiagnostics;
  readonly remoteRouters: Map<string, RemoteWindowRouter>;
  readonly configuredHubSessions: WeakSet<Session>;
  readonly sessionOrigins: WeakMap<Session, { origin: string; partition: string }>;
  readonly auxiliary: AuxiliaryWindows;
  readonly programs: WeakMap<WebContents, string>;
  readonly windows: Map<string, TrackedWindow>;

  plugins?: DesktopPluginController;
  extensions?: LocalExtensions;
  hub?: HubHost;
  webAppsCatalog?: WebAppsCatalog;
  browserProxy?: BrowserProxy;
  profileWhitelist?: ProfileWhitelist;
  webAppIcons?: WebAppIcons;
  browserHost?: BrowserHost;
  browserCdp?: BrowserCdpController;
  desktopBrowserBridge?: DesktopBrowserBridge;
  remoteBrowserLinks?: RemoteBrowserLinks;
  vscodeHost?: VscodeHost;
  remoteHubs?: RemoteHubManager;
  remoteForwards?: RemoteForwardsManager;
  remoteVault?: RemoteVaultRouter;
  presence?: DesktopPresenceMonitor;
  /** The app's updates; none in a build of no release. */
  updates?: Updates;
  verify?: Verifier;
  /** Where the app's windows saved their downloads (downloads.ts). */
  downloads?: DownloadRecords;
  /** The UI's static files the shell serves every window (uiAssets.ts;
   * the Vite proxy in development). */
  assets?: ShellAssets;

  readonly mainWindow?: BrowserWindow;
  mainHubId: string;
  switchingMainWindow: boolean;
  serving: boolean;
  bootGate?: StartupGate;
  startupState?: StartupStateStore;
  quitting: boolean;
  quitAfterClose: boolean;
  quitTarget?: BrowserWindow;
  stopped: boolean;
  systemShutdown: boolean;
  reportingError: boolean;
  stopFollowing: () => void;
  stopDevWatch: () => void;

  bindings: Binding[];
  theme: StartupTheme;
  language: string;
  zoomFactor: number;
  uiFontSize: number;
  material: string;
}

export function createMainState(init: {
  platform: Platform;
  dev: boolean;
  instance: string | DesktopError;
  leadingArgs: number;
  electronUserAgent: string;
  browserAgents: BrowserUserAgents;
  screenshotMode: ScreenshotModeConfig;
  preloadPath: string;
  framePreloadPath: string;
  adapters: ElectronAdapters;
  folders: FolderQueue;
  notifications: ReturnType<typeof createNotifications>;
}): MainState {
  const keys = keyPlatform(init.platform);
  return {
    platform: init.platform,
    origin: APP_ORIGIN,
    dev: init.dev,
    instance: init.instance,
    leadingArgs: init.leadingArgs,
    electronUserAgent: init.electronUserAgent,
    browserAgents: init.browserAgents,
    screenshotMode: init.screenshotMode,
    preloadPath: init.preloadPath,
    framePreloadPath: init.framePreloadPath,
    keys,
    adapters: init.adapters,
    folders: init.folders,
    notifications: init.notifications,
    diagnostics: new ShellDiagnostics(),
    remoteRouters: new Map(),
    configuredHubSessions: new WeakSet(),
    sessionOrigins: new WeakMap(),
    auxiliary: new AuxiliaryWindows(),
    programs: new WeakMap(),
    windows: new Map(),
    get mainWindow() {
      return this.windows.get(MAIN_WINDOW_ID)?.win;
    },
    mainHubId: DEFAULT_LOCAL_HUB_ID,
    switchingMainWindow: false,
    serving: false,
    quitting: false,
    quitAfterClose: false,
    stopped: false,
    systemShutdown: false,
    reportingError: false,
    stopFollowing: () => {},
    stopDevWatch: () => {},
    bindings: registry.keybindings[keys] as Binding[],
    theme: 'system',
    language: 'auto',
    zoomFactor: 1,
    uiFontSize: tokens.font.root,
    material: DEFAULT_MATERIAL,
  };
}

export function windowOriginFor(state: MainState, hubId: string): string {
  return hubId === DEFAULT_LOCAL_HUB_ID ? state.origin : remoteHubOrigin(hubId);
}

export function windowPartitionFor(hubId: string): string {
  return hubId === DEFAULT_LOCAL_HUB_ID ? APP_PARTITION : remoteHubPartition(hubId);
}

export function windowModeFor(hubId: string): 'local' | 'remote' {
  return hubId === DEFAULT_LOCAL_HUB_ID ? 'local' : 'remote';
}

/** The hub whose window windowId is (the views in it are that hub's). */
export function hubOfWindow(state: MainState, windowId: string): string | undefined {
  return state.windows.get(windowId)?.hubId;
}

export function hubIdOf(state: MainState, ctx: ResolvedIpcSender<DetachedEntry>): string {
  return ctx.window === 'detached' ? ctx.detached.hubId : state.mainHubId;
}

export function windowIdOf(ctx: ResolvedIpcSender<DetachedEntry>): string {
  return ctx.detached?.id ?? MAIN_WINDOW_ID;
}

export function windowForContents(state: MainState, contents: WebContents): TrackedWindow | undefined {
  for (const entry of state.windows.values()) {
    if (!entry.win.isDestroyed() && entry.win.webContents === contents) return entry;
  }
}

/** Inherited origins do not grant access. A frame belongs to a registered
 * top-level sender and may use only that sender's own hub partition. */
export function channelSender(state: MainState, sender: WebContents, frame: Electron.WebFrameMain) {
  if (sender.isDestroyed() || frame.top !== sender.mainFrame) return;
  if (state.adapters.isVscodeView(sender)) return 'vscode';
  const expected = sender === state.mainWindow?.webContents ? windowOriginFor(state, state.mainHubId) : state.programs.get(sender);
  if (expected && expected === frame.origin && sender.mainFrame.origin === expected) return 'app';
}

export function auxiliaryTarget(state: MainState, id: string, request: unknown, channel: string) {
  const entry = state.windows.get(id);
  if (entry?.kind !== 'detached' || entry.hubId !== state.mainHubId || entry.win.isDestroyed()) return;
  if ((channel === channels.closeAnswer || channel === channels.windowDock) && entry.closeRequest !== request) return;
  return entry;
}

export function detachedForWindow(state: MainState, win: BaseWindow | undefined): DetachedEntry | undefined {
  if (!win || win.isDestroyed()) return undefined;
  for (const entry of state.windows.values()) if (entry.kind === 'detached' && entry.win === win) return entry;
}

export function liveWindows(state: MainState): TrackedWindow[] {
  return [...state.windows.values()].filter(({ win }) => !win.isDestroyed());
}

/** Captures the main window's restorable geometry without clobbering normal
 * bounds or maximized state while minimized (Windows -32000 coords) or fullscreen. */
export function captureMainWindowGeometry(win: BrowserWindow | undefined): { bounds: StartupBounds; maximized: boolean } | undefined {
  if (!win || win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return undefined;
  return { bounds: win.getNormalBounds(), maximized: win.isMaximized() };
}

export function advanceQuit(state: MainState, finish: () => void): void {
  // An unrelated close must not send a second close to the window whose
  // page is deciding. A repeated explicit Quit still does (lifecycle.ts).
  if (!state.quitAfterClose || state.reportingError || (state.quitTarget && !state.quitTarget.isDestroyed())) return;
  const main = state.mainWindow;
  if (main && !main.isDestroyed()) {
    state.quitTarget = main;
    main.close();
  } else finish();
}

export function canShowHub(state: MainState, hubId: string): boolean {
  if (!state.serving || state.quitting || state.reportingError) return false;
  return hubId === DEFAULT_LOCAL_HUB_ID || !!state.remoteHubs?.store.connectionRecord(hubId);
}

export function windowHubSwitch(state: MainState, replace: (hubId: string) => boolean) {
  // A new or reopened tab did not participate in the pending question.
  let participants: WeakSet<TrackedWindow>;
  return hubSwitch({
    canSwitch: (hubId) => !state.quitAfterClose && canShowHub(state, hubId),
    current: () => (state.mainWindow && !state.mainWindow.isDestroyed() ? state.mainHubId : undefined),
    guard() {
      const entries = liveWindows(state);
      participants = new WeakSet(entries);
      return entries.find((e) => e.kind === 'main')?.guard;
    },
    replace: (hubId) => liveWindows(state).every((entry) => participants.has(entry)) && replace(hubId),
  });
}

export function forgetMainPage(state: MainState): void {
  state.folders.takenBy(undefined);
  state.notifications.takenBy(undefined);
  state.notifications.setBadgeCount(0);
}

export function resetWindowPage(entry: TrackedWindow): void {
  if (entry.kind === 'main') entry.guard.reset();
  entry.disabledCommands.clear();
  if (entry.kind === 'detached') {
    entry.closeRequest = undefined;
  }
}

/** Both a normal close and a hub switch retire the exact same resources.
 * Native views still look up their owning hub while reporting destruction. */
export function retireWindow(state: MainState, entry: TrackedWindow): boolean {
  const { id, win } = entry;
  if (state.windows.get(id) !== entry) return false;
  entry.cancelReveal?.();
  state.browserHost?.destroyWindow(id);
  state.vscodeHost?.destroyWindow(id);
  state.presence?.removeWindow(id);
  state.remoteHubs?.detachWindow(id);
  if (entry.kind === 'main') {
    if (state.bootGate) {
      state.bootGate.abort();
      state.bootGate = undefined;
    }
    state.plugins?.emitMainWindowClosing(win);
    forgetMainPage(state);
  }
  resetWindowPage(entry);
  state.windows.delete(id);
  if (state.quitTarget === win) state.quitTarget = undefined;
  return true;
}

export function broadcastHubStatus(
  state: MainState,
  ev: Parameters<NonNullable<ConstructorParameters<typeof RemoteHubManager>[0]['onStatus']>>[0],
): void {
  if (state.mainWindow && !state.mainWindow.isDestroyed() && !state.mainWindow.webContents.isDestroyed()) {
    state.mainWindow.webContents.send(channels.hubsStatus, { ...ev, activeHubId: state.mainHubId });
  }
}

export function broadcastPairProgress(state: MainState, p: HubPairProgress): void {
  if (state.mainWindow && !state.mainWindow.isDestroyed() && !state.mainWindow.webContents.isDestroyed()) {
    state.mainWindow.webContents.send(channels.hubsPairProgress, p);
  }
}

function broadcast(state: MainState, channel: string, payload: unknown, hubId?: string): void {
  for (const { win, hubId: owner, kind } of state.windows.values()) {
    if (kind !== 'main') continue;
    if (hubId !== undefined && owner !== hubId) continue;
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
  }
}

export function broadcastForwardsChanged(
  state: MainState,
  ev: Parameters<NonNullable<ConstructorParameters<typeof RemoteForwardsManager>[0]['onChanged']>>[0],
): void {
  broadcast(state, channels.forwardsChanged, ev, ev.hubId);
}

/** Every window of every hub reloads the Web Apps catalog at revision rev. */
export function broadcastWebAppsCatalog(state: MainState, rev: number): void {
  broadcast(state, channels.profilesCatalogChanged, rev);
}

/** Every window of every hub reads the proxy rules again. */
export function broadcastProxyRules(state: MainState): void {
  broadcast(state, channels.browserProxyRulesChanged, undefined);
}

export function broadcastAppIcon(state: MainState, update: WebAppIconUpdate): void {
  if (isWebAppIcon(update.icon)) broadcast(state, channels.profilesAppIcon, update);
}

export function broadcastDiagnostic(state: MainState, entry: ShellDiagnosticEntry | number): void {
  broadcast(state, typeof entry === 'number' ? channels.diagnosticsCleared : channels.diagnosticsEntry, entry);
}

export function broadcastPresence(state: MainState, snap: DesktopPresenceState): void {
  broadcast(state, channels.presenceState, snap);
}
