// Shared constants, types, errors, validators and internal host contract for
// the variable vault store (backend/features/vault/store.ts).
import { htmlSafeJSON, sortByUTF8, Subject, unb64, VaultError, type KDF, type Key, type Sealed } from '../crypto.ts';
import { isDesktop, UNLOCK_PRF, validText, type UnlockEntry } from '../unlock.ts';

export const FILE_VERSION = 3;
export const MAX_NAME = 128;
export const MAX_VALUE = 64 << 10;
export const MAX_DESCRIPTION = 1 << 10;
export const MAX_MACHINES = 256;
export const MAX_MACHINE_ID = 256;
export const MAX_ENTRIES = 1000;
export const MAX_GROUPS = 128;
export const MAX_PRESETS = 128;
export const MAX_WORKSPACE_LINKS = 256;
export const MAX_PRESETS_PER_WORKSPACE = 32;
export const MAX_LABEL = 128;
export const MAX_WORKSPACE_ID = 128;
export const MAX_EXEMPTIONS = 64;
/** Process names as the kernels keep them (15 bytes on Linux). */
export const MAX_APP = 15;
const MAX_APP_FIELD = 64;
export const MAX_AUTHENTICATORS = 16;
/** In a variable's machines: every machine may read it. */
export const ALL_MACHINES = '*';
/** Saved ssh sign-in secrets: one per machine, each at most this long. */
export const MAX_SSH_SECRETS = 256;
export const MAX_SSH_SECRET = 4 << 10;
export const MAX_SSH_PROMPT = 1 << 10;
export const MAX_SSH_TARGET = 1 << 10;
export const KIND_WEBAUTHN = 'webauthn';
export const KIND_DESKTOP = 'desktop';
export const MODE_PASSPHRASE = 'passphrase';

/** New passphrases' Argon2id (RFC 9106's second option). */
export const DEFAULT_KDF = { time: 3, memory: 64 << 10, threads: 4 };
/** A file's derivation within these bounds only, so an edited file can
 * neither weaken it nor exhaust memory. */
export const KDF_BOUNDS = { salt: 16, maxTime: 10, minMemory: 8 << 10, maxMemory: 1 << 20, maxThreads: 16 };

export const MIN_PASSPHRASE_DAYS = 1;
export const MAX_PASSPHRASE_DAYS = 90;

export const GUARD_AD = '#guard';
export const CHECK_AD = '#check';
export const CHECK_TEXT = 'vault-check';
export const PASSPHRASE_AT_AD = '#passphraseAt';
export const POLICY_AD = '#policy';
export const ZERO_TIME = '0001-01-01T00:00:00Z';
export const DAY = 24 * 3600 * 1000;

export const err = {
  locked: () => new VaultError('vault_locked', 'the vault is locked'),
  notFound: (variable = '') => new VaultError('not_found', 'no such variable', { variable }),
  groupNotFound: () => new VaultError('not_found', 'no such group', { subject: Subject.Group }),
  presetNotFound: () => new VaultError('not_found', 'no such preset', { subject: Subject.Preset }),
  invalidName: (variable = '') =>
    new VaultError('invalid_name', 'a name is a letter or _ followed by letters, digits and _, at most 128', { variable }),
  invalid: (why: string, variable = '') => new VaultError('invalid', `invalid variable: ${why}`, { variable }),
  passphrase: () => new VaultError('wrong_passphrase', 'wrong passphrase'),
  weak: () => new VaultError('weak_passphrase', 'the passphrase must have at least 8 characters'),
  full: () => new VaultError('full', 'too many variables'),
  tooManyGroups: () => new VaultError('full', 'too many groups', { subject: Subject.Group }),
  tooManyPresets: () => new VaultError('full', 'too many presets', { subject: Subject.Preset }),
  tooManyLinks: () => new VaultError('full', 'too many workspace links', { subject: Subject.WorkspaceLink }),
  exists: (variable = '') => new VaultError('exists', 'a variable of that name exists', { variable }),
  groupExists: () => new VaultError('exists', 'a group of that name exists', { subject: Subject.Group }),
  presetExists: () => new VaultError('exists', 'a preset of that name exists', { subject: Subject.Preset }),
  noPassphrase: () => new VaultError('no_passphrase', 'the vault has no passphrase yet'),
  proof: (why = '') => new VaultError('vault_proof', "the authenticator's unlock did not open or verify", { why }),
  stale: (why = '') => new VaultError('unlock_stale', 'the unlock entry or its authenticator is gone', { why }),
  due: () => new VaultError('passphrase_due', 'the passphrase is due: unlock with it'),
  changed: () => new VaultError('vault_changed', "the vault's file changed on disk: restart the hub to take it"),
};

