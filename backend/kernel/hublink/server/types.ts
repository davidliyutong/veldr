// Public constants, options and internal session types for HublinkServer.
import { SAVE_PRECONDITIONS_CAPABILITY } from '#shared/proto/hublink/hello.ts';
import type { Logger } from '#shared/lib/log.ts';
import {
  DEFAULT_MAX_SESSION_REASSEMBLY_BYTES as MUX_DEFAULT_MAX_SESSION_REASSEMBLY_BYTES,
  DEFAULT_MAX_SESSION_RECV_BYTES as MUX_DEFAULT_MAX_SESSION_RECV_BYTES,
  DEFAULT_MAX_STREAM_RECV_BYTES as MUX_DEFAULT_MAX_STREAM_RECV_BYTES,
} from '#shared/proto/hublink/mux.ts';
import { PAIRING_CODE_CAPABILITY, type PairReplyError } from '#shared/proto/pairing/request.ts';
import type { HublinkSession } from '#shared/proto/hublink/session.ts';
import type { Transport, TransportKind } from '#shared/proto/hublink/transport.ts';
import type { Access, PairCodeTransport } from '../../access/index.ts';
import type { Audit } from '../../audit.ts';
import type { HubIdentity, PairedDevice } from '../../devices/index.ts';
import type { Hub } from '../../hub.ts';
import { FORWARD_CAPABILITY } from '../forward.ts';

export const PAIRING_REQUEST_CAPABILITY = 'pairing.request';
export const VAULT_PROOF_CAPABILITY = 'vault.proof';
/** A paired desktop app may attach its browser views at `GET /api/p/collab/desktop` (docs/features/48). */
export const BROWSER_CONTROL_CAPABILITY = 'browser.control';

/** Capabilities advertised by the backend Hub in Noise IK hello. */
export const HUBLINK_SERVER_CAPS: readonly string[] = [
  FORWARD_CAPABILITY,
  PAIRING_REQUEST_CAPABILITY,
  PAIRING_CODE_CAPABILITY,
  VAULT_PROOF_CAPABILITY,
  BROWSER_CONTROL_CAPABILITY,
  SAVE_PRECONDITIONS_CAPABILITY,
];

export const DEFAULT_MAX_SESSIONS = 8;
export const DEFAULT_MAX_CONCURRENT_REQUESTS = 64;
export const DEFAULT_MAX_CONCURRENT_CHANNELS = 32;
export const DEFAULT_MAX_CONCURRENT_FORWARDS = 128;
export const DEFAULT_MAX_STREAM_RECV_BYTES = MUX_DEFAULT_MAX_STREAM_RECV_BYTES;
export const DEFAULT_MAX_SESSION_RECV_BYTES = MUX_DEFAULT_MAX_SESSION_RECV_BYTES;
export const DEFAULT_MAX_SESSION_REASSEMBLY_BYTES = MUX_DEFAULT_MAX_SESSION_REASSEMBLY_BYTES;
export const DEFAULT_PAIRING_IDLE_MS = 30_000;
/** Most Noise IK handshakes at once from one network address (a WSS peer's
 * IP): one peer cannot take the network's handshake budget. */
export const DEFAULT_MAX_HANDSHAKES_PER_REMOTE = 2;
/** Time between the liveness probes (L1 PING) of an open session. */
export const DEFAULT_PROBE_INTERVAL_MS = 30_000;
/** How long one probe waits for the peer's answer. */
export const DEFAULT_PROBE_TIMEOUT_MS = 20_000;
/** Probes in a row without an answer (and without any other frame from the
 * peer meanwhile) after which the session ends: a dead peer's session is
 * gone 70 s to 100 s after it went silent. */
export const DEFAULT_PROBE_MISSES = 2;
/** How long a new session of a device that replaces its others has to
 * answer the hub's PING, proving it holds the session's keys, first. */
export const DEFAULT_REPLACE_CONFIRM_MS = 10_000;
/** How long a replaced session's transport stays after its GOAWAY was sent. */
export const GOAWAY_GRACE_MS = 1_000;

/** Whether a new session of device ends its other sessions: a phone's, whose
 * sessions die unseen when it locks or changes networks. A desktop app keeps
 * one session per hub itself (`desktop/src/hubs/connections.ts`), while other
 * clients of a desktop key (scripts, the end-to-end harness) may open several
 * at once; their dead sessions end by the liveness probes. */
export const replacesOwnSessions = (device: Pick<PairedDevice, 'deviceClass'>): boolean => device.deviceClass === 'mobile';

/** Why the hub closes a hublink connection or session. */
export const HublinkCloseReason = {
  MaxSessions: 'max_sessions',
  /** Too many handshakes at once from the connection's network address. */
  MaxHandshakes: 'max_handshakes',
  MaxPairingSessions: 'max_pairing_sessions',
  SshDisabled: 'ssh_disabled',
  DeviceRevoked: 'device_revoked',
  PairingTimeout: 'pairing_timeout',
  /** The device was paired with a code: its next handshake opens a normal session. */
  Paired: 'paired',
  /** A pair request with a code ended without pairing. */
  PairingDone: 'pairing_done',
  ServerShutdown: 'server_shutdown',
  /** A newer session of the same device took its place (sent in GOAWAY,
   * so the peer, if it is still there, learns why over any transport). */
  SessionReplaced: 'session_replaced',
  /** The peer answered no liveness probe (nor a new session's confirmation). */
  PeerUnresponsive: 'peer_unresponsive',
} as const;

