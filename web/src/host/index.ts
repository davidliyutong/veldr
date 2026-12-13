// Active host adapter entry point for the web UI: desktop (Electron) is the
// sole runtime, with `setHostForTest` providing injection for unit tests.
import { capsOf, type HostCaps } from './caps';
import type { HostMode } from './contract';
import { createDesktopHost, currentDesktopHost } from './desktop';
import type { HostPorts } from './ports';

export { capsOf, type HostCaps } from './caps';
export { createDesktopHost } from './desktop';
export * from './ports';
export {
  CHANNEL_PORT,
  CONTRACT_LIMITS,
  HOST_ENDPOINTS,
  HOST_ENDPOINT_LIST,
  HOST_ENDPOINTS_BY_CHANNEL,
  HubPairStage,
  decodeEndpointParams,
  decodeEndpointResult,
  endpointPermits,
  isWebAppIcon,
  type BrowserCreateOptions,
  type BrowserFindInPageArgs,
  type BrowserFoundInPageEvent,
  type BrowserNavError,
  type BrowserNavigateArgs,
  type BrowserNavState,
  type BrowserPlaceArgs,
  type BrowserPopupClosed,
  type BrowserPopupOpen,
  type BrowserReparentArgs,
  type BrowserShortcutEvent,
  type BrowserStopFindAction,
  type BrowserStopFindInPageArgs,
  type BrowserViewError,
  type BrowserViewFocus,
  type BrowserViewResult,
  type CloseAnswer,
  type CloseReason,
  type DesktopBrowser,
  type DesktopChannels,
  type DesktopDiagnostics,
  type DesktopDownloads,
  type DesktopEnroll,
  type DesktopForwards,
  type DesktopHubs,
  type DesktopNotificationOptions,
  type DesktopNotifications,
  type DesktopPresenceState,
  type DesktopPrivacy,
  type DesktopProfiles,
  type DesktopTitlebar,
  type DesktopTitlebarMeta,
  type DesktopUnlock,
  type DesktopVerifyUser,
  type DesktopVscode,
  type DesktopWindows,
  type DownloadOpenResult,
  type DownloadResumeResult,
  type DownloadRevealResult,
  type DownloadSaved,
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
  type HubPairProgress,
  type HubStatusEvent,
  type KnownHubAddress,
  type NotificationTarget,
  type OpenTabWindowOptions,
  type OpenedFolders,
  type PairOfferArgs,
  type PairOfferResult,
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
  type RemoteUnrestoredForward,
  type RemoteForwardsChangedEvent,
  type ReparentTarget,
  type ScreenPoint,
  type ShellDiagnosticEntry,
  type ShellDiagnosticLevel,
  type SwipeKey,
  type UnknownHubAddress,
  type VerifyKind,
  type ViewRect,
  type VscodeOpenArgs,
  type VscodePlaceArgs,
  type VscodeReparentArgs,
  type VscodeViewCrash,
  type VscodeViewFocus,
  type WebAppIconList,
  type WebAppIconUpdate,
} from './contract';

let overrideHost: HostPorts | undefined;
const fallbackDesktopHost: HostPorts = createDesktopHost();

/** Returns the active desktop host adapter ports (or test override / empty
 * desktop fallback when running in jsdom unit tests without preload). */
export function host(): HostPorts {
  if (overrideHost) return overrideHost;
  return currentDesktopHost() ?? fallbackDesktopHost;
}

/** Reports capability availability per host port so the UI decides what to show. */
export function hostCaps(): HostCaps {
  return capsOf(host());
}

/** Active hub mode ('local' integrated hub vs 'remote' hub). */
export function hostMode(): HostMode {
  return host().mode;
}

/** Test helper: installs a custom HostPorts override, or clears it with undefined. */
export function setHostForTest(ports: HostPorts | undefined): void {
  overrideHost = ports;
}