export const validName = (n: unknown): n is string => typeof n === 'string' && n.length <= MAX_NAME && /^[A-Za-z_][A-Za-z0-9_]*$/.test(n);
export const validMachineID = (m: unknown): m is string => validText(m, MAX_MACHINE_ID);
export const validLabel = (s: unknown): s is string => validText(s, MAX_LABEL) && s.trim().length > 0 && s.trim() === s;
export const validEntityId = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(s);
export const validWorkspaceId = (s: unknown): s is string => validText(s, MAX_WORKSPACE_ID);
export const validMachines = (ms: readonly unknown[]) => ms.length <= MAX_MACHINES && ms.every(validMachineID);
export const dedupe = (ms: readonly string[]) => [...new Set(ms)];
export const runes = (s: string) => [...s].length;
export const clampDays = (d: number) => Math.min(Math.max(Math.trunc(d) || 0, MIN_PASSPHRASE_DAYS), MAX_PASSPHRASE_DAYS);

export interface Entry {
  name: string;
  description?: string;
  group?: string;
  machines: string[];
  injectOnly?: boolean;
  value: Sealed | null;
  created: string;
  updated: string;
}

/** What ssh asked for when a sign-in secret was saved. */
export type SSHSecretKind = 'password' | 'passphrase';
export const SSH_SECRET_KINDS: readonly SSHSecretKind[] = ['password', 'passphrase'];

/** A machine's saved ssh sign-in secret in the file: the machine, the
 * target it was saved for and its kind in the clear, the secret and the
 * prompt it answers sealed with them (sshAdOf). */
export interface SSHEntry {
  machine: string;
  target: string;
  kind: SSHSecretKind;
  value: Sealed;
  updated: string;
}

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

/** A user-defined group for organizing variables in the vault. */
export interface Group {
  id: string;
  name: string;
  description?: string;
  created: string;
  updated: string;
}

/** A named collection of variables and/or groups that can be linked to workspaces. */
export interface Preset {
  id: string;
  name: string;
  description?: string;
  variables: string[];
  groups: string[];
  created: string;
  updated: string;
}

/** Presets linked to a workspace on a machine, injected into new panels. */
export interface WorkspaceLink {
  machine: string;
  workspace: string;
  presets: string[];
  updated: string;
}

/** Result of resolving a workspace's linked presets for panel env injection. */
export interface ResolvedWorkspaceEnv {
  presets: string[];
  env: Record<string, string>;
  names: string[];
  missing: string[];
  locked: boolean;
}

/** Authoritative preset membership and workspace links sealed under the
 * master key (POLICY_AD) so an offline edit to vault.json cannot inject
 * variables by altering groups, presets or links. */
export interface Policy {
  entryGroups: Record<string, string>;
  presets: Array<{ id: string; variables: string[]; groups: string[] }>;
  workspaceLinks: Array<{ machine: string; workspace: string; presets: string[] }>;
}

export interface Authenticator {
  id: string;
  kind: string;
  label: string;
  /** A WebAuthn credential's: the page it was added from and proves for,
   * its host name, id, COSE algorithm and SubjectPublicKeyInfo (base64),
   * and the last counter it signed. */
  origin?: string;
  rpId?: string;
  credential?: string;
  alg?: number;
  publicKey?: string;
  signCount?: number;
  created: string;
  lastUsed?: string;
}

export interface Exemption {
  id: string;
  machine: string;
  app: string;
  created: string;
}

/** What guards the vault beside its passphrase, sealed with the key: a
 * file edited without it gains no authenticator or exemption. */