/** How a connection reached the hub, which decides what an unknown device
 * may do: `relay` (`<slug> dial` over SSH), `local` (a direct client.sock
 * connection), `network` (WSS, and every other transport). */
export type Entry = 'relay' | 'local' | 'network';

export const entryOf = (transport: Transport, relayed: boolean): Entry =>
  relayed ? 'relay' : transport.kind === 'socket' ? 'local' : 'network';

/** The handshake budgets: connections over client.sock (dial relays and
 * direct ones) have one of their own, so peers on the network, whom anyone
 * can be, cannot keep them from handshaking. */
export const HandshakeBudget = {
  Socket: 'socket',
  Network: 'network',
} as const;
export type HandshakeBudget = (typeof HandshakeBudget)[keyof typeof HandshakeBudget];

export const budgetOf = (entry: Entry): HandshakeBudget => (entry === 'network' ? HandshakeBudget.Network : HandshakeBudget.Socket);

export const claimTransportOf = (kind: TransportKind): PairCodeTransport =>
  kind === 'wss' ? 'wss' : kind === 'memory' ? 'memory' : 'socket';

export function decodeOpenObject(bytes: Uint8Array): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // Callers choose the protocol error for the session kind.
  }
}

/** A refused pair request: every reply on the pair stream names the hub
 * (its id, the pairing offer's `hub`), refusals too. */
export const pairRefusal = (hubId: string, error: string, message: string): PairReplyError & { hubId: string } => ({
  ok: false,
  error,
  message,
  hubId,
});

/** The IP of a remote `addr:port` (`[v6]:port`), '' for none. */
export const remoteHost = (remote: string | undefined): string => (remote ? remote.replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1') : '');

export interface HublinkServerOptions {
  readonly hub: Hub;
  readonly identity: HubIdentity;
  readonly access: Access;
  readonly audit: Audit;
  readonly logger: Logger;
  readonly build?: string;
  /** Allow unknown devices to submit a pending pair request without a code
   * (the initial HublinkPolicy.pairingRequests; setPolicy changes it). Default: true. */
  readonly allowPairing?: boolean;
  /** Maximum concurrent hublink sessions (PLAN.md §6.5). Default: 8. */
  readonly maxSessions?: number;
  /** Maximum concurrent sessions in the pairing-only mode, within maxSessions. Default: 4. */
  readonly maxPairingSessions?: number;
  /** Maximum concurrent Noise IK handshakes from one network address (a
   * WSS peer's IP). Connections over client.sock and those over the network
   * each have a budget of maxSessions handshakes. Default: 2. */
  readonly maxHandshakesPerRemote?: number;
  /** Maximum concurrent HTTP requests per session. Default: 64. */
  readonly maxConcurrentRequests?: number;
  /** Maximum concurrent WebSocket channels per session. Default: 32. */
  readonly maxConcurrentChannels?: number;
  /** Maximum concurrent forward streams per session. Default: 128. */
  readonly maxConcurrentForwards?: number;
  /** Maximum per-stream receive buffer + reassembly bytes. Default: 16 MiB. */
  readonly maxStreamRecvBytes?: number;
  /** Maximum session-wide receive buffer + reassembly bytes. Default: 64 MiB. */
  readonly maxSessionRecvBytes?: number;
  /** Maximum reassembly bytes per session. Default: 32 MiB. */
  readonly maxSessionReassemblyBytes?: number;
  /** Noise handshake timeout in ms. Default: 15000. */
  readonly handshakeTimeoutMs?: number;
  /** Idle timeout for unapproved pairing-only sessions in ms. Default: 30000. */
  readonly pairingIdleMs?: number;
  /** Time between liveness probes of an open session in ms; 0 turns them off. Default: 30000. */
  readonly probeIntervalMs?: number;
  /** How long a liveness probe waits in ms. Default: 20000. */
  readonly probeTimeoutMs?: number;
  /** Unanswered probes in a row that end a session. Default: 2. */
  readonly probeMisses?: number;
  /** How long a replacing session has to answer its confirmation PING in ms. Default: 10000. */
  readonly replaceConfirmMs?: number;
}

interface SessionBase {
  readonly session: HublinkSession;
  readonly entry: Entry;
  readonly abort: AbortController;
  readonly remote?: string;
  stopProbe?: () => void;
}

// Pairing never upgrades an open session. A new Noise handshake binds the device.
export interface PairingSession extends SessionBase {
  readonly device: null;
  readonly peerPubkeyHex: string;
  pairingTimer?: ReturnType<typeof setTimeout>;
  codeAttempted: boolean;
}

export interface DeviceSession extends SessionBase {
  readonly device: PairedDevice;
  activeRequests: number;
  activeChannels: number;
  activeForwards: number;
  /** A mobile session starts in the foreground until it reports otherwise. */
  foreground: boolean;
}

export type ActiveSession = PairingSession | DeviceSession;
