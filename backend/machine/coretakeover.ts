// Terminal core takeover lifecycle (docs/features/21-terminal-core.md).
// One discriminated union and centralized transitions enforce the single-owner
// socket invariant: a live legacy herdr-core (TEMPORARY herdr-core
// compatibility, AGENTS.md Rule 7) or an inconclusive socket occupant is never
// displaced by starting a parallel internal core.
import { lstatSync, type BigIntStats } from 'node:fs';
import type { Socket } from 'node:net';
import { Fail } from '#shared/lib/fail.ts';
import { HCCode, type CoreChoice, type CoreInventory, type CoreKind } from '#shared/proto/agentproto/index.ts';
import { coreKindOf, probe, type Hello } from '#shared/proto/hc/index.ts';
import { sameOwnedSocket } from './coresocket.ts';
import { dialUnix } from './sockets.ts';
import { peerCred, socketFd, startToken } from './sys/proc.ts';

/** Why a path at hc.sock cannot be proven free or safely adopted. */
export type OccupiedUnknownReason = 'inconclusive-handshake' | 'non-socket-or-foreign' | 'socket-changed';

/** Identifying metadata of an adopted legacy herdr-core (TEMPORARY herdr-core compatibility). */
export interface AdoptedLegacyCoreInfo {
  readonly coreId: string;
  readonly version: string;
  readonly pid: number;
  readonly startToken: string | null;
  readonly socketId: string;
}

/** Authoritative terminal core takeover state machine.
 * Illegal combinations (e.g. starting a parallel internal core while a legacy
 * core or inconclusive occupant owns hc.sock) cannot be constructed. */
export type CoreTakeoverState =
  | { readonly phase: 'absent'; readonly hasHolders: boolean }
  | { readonly phase: 'occupied-unknown'; readonly socketId: string; readonly reason: OccupiedUnknownReason }
  | {
      readonly phase: 'adopted-legacy';
      readonly coreId: string;
      readonly version: string;
      readonly pid: number;
      readonly startToken: string | null;
      readonly socketId: string;
      readonly occupancy?: CoreInventory;
    }
  | {
      readonly phase: 'adopted-internal';
      readonly coreId: string;
      readonly version: string;
      readonly socketId: string;
      readonly hostedHere: boolean;
    }
  | {
      readonly phase: 'migrating';
      readonly from: AdoptedLegacyCoreInfo;
      readonly snapshotHash: string;
      readonly addressFloor?: number;
      readonly verified: boolean;
    }
  | {
      readonly phase: 'migrated';
      readonly snapshotHash: string;
      readonly addressFloor: number;
    };

/** Raw probe input converted into a validated CoreTakeoverState. */
export type TakeoverObservation =
  | { readonly kind: 'absent'; readonly hasHolders: boolean }
  | { readonly kind: 'occupied-unknown'; readonly socketId: string; readonly reason: OccupiedUnknownReason }
  | {
      readonly kind: 'hello';
      readonly hello: Hello;
      readonly socketId: string;
      readonly pid: number;
      readonly startToken: string | null;
      readonly hostedHere: boolean;
      readonly occupancy?: CoreInventory;
    };

/** Host capabilities used to pick a core only when no core occupies hc.sock. */
export interface CoreStartCapabilities {
  /** This build carries an embedded pty-holder. */
  readonly internalEmbedded: boolean;
  /** A usable pty-holder is available (explicit, embedded, or installed). */
  readonly internalAvailable: boolean;
  /** When false (e.g. InternalCore.start checking whether it may start a new
   * server on hc.sock), an already-adopted core refuses instead of adopting.
   * Defaults to true. */
  readonly allowAdopt?: boolean;
}

/** Decision produced by decideCoreStart. `start` is ONLY constructible from
 * `absent` or `migrated`. */
export type CoreStartDecision =
  | { readonly action: 'adopt'; readonly kind: CoreKind }
  | { readonly action: 'start'; readonly kind: CoreKind }
  | { readonly action: 'refuse-occupied'; readonly reason: string };

