// Active host adapter entry point for the web UI: selects the desktop adapter
// when running inside the Electron shell and the browser adapter otherwise.
import { browserHost } from './browser';
import { capsOf, type HostCaps } from './caps';
import type { HostMode } from './contract';
import { currentDesktopHost } from './desktop';
import type { HostPorts } from './ports';

export { browserHost, createBrowserHost } from './browser';
export { capsOf, type HostCaps } from './caps';
export { createDesktopHost } from './desktop';
export * from './ports';
export {
  CHANNEL_PORT,
  CONTRACT_LIMITS,
  HOST_ENDPOINTS,
  HOST_ENDPOINT_LIST,
  HOST_ENDPOINTS_BY_CHANNEL,
  decodeEndpointParams,
  decodeEndpointResult,
  endpointPermits,
  type BrowserCreateOptions,
  type BrowserNavError,
  type BrowserNavigateArgs,
  type BrowserNavState,
  type BrowserPlaceArgs,
  type BrowserPopupClosed,
  type BrowserPopupOpen,
  type BrowserReparentArgs,
  type BrowserShortcutEvent,
  type BrowserViewError,
  type BrowserViewFocus,
  type BrowserViewResult,
  type CloseAnswer,
  type CloseReason,
  type DesktopBrowser,
  type DesktopChannels,
  type DesktopEnroll,
  type DesktopForwards,
  type DesktopHubs,
  type DesktopNotificationOptions,
  type DesktopNotifications,
  type DesktopPrivacy,
  type DesktopProfiles,
  type DesktopTitlebar,
  type DesktopTitlebarMeta,
  type DesktopUnlock,
  type DesktopVerifyUser,
  type DesktopVscode,
  type DesktopWindows,
  type EndpointChannel,
  type EndpointEntry,
  type EndpointKind,
  type EndpointName,
  type EndpointParams,
  type EndpointResult,
  type HostMode,
  type HostPlatform,
  type HostWindow,
  type HubAddress,
  type HubConnectionState,
  type HubListSnapshot,
  type HubNotificationsArgs,
  type HubStatusEvent,
  type KnownHubAddress,
  type NotificationTarget,
  type OpenTabWindowOptions,
  type OpenedFolders,
  type PairSshArgs,
  type PairSshResult,
  type PairedHubSummary,
  type ProcessUsage,
  type ProfileSyncResult,
  type RemoteForward,
  type RemoteForwardError,
  type RemoteForwardListResult,
  type RemoteForwardMode,
  type RemoteForwardOpenArgs,
  type RemoteForwardResult,
  type RemoteForwardSetArgs,
  type RemoteForwardStopArgs,
  type RemoteForwardsChangedEvent,
  type ReparentTarget,
  type ScreenPoint,
  type SwipeKey,
  type UnknownHubAddress,
  type VerifyKind,
  type ViewRect,
  type VscodeOpenArgs,
  type VscodePlaceArgs,
  type VscodeReparentArgs,
  type VscodeViewFocus,
} from './contract';

let overrideHost: HostPorts | undefined;

/** Returns the active host adapter ports (desktop in Electron, browser otherwise). */
export function host(): HostPorts {
  if (overrideHost) return overrideHost;
  return currentDesktopHost() ?? browserHost;
}

/** Reports capability availability per host port so the UI decides what to show. */
export function hostCaps(): HostCaps {
  return capsOf(host());
}

/** True when the UI is running inside the desktop shell rather than a browser tab. */
export function isDesktopHost(): boolean {
  return host().kind === 'desktop';
}

/** Active hub mode ('local' integrated hub vs 'remote' hub). */
export function hostMode(): HostMode {
  return host().mode;
}

/** Test helper: installs a custom HostPorts override, or clears it with undefined. */
export function setHostForTest(ports: HostPorts | undefined): void {
  overrideHost = ports;
}
