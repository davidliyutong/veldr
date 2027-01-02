// Derived window.desktopShell TypeScript interfaces built strictly from
// HOST_ENDPOINTS type definitions.

import type {
  CallEndpointName,
  CallSpecKey,
  EndpointParams,
  EndpointResult,
  EndpointSpecTable,
  EventEndpointName,
  SendEndpointName,
  SendSpecKey,
  SpecParams,
  SpecResult,
} from './endpoints';
import type { HostMode } from './schema';
import type { DesktopTitlebarMeta } from './window';

type CallMethod<K extends CallEndpointName> =
  EndpointParams<K> extends void ? () => Promise<EndpointResult<K>> : (arg: EndpointParams<K>) => Promise<EndpointResult<K>>;

type SendMethod<K extends SendEndpointName> = EndpointParams<K> extends void ? () => void : (arg: EndpointParams<K>) => void;

type EventMethod<K extends EventEndpointName> =
  undefined extends EndpointParams<K>
    ? (fn: (payload?: EndpointParams<K>) => void) => () => void
    : (fn: (payload: EndpointParams<K>) => void) => () => void;

/** Secondary standalone tab windows managed by the desktop shell. */
export interface DesktopWindows {
  auxiliary?(token: string): DetachedDesktopShell;
  openTab?: CallMethod<'windows.openTab'>;
  dock: CallMethod<'windows.dock'>;
  isOverMain(screenX: number, screenY: number): Promise<EndpointResult<'windows.isOverMain'>>;
  ready?: SendMethod<'windows.ready'>;
  onPresence?: EventMethod<'presence.state'>;
}

export interface DesktopNotifications {
  supported: CallMethod<'notifications.supported'>;
  show: CallMethod<'notifications.show'>;
  close: SendMethod<'notifications.close'>;
  setBadgeCount?: SendMethod<'notifications.setBadgeCount'>;
  onClick: EventMethod<'notifications.click'>;
}

export interface DesktopBrowser {
  onKeyUp?: EventMethod<'browser.keyUp'>;
  create?: CallMethod<'browser.create'>;
  place?: SendMethod<'browser.place'>;
  navigate?: CallMethod<'browser.navigate'>;
  goBack?: SendMethod<'browser.goBack'>;
  goForward?: SendMethod<'browser.goForward'>;
  reload?: SendMethod<'browser.reload'>;
  stop?: SendMethod<'browser.stop'>;
  devtools?: CallMethod<'browser.devtools'>;
  setShortcuts?: SendMethod<'browser.setShortcuts'>;
  destroy?: SendMethod<'browser.destroy'>;
  closePopup?: SendMethod<'browser.closePopup'>;
  focus?: SendMethod<'browser.focus'>;
  onNavState?: EventMethod<'browser.navState'>;
  onPopupOpen?: EventMethod<'browser.popupOpen'>;
  onPopupClosed?: EventMethod<'browser.popupClosed'>;
  onViewFocus?: EventMethod<'browser.viewFocus'>;
  onShortcut?: EventMethod<'browser.shortcut'>;
  findInPage?: SendMethod<'browser.findInPage'>;
  stopFindInPage?: SendMethod<'browser.stopFindInPage'>;
  onFoundInPage?: EventMethod<'browser.foundInPage'>;
  proxyRules?: CallMethod<'browser.proxyRules'>;
  setProxyRule?: CallMethod<'browser.setProxyRule'>;
  enableProxyRule?: CallMethod<'browser.enableProxyRule'>;
  removeProxyRule?: CallMethod<'browser.removeProxyRule'>;
  onProxyRulesChanged?: EventMethod<'browser.proxyRulesChanged'>;
}

export interface DesktopProfiles {
  deletePartition?: CallMethod<'profiles.deletePartition'>;
  clearData?: CallMethod<'profiles.clearData'>;
  catalog: CallMethod<'profiles.catalog'>;
  saveCatalog: CallMethod<'profiles.saveCatalog'>;
  onCatalogChanged?: EventMethod<'profiles.catalogChanged'>;
  appIcons?: CallMethod<'profiles.appIcons'>;
  onAppIcon?: EventMethod<'profiles.appIcon'>;
}

export interface DesktopVscode {
  open: CallMethod<'vscode.open'>;
  place: SendMethod<'vscode.place'>;
  destroy: SendMethod<'vscode.destroy'>;
  focus: SendMethod<'vscode.focus'>;
  onFocus: EventMethod<'vscode.viewFocus'>;
  onCrash?: EventMethod<'vscode.viewCrash'>;
}

export interface DesktopVerifyUser {
  available: CallMethod<'vault.available'>;
  canUnlock: CallMethod<'vault.canUnlock'>;
  prove: CallMethod<'vault.prove'>;
  unlock: CallMethod<'vault.unlock'>;
  enroll: CallMethod<'vault.enroll'>;
}

export interface DesktopPrivacy {
  grant: SendMethod<'privacy.grant'>;
  relaunch: SendMethod<'privacy.relaunch'>;
}

export interface DesktopTitlebar extends DesktopTitlebarMeta {
  onFullScreen: EventMethod<'titlebar.fullScreen'>;
}

