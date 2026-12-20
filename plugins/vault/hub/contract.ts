import { service } from '../../../backend/plugin-api/plugin.ts';
import type { SecretKind as SSHSecretKind, SecretStatus } from '../../machines/shared/contract.ts';
import { manifest } from '../manifest.gen.ts';

export type { SSHSecretKind };
export type SSHVaultState = SecretStatus['vault'];

/** A saved ssh sign-in secret as clients see it: never the secret. */
export interface SSHInfo {
  machine: string;
  kind: SSHSecretKind;
  updated: string;
}

/** A saved ssh sign-in secret, opened: the secret and ssh's prompt it
 * answers, word for word. */
export interface SSHSecret {
  kind: SSHSecretKind;
  prompt: string;
  secret: string;
}

/** A saved secret about to be used: what it answers, and the secret once
 * it is given to ssh. */
export interface SSHUse {
  kind: SSHSecret['kind'];
  /** ssh's prompt it answers, word for word. */
  prompt: string;
  /** The secret, its release recorded in the access log first; null when
   * the record could not be written (the secret stays). Once. */
  take(): Promise<string | null>;
}

export interface SSHSecrets {
  state(): SSHVaultState;
  /** A machine's saved secrets (one per kind), without the secrets; while
   * locked too. */
  infos(machine: string): SSHInfo[];
  /** Saves a machine's secret of its kind for its target; a Fail with the
   * state's code (vault_locked, no_passphrase, plugin_disabled, …) when it
   * cannot. */
  save(machine: string, target: string, s: SSHSecret): Promise<void>;
  /** A machine's saved secrets for the hub to answer ssh with: none when
   * it has none or the vault does not give them now. Ones that no longer
   * open are removed. */
  use(machine: string, target: string): Promise<SSHUse[]>;
  /** Removes a machine's saved secrets, or the one of kind; whether it had any. */
  forget(machine: string, kind?: SSHSecretKind): Promise<boolean>;
}

export const sshSecrets = service<SSHSecrets>()(manifest, 'sshSecrets');
