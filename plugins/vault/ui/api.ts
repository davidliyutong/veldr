// The variable vault's hub routes (/api/p/vault, plugins/vault) and what the
// UI knows of it: variables without their values, groups, presets, workspace
// links, lock state, biometric unlock entries, and the access log. Once
// unlocked (with the passphrase or biometrics), the vault is directly usable
// across paired clients until it locks.
import { create } from 'zustand';
import { hasMessage, t, type MessageKey } from '@host/i18n';
import { ApiError, failureCode, jsonBody, jsonInit, makeErrorText } from '@host/http';
import {
  VaultCode,
  VaultSubject,
  type AutoLock,
  type GroupInput,
  type GroupUpdate,
  type ImportPreview,
  type PresetInput,
  type PresetUpdate,
  type ProofChallenge,
  type ProofPurpose,
  type VariableUpdate,
  type VaultAccess,
  type VaultGroup,
  type VaultPreset,
  type VaultProcess,
  type VaultStatus,
  type VaultVariable,
  type VaultWorkspaceLink,
} from '../shared/contract.ts';

export { VaultCode };
export type {
  ImportPreview,
  ProofChallenge,
  ProofPurpose,
  VaultAccess,
  VaultGroup,
  VaultPreset,
  VaultStatus,
  VaultVariable,
  VaultWorkspaceLink,
};
export type { ImportVariable } from '../shared/contract.ts';

/** Whether the vault has a passphrase and is currently unlocked. */
export function isVaultUnlocked(status?: VaultStatus): boolean {
  return !!status && status.mode === 'passphrase' && !status.locked;
}

/** A process chain as text: the asking process first, then its parents. */
export function processText(ps?: VaultProcess[]): string {
  return (ps ?? []).map((p) => (p.name ? `${p.name} (${p.pid})` : String(p.pid))).join(' ← ');
}

/** A failed call: the hub's error code. */
export class VaultError extends ApiError {
  /** The variable a failure of several is about (an import's, an export's). */
  readonly variable?: string;
  /** What a failure of a shared code (busy, full, not_found, exists) is
   * about. */
  readonly subject?: string;
  constructor(code: string, message?: string, variable?: string, subject?: string) {
    super(code, message || code);
    this.variable = variable;
    this.subject = subject;
  }
}

/** The texts of the shared codes by what they are about. */
const SUBJECT_TEXTS: Readonly<Record<string, Readonly<Record<string, MessageKey>>>> = {
  busy: { [VaultSubject.File]: 'vault.error.file_busy' },
  full: {
    [VaultSubject.Group]: 'vault.error.full_groups',
    [VaultSubject.Preset]: 'vault.error.full_presets',
    [VaultSubject.WorkspaceLink]: 'vault.error.full_links',
  },
  not_found: {
    [VaultSubject.Group]: 'vault.error.group_not_found',
    [VaultSubject.Preset]: 'vault.error.preset_not_found',
    [VaultSubject.Authenticator]: 'vault.error.authenticator_not_found',
  },
  exists: { [VaultSubject.Group]: 'vault.error.group_exists', [VaultSubject.Preset]: 'vault.error.preset_exists' },
};

/** A failure's message in the UI's language: overloaded hub error codes
 * (busy, full, not_found, exists) by what the answer says they are about,
 * so groups, presets, workspace links and file transfers get their own
 * text instead of the variables'. */
export const errorText = makeErrorText(VaultError, 'vault.error', {
  special: (e) => {
    const k = e.subject ? SUBJECT_TEXTS[e.code]?.[e.subject] : undefined;
    return k ? t(k) : undefined;
  },
  fallback: () => t('vault.error.failed'),
});

/** Why the vault did not load, in the UI's language: its file of another
 * version or unreadable, the hub keeps no file, or a failure. */
export function loadErrorText(code: string): string {
  for (const key of [`vault.load.${code}`, `vault.error.${code}`]) if (hasMessage(key)) return t(key);
  return t('vault.load.failed');
}

const base = '/api/p/vault';