/** Snapshot of an active terminal captured before and after a reconnect. */
export interface ReconnectContinuitySnapshot {
  readonly coreId: string;
  readonly socketId: string;
  readonly address: string;
  readonly pid: number;
  readonly startToken?: string | null;
  readonly state: string;
  readonly output: string;
}

/** Result of verifying that a terminal survived reconnect on the same core and process. */
export type ReconnectContinuityResult =
  { readonly ok: true } | { readonly ok: false; readonly mismatch: 'core' | 'pid' | 'start-token' | 'address' | 'state' | 'output' };

/** Stable filesystem identity of a socket entry. */
export function socketIdentity(st: Pick<BigIntStats, 'dev' | 'ino' | 'ctimeNs'>): string {
  return `${st.dev}/${st.ino}/${st.ctimeNs}`;
}

/** Converts a raw socket/handshake observation into a validated CoreTakeoverState. */
export function observeTakeoverState(observation: TakeoverObservation): CoreTakeoverState {
  switch (observation.kind) {
    case 'absent':
      return { phase: 'absent', hasHolders: observation.hasHolders };
    case 'occupied-unknown':
      return { phase: 'occupied-unknown', socketId: observation.socketId, reason: observation.reason };
    case 'hello': {
      const { hello, socketId, pid, startToken: token, hostedHere, occupancy } = observation;
      if (!hello.core?.id || !hello.version) {
        return { phase: 'occupied-unknown', socketId, reason: 'inconclusive-handshake' };
      }
      if (coreKindOf(hello) === 'internal') {
        return {
          phase: 'adopted-internal',
          coreId: hello.core.id,
          version: hello.version,
          socketId,
          hostedHere,
        };
      }
      // TEMPORARY herdr-core compatibility (AGENTS.md Rule 7): adopt running legacy core.
      if (!Number.isSafeInteger(pid) || pid <= 1) {
        return { phase: 'occupied-unknown', socketId, reason: 'inconclusive-handshake' };
      }
      return {
        phase: 'adopted-legacy',
        coreId: hello.core.id,
        version: hello.version,
        pid,
        startToken: token,
        socketId,
        ...(occupancy ? { occupancy } : {}),
      };
    }
  }
}

/** Pure decision function governing whether a start/ensure may adopt a running
 * core, start a core, or must refuse because the socket is occupied. */
