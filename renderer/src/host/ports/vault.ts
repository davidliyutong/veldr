import type { DesktopVerifyUser } from '@workspace/desktop-contract';

export type VaultVerifyUser = DesktopVerifyUser;

/** Native biometric / OS user verification for the variable vault (Touch ID,
 * Windows Hello). Available in the desktop app's main window (both local and
 * remote modes). */
export interface VaultPort {
  /** Whether the host provides system user verification for the vault. */
  readonly available: boolean;
  /** The verifier bridge when available, or undefined in detached windows. */
  readonly verifyUser?: VaultVerifyUser;
}
