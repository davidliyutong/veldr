// Public vault metadata and page requests. Sealed records, credentials,
// and proof verification belong to the hub.

export const VaultCode = {
  Proof: 'vault_proof',
} as const;

export const VaultSubject = {
  Group: 'group',
  Preset: 'preset',
  WorkspaceLink: 'workspace_link',
  Authenticator: 'authenticator',
  File: 'file',
} as const;

export type VaultSubject = (typeof VaultSubject)[keyof typeof VaultSubject];

export const MAX_NAME = 128;
export const MAX_LABEL = 128;
export const MAX_VALUE = 64 << 10;
export const MAX_EXPORT_FILE = 16 << 20;
export const MIN_EXPORT_PASSPHRASE = 12;

export const validName = (n: unknown): n is string => typeof n === 'string' && n.length <= MAX_NAME && /^[A-Za-z_][A-Za-z0-9_]*$/.test(n);

export interface VaultStatus {
  /** '' (no passphrase yet) or 'passphrase'. */
  mode: string;
  locked: boolean;
  /** No passphrase yet: setPassphrase sets it. */
  setup?: boolean;
  /** When the passphrase was set or last changed (RFC 3339). */
  passphraseSet?: string;
}

export interface VaultVariable {
  name: string;
  description: string;
  /** Optional group id; absent when ungrouped. */
  group?: string;
  created: string;
  updated: string;
}

export interface GroupInput {
  name: string;
  description?: string;
}

export interface PresetInput extends GroupInput {
  variables?: readonly string[];
  groups?: readonly string[];
}

export interface VaultGroup extends GroupInput {
  id: string;
  created: string;
  updated: string;
}

export interface VaultPreset extends VaultGroup {
  variables: string[];
  groups: string[];
}

export interface VaultWorkspaceLink {
  machine: string;
  workspace: string;
  presets: string[];
  updated: string;
}

/** A change of a variable; undefined members stay as they are. */
export interface VariableUpdate {
  to?: string;
  description?: string;
  /** Group id; "" removes the variable from its group (ungrouped). */
  group?: string;
  value?: string;
}

export type GroupUpdate = Partial<GroupInput>;
export type PresetUpdate = Partial<PresetInput>;

/** A process behind a request, as the machine's agent saw it. */
export interface VaultProcess {
  pid: number;
  name?: string;
}

interface Caller {
  /** The machine from the authenticated connection, or empty for a page. */
  m: string;
  tool: string;
  /** Client-supplied display hints. */
  client?: string;
  terminal?: string;
  cwd?: string;
  /** The process that asked and its parents, as observed by the node. */
  process?: VaultProcess[];
}

export interface VaultAccess extends Caller {
  id?: number;
  time: string;
  names?: string[];
  /** A page's address and browser. */
  remote?: string;
  userAgent?: string;
  result: string;
  /** Identical list calls or refusals in a row (1 when absent). */
  count?: number;
}

export const Result = {
  Allowed: 'allowed',
  Listed: 'listed',
  /** The requester went away before a reply. */
  Cancelled: 'cancelled',
  Revealed: 'revealed',
  Exported: 'exported',
  /** Values injected into a new panel from workspace-linked presets. */
  Injected: 'injected',
  /** Not released: the vault was locked. */
  VaultLocked: 'vault_locked',
  /** Not released: the record could not be written. */
  LogFailed: 'log_failed',
} as const;

const RELEASES: readonly string[] = [Result.Allowed, Result.Injected, Result.Revealed, Result.Exported];
/** Earlier releases wrote these for per-request approval and app exemptions;
 * never written now; records already in the log keep them (AGENTS.md Rules 7). */
const EARLIER_RELEASES = ['approved', 'approved_always', 'exempted'] as const;

/** Whether a record of result let values out. */
export const released = (result: string) => RELEASES.includes(result) || (EARLIER_RELEASES as readonly string[]).includes(result);

export type ProofPurpose = { for: 'session' } | { for: 'register' };

/** A nonce the hub issued for a purpose; it is also WebAuthn's challenge
 * (base64url). */
export interface ProofChallenge {
  nonce: string;
  rpId: string;
  /** The ids of this host's WebAuthn credentials. */
  credentials: string[];
  /** The desktop authenticator is on and usable here (for a locked vault:
   * the app can unlock it). */
  desktop: boolean;
  /** Seconds the nonce lives. */
  ttl: number;
  /** For unlocking a locked vault: the PRF salt of each credential that
   * unlocks it (credential id → salt, base64url). */
  prf?: Record<string, string>;
  /** For a registration: the salt the new credential's PRF is evaluated
   * with, whose output the hub wraps the key under. */
  prfSalt?: string;
}

/** A variable of an export file, as the preview shows it (never its value). */
export interface ImportVariable {
  name: string;
  description: string;
  /** The vault has a variable of that name. */
  exists: boolean;
  /** Why it cannot be imported as it is: 'invalid_name' (under another
   * name only) or 'invalid'. */
  invalid?: string;
}

export interface ImportPreview {
  exported?: string;
  variables: ImportVariable[];
}

/** The auto-lock as the hub keeps it (the setting vault.autoLock). */
export interface AutoLock {
  /** Seconds without use after which the vault locks; 0: never. */
  after: number;
  /** The setting's time, in seconds. */
  setting: number;
  /** When the vault locks if unused (ISO), while it is unlocked. */
  lockAt?: string;
}
