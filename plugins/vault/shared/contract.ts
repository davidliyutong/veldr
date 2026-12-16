// Public vault metadata and page requests. Sealed records, credentials,
// proof verification and session state belong to the hub.
export const SESSION_HEADER = 'X-Vault-Session';

export const VaultCode = {
  Session: 'vault_session',
  Passphrase: 'vault_passphrase',
  Proof: 'vault_proof',
} as const;

export const VaultSubject = {
  Group: 'group',
  Preset: 'preset',
  WorkspaceLink: 'workspace_link',
  Authenticator: 'authenticator',
  Exemption: 'exemption',
  Request: 'request',
  File: 'file',
} as const;

export type VaultSubject = (typeof VaultSubject)[keyof typeof VaultSubject];

export const MAX_PENDING = 32;
export const MAX_NAME = 128;
export const MAX_LABEL = 128;
export const MAX_VALUE = 64 << 10;
export const MAX_EXPORT_FILE = 16 << 20;
export const MIN_EXPORT_PASSPHRASE = 12;
export const ALL_MACHINES = '*';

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
  /** Machine ids; '*' is every machine. */
  machines: string[];
  injectOnly: boolean;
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

export interface VaultExemption {
  id: string;
  machine: string;
  app: string;
  created: string;
}

/** A change of a variable; undefined members stay as they are. */
export interface VariableUpdate {
  to?: string;
  description?: string;
  /** Group id; "" removes the variable from its group (ungrouped). */
  group?: string;
  machines?: string[];
  injectOnly?: boolean;
  value?: string;
}

export type GroupUpdate = Partial<GroupInput>;
export type PresetUpdate = Partial<PresetInput>;

export const allows = (v: Pick<VaultVariable, 'machines'>, machine: string) =>
  v.machines.includes(ALL_MACHINES) || v.machines.includes(machine);

/** The page anticipates confirmation. The hub repeats the check under
 * the store lock, alongside the current linked-preset policy. */
export function widens(v: VaultVariable, update: VariableUpdate): boolean {
  return (update.injectOnly === false && v.injectOnly) || !!update.machines?.some((m) => !allows(v, m));
}

export const Answer = { Once: 'once', Always: 'always', Deny: 'deny' } as const;
export type Answer = (typeof Answer)[keyof typeof Answer];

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

export interface VaultRequest extends Caller {
  id: string;
  names: string[];
  created: string;
  expires: string;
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
  Approved: 'approved',
  ApprovedAlways: 'approved_always',
  Listed: 'listed',
  /** The user denied the request. */
  Denied: 'denied',
  /** Nobody answered in time (the requester is told denied). */
  Expired: 'expired',
  /** The requester went away before an answer. */
  Cancelled: 'cancelled',
  Revealed: 'revealed',
  Exported: 'exported',
  /** Values given without asking to an exempt app. */
  Exempted: 'exempted',
  /** Values injected into a new panel from workspace-linked presets. */
  Injected: 'injected',
  /** Not released: the record could not be written. */
  LogFailed: 'log_failed',
} as const;

const RELEASES: readonly string[] = [
  Result.Allowed,
  Result.Approved,
  Result.ApprovedAlways,
  Result.Exempted,
  Result.Injected,
  Result.Revealed,
  Result.Exported,
];

/** Whether a record of result let values out. */
export const released = (result: string) => RELEASES.includes(result);

export type ProofPurpose =
  | { for: 'session' }
  | { for: 'answer'; request: string; answer: Exclude<Answer, 'deny'> }
  | { for: 'register' }
  /** Showing the variable's value / letting more machines read it. */
  | { for: 'reveal' | 'change'; request: string };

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
  /** For a session of a locked vault: the PRF salt of each credential that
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
  injectOnly: boolean;
  /** The machines it maps to here ('*': all). */
  machines: string[];
  /** Machines of its list this hub does not know: they will ask. */
  unknown?: string[];
  /** The vault has a variable of that name. */
  exists: boolean;
  /** Why it cannot be imported as it is: 'invalid_name' (under another
   * name only) or 'invalid'. */
  invalid?: string;
}

export interface ImportPreview {
  exported?: string;
  variables: ImportVariable[];
  machines: { id: string; label: string; local: boolean; known: boolean }[];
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
