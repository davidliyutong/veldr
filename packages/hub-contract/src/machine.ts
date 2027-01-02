// Shared machine record (MachineSpec), connection state (MachineState),
// SSH target validation, and explicit state transitions used by the hub and
// all clients.

/** The id of the machine the hub runs on. */
export const LOCAL_ID = 'local';

/** A receipt outlives the staging file so a lost final response never
 * authorizes another write. An uncertain in-place commit needs inspection. */
export interface UploadLeaseInfo {
  readonly uploadId: string;
  readonly offset: number;
  readonly totalBytes: number;
  readonly leaseExpiresAt: number;
  readonly commit?: { state: 'committed'; path: string } | { state: 'unknown' };
}

export type CoreInventoryUnknownReason = 'offline' | 'stopped' | 'unreachable' | 'incomplete' | 'changed';

/** A read-only observation cannot authorize migration. A legacy service
 * can be occupied even when it has no visible terminals. */
export type CoreInventory = { host: string; instance: string } & (
  | { state: 'unknown'; reason?: CoreInventoryUnknownReason }
  | { state: 'legacy-empty'; live: 0; layoutVersion: number }
  | { state: 'internal' | 'legacy-occupied'; live: number; layoutVersion: number }
);

export type MachineKind = 'local' | 'ssh';

/** One machine: the record the hub keeps in its machines file. */
export interface MachineSpec {
  id: string;
  label: string;
  kind: MachineKind;
  /** An ssh machine's target as configured; absent for the local one. */
  target?: string;
  enabled: boolean;
}

export type MachineStatus = 'connecting' | 'ready' | 'auth_required' | 'error' | 'disabled';

export type MachineTransport = 'local' | 'yamux' | 'quic';

export type MachineReconnect = 'running' | 'failed';

/** The terminal cores a node runs: its own (built-in) or herdr-core (fallback). */
export type CoreKind = 'internal' | 'herdr-core';

/** Why a machine in error is never dialed. */
export const Unusable = {
  /** A stored ssh target validTarget refuses. */
  InvalidTarget: 'invalid_target',
  /** The local machine where no agent runs (Windows). */
  LocalUnsupported: 'local_unsupported',
} as const;
export type UnusableCode = (typeof Unusable)[keyof typeof Unusable];

/** Mutually exclusive recovery mode for a usable machine in `error`:
 * - `retrying`: waiting to retry automatically after a transient error
 * - `stopped`: paused by the user (or a non-transient error such as disk full),
 *   waiting for manual Retry or Disable */
export type MachineErrorRecovery = 'retrying' | 'stopped';

export interface AgentInfo {
  version: string;
  os: string;
  arch: string;
  libc?: 'musl';
  hostname: string;
  home: string;
  user: string;
  /** The agent's data directory (~/.<slug>[-<instance>]). */
  data_dir?: string;
  run_dir?: string;
  upload_dir?: string;
  shell?: string[];
  cli_dir?: string;
  host_keys?: string[];
}

/** What the hub's connection to a machine's terminal core is doing. */
export interface MachineHC {
  state: 'starting' | 'ready' | 'error';
  code?: string;
  /** Structured failure details (code + redacted external detail) when state is 'error'. */
  error?: { code: string; detail?: string };
  version?: string;
  /** Which terminal core answers: the node's own or herdr-core (from its
   * hello, which also tells nodes of earlier releases apart). */
  kind?: CoreKind;
}

/** What a connecting machine's dial is doing (dialSSH): probing the
 * machine, the machine downloading its build itself, the hub uploading it
 * (sent of total bytes read into ssh), the machine installing what was
 * uploaded, starting its node. */
export interface MachineDeploy {
  step: 'probe' | 'download' | 'upload' | 'install' | 'start';
  sent?: number;
  total?: number;
}

/** Independent machine metadata shared across all connection phases. */
export interface MachineStateBase<TInfo extends AgentInfo = AgentInfo> extends MachineSpec {
  platform?: string;
  info?: TInfo;
  hc?: MachineHC;
  /** Milliseconds since the epoch. */
  updated_at: number;
}

/** Mutually exclusive connection phases of one machine. Changed only through
 * the explicit transition helpers below so illegal combinations (such as
 * `ready` + `retrying`, `retrying` + `stopped`, non-`ready` + `transport`,
 * unusable `code` + `recovery`, or usable `error` without `recovery`) cannot
 * be constructed. */
