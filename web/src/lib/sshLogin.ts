// A machine's ssh sign-in from a page and its saved sign-in secret, as the
// hub's routes below /api/m/{id}/auth give them (docs/features/02): the
// sign-in passes ssh's prompts to the page one at a time; a password or
// passphrase may be remembered, which the hub keeps sealed in the Variable
// Vault and never sends back.
import { answer, jsonInit, request } from './api';

export type PromptKind = 'password' | 'passphrase' | 'hostkey' | 'other';

/** What ssh asks next, or how the sign-in ended. A host key never seen
 * comes with its host and fingerprint, and may_accept: whether this page
 * may trust it (an administrator). */
export type LoginStep =
  | {
      login: string;
      prompt: { kind: PromptKind; text: string; remember: boolean; host?: string; fingerprint?: string };
      may_accept?: boolean;
    }
  | { done: true; ok: boolean; code?: string; detail?: string; saved?: boolean; save_error?: string };

/** Whether the vault can keep or give a secret now. */
export type VaultState = 'unlocked' | 'locked' | 'setup' | 'off' | 'unavailable';

export type SecretKind = 'password' | 'passphrase';

/** A machine's saved secrets, one per kind (a hub of an earlier release
 * keeps one: saved alone), and the vault's state. */
export interface SecretStatus {
  saved: { kind: SecretKind; updated: string } | null;
  secrets?: Array<{ kind: SecretKind; updated: string }>;
  vault: VaultState;
}

const base = (m: string) => `/api/m/${encodeURIComponent(m)}/auth`;

export const secretStatus = async (m: string): Promise<SecretStatus> => answer<SecretStatus>(await request(`${base(m)}/secret`));

/** Forgets a machine's saved secrets, or the one of kind. */
export const forgetSecret = async (m: string, kind?: SecretKind): Promise<{ removed: boolean }> =>
  answer<{ removed: boolean }>(await request(`${base(m)}/secret${kind ? `?kind=${kind}` : ''}`, { method: 'DELETE' }));

/** Starts a sign-in (no login) or answers the prompt it waits on. */
export const loginStep = async (
  m: string,
  body: { login?: string; value?: string; remember?: boolean; accept_host_key?: string } = {},
): Promise<LoginStep> => answer<LoginStep>(await request(`${base(m)}/login`, jsonInit('POST', body)));

/** Ends a sign-in under way; failures do not matter (it ends by itself). */
export const cancelLogin = (m: string, login?: string): void => {
  void request(`${base(m)}/login${login ? `?login=${encodeURIComponent(login)}` : ''}`, { method: 'DELETE' }).catch(() => {});
};
