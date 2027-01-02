// IPC shared by the renderer and sandboxed preload. Platform policy lives in the shell.

export {
  CONTRACT_LIMITS,
  decodeViewPlace,
  type DecodeResult,
  type EndpointKind,
  type EndpointSpec,
  type HostMode,
  type HostPlatform,
  type HostWindow,
  type ViewRect,
} from './contract/schema';

export { CHANNEL_PORT, type DesktopChannels } from './contract/channels';
export {
  decodeOpenTabOptions,
  type CloseAnswer,
  type CloseReason,
  type DesktopPresenceState,
  type DesktopTitlebarMeta,
  type OpenedFolders,
  type OpenTabWindowOptions,
  type ProcessUsage,
  type ScreenPoint,
} from './contract/window';

export {
  decodeNotificationOptions,
  decodeNotificationTarget,
  type DesktopNotificationOptions,
  type NotificationTarget,
} from './contract/notifications';

export { layoutMcp, desktopLayoutOperations } from './contract/inspectionRpc';
export {
  inspectionPipeRequest,
  inspectionPipeOutput,
  inspectionResponse,
  inspectionOutput,
  inspectionJobSchema,
  inspectionReplySchema,
  inspectionGrantSchema,
  inspectionAllowResultSchema,
  inspectionNextParamsSchema,
  inspectionRevokeParamsSchema,
  layoutScopeSchema,
  captureLineLimit,
  inspectionPhaseMs,
  type InspectionActivity,
  type InspectionAllowResult,
  type InspectionCapabilities,
  type InspectionFocus,
  type InspectionNextParams,
  type InspectionOutput,
  type CapturePlan,
  inspectionRequest,
  inspectionPolicy,
  inspectionEvents,
  type LayoutScope,
  type PluginChoice,
  type InspectionJob,
  type InspectionReply,
  type InspectionRequest,
  type InspectionResult,
} from './contract/inspection';
export type { DesktopEnroll, DesktopUnlock, PrivacyGrant, VerifyKind } from './contract/auth';

export {
  isWebAppIcon,
  WEB_APP_ICON_DATA_URL_RE,
  type BrowserCreateOptions,
  type BrowserNavigateArgs,
  type BrowserPlaceArgs,
  type BrowserViewError,
  type BrowserViewResult,
  type SwipeKey,
  type WebAppIconList,
  type WebAppIconUpdate,
  webAppsDocSchema,
  type WebAppsCatalogError,
  type WebAppsCatalogSnapshot,
  type WebAppsDocInput,
  type WebAppsReadResult,
  type WebAppsSaveRequest,
  type WebAppsSaveResult,
} from './contract/browser';

export type {
  BrowserFindInPageArgs,
  BrowserFoundInPageEvent,
  BrowserNavError,
  BrowserNavState,
  BrowserPopupClosed,
  BrowserPopupOpen,
  BrowserShortcutEvent,
  BrowserStopFindAction,
  BrowserStopFindInPageArgs,
  BrowserViewFocus,
} from './contract/browserEvents';

export {
  isReservedProxyHost,
  matchProxyRule,
  proxyPattern,
  type ProxyRule,
  type ProxyRuleResult,
  type ProxyRuleSet,
  type ProxyRulesSnapshot,
} from './contract/proxyRules';

export type { VscodeOpenArgs, VscodePlaceArgs, VscodeViewCrash, VscodeViewFocus } from './contract/vscode';
export { partitionEvidence, type PartitionEvidence, type ShellDiagnosticEntry, type ShellDiagnosticLevel } from './contract/diagnostics';

export {
  isValidHubBinary,
  isValidHubKey,
  isValidSpkiPin,
  isValidWssHubUrl,
  type HubAddress,
  type HubConnectionState,
  type HubListSnapshot,
  type HubNotificationsArgs,
  type HubStatusEvent,
  type KnownHubAddress,
  type PairedHubSummary,
  type UnknownHubAddress,
} from './contract/hubs';

export {
  HubPairStage,
  type DesktopCloudCommand,
  type DesktopCloudResult,
  type HubPairProgress,
  type PairOfferArgs,
  type PairOfferResult,
  type PairSshArgs,
  type PairSshResult,
} from './contract/hubPairing';

export type {
  RemoteForward,
  RemoteForwardError,
  RemoteForwardListResult,
  RemoteForwardMode,
  RemoteForwardOpenArgs,
  RemoteForwardResult,
  RemoteForwardsChangedEvent,
  RemoteForwardSetArgs,
  RemoteForwardStopArgs,
  RemoteUnrestoredForward,
  RemoteDisabledForward,
} from './contract/forwards';

export {
  DOWNLOAD_ID_RE,
  type DownloadOpenResult,
  type DownloadResumeResult,
  type DownloadRevealResult,
  type DownloadSaved,
} from './contract/downloads';

export {
  decodeEndpointParams,
  decodeEndpointResult,
  decodeSpecParams,
  decodeSpecResult,
  endpointPermits,
  HOST_ENDPOINT_LIST,
  HOST_ENDPOINTS,
  HOST_ENDPOINTS_BY_CHANNEL,
  type CallEndpointName,
  type CallSpecKey,
  type EndpointChannel,
  type EndpointEntry,
  type EndpointName,
  type EndpointParams,
  type EndpointResult,
  type EndpointSpecTable,
  type EndpointTable,
  type EventEndpointName,
  type InboundEndpointName,
  type PluginEndpointRegistry,
  type SendEndpointName,
  type SendSpecKey,
  type SpecParams,
  type SpecResult,
} from './contract/endpoints';

export type {
  DesktopBrowser,
  DesktopDiagnostics,
  DesktopDownloads,
  DesktopForwards,
  DesktopHubs,
  DesktopNotifications,
  DesktopPluginBridge,
  DesktopPrivacy,
  DesktopProfiles,
  DesktopShell,
  DesktopTitlebar,
  DesktopVerifyUser,
  DesktopVscode,
  DesktopWindows,
  DetachedDesktopShell,
  TypedPluginBridge,
} from './contract/shell';
