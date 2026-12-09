// The variable vault's store on the hub host: named values encrypted one
// by one with AES-256-GCM in vault.json beside the settings file, which
// every hub of the namespace shares (each operation takes the file as it
// is then, and one written meanwhile is not written over), under a master
// key derived from the user's passphrase with
// Argon2id and kept, while the vault is unlocked, as a CryptoKey that
// cannot be exported (crypto.ts); a lock forgets it. Names, descriptions
// and the machines allowed to read a variable are in the clear; each
// value's encryption covers its name, its machines and its inject-only
// flag (adOf), so a file edited to let a machine read a variable no longer
// opens it (docs/features/30-variable-vault.md).
import * as userfile from '#shared/host/userfile.ts';
import { parseRFC3339 } from '#shared/lib/times.ts';
import { Mutex, VaultError, type Key } from './crypto.ts';
import type { UnlockEntry } from './unlock.ts';
import {
  addEnclaveOp,
  addHelloOp,
  addPRFOp,
  authorizeAllowOp,
  changePassphraseOp,
  exemptOp,
  forgetPassphraseOp,
  guardOp,
  makeVerifier,
  recordProofOp,
  removeUnlockOp,
  setPassphraseOp,
  strictWith,
  unlockOp,
  unlockWithOp,
  updateGuardOp,
  verifyOp,
} from './store/auth.ts';
import {
  allowMachine,
  applyForgotten,
  deleteVariable,
  exportVariablesOp,
  forgetMachineOp,
  importVariablesOp,
  readValue,
  setVariable,
} from './store/entries.ts';
import { openGuard, readVaultFile, saveVaultFile, verifyFilePolicy } from './store/file.ts';
import {
  assignGroupOp,
  createGroupOp,
  createPresetOp,
  deleteGroupOp,
  deletePresetOp,
  getGroup,
  getPreset,
  getWorkspaceLink,
  groupInLinkedPreset,
  listGroups,
  listPresets,
  listWorkspaceLinks,
  presetLinked,
  resolveWorkspaceEnvOp,
  setWorkspacePresetsOp,
  updateGroupOp,
  updatePresetOp,
  variableInLinkedPreset,
} from './store/policy.ts';
import { deleteSSHOp, getSSHOp, listSSH, setSSHOp } from './store/ssh.ts';
import {
  DEFAULT_KDF,
  err,
  info,
  type Authenticator,
  type Entry,
  type ExportVariable,
  type FileState,
  type Group,
  type GroupUpdate,
  type Guard,
  type Import,
  type Info,
  type Preset,
  type PresetUpdate,
  type ResolvedWorkspaceEnv,
  type SSHInfo,
  type SSHSecret,
  type SSHSecretKind,
  type Status,
  type StoreInternal,
  type StoreOptions,
  type StoreVerifier,
  type Update,
  type Window,
  type WorkspaceLink,
} from './store/types.ts';

export {
  ALL_MACHINES,
  allows,
  checkApp,
  checkImport,
  DEFAULT_KDF,
  FILE_VERSION,
  kdfProblem,
  KIND_DESKTOP,
  KIND_WEBAUTHN,
  MAX_APP,
  MAX_AUTHENTICATORS,
  MAX_DESCRIPTION,
  MAX_ENTRIES,
  MAX_EXEMPTIONS,
  MAX_GROUPS,
  MAX_LABEL,
  MAX_MACHINE_ID,
  MAX_MACHINES,
  MAX_NAME,
  MAX_PASSPHRASE_DAYS,
  MAX_PRESETS,
  MAX_PRESETS_PER_WORKSPACE,
  MAX_VALUE,
  MAX_WORKSPACE_ID,
  MAX_WORKSPACE_LINKS,
  MIN_PASSPHRASE_DAYS,
  MODE_PASSPHRASE,
  OpenError,
  ownerOf,
  validEntityId,
  validLabel,
  validMachineID,
  validName,
  validWorkspaceId,
  type Authenticator,
  type Entry,
  type Exemption,
  type ExportVariable,
  type Group,
  type GroupUpdate,
  type Guard,
  type Import,
  type Info,
  type Preset,
  type PresetUpdate,
  type ResolvedWorkspaceEnv,
  type SSHInfo,
  type SSHSecret,
  type SSHSecretKind,
  type Status,
  type StoreOptions,
  type StoreVerifier,
  type Update,
  type Window,
  type WorkspaceLink,
} from './store/types.ts';