export type MachineConnectionState =
  | {
      status: 'disabled';
      deploy?: never;
      code?: never;
      error?: never;
      failure?: never;
      recovery?: never;
      transport?: never;
      reconnect?: never;
    }
  | {
      status: 'ready';
      /** Active transport when ready ('local', 'yamux', or 'quic'). */
      transport?: MachineTransport;
      /** A manual Reconnect, which keeps the machine ready: under way, or
       * the last one failed and the connection stayed. */
      reconnect?: MachineReconnect;
      deploy?: never;
      code?: never;
      error?: never;
      failure?: never;
      recovery?: never;
    }
  | {
      status: 'connecting';
      /** What its dial is doing, while connecting. */
      deploy?: MachineDeploy;
      code?: never;
      error?: never;
      failure?: never;
      recovery?: never;
      transport?: never;
      reconnect?: never;
    }
  | {
      status: 'auth_required';
      /** What ssh said when authentication was required. */
      error?: string;
      deploy?: never;
      code?: never;
      failure?: never;
      recovery?: never;
      transport?: never;
      reconnect?: never;
    }
  | {
      status: 'error';
      /** Why a machine in error is never dialed (Unusable). */
      code: UnusableCode;
      error?: never;
      failure?: never;
      recovery?: never;
      deploy?: never;
      transport?: never;
      reconnect?: never;
    }
  | {
      status: 'error';
      code?: never;
      /** Mutually exclusive recovery mode (`retrying` or `stopped`). */
      recovery: MachineErrorRecovery;
      /** What ssh or the agent said when a connection failed. */
      error?: string;
      /** Why the machine build could not be deployed (DeployCode). */
      failure?: string;
      deploy?: never;
      transport?: never;
      reconnect?: never;
    };

/** What the pages see of one machine (the /ws machine messages and GET /api/machines). */
export type MachineState<TInfo extends AgentInfo = AgentInfo> = MachineStateBase<TInfo> & MachineConnectionState;

export const MAX_TARGET_LEN = 255;

