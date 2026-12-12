// The variable vault's hub routes (/api/p/vault, backend/features/vault)
// and what the pages know of it: variables without their values, the
// vault's state, requests waiting for an answer and the access log. Changes,
// reveals and approvals pass the vault's gate: a session the page opens
// with the passphrase or biometrics (proof.ts), whose token it keeps in
// memory only (never in storage, which programs on the computer could read)
// and sends as X-Vault-Session; the hub ends it once unused for a while (a
// setting), and a page that is refused asks again.
import { create } from 'zustand';
import { hasMessage, t, type MessageKey } from '../../i18n';
import { ApiError, failureCode, jsonBody, jsonInit, makeErrorText } from '../../lib/api';
import type { Fresh } from './proof';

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

export interface VaultGroup {
  id: string;
  name: string;
  description?: string;
  created: string;
  updated: string;
}

export interface VaultPreset {
  id: string;
  name: string;
  description?: string;
  variables: string[];
  groups: string[];
  created: string;
  updated: string;
}

export interface VaultWorkspaceLink {
  machine: string;
  workspace: string;
  presets: string[];
  updated: string;
}

/** A process behind a request, as the machine's agent saw it. */
export interface VaultProcess {
  pid: number;
  name?: string;
}

export interface VaultRequest {
  id: string;
  m: string;
  tool: string;
  names: string[];
  client?: string;
  terminal?: string;
  cwd?: string;
  /** The process that asked, then its parents. */
  process?: VaultProcess[];
  created: string;
  expires: string;
}

export interface VaultAccess {
  id?: number;
  time: string;
  /** The machine whose MCP server asked; '' for a page (a reveal, an export). */
  m: string;
  /** get, env, list; reveal, export (a page's). */
  tool: string;
  names?: string[];
  client?: string;
  terminal?: string;
  cwd?: string;
  process?: VaultProcess[];
  /** A page's address and browser. */
  remote?: string;
  userAgent?: string;
  result: string;
  /** Identical list calls or refusals in a row (1 when absent). */
  count?: number;
}

/** A process chain as text: the asking process first, then its parents. */
export function processText(ps?: VaultProcess[]): string {
  return (ps ?? []).map((p) => (p.name ? `${p.name} (${p.pid})` : String(p.pid))).join(' ← ');
}

export type Answer = 'once' | 'always' | 'deny';

/** The codes of the vault's gate, which answer for what the page must do
 * first (backend/features/vault/vault.ts). */
export const VaultCode = {
  /** The page's vault session ended (idle, locked, passphrase changed). */
  Session: 'vault_session',
  /** A session the vault's passphrase opened is needed. */
  Passphrase: 'vault_passphrase',
  /** An authenticator's proof or the vault's passphrase is needed. */
  Proof: 'vault_proof',
} as const;

/** A failed call: the hub's error code. */
export class VaultError extends ApiError {
  /** The variable a failure of several is about (an import's, an export's). */
  readonly variable?: string;
  /** What a failure of a shared code (busy, full, not_found, exists) is
   * about (backend/features/vault/crypto.ts Subject). */
  readonly subject?: string;
  constructor(code: string, message?: string, variable?: string, subject?: string) {
    super(code, message || code);
    this.variable = variable;
    this.subject = subject;
  }
}

/** What a failure of a code several things share (busy, full, not_found,
 * exists) is about, as its answer says (backend/features/vault/crypto.ts
 * Subject). */
export const VaultSubject = {
  Group: 'group',
  Preset: 'preset',
  WorkspaceLink: 'workspace_link',
  Authenticator: 'authenticator',
  Exemption: 'exemption',
  Request: 'request',
  File: 'file',
} as const;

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
    [VaultSubject.Exemption]: 'vault.error.exemption_not_found',
    [VaultSubject.Request]: 'vault.error.request_not_found',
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

/** The page's vault session (memory only). */
let token = '';

