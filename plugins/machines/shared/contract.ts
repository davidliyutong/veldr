export const SECRET_KINDS = ['password', 'passphrase'] as const;
export type SecretKind = (typeof SECRET_KINDS)[number];
export const isSecretKind = (kind: string): kind is SecretKind => SECRET_KINDS.some((k) => k === kind);

export const VAULT_STATES = ['unlocked', 'locked', 'setup', 'off', 'unavailable'] as const;

/** Public metadata only. SSH prompts and answers stay in the vault. */
export interface SecretStatus {
  secrets: Array<{ kind: SecretKind; updated: string }>;
  vault: (typeof VAULT_STATES)[number];
}