export function decideCoreStart(state: CoreTakeoverState, pref: CoreChoice, capabilities: CoreStartCapabilities): CoreStartDecision {
  const allowAdopt = capabilities.allowAdopt ?? true;
  switch (state.phase) {
    case 'occupied-unknown':
      return { action: 'refuse-occupied', reason: state.reason };
    case 'migrating':
      return { action: 'refuse-occupied', reason: 'migration-in-progress' };
    case 'adopted-legacy':
      if (!allowAdopt) return { action: 'refuse-occupied', reason: 'adopted-legacy' };
      // TEMPORARY herdr-core compatibility (AGENTS.md Rule 7): never start a parallel internal core.
      return { action: 'adopt', kind: 'herdr-core' };
    case 'adopted-internal':
      if (!allowAdopt) return { action: 'refuse-occupied', reason: 'adopted-internal' };
      return { action: 'adopt', kind: 'internal' };
    case 'migrated':
      return { action: 'start', kind: 'internal' };
    case 'absent': {
      if (state.hasHolders) return { action: 'start', kind: 'internal' };
      // Release builds carry the holder. An old hub's stored preference must
      // not resurrect an external core after an offline transition.
      if (pref === 'internal' || capabilities.internalEmbedded) return { action: 'start', kind: 'internal' };
      if (pref === 'herdr-core') return { action: 'start', kind: 'herdr-core' };
      if (capabilities.internalAvailable) return { action: 'start', kind: 'internal' };
      return { action: 'start', kind: 'herdr-core' };
    }
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

/** Begins an offline legacy-to-internal migration. Only valid from an
 * adopted-legacy core whose occupancy was proven drained (`legacy-empty`). */
export function beginCoreMigration(state: CoreTakeoverState, snapshotHash: string): Extract<CoreTakeoverState, { phase: 'migrating' }> {
  if (state.phase !== 'adopted-legacy') {
    throw new Fail(HCCode.StartFailed, 409, `cannot begin migration from phase ${state.phase}`);
  }
  if (!snapshotHash) {
    throw new Fail(HCCode.StartFailed, 400, 'migration requires a non-empty snapshot hash');
  }
  if (!state.occupancy || state.occupancy.state !== 'legacy-empty' || state.occupancy.live !== 0 || state.occupancy.chatHosts !== 0) {
    throw new Fail(HCCode.StartFailed, 409, 'terminal core not drained');
  }
  return {
    phase: 'migrating',
    from: {
      coreId: state.coreId,
      version: state.version,
      pid: state.pid,
      startToken: state.startToken,
      socketId: state.socketId,
    },
    snapshotHash,
    verified: false,
  };
}

/** Records a verified legacy layout import and address floor during migration. */
export function recordVerifiedMigration(
  state: CoreTakeoverState,
  addressFloor: number,
): Extract<CoreTakeoverState, { phase: 'migrating' }> {
  if (state.phase !== 'migrating') {
    throw new Fail(HCCode.StartFailed, 409, `cannot verify migration from phase ${state.phase}`);
  }
  if (!Number.isSafeInteger(addressFloor) || addressFloor < 0) {
    throw new Fail(HCCode.StartFailed, 400, 'invalid migration address floor');
  }
  return {
    ...state,
    addressFloor,
    verified: true,
  };
}

/** Completes a verified migration once the legacy core has exited cleanly. */
export function completeCoreMigration(state: CoreTakeoverState): Extract<CoreTakeoverState, { phase: 'migrated' }> {
  if (state.phase !== 'migrating') {
    throw new Fail(HCCode.StartFailed, 409, `cannot complete migration from phase ${state.phase}`);
  }
  if (!state.verified || state.addressFloor === undefined || !Number.isSafeInteger(state.addressFloor) || state.addressFloor < 0) {
    throw new Fail(HCCode.StartFailed, 409, 'cannot complete unverified migration');
  }
  return {
    phase: 'migrated',
    snapshotHash: state.snapshotHash,
    addressFloor: state.addressFloor,
  };
}

/** Aborts an in-progress migration, retaining the original adopted legacy core. */
export function abortCoreMigration(state: CoreTakeoverState): Extract<CoreTakeoverState, { phase: 'adopted-legacy' }> {
  if (state.phase !== 'migrating') {
    throw new Fail(HCCode.StartFailed, 409, `cannot abort migration from phase ${state.phase}`);
  }
  return {
    phase: 'adopted-legacy',
    coreId: state.from.coreId,
    version: state.from.version,
    pid: state.from.pid,
    startToken: state.from.startToken,
    socketId: state.from.socketId,
  };
}

/** Verifies that an active terminal remained on the same core, socket,
 * process, and address across reconnect with continuous output. */
export function verifyReconnectContinuity(
  before: ReconnectContinuitySnapshot,
  after: ReconnectContinuitySnapshot,
): ReconnectContinuityResult {
  if (!before.coreId || before.coreId !== after.coreId || !before.socketId || before.socketId !== after.socketId) {
    return { ok: false, mismatch: 'core' };
  }
  if (!before.address || before.address !== after.address) {
    return { ok: false, mismatch: 'address' };
  }
  if (before.state !== 'live' || after.state !== 'live') {
    return { ok: false, mismatch: 'state' };
  }
  if (!Number.isSafeInteger(before.pid) || before.pid <= 1 || before.pid !== after.pid) {
    return { ok: false, mismatch: 'pid' };
  }
  const hasBeforeToken = before.startToken != null && before.startToken !== '';
  const hasAfterToken = after.startToken != null && after.startToken !== '';
  if ((hasBeforeToken || hasAfterToken) && before.startToken !== after.startToken) {
    return { ok: false, mismatch: 'start-token' };
  }
  if (!after.output.startsWith(before.output) || after.output.length <= before.output.length) {
    return { ok: false, mismatch: 'output' };
  }
  return { ok: true };
}

export interface ProbeCoreTakeoverOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly hasHolders?: boolean | (() => Promise<boolean>);
  readonly hostedHere?: boolean;
  readonly peerCred?: (socket: Socket) => { pid: number; uid: number };
  readonly startToken?: (pid: number) => string | null;
}

/** Read-only probe of hc.sock returning the authoritative CoreTakeoverState.
 * Never modifies or unlinks sockets. */
export async function probeCoreTakeover(socketPath: string, opts: ProbeCoreTakeoverOptions = {}): Promise<CoreTakeoverState> {
  const resolveHasHolders = async () => (typeof opts.hasHolders === 'function' ? await opts.hasHolders() : Boolean(opts.hasHolders));

  let st: BigIntStats | undefined;
  try {
    st = lstatSync(socketPath, { bigint: true, throwIfNoEntry: false });
  } catch {
    return observeTakeoverState({ kind: 'occupied-unknown', socketId: '', reason: 'non-socket-or-foreign' });
  }
  if (!st) {
    return observeTakeoverState({ kind: 'absent', hasHolders: await resolveHasHolders() });
  }
  const socketId = socketIdentity(st);
  if (!st.isSocket() || Number(st.uid) !== process.getuid!()) {
    return observeTakeoverState({ kind: 'occupied-unknown', socketId, reason: 'non-socket-or-foreign' });
  }

  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 5000);
  const sig = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;

  let conn: Socket;
  try {
    conn = await dialUnix(socketPath, sig);
  } catch (e) {
    if (opts.signal?.aborted) throw opts.signal.reason ?? e;
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      const now = lstatSync(socketPath, { bigint: true, throwIfNoEntry: false });
      if (!now) return observeTakeoverState({ kind: 'absent', hasHolders: await resolveHasHolders() });
      return observeTakeoverState({ kind: 'occupied-unknown', socketId, reason: 'socket-changed' });
    }
    if (code === 'ECONNREFUSED') {
      if (sameOwnedSocket(socketPath, st)) {
        return observeTakeoverState({ kind: 'absent', hasHolders: await resolveHasHolders() });
      }
      return observeTakeoverState({ kind: 'occupied-unknown', socketId, reason: 'socket-changed' });
    }
    return observeTakeoverState({ kind: 'occupied-unknown', socketId, reason: 'inconclusive-handshake' });
  }

  let cred: { pid: number; uid: number };
  try {
    cred = (opts.peerCred ?? ((s: Socket) => peerCred(socketFd(s))))(conn);
  } catch {
    conn.destroy();
    return observeTakeoverState({ kind: 'occupied-unknown', socketId, reason: 'inconclusive-handshake' });
  }
  if (cred.uid !== process.getuid!()) {
    conn.destroy();
    return observeTakeoverState({ kind: 'occupied-unknown', socketId, reason: 'non-socket-or-foreign' });
  }
  const token = (opts.startToken ?? startToken)(cred.pid);

  let hello: Hello;
  try {
    hello = await probe(conn, sig);
  } catch (e) {
    if (opts.signal?.aborted) throw opts.signal.reason ?? e;
    return observeTakeoverState({ kind: 'occupied-unknown', socketId, reason: 'inconclusive-handshake' });
  }

  if (!sameOwnedSocket(socketPath, st)) {
    return observeTakeoverState({ kind: 'occupied-unknown', socketId, reason: 'socket-changed' });
  }

  return observeTakeoverState({
    kind: 'hello',
    hello,
    socketId,
    pid: cred.pid,
    startToken: token,
    hostedHere: Boolean(opts.hostedHere),
  });
}