async function request(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
  const init = jsonInit(method, body);
  const res = await fetch(base + path, signal ? { ...init, signal } : init);
  if (!res.ok) {
    const data = await jsonBody(res);
    signal?.throwIfAborted();
    const code = failureCode(res, data);
    if (code === 'vault_locked') {
      const cur = useVault.getState().status;
      if (cur && !cur.locked) useVault.setState({ status: { ...cur, locked: true }, guard: null, log: [] });
    }
    throw new VaultError(
      code,
      typeof data.message === 'string' ? data.message : undefined,
      typeof data.name === 'string' ? data.name : undefined,
      typeof data.subject === 'string' ? data.subject : undefined,
    );
  }
  return res;
}

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await request(method, path, body, signal);
  return (await jsonBody(res)) as T;
}

interface Unlocked {
  status: VaultStatus;
}

const enc = encodeURIComponent;

export const vaultApi = {
  list: (signal?: AbortSignal) =>
    call<{
      status: VaultStatus;
      variables: VaultVariable[];
      groups?: VaultGroup[];
      presets?: VaultPreset[];
      workspaceLinks?: VaultWorkspaceLink[];
      autoLock?: AutoLock;
      guard?: VaultGuard | null;
      unlock?: VaultUnlock;
    }>('GET', '', undefined, signal),
  /** Creates or changes a variable; `to` renames it in the same write. */
  set: (name: string, body: VariableUpdate) => call<VaultVariable>('PUT', `/vars/${enc(name)}`, body),
  remove: (name: string) => call('DELETE', `/vars/${enc(name)}`),
  /** Removes several variables in one request; names no longer there are
   * reported, not failures. */
  removeMany: (names: string[]) => call<{ deleted: string[]; missing: string[] }>('POST', '/vars/delete', { names }),
  reveal: (name: string) => call<{ value: string }>('POST', `/vars/${enc(name)}/reveal`),
  createGroup: (body: GroupInput) => call<VaultGroup>('POST', '/groups', body),
  updateGroup: (id: string, body: GroupUpdate) => call<VaultGroup>('PUT', `/groups/${enc(id)}`, body),
  deleteGroup: (id: string) => call('DELETE', `/groups/${enc(id)}`),
  assignGroup: (names: string[], group: string) => call<{ ok: boolean }>('POST', '/groups/assign', { names, group }),
  createPreset: (body: PresetInput) => call<VaultPreset>('POST', '/presets', body),
  updatePreset: (id: string, body: PresetUpdate) => call<VaultPreset>('PUT', `/presets/${enc(id)}`, body),
  deletePreset: (id: string) => call('DELETE', `/presets/${enc(id)}`),
  setWorkspacePresets: (machine: string, workspace: string, presets: string[]) =>
    call<{ link: VaultWorkspaceLink | null }>('PUT', `/workspaces/${enc(machine)}/${enc(workspace)}`, { presets }),
  unlock: (passphrase: string) => call<Unlocked>('POST', '/unlock', { passphrase }),
  /** Unlocks a locked vault with an unlock entry: the desktop app's relay
   * or a WebAuthn credential's PRF output with its assertion. */
  unlockByEntry: (unlock: UnlockBody) => call<Unlocked>('POST', '/unlock', { unlock }),
  /** A nonce for biometric unlock ('session') or enrollment ('register'). */
  proof: (purpose: ProofPurpose) => call<ProofChallenge>('POST', '/proof', purpose),
  addAuthenticator: (body: NewAuthenticator) => call<{ guard: VaultGuard | null; unlock?: VaultUnlock }>('POST', '/authenticators', body),
  removeAuthenticator: (id: string) => call<{ guard: VaultGuard | null; unlock?: VaultUnlock }>('DELETE', `/authenticators/${enc(id)}`),
  passphrase: (passphrase: string, old?: string) =>
    call<Unlocked>('POST', '/passphrase', old === undefined ? { passphrase } : { old, passphrase }),
  /** Locks the vault, which forgets its key; with forget, also locked, the
   * next unlock needs the passphrase (biometrics do not unlock it until
   * then). */
  lock: (forget?: boolean) => call<VaultStatus>('POST', '/lock', forget ? { forget } : undefined),
  log: (signal?: AbortSignal) => call<{ log: VaultAccess[] }>('GET', '/log', undefined, signal),
  /** An export file of the variables named (or all), as its text: the hub
   * seals it, so values never reach the page. */
  exportFile: async (body: { filePassphrase: string; names?: string[]; all?: boolean }) => (await request('POST', '/export', body)).text(),
  /** What an export file holds, without values. */
  importPreview: (file: string, passphrase: string, signal?: AbortSignal) =>
    call<ImportPreview>('POST', '/import/preview', { file, passphrase }, signal),
  /** Imports a file's variables as chosen, in one write. */
  importFile: (file: string, passphrase: string, choices: ImportChoice[]) =>
    call<{ imported: string[] }>('POST', '/import', { file, passphrase, choices }),
};