async function request(method: string, path: string, body?: unknown, signal?: AbortSignal, endOnAuthFail = true): Promise<Response> {
  const init = jsonInit(method, body, token ? { 'X-Vault-Session': token } : {});
  const res = await fetch(base + path, signal ? { ...init, signal } : init);
  if (!res.ok) {
    const data = await jsonBody(res);
    const code = failureCode(res, data);
    // The gate refused: the session ended (idle, locked, passphrase changed).
    if (code === VaultCode.Session && endOnAuthFail) endLocalSession();
    // The session a proof opened may not change what guards the vault.
    if (code === VaultCode.Passphrase) useVault.setState({ sessionProof: true });
    throw new VaultError(
      code,
      typeof data.message === 'string' ? data.message : undefined,
      typeof data.name === 'string' ? data.name : undefined,
      typeof data.subject === 'string' ? data.subject : undefined,
    );
  }
  return res;
}

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal, endOnAuthFail = true): Promise<T> {
  const res = await request(method, path, body, signal, endOnAuthFail);
  return (await jsonBody(res)) as T;
}

function endLocalSession() {
  loadSeq++;
  token = '';
  // The log is a session's: it goes with it.
  useVault.setState({ session: false, sessionProof: false, log: [] });
}

interface Opened {
  session: string;
  status: VaultStatus;
  /** The session was opened by an authenticator's proof. */
  proof?: boolean;
}

function opened(o: Opened) {
  loadSeq++;
  token = o.session;
  useVault.setState({ session: true, sessionProof: !!o.proof, status: o.status });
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
      session?: boolean;
      sessionProof?: boolean;
      idle?: number;
      autoLock?: AutoLock;
      guard?: VaultGuard | null;
      unlock?: VaultUnlock;
    }>('GET', '', undefined, signal),
  /** Creates or changes a variable; `to` renames it in the same write. */
  set: (
    name: string,
    body: { to?: string; description?: string; machines?: string[]; injectOnly?: boolean; group?: string; value?: string },
    fresh?: Fresh,
  ) => call<VaultVariable>('PUT', `/vars/${enc(name)}`, { ...body, ...fresh }),
  remove: (name: string) => call('DELETE', `/vars/${enc(name)}`),
  /** Removes several variables in one request; names no longer there are
   * said, not failures. */
  removeMany: (names: string[]) => call<{ deleted: string[]; missing: string[] }>('POST', '/vars/delete', { names }),
  reveal: (name: string, fresh?: Fresh) => call<{ value: string }>('POST', `/vars/${enc(name)}/reveal`, fresh),
  createGroup: (body: { name: string; description?: string }) => call<VaultGroup>('POST', '/groups', body),
  updateGroup: (id: string, body: { name?: string; description?: string }) => call<VaultGroup>('PUT', `/groups/${enc(id)}`, body),
  deleteGroup: (id: string) => call('DELETE', `/groups/${enc(id)}`),
  assignGroup: (names: string[], group: string, fresh?: Fresh) =>
    call<{ ok: boolean }>('POST', '/groups/assign', { names, group, ...fresh }),
  createPreset: (body: { name: string; description?: string; variables?: string[]; groups?: string[] }) =>
    call<VaultPreset>('POST', '/presets', body),
  updatePreset: (id: string, body: { name?: string; description?: string; variables?: string[]; groups?: string[] }, fresh?: Fresh) =>
    call<VaultPreset>('PUT', `/presets/${enc(id)}`, { ...body, ...fresh }),
  deletePreset: (id: string) => call('DELETE', `/presets/${enc(id)}`),
  setWorkspacePresets: (machine: string, workspace: string, presets: string[], fresh?: Fresh) =>
    call<{ link: VaultWorkspaceLink | null }>('PUT', `/workspaces/${enc(machine)}/${enc(workspace)}`, { presets, ...fresh }),
  session: (passphrase: string) => call<Opened>('POST', '/session', { passphrase }),
  sessionByProof: (proof: Proof) => call<Opened>('POST', '/session', { proof }),
  /** Unlocks a locked vault with an unlock entry: the desktop app's relay
   * or a WebAuthn credential's PRF output with its assertion. */
  sessionByUnlock: (unlock: UnlockBody) => call<Opened>('POST', '/session', { unlock }),
  /** A nonce for a proof of the purpose (and what the page may use to make it). */
  proof: (purpose: ProofPurpose) => call<ProofChallenge>('POST', '/proof', purpose),
  addAuthenticator: (body: NewAuthenticator) => call<{ guard: VaultGuard | null }>('POST', '/authenticators', body),
  removeAuthenticator: (id: string) => call<{ guard: VaultGuard | null }>('DELETE', `/authenticators/${enc(id)}`),
  setGuard: (verifyEachAllow: boolean, passphrase?: string) =>
    call<{ guard: VaultGuard | null }>('POST', '/guard', { verifyEachAllow, ...(passphrase ? { passphrase } : {}) }),
  /** Exempts an app on machines; the passphrase comes with the request. */
  addExempt: (app: string, machines: string[], passphrase: string) =>
    call<{ guard: VaultGuard | null }>('POST', '/exempt', { app, machines, passphrase }),
  removeExempt: (id: string) => call<{ guard: VaultGuard | null }>('DELETE', `/exempt/${enc(id)}`),
  endSession: () => call('DELETE', '/session'),
  passphrase: (passphrase: string, old?: string) =>
    call<Opened>('POST', '/passphrase', old === undefined ? { passphrase } : { old, passphrase }),
  /** Locks the vault, which forgets its key; with forget, also locked, the
   * next unlock needs the passphrase (biometrics do not unlock it until
   * then). */
  lock: (forget?: boolean) => call<VaultStatus>('POST', '/lock', forget ? { forget } : undefined),
  requests: () => call<{ requests: VaultRequest[] }>('GET', '/requests'),
  answer: (id: string, answer: Answer, verify?: { proof?: Proof; passphrase?: string }) =>
    call('POST', `/requests/${enc(id)}`, { answer, ...verify }),
  log: (signal?: AbortSignal, endOnAuthFail = true) => call<{ log: VaultAccess[] }>('GET', '/log', undefined, signal, endOnAuthFail),
  /** An export file of the variables named (or all), as its text: the hub
   * seals it, so values never reach the page. */
  exportFile: async (body: { passphrase: string; filePassphrase: string; names?: string[]; all?: boolean }) =>
    (await request('POST', '/export', body)).text(),
  /** What an export file holds, without values. */
  importPreview: (file: string, passphrase: string) => call<ImportPreview>('POST', '/import/preview', { file, passphrase }),
  /** Imports a file's variables as chosen, in one write. */
  importFile: (file: string, passphrase: string, choices: ImportChoice[]) =>
    call<{ imported: string[] }>('POST', '/import', { file, passphrase, choices }),
};

