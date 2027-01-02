import type { PrivacyGrant } from '@workspace/desktop-contract';

/** macOS privacy permissions (Full Disk Access, Accessibility) and the app's
 * relaunch. Available only in the desktop app's main window on macOS in
 * local mode. */
export interface PrivacyPort {
  /** Whether the permissions can be asked for on this host. */
  readonly available: boolean;
  /** Opens System Settings at the permission's list, with a panel of the
   * programs to drag into it. */
  grant(request: PrivacyGrant): void;
  /** Quits and relaunches the desktop app so new grants apply. */
  relaunch(): void;
}