export interface Guard {
  authenticators?: Authenticator[];
  verifyEachAllow?: boolean;
  exempt?: Exemption[];
}

/** A variable as clients see it: everything but the value. */
export interface Info {
  name: string;
  description: string;
  group?: string;
  machines: string[];
  injectOnly: boolean;
  created: string;
  updated: string;
}

export const allows = (i: Info, m: string) => i.machines.includes(ALL_MACHINES) || i.machines.includes(m);

export interface Status {
  mode: string;
  locked: boolean;
  setup?: boolean;
  passphraseSet?: string;
}

/** A change of a variable; undefined members stay as they are. */
export interface Update {
  to?: string;
  description?: string;
  /** Group id; "" removes the variable from its group (ungrouped). */
  group?: string;
  machines?: string[];
  injectOnly?: boolean;
  value?: string;
}

export interface GroupUpdate {
  name?: string;
  description?: string;
}

export interface PresetUpdate {
  name?: string;
  description?: string;
  variables?: string[];
  groups?: string[];
}

/** How long after the passphrase an authenticator may unlock (days), and
 * the auto-lock then (ms; 0: never). */
export interface Window {
  days: number;
  autoLockMs: number;
}

export interface ExportVariable {
  name: string;
  value: string;
  description?: string;
  machines: string[];
  injectOnly?: boolean;
  created: string;
  updated: string;
}

export interface Import {
  name: string;
  value: string;
  description: string;
  machines: string[];
  injectOnly: boolean;
  /** Kept for a new variable unless it is in the future. */
  created: string;
  overwrite: boolean;
}

export interface FileState {
  version: number;
  mode: string;
  kdf?: KDF;
  check?: Sealed;
  passphraseSet?: string;
  entries: Entry[];
  groups: Group[];
  presets: Preset[];
  workspaceLinks: WorkspaceLink[];
  policy?: Sealed;
  forgotten: string[];
  /** Saved ssh sign-in secrets, one per machine (store/ssh.ts). */
  ssh: SSHEntry[];
  guard?: Sealed;
  unlock: UnlockEntry[];
  passphraseAt?: Sealed;
  passphraseHint?: string;
  rest: Record<string, unknown>;
}

export interface StoreOptions {
  /** New passphrases' derivation (tests lower it). */
  kdf?: { time: number; memory: number; threads: number };
  now?: () => Date;
  /** Test hook run right before acquiring the store mutex for an operation. */
  beforeLock?: (op: string) => void | Promise<void>;
}

/** Lock-held verification helpers exposed to authorize callbacks running
 * inside Store's write mutex so policy checks, fresh proof/passphrase
 * verification and commits happen atomically without re-entering #mu. */
export interface StoreVerifier {
  status(): Status;
  guard(): Promise<Guard>;
  strict(): Promise<boolean>;
  recordProof(id: string, at: Date, count?: number): Promise<void>;
  verifyPassphrase(passphrase: string, w?: Window): Promise<void>;
}

/** Why a file does not open: version (of another version), invalid
 * (damaged or edited) or failed (not readable). */
export class OpenError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Internal state/lock interface passed by Store to its operation submodules. */
export interface StoreInternal {
  readonly path: string;
  getKdf(): { time: number; memory: number; threads: number };
  now(): Date;
  beforeLock(op: string): void | Promise<void>;
  getState(): FileState;
  getKey(): Key | null;
  setKey(k: Key | null): void;
  run<T>(fn: () => Promise<T> | T): Promise<T>;
  commit(change: Partial<FileState>): void;
  need(): Key;
  status(): Status;
  find(name: string): Entry | undefined;
  findGroup(id: string): Group | undefined;
  findPreset(id: string): Preset | undefined;
  verifyPolicy(k: Key): Promise<Policy | undefined>;
  guardWith(k: Key): Promise<Guard>;
  strictWith(k: Key): Promise<boolean>;
  verifier(k: Key): StoreVerifier;
  applyForgotten(k: Key): Promise<void>;
  presetLinked(presetId: string): boolean;
  groupInLinkedPreset(groupId: string): boolean;
  variableInLinkedPreset(name: string): boolean;
}

