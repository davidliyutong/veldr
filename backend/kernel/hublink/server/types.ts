// Public constants, options and internal session types for HublinkServer.
import type { Logger } from '#shared/lib/log.ts';
import {
  DEFAULT_MAX_SESSION_REASSEMBLY_BYTES as MUX_DEFAULT_MAX_SESSION_REASSEMBLY_BYTES,
  DEFAULT_MAX_SESSION_RECV_BYTES as MUX_DEFAULT_MAX_SESSION_RECV_BYTES,
  DEFAULT_MAX_STREAM_RECV_BYTES as MUX_DEFAULT_MAX_STREAM_RECV_BYTES,
} from '#shared/proto/hublink/mux.ts';
import { PAIRING_CODE_CAPABILITY, type PairReplyError } from '#shared/proto/hublink/pairing.ts';
import type { HublinkSession } from '#shared/proto/hublink/session.ts';
import type { Transport, TransportKind } from '#shared/proto/hublink/transport.ts';
import type { Access, PairCodeTransport } from '../../access/index.ts';
import type { Audit } from '../../audit.ts';
import type { Store as Settings } from '../../config/settings/index.ts';
import type { HubIdentity, PairedDevice, PairedDevices } from '../../devices/index.ts';
import type { Hub } from '../../hub.ts';
import { FORWARD_CAPABILITY, type ActiveForward, type ForwardDialer } from '../forward.ts';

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

/** Why the hub closes a hublink connection or session. */
export const HublinkCloseReason = {
  MaxSessions: 'max_sessions',
  /** Too many handshakes at once from the connection's network address. */
  MaxHandshakes: 'max_handshakes',
  MaxPairingSessions: 'max_pairing_sessions',
  SshDisabled: 'ssh_disabled',
  DeviceRevoked: 'device_revoked',
  UserDisabled: 'user_disabled',
  PairingTimeout: 'pairing_timeout',
  /** The device was paired with a code: its next handshake opens a normal session. */
  Paired: 'paired',
  /** A pair request with a code ended without pairing. */
  PairingDone: 'pairing_done',
  ServerShutdown: 'server_shutdown',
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

/** The transport a pairing code's claim came over, as administrators see it. */
export const claimTransportOf = (kind: TransportKind): PairCodeTransport =>
  kind === 'wss' ? 'wss' : kind === 'memory' ? 'memory' : 'socket';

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
  readonly devices: PairedDevices;
  readonly access: Access;
  readonly audit: Audit;
  readonly settings?: Settings;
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
  /** Dials machine loopback TCP ports for `forward` streams. */
  readonly dialForward?: ForwardDialer;
}

export interface ActiveSession {
  readonly session: HublinkSession;
  readonly entry: Entry;
  readonly device?: PairedDevice;
  readonly peerPubkeyHex: string;
  readonly abort: AbortController;
  readonly remote?: string;
  readonly forwards: Set<ActiveForward>;
  activeRequests: number;
  activeChannels: number;
  activeForwards: number;
  pairingTimer?: ReturnType<typeof setTimeout>;
  /** A pair request with a code was made on this session (one is taken). */
  codeAttempted?: boolean;
  closed: boolean;
}
