// Step 2/3 host extension ports (`profiles` for desktop identity partitions
// & Web Apps whitelist, `hubs` for paired remote Hubs, and `forwards` for Step 3
// remote loopback listeners).
import type {
  HubListSnapshot,
  HubStatusEvent,
  PairSshArgs,
  PairSshResult,
  ProfileSyncResult,
  RemoteForwardListResult,
  RemoteForwardOpenArgs,
  RemoteForwardResult,
  RemoteForwardSetArgs,
  RemoteForwardStopArgs,
  RemoteForwardsChangedEvent,
} from '../contract';

/** Browser identity pools and desktop Web Apps partition management. */
export interface ProfilesPort {
  /** True when the host manages isolated browser identity partitions and Web Apps. */
  readonly available: boolean;
  /** True when this window may delete a removed profile's persistent partition (main window). */
  readonly canDeletePartition: boolean;
  /** Clears and deletes the persistent session partition for a removed profile. */
  deletePartition(profileId: string): Promise<boolean>;
  /** Refreshes the main process's profile partition whitelist from the built-in Hub /api/web-apps. */
  syncProfiles(): Promise<ProfileSyncResult>;
}

/** Paired remote Hubs management and window hub switching (desktop main window). */
export interface HubsPort {
  /** True when the host supports pairing and switching between local and remote Hubs. */
  readonly available: boolean;
  list(): Promise<HubListSnapshot>;
  pairSsh(args: PairSshArgs): Promise<PairSshResult>;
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
