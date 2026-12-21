// A machine's ssh sign-in from a page and its saved sign-in secret, as the
// hub's routes below /api/m/{id}/auth give them (docs/features/02): the
// sign-in passes ssh's prompts to the page one at a time; a password or
// passphrase may be remembered, which the hub keeps sealed in the Variable
// Vault and never sends back.
import { answer, jsonInit, request } from '@host/http';
import * as z from 'zod/mini';
import { SECRET_KINDS, VAULT_STATES, type SecretKind, type SecretStatus } from '../shared/contract.ts';

export type { SecretKind, SecretStatus };

export type LoginPrompt =
  | { kind: SecretKind; text: string; remember: boolean }
  | { kind: 'other'; text: string; remember: false }
  | { kind: 'hostkey'; text: string; remember: false; host: string; fingerprint: string };

export type LoginStep =
  | { login: string; prompt: LoginPrompt }
  | { done: true; ok: false; code?: string; detail?: string }
  | ({ done: true; ok: true } & ({ saved?: true; save_error?: never } | { saved?: never; save_error: string }));

export type LoginAnswer =
  | { login: string; value: string; remember: boolean; accept_host_key?: never }
  | { login: string; accept_host_key: string; value?: never; remember?: never };

const statusSchema = z.object({
  secrets: z.array(z.object({ kind: z.enum(SECRET_KINDS), updated: z.string() })),
  vault: z.enum(VAULT_STATES),
});

const base = (m: string) => `/api/m/${encodeURIComponent(m)}/auth`;

export const secretStatus = async (m: string, signal?: AbortSignal): Promise<SecretStatus> =>
  statusSchema.parse(await answer(await request(`${base(m)}/secret`, { signal })));

export const forgetSecret = async (m: string, kind: SecretKind): Promise<{ removed: boolean }> =>
  answer<{ removed: boolean }>(await request(`${base(m)}/secret?kind=${kind}`, { method: 'DELETE' }));

/** Starts a sign-in (no login) or answers the prompt it waits on. */
export const loginStep = async (m: string, body?: LoginAnswer): Promise<LoginStep> =>
  answer<LoginStep>(await request(`${base(m)}/login`, jsonInit('POST', body ?? {})));

/** Ends a sign-in under way; failures do not matter (it ends by itself). */
export const cancelLogin = (m: string, login: string): void => {
  void request(`${base(m)}/login?login=${encodeURIComponent(login)}`, { method: 'DELETE' }).catch(() => {});
};