/** A way this page may prove with: what a page without a session learns
 * of the authenticators (a WebAuthn credential's origin, this page's). */
export interface AuthenticatorWay {
  kind: 'webauthn' | 'desktop';
  /** The page a WebAuthn credential was added from, and proves for. */
  origin?: string;
}

/** What the hub keeps beside the passphrase to approve with. */
export interface Authenticator extends AuthenticatorWay {
  id: string;
  label: string;
  /** The host name a WebAuthn credential is for. */
  rpId?: string;
  created: string;
  lastUsed?: string;
  /** It also unlocks a locked vault (the hub keeps the key wrapped for
   * it); false for one added before, which only approves. */
  unlock?: boolean;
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

/** What unlocks a locked vault in POST session: the desktop app's answer
 * (the entry it used and the relay sealed for the hub), or a credential's
 * PRF output with its assertion of the same nonce. */
export type UnlockBody =
  | { nonce: string; id: string; relay: string }
  | { nonce: string; prf: { credential: string; output: string }; assertion: WebAuthnAssertion };

/** An app whose requests on a machine read without asking while the vault
 * is unlocked: the name of the process that started the one that asked, as
 * the machine's kernel names it. */
export interface VaultExemption {
  id: string;
  machine: string;
  app: string;
  created: string;
}

interface GuardBase {
  /** The app this page runs in can prompt the user itself. */
  desktop: boolean;
  /** This page's origin is one the hub vouches for: WebAuthn credentials
   * can be added and used from it. */
  webauthn: boolean;
}

/** What guards the vault as a page without a session sees it: only the
 * ways it can prove with (the credentials' ids come with each nonce). */
export interface VaultGuardWays extends GuardBase {
  full?: false;
  authenticators: AuthenticatorWay[];
  verifyEachAllow?: undefined;
  exempt?: undefined;
}

/** What guards the vault, as a page with a session sees it. */
export interface VaultGuardFull extends GuardBase {
  full: true;
  authenticators: Authenticator[];
  /** Every Allow needs a proof or the passphrase, not a session alone. */
  verifyEachAllow: boolean;
  exempt: VaultExemption[];
}

/** Null while the hub does not hold the key. */
export type VaultGuard = VaultGuardWays | VaultGuardFull;

export type ProofPurpose =
  | { for: 'session' }
  | { for: 'answer'; request: string; answer: 'once' | 'always' }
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

export interface WebAuthnProof {
  nonce: string;
  credential: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
}

export interface DesktopProof {
  nonce: string;
  /** Hex. */
  mac: string;
}

export type Proof = WebAuthnProof | DesktopProof;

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

export type ImportAction = 'import' | 'overwrite' | 'rename' | 'skip';

/** What to do with the file's variable i. */
export interface ImportChoice {
  i: number;
  action: ImportAction;
  as?: string;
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

export interface VaultState {
  status?: VaultStatus;
  /** This page has an open session: it may change, reveal and approve. */
  session: boolean;
  /** The session was opened by an authenticator's proof, not the
   * passphrase: what guards the vault asks for the passphrase. */
  sessionProof: boolean;
  /** What guards the vault; null while the hub does not hold the key,
   * undefined until loaded. */
  guard?: VaultGuard | null;
  variables: VaultVariable[];
  groups: VaultGroup[];
  presets: VaultPreset[];
  workspaceLinks: VaultWorkspaceLink[];
  log: VaultAccess[];
  /** By id: requests waiting for an answer. */
  requests: Record<string, VaultRequest>;
  /** The error code of the last load ('unavailable': the hub keeps no
   * file; 'version', 'invalid': its file does not open). */
  error?: string;
  /** Seconds a session lasts unused (the hub's setting). */
  idle?: number;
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
  requests: {},
  session: false,
  sessionProof: false,
  guard: undefined,
  error: undefined,
  idle: undefined,
  autoLock: undefined,
  unlock: undefined,
  loaded: false,
});

export const useVault = create<VaultState>(initialVaultState);

/** Resets client-side vault state and session token (tests). */
export function resetVaultState(): void {
  loadAbort?.abort();
  loadAbort = undefined;
  loadSeq++;
  token = '';
  useVault.setState(initialVaultState());
}

/** Opens a session with the passphrase (unlocking the vault). */
export async function openSession(passphrase: string) {
  opened(await vaultApi.session(passphrase));
  await loadVault();
}

/** Opens a session with an authenticator's proof made for it (the vault
 * must be unlocked already). */
export async function openSessionWithProof(proof: Proof) {
  opened(await vaultApi.sessionByProof(proof));
  await loadVault();
}

/** Unlocks a locked vault with an unlock entry, which opens a session. */
export async function openSessionWithUnlock(unlock: UnlockBody) {
  opened(await vaultApi.sessionByUnlock(unlock));
  await loadVault();
}

/** Adds an authenticator; the session must be the passphrase's. */
export async function addAuthenticator(body: NewAuthenticator) {
  useVault.setState({ guard: (await vaultApi.addAuthenticator(body)).guard });
}

export async function removeAuthenticator(id: string) {
  useVault.setState({ guard: (await vaultApi.removeAuthenticator(id)).guard });
}

/** Sets the rule that every Allow needs a proof or the passphrase. */
export async function setVerifyEachAllow(on: boolean, passphrase?: string) {
  useVault.setState({ guard: (await vaultApi.setGuard(on, passphrase)).guard });
}

/** Sets the first passphrase or, with old, changes it; either opens a
 * session. */
export async function setPassphrase(passphrase: string, old?: string) {
  opened(await vaultApi.passphrase(passphrase, old));
  await loadVault();
}

/** Ends this page's session. */
export async function endSession() {
  await vaultApi.endSession().catch(() => undefined);
  endLocalSession();
}

/** Locks the vault, which ends every page's session; with forget the next
 * unlock needs the passphrase. */
export async function lockVault(forget?: boolean) {
  await vaultApi.lock(forget);
  endLocalSession();
  await loadVault();
}

/** Exempts an app on machines; the session must be the passphrase's, and
 * the passphrase comes again with the request. */
export async function addExemption(app: string, machines: string[], passphrase: string) {
  useVault.setState({ guard: (await vaultApi.addExempt(app, machines, passphrase)).guard });
}

export async function removeExemption(id: string) {
  useVault.setState({ guard: (await vaultApi.removeExempt(id)).guard });
}

/** The app of a process chain: the process that started the one that
 * asked (the agent's CLI), as the hub matches exemptions. */
export function appOf(ps?: VaultProcess[]): string {
  return ps?.[1]?.name ?? '';
}

let loadAbort: AbortController | undefined;
let loadSeq = 0;

/** Loads the variables and, with a session, the log again: the hub shows
 * the log to a session only (it tells what was read, by whom and which
 * apps are exempt). Each call supersedes any earlier in-flight load (aborting
 * its fetch and guarding commits by monotonic sequence) so bulk operations
 * and WS changed bursts can never overwrite newer state out of order. */
export async function loadVault(): Promise<void> {
  loadAbort?.abort();
  const ac = new AbortController();
  loadAbort = ac;
  const seq = ++loadSeq;
  try {
    // What the hub says of the session counts only for the token sent: a
    // load that crossed a session's start or end says nothing of it.
    const sent = token;
    const [list, log] = await Promise.all([
      vaultApi.list(ac.signal),
      sent ? vaultApi.log(ac.signal, false).catch(() => ({ log: [] })) : { log: [] },
    ]);
    if (seq !== loadSeq || ac.signal.aborted) return;
    if (token === sent && !list.session) token = '';
    const variables = list.variables ?? [];
    const groups = list.groups ?? [];
    const presets = list.presets ?? [];
    const workspaceLinks = list.workspaceLinks ?? [];
    const guard = list.guard ?? null;
    useVault.setState({
      status: list.status,
      variables,
      groups,
      presets,
      workspaceLinks,
      log: token && token === sent ? (log.log ?? []) : [],
      session: !!token,
      sessionProof: !!token && !!list.sessionProof,
      guard,
      idle: list.idle,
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

/** Loads the requests that wait for an answer (a page opened while one waits). */
export async function loadRequests() {
  try {
    const { requests } = await vaultApi.requests();
    useVault.setState({ requests: Object.fromEntries((requests ?? []).map((r) => [r.id, r])) });
  } catch {
    /* the plugin is off or the hub is gone */
  }
}

/** A message of the hub's side (/ws plugin {plugin: 'vault', m, data}). */
export function vaultMessage(_m: string, data: unknown) {
  const d = data as { type?: string; request?: VaultRequest; id?: string };
  switch (d?.type) {
    case 'request':
      if (d.request) {
        const r = d.request;
        useVault.setState((s) => ({ requests: { ...s.requests, [r.id]: r } }));
      }
      break;
    case 'resolved':
      if (d.id) {
        const id = d.id;
        useVault.setState((s) => {
          const requests = { ...s.requests };
          delete requests[id];
          return { requests };
        });
      }
      break;
    case 'changed':
      void loadVault();
      break;
  }
}

/** Answers a request; the first answer of any page wins, and every page
 * drops it when the hub says it is resolved. A request the hub no longer
 * has (answered elsewhere or expired: 404) is dropped; any other failure
 * (the gate, which allowing passes only with the page's session, the
 * network, the hub) leaves it and is thrown, for the prompt to say. */
export async function answerRequest(id: string, answer: Answer, verify?: { proof?: Proof; passphrase?: string }) {
  try {
    await vaultApi.answer(id, answer, verify);
  } catch (e) {
    if (!(e instanceof VaultError && e.code === 'not_found')) throw e;
  }
  dropRequest(id);
}

/** Forgets a request the hub no longer has. */
export function dropRequest(id: string) {
  useVault.setState((s) => {
    const requests = { ...s.requests };
    delete requests[id];
    return { requests };
  });
}

/** Loads the requests and the vault again: the page's connection to the
 * hub came back, and the hub may have restarted (its requests and sessions
 * gone, the vault locked) or changed meanwhile. Loading the vault on
 * connect also keeps workspace-linked presets current before the Vault
 * panel is opened. */
export function reloadVault() {
  void loadRequests();
  void loadVault();
}

/** Persists the linked presets for (machine, workspace) and refreshes vault state. */
export async function saveWorkspacePresets(machine: string, workspace: string, presets: string[], passphrase?: string): Promise<void> {
  try {
    await vaultApi.setWorkspacePresets(machine, workspace, presets, passphrase ? { passphrase } : undefined);
    await loadVault();
  } catch (e) {
    throw e instanceof VaultError ? new VaultError(e.code, errorText(e), e.variable, e.subject) : e;
  }
}