export interface DesktopHubs {
  list: CallMethod<'hubs.list'>;
  pairSsh: CallMethod<'hubs.pairSsh'>;
  cloud?: CallMethod<'hubs.cloud'>;
  pairOffer?: CallMethod<'hubs.pairOffer'>;
  cancelPair?: CallMethod<'hubs.cancelPair'>;
  onPairProgress?: EventMethod<'hubs.pairProgress'>;
  remove: CallMethod<'hubs.remove'>;
  switchWindowHub: CallMethod<'hubs.switchWindowHub'>;
  reconnect: CallMethod<'hubs.reconnect'>;
  setNotifications: CallMethod<'hubs.setNotifications'>;
  onStatus: EventMethod<'hubs.status'>;
}

export interface DesktopForwards {
  open: CallMethod<'forwards.open'>;
  set: CallMethod<'forwards.set'>;
  stop: CallMethod<'forwards.stop'>;
  disable: CallMethod<'forwards.disable'>;
  list: CallMethod<'forwards.list'>;
  onChanged: EventMethod<'forwards.changed'>;
}

/** Files the app's windows downloaded, on this computer (contract/downloads.ts). */
export interface DesktopDownloads {
  saved: CallMethod<'downloads.saved'>;
  reveal: CallMethod<'downloads.reveal'>;
  open: CallMethod<'downloads.open'>;
  resume?: CallMethod<'downloads.resume'>;
}

/** Bounded desktop shell diagnostics (contract/diagnostics.ts). */
export interface DesktopDiagnostics {
  list: CallMethod<'diagnostics.list'>;
  clear?: CallMethod<'diagnostics.clear'>;
  onEntry: EventMethod<'diagnostics.entry'>;
  onCleared?: EventMethod<'diagnostics.cleared'>;
}

/** Generic preload bridge for a compiled-in desktop plugin's declared IPC
 * endpoints, filtered by window kind, hub mode and OS platform. */
export interface DesktopPluginBridge {
  call(name: string, params?: unknown): Promise<unknown>;
  send(name: string, params?: unknown): void;
}

/** Strongly typed view of a DesktopPluginBridge derived from a plugin's endpoint table. */
export type TypedPluginBridge<T extends EndpointSpecTable> = {
  call<K extends CallSpecKey<T>>(
    name: K,
    ...args: SpecParams<T[K]> extends void ? [] : [params: SpecParams<T[K]>]
  ): Promise<SpecResult<T[K]>>;
  send<K extends SendSpecKey<T>>(name: K, ...args: SpecParams<T[K]> extends void ? [] : [params: SpecParams<T[K]>]): void;
};

/** Preload bridge exposed on window.desktopShell in the main window (derived
 * from HOST_ENDPOINTS). Only renderer/src/host/desktop/ may access this directly. */
export interface DesktopShell {
  /** True when this page is a detached secondary tab window rather than the main window. */
  detached?: boolean;
  /** Hub mode for this window ('local' integrated hub, or 'remote' hub). Defaults to 'local'. */
  mode?: HostMode;
  pluginProcesses?: CallMethod<'extensions.processes'>;
  openExtension?: (id: string, digest?: string) => string;
  onCommand: EventMethod<'menu.command'>;
  /** Where a file the user dropped on the page (or picked) is on disk; empty
   * for anything else. Implemented purely in preload via webUtils.getPathForFile. */
  pathForFile(file: File): string;
  onOpenFolders?: EventMethod<'folderQueue.open'>;
  setDisabledCommands?: SendMethod<'menu.setDisabled'>;
  privacy?: DesktopPrivacy;
  titlebar?: DesktopTitlebar;
  setUnsaved: SendMethod<'closeConfirm.setUnsaved'>;
  onCloseRequest: EventMethod<'closeConfirm.request'>;
  answerClose: SendMethod<'closeConfirm.answer'>;
  verifyUser?: DesktopVerifyUser;
  browser?: DesktopBrowser;
  profiles?: DesktopProfiles;
  vscode?: DesktopVscode;
  hubs?: DesktopHubs;
  forwards?: DesktopForwards;
  downloads?: DesktopDownloads;
  /** Plugin-scoped IPC bridge; returns undefined when no endpoints of `id` are permitted here. */
  plugin?: (id: string) => DesktopPluginBridge | undefined;
  diagnostics?: DesktopDiagnostics;
  metrics?: CallMethod<'metrics.sample'>;
  notifications?: DesktopNotifications;
  windows?: DesktopWindows;
  materials?: readonly string[];
  haptic?: SendMethod<'haptics.tick'>;
}

/** The opener's bridge for targeting a single child (
 * omits main-window-only privacy, titlebar, vault biometric, notifications,
 * metrics, opened-folder queue, profile partition deletion and hubs
 * management). Menu restrictions apply only to the sending window. */
export type DetachedDesktopShell = Pick<
  DesktopShell,
  | 'detached'
  | 'mode'
  | 'onCommand'
  | 'setDisabledCommands'
  | 'pathForFile'
  | 'onCloseRequest'
  | 'answerClose'
  | 'windows'
  | 'browser'
  | 'profiles'
  | 'vscode'
  | 'forwards'
  | 'downloads'
  | 'plugin'
  | 'diagnostics'
  | 'materials'
>;