/** A registered biometric/WebAuthn unlock authenticator. */
export interface Authenticator {
  id: string;
  kind: 'webauthn' | 'desktop';
  label: string;
  /** The page a WebAuthn credential was added from. */
  origin?: string;
  /** The host name a WebAuthn credential is for. */
  rpId?: string;
  created: string;
  lastUsed?: string;
}

/** A way a locked vault unlocks without the passphrase: the desktop app's
 * Secure Enclave key (Touch ID) or Windows Hello key, or a WebAuthn
 * credential's PRF of this page's origin. */
export type UnlockWay = 'enclave' | 'hello' | 'prf';

/** What the list says of unlocking without the passphrase, for this page. */
export interface VaultUnlock {
  ways: UnlockWay[];
  /** When biometrics stop unlocking until the passphrase is entered again
   * (ISO; '' when unknown). A hint: the hub decides at the unlock. */
  due: string;
}

/** A WebAuthn assertion without its nonce, which goes beside it. */
export interface WebAuthnAssertion {
  credential: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
}

/** What unlocks a locked vault in POST /unlock: the desktop app's answer
 * (the entry it used and the relay sealed for the hub), or a credential's
 * PRF output with its assertion of the same nonce. */
export type UnlockBody =
  | { nonce: string; id: string; relay: string }
  | { nonce: string; prf: { credential: string; output: string }; assertion: WebAuthnAssertion };

/** Registered authenticators and capabilities; null while locked. */
export interface VaultGuard {
  /** The app this page runs in can prompt the user itself. */
  desktop: boolean;
  /** This page's origin is one the hub vouches for: WebAuthn credentials
   * can be added and used from it. */
  webauthn: boolean;
  authenticators: Authenticator[];
}

export interface WebAuthnProof extends WebAuthnAssertion {
  nonce: string;
}

export type NewAuthenticator =
  | {
      kind: 'webauthn';
      label: string;
      passphrase: string;
      nonce: string;
      clientDataJSON: string;
      authenticatorData: string;
      publicKey: string;
      alg: number;
      /** The new credential's proof of the same nonce. */
      assertion: WebAuthnProof;
      /** The credential's PRF output for the challenge's prfSalt (base64url). */
      prf: string;
    }
  | {
      kind: 'desktop';
      label: string;
      passphrase: string;
      nonce: string;
      mac: string;
      /** This install's unlock key, sealed by the app for the hub. */
      relay: string;
    };

export type ImportAction = 'import' | 'overwrite' | 'rename' | 'skip';

/** What to do with the file's variable i. */
export interface ImportChoice {
  i: number;
  action: ImportAction;
  as?: string;
}

export interface VaultState {
  status?: VaultStatus;
  /** Registered authenticators; null while the hub does not hold the key,
   * undefined until loaded. */
  guard?: VaultGuard | null;
  variables: VaultVariable[];
  groups: VaultGroup[];
  presets: VaultPreset[];
  workspaceLinks: VaultWorkspaceLink[];
  log: VaultAccess[];
  /** The error code of the last load ('unavailable': the hub keeps no
   * file; 'version', 'invalid': its file does not open). */
  error?: string;
  autoLock?: AutoLock;
  /** How a locked vault unlocks without the passphrase on this page. */
  unlock?: VaultUnlock;
  /** Whether the vault snapshot has been loaded at least once from the hub. */
  loaded: boolean;
}

const initialVaultState = (): VaultState => ({
  status: undefined,
  variables: [],
  groups: [],
  presets: [],
  workspaceLinks: [],
  log: [],
  guard: undefined,
  error: undefined,
  autoLock: undefined,
  unlock: undefined,
  loaded: false,
});

export const useVault = create<VaultState>(initialVaultState);

/** Resets client-side vault state and aborts any in-flight load. */
export function resetVaultState(): void {
  loadAbort?.abort();
  loadAbort = undefined;
  loadSeq++;
  useVault.setState(initialVaultState());
}

