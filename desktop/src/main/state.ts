// Shared runtime state and window/hub lookup helpers for the desktop main process.
import type { DownloadRecords } from '../downloads';
import type { BaseWindow, BrowserWindow, Session, WebContents } from 'electron';
import registry from '../../../spec/generated/registry.json';
import tokens from '../../../spec/tokens.json';
import {
  isWebAppIcon,
  type DesktopPresenceState,
  type HubPairProgress,
  type ReparentTarget,
  type ShellDiagnosticEntry,
  type WebAppIconUpdate,
} from '../../../web/src/host/contract';
import { channels } from '../bridge';
import { ShellDiagnostics } from '../diagnostics';
import type { BrowserCdpController } from '../browserCdp';
import type { BrowserHost } from '../browserHost';
import type { CloseGuard } from '../closeGuard';
import type { QuitWindow } from '../detached';
import type { FolderQueue } from '../folders';
import type { DesktopError, HubHost } from '../hub';
import type { DesktopBrowserBridge } from '../hubBridge';
import type { RemoteHubManager } from '../hubs';
import type { ResolvedIpcSender } from '../ipcContract';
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
import type { ShellAssets } from '../uiAssets';
import type { Verifier } from '../verify';
import { DEFAULT_LOCAL_HUB_ID, type VscodeHost } from '../vscodeHost';
import type { WebAppIcons } from '../webAppIcons';
import type { ProfileWhitelist } from '../webApps';
import type { ElectronAdapters } from './adapters';

export const MAIN_WINDOW_ID = 'main';
export const detachedWindowId = (key: string) => `detached:${key}`;

export interface DetachedEntry {
  key: string;
  hubId: string;
  win: BrowserWindow;
  guard: CloseGuard;
  docking: boolean;
  dockTimer?: ReturnType<typeof setTimeout>;
}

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
  readonly detachedWindows: Map<string, DetachedEntry>;

  hub?: HubHost;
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
  verify?: Verifier;
  /** Where the app's windows saved their downloads (downloads.ts). */
  downloads?: DownloadRecords;
  /** The UI's static files the shell serves every window (uiAssets.ts;
   * the Vite proxy in development). */
  assets?: ShellAssets;

  mainWindow?: BrowserWindow;
  mainHubId: string;
  switchingMainWindow: boolean;
  guard?: CloseGuard;
  serving: boolean;
  bootGate?: StartupGate;
  quitting: boolean;
  quitAfterClose: boolean;
  quitTarget?: BrowserWindow;
  stopped: boolean;
  systemShutdown: boolean;
  reportingError: boolean;
  stopFollowing: () => void;
  stopDevWatch: () => void;

  bindings: Binding[];
  language: string;
  zoomFactor: number;
  uiFontSize: number;
  material: string;
  mainDisabled: Set<string>;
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
    detachedWindows: new Map(),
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
    language: 'auto',
    zoomFactor: 1,
    uiFontSize: tokens.font.root,
    material: DEFAULT_MATERIAL,
    mainDisabled: new Set(),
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
  if (windowId === MAIN_WINDOW_ID) return state.mainHubId;
  if (windowId.startsWith('detached:')) return state.detachedWindows.get(windowId.slice('detached:'.length))?.hubId;
  return undefined;
}

export function hubIdOf(state: MainState, ctx: ResolvedIpcSender<DetachedEntry>): string {
  return ctx.window === 'detached' && ctx.detached ? ctx.detached.hubId : state.mainHubId;
}

export function windowIdOf(ctx: ResolvedIpcSender<DetachedEntry>): string {
  return ctx.window === 'detached' && ctx.detached ? detachedWindowId(ctx.detached.key) : MAIN_WINDOW_ID;
}

export function resolveTargetWindowId(callerWindowId: string, target: ReparentTarget): string {
  if (target.window === 'main') return MAIN_WINDOW_ID;
  if (target.window === 'self') return callerWindowId;
  return detachedWindowId(`${target.m}\n${target.pane}`);
}

export function detachedForContents(state: MainState, contents: WebContents): DetachedEntry | undefined {
  for (const entry of state.detachedWindows.values()) {
    if (!entry.win.isDestroyed() && entry.win.webContents === contents) return entry;
  }
  return undefined;
}

export function detachedForWindow(state: MainState, win: BaseWindow | undefined): DetachedEntry | undefined {
  if (!win) return undefined;
  for (const entry of state.detachedWindows.values()) {
    if (!entry.win.isDestroyed() && entry.win === win) return entry;
  }
  return undefined;
}

export function trackedQuitWindows(state: MainState): QuitWindow<BrowserWindow>[] {
  const out: QuitWindow<BrowserWindow>[] = [];
  for (const entry of state.detachedWindows.values()) {
    if (!entry.win.isDestroyed()) out.push({ window: entry.win, kind: 'detached', unsaved: entry.guard.hasUnsaved() });
  }
  if (state.mainWindow && !state.mainWindow.isDestroyed()) {
    out.push({ window: state.mainWindow, kind: 'main', unsaved: state.guard?.hasUnsaved() ?? false });
  }
  return out;
}

export function hasOpenTrackedWindow(state: MainState): boolean {
  return trackedQuitWindows(state).length > 0;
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

export function broadcastForwardsChanged(
  state: MainState,
  ev: Parameters<NonNullable<ConstructorParameters<typeof RemoteForwardsManager>[0]['onChanged']>>[0],
): void {
  if (state.mainWindow && !state.mainWindow.isDestroyed() && !state.mainWindow.webContents.isDestroyed() && state.mainHubId === ev.hubId) {
    state.mainWindow.webContents.send(channels.forwardsChanged, ev);
  }
  for (const entry of state.detachedWindows.values()) {
    if (!entry.win.isDestroyed() && !entry.win.webContents.isDestroyed() && entry.hubId === ev.hubId) {
      entry.win.webContents.send(channels.forwardsChanged, ev);
    }
  }
}

/** Tells every window of the app that a Web App's detected icon changed. */
export function broadcastAppIcon(state: MainState, update: WebAppIconUpdate): void {
  if (!isWebAppIcon(update.icon)) return;
  const wins = [state.mainWindow, ...[...state.detachedWindows.values()].map((e) => e.win)];
  for (const win of wins) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channels.profilesAppIcon, update);
  }
}

/** Pushes a new desktop shell diagnostic entry to every live app window. */
export function broadcastDiagnostic(state: MainState, entry: ShellDiagnosticEntry): void {
  const wins = [state.mainWindow, ...[...state.detachedWindows.values()].map((e) => e.win)];
  for (const win of wins) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channels.diagnosticsEntry, entry);
  }
}

/** Pushes desktop human-presence updates (focus, sub-view activity, OS lock/idle)
 * to every live app window so each window relays them over its hub `/ws`. */
export function broadcastPresence(state: MainState, snap: DesktopPresenceState): void {
  const wins = [state.mainWindow, ...[...state.detachedWindows.values()].map((e) => e.win)];
  for (const win of wins) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channels.presenceState, snap);
  }
}