export class Store {
  readonly path: string;
  kdf: { time: number; memory: number; threads: number };
  now: () => Date;
  #beforeLock?: (op: string) => void | Promise<void>;
  #f: FileState;
  /** The version of the file #f was read from or written as. */
  #sig: userfile.Sig;
  #key: Key | null = null;
  readonly #mu = new Mutex();
  readonly #ctx: StoreInternal;

  private constructor(path: string, f: FileState, sig: userfile.Sig, o: StoreOptions) {
    this.path = path;
    this.#f = f;
    this.#sig = sig;
    this.kdf = o.kdf ?? DEFAULT_KDF;
    this.now = o.now ?? (() => new Date());
    this.#beforeLock = o.beforeLock;
    this.#ctx = {
      path,
      getKdf: () => this.kdf,
      now: () => this.now(),
      beforeLock: (op) => this.#beforeLock?.(op),
      getState: () => this.#f,
      getKey: () => this.#key,
      setKey: (k) => {
        this.#key = k;
      },
      run: (fn) => this.#mu.run(fn),
      commit: (change) => this.#commit(change),
      need: () => this.#need(),
      status: () => this.status(),
      find: (name) => this.#f.entries.find((e) => e.name === name),
      findGroup: (id) => this.#f.groups.find((g) => g.id === id),
      findPreset: (id) => this.#f.presets.find((p) => p.id === id),
      verifyPolicy: (k) => verifyFilePolicy(k, this.#f),
      guardWith: (k) => openGuard(k, this.#f.guard),
      strictWith: (k) => strictWith(this.#ctx, k),
      verifier: (k) => makeVerifier(this.#ctx, k),
      applyForgotten: (k) => applyForgotten(this.#ctx, k),
      presetLinked: (presetId) => presetLinked(this.#f, presetId),
      groupInLinkedPreset: (groupId) => groupInLinkedPreset(this.#f, groupId),
      variableInLinkedPreset: (name) => variableInLinkedPreset(this.#f, name),
    };
  }

  /** Reads the vault at path (none yet: an empty vault without a
   * passphrase). It is locked until an unlock. */
  static open(path: string, o: StoreOptions = {}): Store {
    const { f, sig } = readVaultFile(path);
    return new Store(path, f, sig, o);
  }

  status(): Status {
    const f = this.#f;
    return {
      mode: f.mode,
      locked: f.mode !== '' && !this.#key,
      ...(f.mode === '' ? { setup: true } : {}),
      ...(f.passphraseSet ? { passphraseSet: f.passphraseSet } : {}),
    };
  }

  /** The variables by name, without their values. */
  list(): Info[] {
    return this.#f.entries.map((e) => info(e, this.#f.forgotten)).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  get(name: string): Info | undefined {
    const e: Entry | undefined = this.#f.entries.find((x) => x.name === name);
    return e && info(e, this.#f.forgotten);
  }

  /** The key, or why there is none: a new vault needs its passphrase. */
  #need(): Key {
    if (this.#key) return this.#key;
    throw this.#f.mode === '' ? err.noPassphrase() : err.locked();
  }

  value(name: string, authorize?: (v: StoreVerifier) => Promise<void>): Promise<string> {
    return readValue(this.#ctx, name, authorize);
  }

  set(name: string, u: Update, authorize?: (v: StoreVerifier, existing: boolean) => Promise<void>): Promise<Info> {
    return setVariable(this.#ctx, name, u, authorize);
  }

  allow(name: string, m: string): Promise<void> {
    return allowMachine(this.#ctx, name, m);
  }

  forgetMachine(m: string): Promise<string[]> {
    return forgetMachineOp(this.#ctx, m);
  }

  delete(name: string): Promise<void> {
    return deleteVariable(this.#ctx, name);
  }

  // ---- groups, presets and workspace links

  listGroups(): Group[] {
    return listGroups(this.#f);
  }

  getGroup(id: string): Group | undefined {
    return getGroup(this.#f, id);
  }

  createGroup(input: { name: string; description?: string }): Promise<Group> {
    return createGroupOp(this.#ctx, input);
  }

  updateGroup(id: string, u: GroupUpdate): Promise<Group> {
    return updateGroupOp(this.#ctx, id, u);
  }

  deleteGroup(id: string): Promise<void> {
    return deleteGroupOp(this.#ctx, id);
  }

  assignGroup(names: readonly string[], groupId: string, authorize?: (v: StoreVerifier) => Promise<void>): Promise<void> {
    return assignGroupOp(this.#ctx, names, groupId, authorize);
  }

  listPresets(): Preset[] {
    return listPresets(this.#f);
  }

  getPreset(id: string): Preset | undefined {
    return getPreset(this.#f, id);
  }

  createPreset(input: { name: string; description?: string; variables?: readonly string[]; groups?: readonly string[] }): Promise<Preset> {
    return createPresetOp(this.#ctx, input);
  }

  updatePreset(id: string, u: PresetUpdate, authorize?: (v: StoreVerifier) => Promise<void>): Promise<Preset> {
    return updatePresetOp(this.#ctx, id, u, authorize);
  }

  deletePreset(id: string): Promise<void> {
    return deletePresetOp(this.#ctx, id);
  }

  listWorkspaceLinks(machine?: string): WorkspaceLink[] {
    return listWorkspaceLinks(this.#f, machine);
  }

  getWorkspaceLink(machine: string, workspace: string): WorkspaceLink | undefined {
    return getWorkspaceLink(this.#f, machine, workspace);
  }

  presetLinked(presetId: string): boolean {
    return presetLinked(this.#f, presetId);
  }

  groupInLinkedPreset(groupId: string): boolean {
    return groupInLinkedPreset(this.#f, groupId);
  }

  variableInLinkedPreset(name: string): boolean {
    return variableInLinkedPreset(this.#f, name);
  }

  setWorkspacePresets(
    machine: string,
    workspace: string,
    presetIds: readonly string[],
    authorize?: (v: StoreVerifier) => Promise<void>,
  ): Promise<WorkspaceLink | null> {
    return setWorkspacePresetsOp(this.#ctx, machine, workspace, presetIds, authorize);
  }

  resolveWorkspaceEnv(machine: string, workspace: string): Promise<ResolvedWorkspaceEnv> {
    return resolveWorkspaceEnvOp(this.#ctx, machine, workspace);
  }

  // ---- saved ssh sign-in secrets (store/ssh.ts)

  /** The machines' saved ssh sign-in secrets, one per machine and kind;
   * never the secrets. */
  listSSH(): SSHInfo[] {
    return listSSH(this.#f);
  }

  setSSH(machine: string, target: string, s: SSHSecret): Promise<SSHInfo> {
    return setSSHOp(this.#ctx, machine, target, s);
  }

  sshSecrets(machine: string, target: string): Promise<SSHSecret[]> {
    return getSSHOp(this.#ctx, machine, target);
  }

  deleteSSH(machine: string, kind?: SSHSecretKind): Promise<boolean> {
    return deleteSSHOp(this.#ctx, machine, kind);
  }

  // ---- guard, passphrases and unlock entries

  authorizeAllow<T>(fn: (v: StoreVerifier) => Promise<T>): Promise<T> {
    return authorizeAllowOp(this.#ctx, fn);
  }

  guard(): Promise<Guard> {
    return guardOp(this.#ctx);
  }

  updateGuard(fn: (g: Guard) => void, authorize?: (v: StoreVerifier, strict: boolean) => Promise<void>): Promise<void> {
    return updateGuardOp(this.#ctx, fn, authorize);
  }

  recordProof(id: string, at: Date, count?: number): Promise<void> {
    return recordProofOp(this.#ctx, id, at, count);
  }

  exempt(m: string, app: string): Promise<boolean> {
    return exemptOp(this.#ctx, m, app);
  }

  /** Forgets the key until an unlock. */
  lock(): Promise<void> {
    return this.#mu.run(() => {
      this.#key = null;
    });
  }

  unlock(passphrase: string, w: Window): Promise<void> {
    return unlockOp(this.#ctx, passphrase, w);
  }

  verify(passphrase: string, w?: Window): Promise<void> {
    return verifyOp(this.#ctx, passphrase, w);
  }

  setPassphrase(passphrase: string, w: Window): Promise<void> {
    return setPassphraseOp(this.#ctx, passphrase, w);
  }

  changePassphrase(old: string, passphrase: string, w: Window): Promise<void> {
    return changePassphraseOp(this.#ctx, old, passphrase, w);
  }

  /** When the window ends, by its hint in the clear: for what the UI
   * offers, never for what is allowed. */
  passphraseDue(): Date | null {
    return this.#f.passphraseHint ? parseRFC3339(this.#f.passphraseHint) : null;
  }

  forgetPassphrase(): Promise<void> {
    return forgetPassphraseOp(this.#ctx);
  }

  /** Copies of the unlock entries; no key needed. */
  unlockEntries(): UnlockEntry[] {
    return structuredClone(this.#f.unlock);
  }

  addEnclave(
    authenticator: string,
    install: string,
    blob: Uint8Array,
    sePub: Uint8Array,
    shellSecret: Uint8Array,
    passphrase: string,
  ): Promise<UnlockEntry> {
    return addEnclaveOp(this.#ctx, authenticator, install, blob, sePub, shellSecret, passphrase);
  }

  addHello(
    authenticator: string,
    install: string,
    keyName: string,
    challenge: Uint8Array,
    publicKey: Uint8Array,
    signature: Uint8Array,
    shellSecret: Uint8Array,
    passphrase: string,
  ): Promise<UnlockEntry> {
    return addHelloOp(this.#ctx, authenticator, install, keyName, challenge, publicKey, signature, shellSecret, passphrase);
  }

  addPRF(
    authenticator: string,
    origin: string,
    rpId: string,
    credential: Uint8Array,
    salt: Uint8Array,
    output: Uint8Array,
    passphrase: string,
  ): Promise<UnlockEntry> {
    return addPRFOp(this.#ctx, authenticator, origin, rpId, credential, salt, output, passphrase);
  }

  removeUnlock(id: string): Promise<void> {
    return removeUnlockOp(this.#ctx, id);
  }

  unlockWith(id: string, kekRaw: Buffer, days: number, verify?: (a: Authenticator) => Promise<number | undefined>): Promise<Window> {
    return unlockWithOp(this.#ctx, id, kekRaw, days, verify);
  }

  exportVariables(names: readonly string[]): Promise<ExportVariable[]> {
    return exportVariablesOp(this.#ctx, names);
  }

  importVariables(list: readonly Import[]): Promise<void> {
    return importVariablesOp(this.#ctx, list);
  }

  /** Reloads external disk edits (e.g. a backup restore) ONLY while the vault
   * is locked (`#key === null`). While unlocked, external disk mutations are
   * never silently loaded under an active master key (`#commit` refuses writes
   * with `vault_changed`). */
  reloadIfLocked(): Promise<boolean> {
    return this.#mu.run(async () => {
      if (this.#key !== null) return false;
      if (userfile.sameSig(userfile.stat(this.path), this.#sig)) return false;
      const { f, sig } = readVaultFile(this.path);
      this.#f = f;
      this.#sig = sig;
      return true;
    });
  }

  /** Applies a change of the file's state and writes it; a write that
   * fails leaves the state as it was and throws. The hub is the one of its
   * namespace on its host (kernel/config/hublock.ts), so the file changes
   * under it only by hand or from a backup: a file that changed since the
   * store read or wrote it is not written over (vault_changed), and the hub
   * takes it when it starts again. */
  #commit(change: Partial<FileState>): void {
    if (!userfile.sameSig(userfile.stat(this.path), this.#sig)) throw err.changed();
    const prev = this.#f;
    this.#f = { ...prev, ...change };
    try {
      this.#sig = saveVaultFile(this.path, this.#f);
    } catch (e) {
      this.#f = prev;
      throw new VaultError('failed', `writing the vault: ${(e as Error).message}`);
    }
  }
}