/** Unlocks the vault with the master passphrase. */
export async function unlockVault(passphrase: string) {
  const { status } = await vaultApi.unlock(passphrase);
  loadSeq++;
  useVault.setState({ status });
  await loadVault();
}

/** Unlocks a locked vault with a biometric/WebAuthn unlock entry. */
export async function unlockVaultWithEntry(unlock: UnlockBody) {
  const { status } = await vaultApi.unlockByEntry(unlock);
  loadSeq++;
  useVault.setState({ status });
  await loadVault();
}

/** Adds an authenticator. */
export async function addAuthenticator(body: NewAuthenticator) {
  const res = await vaultApi.addAuthenticator(body);
  useVault.setState(res.unlock !== undefined ? { guard: res.guard, unlock: res.unlock } : { guard: res.guard });
}

export async function removeAuthenticator(id: string) {
  const res = await vaultApi.removeAuthenticator(id);
  useVault.setState(res.unlock !== undefined ? { guard: res.guard, unlock: res.unlock } : { guard: res.guard });
}

/** Sets the first passphrase or, with old, changes it; either unlocks the vault. */
export async function setPassphrase(passphrase: string, old?: string) {
  const { status } = await vaultApi.passphrase(passphrase, old);
  loadSeq++;
  useVault.setState({ status });
  await loadVault();
}

/** Locks the vault; with forget, the next unlock requires the passphrase. */
export async function lockVault(forget?: boolean) {
  const status = await vaultApi.lock(forget);
  loadSeq++;
  useVault.setState({ status, guard: null, log: [] });
  await loadVault();
}

let loadAbort: AbortController | undefined;
let loadSeq = 0;

/** Loads the vault metadata and, while unlocked, the access log. Each call
 * supersedes any earlier in-flight load (aborting its fetch and guarding
 * commits by monotonic sequence) so bulk operations and WS changed bursts
 * never overwrite newer state out of order. */
export async function loadVault(): Promise<void> {
  loadAbort?.abort();
  const ac = new AbortController();
  loadAbort = ac;
  const seq = ++loadSeq;
  try {
    const list = await vaultApi.list(ac.signal);
    if (seq !== loadSeq || ac.signal.aborted) return;
    const unlocked = isVaultUnlocked(list.status);
    let log: VaultAccess[] = [];
    let lockedDuringLoad = false;
    if (unlocked) {
      try {
        log = (await vaultApi.log(ac.signal)).log ?? [];
      } catch (e) {
        if (seq !== loadSeq || ac.signal.aborted) return;
        if (e instanceof VaultError && e.code === 'vault_locked') lockedDuringLoad = true;
      }
    }
    if (seq !== loadSeq || ac.signal.aborted) return;
    const effectiveUnlocked = unlocked && !lockedDuringLoad;
    const status = lockedDuringLoad ? { ...list.status, locked: true } : list.status;
    const variables = list.variables ?? [];
    const groups = list.groups ?? [];
    const presets = list.presets ?? [];
    const workspaceLinks = list.workspaceLinks ?? [];
    const guard = effectiveUnlocked ? (list.guard ?? null) : null;
    useVault.setState({
      status,
      variables,
      groups,
      presets,
      workspaceLinks,
      log: effectiveUnlocked ? log : [],
      guard,
      autoLock: list.autoLock,
      unlock: list.unlock,
      error: undefined,
      loaded: true,
    });
  } catch (e) {
    if (seq !== loadSeq || ac.signal.aborted) return;
    useVault.setState({ error: e instanceof VaultError ? e.code : 'failed' });
  } finally {
    if (loadAbort === ac) loadAbort = undefined;
  }
}

/** A message of the hub's side (/ws plugin {plugin: 'vault', m, data}). */
export function vaultMessage(_m: string, data: unknown) {
  const d = data as { type?: string };
  if (d?.type === 'changed') void loadVault();
}

/** Reloads the vault on reconnect so lock state and workspace-linked presets
 * stay current before the Vault panel is opened. */
export function reloadVault() {
  void loadVault();
}

/** Persists the linked presets for (machine, workspace) and refreshes vault state. */
export async function saveWorkspacePresets(machine: string, workspace: string, presets: string[]): Promise<void> {
  try {
    await vaultApi.setWorkspacePresets(machine, workspace, presets);
    await loadVault();
  } catch (e) {
    throw e instanceof VaultError ? new VaultError(e.code, errorText(e), e.variable, e.subject) : e;
  }
}
