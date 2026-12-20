// Step 2/3 host extension ports (`profiles` for desktop identity partitions
// & Web Apps whitelist, `hubs` for paired remote Hubs, and `forwards` for Step 3
// remote loopback listeners).
import type {
  HubListSnapshot,
  DesktopCloudCommand,
  DesktopCloudResult,
  HubPairProgress,
  HubStatusEvent,
  PairOfferArgs,
  PairOfferResult,
  PairSshArgs,
  PairSshResult,
  EndpointParams,
  ProfileSyncResult,
  WebAppIconList,
  WebAppIconUpdate,
  RemoteForwardListResult,
  RemoteForwardOpenArgs,
  RemoteForwardResult,
  RemoteForwardSetArgs,
  RemoteForwardStopArgs,
  RemoteForwardsChangedEvent,
} from '@workspace/desktop-contract';

/** Browser identity pools and desktop Web Apps partition management. */
export interface ProfilesPort {
  /** True when the host manages isolated browser identity partitions and Web Apps. */
  readonly available: boolean;
  /** True when this window may delete a removed profile's persistent partition (main window). */
  readonly canDeletePartition: boolean;
  /** Clears and deletes the persistent session partition for a removed profile. */
  deletePartition(profileId: string, removalId: string): Promise<boolean>;
  /** True when this window may clear a profile's site data (main window). */
  readonly canClearData: boolean;
  /** Clears the cookies, storage and cache of a profile ('' the Default
   * one); sign-ins of its sites are lost. */
  clearData(target: EndpointParams<'profiles.clearData'>): Promise<boolean>;
  /** Refreshes the main process's profile partition whitelist from the built-in Hub /api/ui/web-apps. */
  syncProfiles(): Promise<ProfileSyncResult>;
  /** Every Web App's icon detected by the main process (apps whose icon is `auto`). */
  appIcons(): Promise<WebAppIconList>;
  /** Subscribes to a Web App's detected icon changing. */
  onAppIcon(fn: (update: WebAppIconUpdate) => void): () => void;
}

/** Paired remote Hubs management and window hub switching (desktop main window). */
export interface HubsPort {
  /** True when the host supports pairing and switching between local and remote Hubs. */
  readonly available: boolean;
  list(): Promise<HubListSnapshot>;
  pairSsh(args: PairSshArgs): Promise<PairSshResult>;
  cloud?(args: DesktopCloudCommand): Promise<DesktopCloudResult>;
  /** Pairs by a one-time code (an offer's link or QR text, or a bare code);
   * resolves once the administrator decided or the pairing failed. */
  pairOffer(args: PairOfferArgs): Promise<PairOfferResult>;
  /** Cancels the pairing by code under way; false when none is. */
  cancelPair(): Promise<boolean>;
  onPairProgress(fn: (p: HubPairProgress) => void): () => void;
  remove(hubId: string): Promise<boolean>;
  switchWindowHub(hubId: string): Promise<boolean>;
  reconnect(hubId: string): Promise<boolean>;
  setNotifications(hubId: string, enabled: boolean): Promise<boolean>;
  onStatus(fn: (ev: HubStatusEvent) => void): () => void;
}

/** Host-managed local loopback port forwarding for remote Hub windows (PLAN.md §6.7). */
export interface ForwardsPort {
  /** True when the host manages loopback port-forward listeners natively (remote mode). */
  readonly available: boolean;
  open(args: RemoteForwardOpenArgs): Promise<RemoteForwardResult>;
  set(args: RemoteForwardSetArgs): Promise<RemoteForwardResult>;
  stop(args: RemoteForwardStopArgs): Promise<boolean>;
  list(): Promise<RemoteForwardListResult>;
  onChanged(fn: (ev: RemoteForwardsChangedEvent) => void): () => void;
}