const ASCII_OK = /^[A-Za-z0-9#%+,\-./:=@[\]^_~]$/;
const UNICODE_OK = /^[\p{L}\p{M}\p{N}]$/u;
const UTF8_ENCODER = new TextEncoder();

/** An ssh target the hub passes to ssh: a ~/.ssh/config alias, host,
 * user@host, ssh:// URL or IPv6 literal, of at most MAX_TARGET_LEN bytes of
 * UTF-8, not starting with "-" (which ssh would read as an option; every
 * ssh command also puts "--" before it). Its characters are ASCII letters,
 * digits and # % + , - . / : = @ [ ] ^ _ ~, and outside ASCII Unicode
 * letters, marks and numbers: no whitespace, control or format character
 * and no shell metacharacter. spec/vectors/machines/targets.json holds the
 * shared validation vectors. */
export function validTarget(t: string): boolean {
  if (t === '' || t.startsWith('-') || UTF8_ENCODER.encode(t).length > MAX_TARGET_LEN) return false;
  for (const ch of t) {
    if (ch.codePointAt(0)! < 0x80 ? !ASCII_OK.test(ch) : !UNICODE_OK.test(ch)) return false;
  }
  return true;
}

/** Creates the initial MachineState for a machine spec. */
export function createMachineState<TInfo extends AgentInfo = AgentInfo>(
  spec: MachineSpec,
  opts: { unusable?: UnusableCode; now?: number } = {},
): MachineState<TInfo> {
  const base: MachineStateBase<TInfo> = {
    id: spec.id,
    label: spec.label,
    kind: spec.kind,
    ...(spec.target !== undefined ? { target: spec.target } : {}),
    enabled: spec.enabled,
    updated_at: opts.now ?? Date.now(),
  };
  if (opts.unusable) return { ...base, status: 'error', code: opts.unusable };
  return spec.enabled ? { ...base, status: 'connecting' } : { ...base, status: 'disabled' };
}

export interface MachineTransitionOptions<TInfo extends AgentInfo = AgentInfo> {
  enabled?: boolean;
  /** Set a non-empty platform string, pass null/'' to clear, or omit to preserve. */
  platform?: string | null;
  /** Set agent info, pass null to clear, or omit to preserve. */
  info?: TInfo | null;
  now?: number;
}

/** Transitions a machine to a new connection phase, dropping all fields
 * belonging to the previous phase and clearing `transport` when leaving `ready`. */
export function transitionMachineConnection<TInfo extends AgentInfo = AgentInfo>(
  prev: MachineState<TInfo>,
  next: MachineConnectionState,
  opts: MachineTransitionOptions<TInfo> = {},
): MachineState<TInfo> {
  const platform = opts.platform === undefined ? prev.platform : opts.platform || undefined;
  const info = opts.info === undefined ? prev.info : (opts.info ?? undefined);
  const base: MachineStateBase<TInfo> = {
    id: prev.id,
    label: prev.label,
    kind: prev.kind,
    ...(prev.target !== undefined ? { target: prev.target } : {}),
    enabled: opts.enabled ?? prev.enabled,
    ...(platform ? { platform } : {}),
    ...(info ? { info } : {}),
    ...(prev.hc ? { hc: prev.hc } : {}),
    updated_at: opts.now ?? Date.now(),
  };
  switch (next.status) {
    case 'disabled':
      return { ...base, status: 'disabled' };
    case 'connecting':
      return { ...base, status: 'connecting', ...(next.deploy ? { deploy: { ...next.deploy } } : {}) };
    case 'ready':
      return {
        ...base,
        status: 'ready',
        ...(next.transport !== undefined ? { transport: next.transport } : {}),
        ...(next.reconnect !== undefined ? { reconnect: next.reconnect } : {}),
      };
    case 'auth_required':
      return { ...base, status: 'auth_required', ...(next.error !== undefined ? { error: next.error } : {}) };
    case 'error':
      if (next.code !== undefined) return { ...base, status: 'error', code: next.code };
      return {
        ...base,
        status: 'error',
        recovery: next.recovery,
        ...(next.error !== undefined ? { error: next.error } : {}),
        ...(next.failure !== undefined ? { failure: next.failure } : {}),
      };
  }
}

/** Updates deploy progress while the machine is `connecting`; returns undefined otherwise. */
export function withMachineDeploy<TInfo extends AgentInfo = AgentInfo>(
  prev: MachineState<TInfo>,
  deploy: MachineDeploy,
  now = Date.now(),
): MachineState<TInfo> | undefined {
  if (prev.status !== 'connecting') return undefined;
  return transitionMachineConnection(prev, { status: 'connecting', deploy }, { now });
}

/** Updates the active transport while the machine is `ready`; returns undefined otherwise. */
export function withMachineTransport<TInfo extends AgentInfo = AgentInfo>(
  prev: MachineState<TInfo>,
  transport: MachineTransport,
  now = Date.now(),
): MachineState<TInfo> | undefined {
  if (prev.status !== 'ready') return undefined;
  return { ...prev, transport, updated_at: now };
}

/** Updates the manual Reconnect while the machine is `ready`; returns undefined otherwise. */
export function withMachineReconnect<TInfo extends AgentInfo = AgentInfo>(
  prev: MachineState<TInfo>,
  reconnect: MachineReconnect,
  now = Date.now(),
): MachineState<TInfo> | undefined {
  if (prev.status !== 'ready') return undefined;
  return { ...prev, reconnect, updated_at: now };
}

export function isMachineRetrying(m: Pick<MachineState, 'status' | 'recovery'>): boolean {
  return m.status === 'error' && m.recovery === 'retrying';
}

export function isMachineStopped(m: Pick<MachineState, 'status' | 'recovery'>): boolean {
  return m.status === 'error' && m.recovery === 'stopped';
}

/** True while the machine is actively dialing or waiting to auto-retry. */
export function isMachineAttempting(m: Pick<MachineState, 'status' | 'recovery'>): boolean {
  return m.status === 'connecting' || isMachineRetrying(m);
}

/** Whether two snapshots represent the same connection phase (ignoring deploy
 * progress, hc, and metadata changes). */
export function sameMachineConnection(
  a: Pick<MachineState, 'status' | 'code' | 'recovery'>,
  b: Pick<MachineState, 'status' | 'code' | 'recovery'>,
): boolean {
  return a.status === b.status && a.code === b.code && a.recovery === b.recovery;
}
