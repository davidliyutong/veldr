// Step 2/3 host extension ports (`profiles` for desktop identity partitions
// & Web Apps whitelist, and `forwards` for Step 3 remote loopback listeners).
import type { ProfileSyncResult } from '../contract';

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

/** Host-managed local loopback port forwarding (Step 3 extension point). */
export interface ForwardsPort {
  /** True when the host manages loopback port-forward listeners natively. */
  readonly available: boolean;
}
