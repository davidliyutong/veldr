// Terminal core takeover lifecycle (docs/features/21-terminal-core.md).
// One discriminated union and centralized transitions enforce the single-owner
// socket invariant: a live legacy herdr-core (TEMPORARY herdr-core
// compatibility, AGENTS.md Rule 7) or an inconclusive socket occupant is never
// displaced by starting a parallel internal core.
import { lstatSync, type BigIntStats } from 'node:fs';
import type { Socket } from 'node:net';
import type { CoreChoice, CoreKind } from '#shared/proto/agentproto/index.ts';
import { coreKindOf, probe, type Hello } from '#shared/proto/hc/index.ts';
import { sameOwnedSocket } from './coresocket.ts';
import { dialUnix } from './sockets.ts';
import { peerCred, socketFd, startToken } from './sys/proc.ts';

/** Why a path at hc.sock cannot be proven free or safely adopted. */
export type OccupiedUnknownReason = 'inconclusive-handshake' | 'non-socket-or-foreign' | 'socket-changed';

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
    }
  | {
      readonly phase: 'adopted-internal';
      readonly coreId: string;
      readonly version: string;
      readonly pid: number;
      readonly startToken: string | null;
      readonly socketId: string;
      /** Whether it is a daemon of its own, not the core of an earlier
       * release's node: the two are detached and stopped differently. */
      readonly standalone: boolean;
      readonly hostedHere: boolean;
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
    };

/** Host capabilities used to pick a core only when no core occupies hc.sock. */
export interface CoreStartCapabilities {
  /** This build carries an embedded veldr-holder. */
  readonly internalEmbedded: boolean;
  /** A usable veldr-holder is available (explicit, embedded, or installed). */
  readonly internalAvailable: boolean;
}

/** Decision produced by decideCoreStart. `start` is ONLY constructible from `absent`. */
export type CoreStartDecision =
  | { readonly action: 'adopt'; readonly kind: CoreKind }
  | { readonly action: 'start'; readonly kind: CoreKind }
  | { readonly action: 'refuse-occupied'; readonly reason: string };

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
      const { hello, socketId, pid, startToken: token, hostedHere } = observation;
      if (!hello.core?.id || !hello.version) {
        return { phase: 'occupied-unknown', socketId, reason: 'inconclusive-handshake' };
      }
      if (coreKindOf(hello) === 'internal') {
        if (hello.termcore && hello.termcore.pid !== pid) {
          return { phase: 'occupied-unknown', socketId, reason: 'inconclusive-handshake' };
        }
        return {
          phase: 'adopted-internal',
          coreId: hello.core.id,
          version: hello.version,
          pid,
          startToken: token,
          socketId,
          standalone: hello.termcore !== undefined,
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
      };
    }
  }
}

/** Pure decision function governing whether a start/ensure may adopt a running
 * core, start a core, or must refuse because the socket is occupied. */
export function decideCoreStart(state: CoreTakeoverState, pref: CoreChoice, capabilities: CoreStartCapabilities): CoreStartDecision {
  switch (state.phase) {
    case 'occupied-unknown':
      return { action: 'refuse-occupied', reason: state.reason };
    case 'adopted-legacy':
      // TEMPORARY herdr-core compatibility (AGENTS.md Rule 7): never start a parallel internal core.
      return { action: 'adopt', kind: 'herdr-core' };
    case 'adopted-internal':
      return { action: 'adopt', kind: 'internal' };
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