/** Why name cannot be exempted as an app; undefined when it can. */
export function checkApp(name: unknown): VaultError | undefined {
  if (!validApp(name)) return new VaultError('invalid', `invalid app ${JSON.stringify(name)}`);
  if (Buffer.byteLength(name) > MAX_APP)
    return new VaultError('app_too_long', "an app's name is at most 15 bytes, as the kernels keep a process's name");
  if (GENERIC_APPS.has(name.toLowerCase().replace(/[0-9.]+$/, '')))
    return new VaultError('app_generic', 'a shell or an interpreter runs any script, so it cannot be exempted');
  return undefined;
}
export const validApp = (s: unknown): s is string => validText(s, MAX_APP_FIELD) && s.trim() === s;

/** Shells, interpreters and launchers: they run any script. */
const GENERIC_APPS = new Set(
  (
    'sh bash zsh fish dash ksh mksh csh tcsh busybox env sudo doas nohup xargs script login node nodejs deno bun python pypy ' +
    'ruby perl php lua luajit tclsh wish osascript pwsh powershell java uv npx npm pnpm yarn make'
  ).split(' '),
);

/** Why a value or a variable of an import cannot be stored; undefined when
 * it can. */
export function checkImport(im: Import): VaultError | undefined {
  if (!validName(im.name)) return err.invalidName(im.name);
  if (Buffer.byteLength(im.value) > MAX_VALUE) return err.invalid(`value longer than ${MAX_VALUE} bytes`, im.name);
  if (Buffer.byteLength(im.description) > MAX_DESCRIPTION) return err.invalid(`description longer than ${MAX_DESCRIPTION} bytes`, im.name);
  if (!validMachines(im.machines)) return err.invalid('machines', im.name);
  return undefined;
}

/** The additional data of a value: the file's version, the variable's
 * name, machines (sorted by their bytes) and flag as HTML-safe JSON. */
export const adOf = (e: Pick<Entry, 'name' | 'machines' | 'injectOnly'>) =>
  htmlSafeJSON({ v: FILE_VERSION, name: e.name, machines: sortByUTF8(e.machines), injectOnly: !!e.injectOnly });

/** The additional data of a saved ssh sign-in secret: the file's version,
 * the machine, its target and the kind, so a ciphertext moved to another
 * machine, or a machine pointed at another target in the file, does not
 * open. */
export const sshAdOf = (e: Pick<SSHEntry, 'machine' | 'target' | 'kind'>) =>
  htmlSafeJSON({ v: FILE_VERSION, ssh: e.machine, target: e.target, kind: e.kind });

export const info = (e: Entry, forgotten: readonly string[]): Info => ({
  name: e.name,
  description: e.description ?? '',
  ...(e.group ? { group: e.group } : {}),
  machines: e.machines.filter((m) => !forgotten.includes(m)),
  injectOnly: !!e.injectOnly,
  created: e.created,
  updated: e.updated,
});

export function kdfProblem(k: KDF): string | undefined {
  if (unb64(k.salt).length !== KDF_BOUNDS.salt) return `kdf salt of ${unb64(k.salt).length} bytes`;
  if (k.time < 1 || k.time > KDF_BOUNDS.maxTime) return `kdf time ${k.time}`;
  if (k.memory < KDF_BOUNDS.minMemory || k.memory > KDF_BOUNDS.maxMemory) return `kdf memory ${k.memory} KiB`;
  if (k.threads < 1 || k.threads > KDF_BOUNDS.maxThreads) return `kdf threads ${k.threads}`;
  return undefined;
}

/** The index in g of e's authenticator; -1 for none. */
export function ownerOf(g: Guard, e: UnlockEntry): number {
  return (g.authenticators ?? []).findIndex((a) => {
    if (a.id !== e.authenticator) return false;
    if (isDesktop(e)) return a.kind === KIND_DESKTOP;
    if (e.kind === UNLOCK_PRF && e.prf)
      return (
        a.kind === KIND_WEBAUTHN &&
        unb64(a.credential).equals(unb64(e.prf.credential)) &&
        a.origin === e.prf.origin &&
        a.rpId === e.prf.rpId
      );
    return false;
  });
}
