// Hub-side hublink server (PLAN.md §6.3, §6.5, §6.7, §6.8, §7):
//
//   - Listens on `client.sock` in the host's Doc 40 runtime directory (0600,
//     Linux & macOS only) with DIAL_RELAY_MAGIC detection.
//   - Direct local connections (without DIAL_RELAY_MAGIC) sending JSON execute
//     `socket-owner` commands strictly limited to `pair` and `devices`.
//   - Relayed connections (starting with DIAL_RELAY_MAGIC from `<slug> dial`)
//     NEVER receive `socket-owner` and MUST complete a Noise IK handshake.
//   - Enforces max 8 concurrent sessions, per-session concurrent request /
//     channel / forward / reassembly limits, and immediate teardown on device
//     revocation or user disablement.
//   - Unknown devices enter `mode: 'pairing'` as the policy (HublinkPolicy)
//     allows for the way they came: over a dial relay or a direct client.sock
//     connection when pair requests or pairing codes are on, over WSS and any
//     other transport only when pairing codes are on. A pairing-only session
//     may ONLY submit a `pair_request` (a code-less one to
//     `Access.submitPairRequest`, max 16 pending, 24h TTL; one with a code,
//     one per session, to `Access.claimPairCode`, then it waits for the
//     administrator's decision), refuses all normal Hub
//     routes/channels/forwards, and at most `maxPairingSessions` of them are
//     open at once.
//   - With `relay` off, connections relayed by dial are refused.
//   - Authenticated sessions dispatch HTTP requests and WebSocket channels
//     through `Hub.fetch` with `Peer.user`, `Peer.deviceClass`, `Peer.deviceId`,
//     and session-derived `Peer.verifyKey`, and serve `forward` streams on `bulk`.
import { rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { makeRun } from '#shared/host/hostdirs.ts';
import type { Logger } from '#shared/lib/log.ts';
import { VERSION } from '#shared/proto/agentproto/index.ts';
import { CancelCode } from '#shared/proto/hublink/frame.ts';
import { HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION, type Hello } from '#shared/proto/hublink/hello.ts';
import {
  DEFAULT_MAX_SESSION_REASSEMBLY_BYTES as MUX_DEFAULT_MAX_SESSION_REASSEMBLY_BYTES,
  DEFAULT_MAX_SESSION_RECV_BYTES as MUX_DEFAULT_MAX_SESSION_RECV_BYTES,
  DEFAULT_MAX_STREAM_RECV_BYTES as MUX_DEFAULT_MAX_STREAM_RECV_BYTES,
  type MuxStream,
} from '#shared/proto/hublink/mux.ts';
import {
  PAIRING_CODE_CAPABILITY,
  PairingErrorCode,
  PairReplyStatus,
  encodePairMessage,
  type PairReply,
  type PairReplyError,
} from '#shared/proto/hublink/pairing.ts';
import { acceptServerSession, type DeviceLookupResult, type HublinkSession } from '#shared/proto/hublink/session.ts';
import { listenSocket, type SocketServer } from '#shared/proto/hublink/socket.ts';
import { isSinglePipe, type Lane, type Transport, type TransportKind } from '#shared/proto/hublink/transport.ts';
import {
  DEFAULT_MAX_PAIRING_SESSIONS,
  DEVICE_CLASSES,
  PairCodeFail,
  type Access,
  type AccessChangeEvent,
  type DeviceClass,
  type PairCodeOutcome,
  type PairCodeTransport,
} from '../access/index.ts';
import type { Audit } from '../audit.ts';
import type { Store as Settings } from '../config/settings/index.ts';
import { normalizeX25519Pubkey, type HubIdentity, type PairedDevice, type PairedDevices } from '../devices/index.ts';
import { Fail, failOf } from '../fail.ts';
import type { Peer } from '../http/env.ts';
import type { Hub } from '../hub.ts';
import { HublinkStreamPort, parseChannelHead, parseRequestHead, serveHublinkChannel, serveHublinkRequest } from './bridge.ts';
import { FORWARD_CAPABILITY, serveForwardStream, type ActiveForward, type ForwardDialer } from './forward.ts';
import type { HublinkPolicy } from './remote-types.ts';
import { handleSocketOwnerCommand } from './socket-owner.ts';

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
const SOCKET_PEEK_TIMEOUT_MS = 5_000;
/** How long a pairing-only session stays after its final pair reply, for
 * the reply to reach the device, before the hub closes it. */
const CLOSE_AFTER_REPLY_MS = 500;
/** How long past a claim's decideBy the session stays before it is closed
 * even if its reply could not be sent. */
const DECISION_GRACE_MS = 5_000;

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
type Entry = 'relay' | 'local' | 'network';

const entryOf = (transport: Transport, relayed: boolean): Entry => (relayed ? 'relay' : transport.kind === 'socket' ? 'local' : 'network');

/** The handshake budgets: connections over client.sock (dial relays and
 * direct ones) have one of their own, so peers on the network, whom anyone
 * can be, cannot keep them from handshaking. */
const HandshakeBudget = {
  Socket: 'socket',
  Network: 'network',
} as const;
type HandshakeBudget = (typeof HandshakeBudget)[keyof typeof HandshakeBudget];

const budgetOf = (entry: Entry): HandshakeBudget => (entry === 'network' ? HandshakeBudget.Network : HandshakeBudget.Socket);

/** The transport a pairing code's claim came over, as administrators see it. */
const claimTransportOf = (kind: TransportKind): PairCodeTransport => (kind === 'wss' ? 'wss' : kind === 'memory' ? 'memory' : 'socket');

/** A refused pair request: every reply on the pair stream names the hub
 * (its id, the pairing offer's `hub`), refusals too. */
const pairRefusal = (hubId: string, error: string, message: string): PairReplyError & { hubId: string } => ({
  ok: false,
  error,
  message,
  hubId,
});

/** The IP of a remote `addr:port` (`[v6]:port`), '' for none. */
const remoteHost = (remote: string | undefined): string => (remote ? remote.replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1') : '');

// The legacy request's fields stay accepted: `name` beside `deviceName`, and
// a client-supplied `remote` the hub uses only when it observed none.
const pairRequestEnvelopeSchema = z.object({
  t: z.literal('pair_request'),
  deviceName: z.string().min(1).max(128).optional(),
  name: z.string().min(1).max(128).optional(),
  deviceClass: z.enum(DEVICE_CLASSES).optional(),
  remote: z.string().max(128).optional(),
  code: z.string().max(32).optional(),
});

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

interface ActiveSession {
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

/** Peeks the very first control-lane message on a Transport (with timeout)
 * and returns both the message and a wrapped Transport that replays it if the
 * caller hands the connection to Noise IK instead of socket-owner. */
function peekFirstMessage(transport: Transport, timeoutMs: number): Promise<{ readonly message: Uint8Array; replay(): Transport } | null> {
  return new Promise((resolve) => {
    let settled = false;
    const overflow: Uint8Array[] = [];
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      transport.close('peek timeout');
      resolve(null);
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();

    const finish = (msg: Uint8Array | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!msg) {
        resolve(null);
        return;
      }
      resolve({
        message: msg,
        replay(): Transport {
          const single = isSinglePipe(transport);
          const wrapLane = (base: Lane): Lane => ({
            send: (m) => base.send(m),
            onDrain: (fn) => base.onDrain(fn),
            onMessage(fn) {
              base.onMessage(fn);
              fn(msg);
              while (overflow.length > 0) fn(overflow.shift()!);
            },
          });
          const control = wrapLane(transport.lanes.control);
          return {
            kind: transport.kind,
            maxMessage: transport.maxMessage,
            lanes: single
              ? { control, events: control, bulk: control }
              : { control, events: transport.lanes.events, bulk: transport.lanes.bulk },
            close: (reason) => transport.close(reason),
            onClose: (fn) => transport.onClose(fn),
          };
        },
      });
    };

    transport.onClose(() => finish(null));
    transport.lanes.control.onMessage((msg) => {
      if (!settled) finish(msg);
      else overflow.push(msg);
    });
  });
}

function isJsonObjectMessage(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 2 || bytes.byteLength > 16 * 1024) return false;
  // Fast check: trim leading ASCII whitespace and look for '{'
  let i = 0;
  while (i < bytes.byteLength && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) i++;
  if (i >= bytes.byteLength || bytes[i] !== 0x7b) return false;
  try {
    const parsed = JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

export class HublinkServer {
  private readonly opts: HublinkServerOptions;
  private readonly maxSessions: number;
  private readonly maxPairingSessions: number;
  private readonly maxHandshakesPerRemote: number;
  private readonly maxConcurrentRequests: number;
  private readonly maxConcurrentChannels: number;
  private readonly maxConcurrentForwards: number;
  private readonly maxStreamRecvBytes: number;
  private readonly maxSessionRecvBytes: number;
  private readonly maxSessionReassemblyBytes: number;
  private readonly pairingIdleMs: number;
  private readonly sessions = new Set<ActiveSession>();
  private readonly unsubs: Array<() => void> = [];
  private socketServer?: SocketServer;
  /** Handshakes under way, per budget (HandshakeBudget). */
  private readonly handshaking: Record<HandshakeBudget, number> = { socket: 0, network: 0 };
  /** Network handshakes under way, per remote address. */
  private readonly handshakingFrom = new Map<string, number>();
  private closed = false;
  private currentPolicy: HublinkPolicy;

  constructor(opts: HublinkServerOptions) {
    this.opts = opts;
    this.currentPolicy = { relay: true, pairingRequests: opts.allowPairing !== false, pairingCode: false };
    this.maxSessions = opts.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.maxPairingSessions = opts.maxPairingSessions ?? DEFAULT_MAX_PAIRING_SESSIONS;
    this.maxHandshakesPerRemote = opts.maxHandshakesPerRemote ?? DEFAULT_MAX_HANDSHAKES_PER_REMOTE;
    this.maxConcurrentRequests = opts.maxConcurrentRequests ?? DEFAULT_MAX_CONCURRENT_REQUESTS;
    this.maxConcurrentChannels = opts.maxConcurrentChannels ?? DEFAULT_MAX_CONCURRENT_CHANNELS;
    this.maxConcurrentForwards = opts.maxConcurrentForwards ?? DEFAULT_MAX_CONCURRENT_FORWARDS;
    this.maxStreamRecvBytes = opts.maxStreamRecvBytes ?? DEFAULT_MAX_STREAM_RECV_BYTES;
    this.maxSessionRecvBytes = opts.maxSessionRecvBytes ?? DEFAULT_MAX_SESSION_RECV_BYTES;
    this.maxSessionReassemblyBytes = opts.maxSessionReassemblyBytes ?? DEFAULT_MAX_SESSION_REASSEMBLY_BYTES;
    this.pairingIdleMs = opts.pairingIdleMs ?? DEFAULT_PAIRING_IDLE_MS;

    // Revoking a device immediately closes all of its active hublink sessions.
    this.unsubs.push(opts.devices.onRevoke((dev) => this.disconnectDevice(dev.id, HublinkCloseReason.DeviceRevoked)));

    // Live access changes immediately tear down sessions of disabled users and
    // active forward streams whose user lost operate access on that machine.
    this.unsubs.push(opts.access.onChange((ev) => this.reconcileAccess(ev)));
  }

  get activeSessionCount(): number {
    return this.sessions.size;
  }

  get openStreamCount(): number {
    let total = 0;
    for (const active of this.sessions) total += active.session.mux.stats().openStreams;
    return total;
  }

  get socketPath(): string | undefined {
    return this.socketServer?.path;
  }

  /** What the server accepts now. */
  get policy(): HublinkPolicy {
    return { ...this.currentPolicy };
  }

  /** Changes what the server accepts from the next connection or pair
   * request on; open sessions stay (closeTransportKind ends them). */
  setPolicy(p: Partial<HublinkPolicy>): void {
    this.currentPolicy = { ...this.currentPolicy, ...p };
  }

  /** The ids of the paired devices with an open session. */
  onlineDeviceIds(): string[] {
    const ids = new Set<string>();
    for (const active of this.sessions) if (active.device) ids.add(active.device.id);
    return [...ids];
  }

  /** Closes every session relayed by dial (SSH), paired or pairing-only. */
  closeRelayed(reason: string): number {
    let closed = 0;
    for (const active of [...this.sessions]) {
      if (active.entry !== 'relay') continue;
      active.session.close(reason);
      this.finishSession(active, reason);
      closed++;
    }
    return closed;
  }

  /** Closes every session, paired or pairing-only, over transports of kind
   * (`socket` covers dial relays and direct client.sock connections alike). */
  closeTransportKind(kind: TransportKind, reason: string): number {
    let closed = 0;
    for (const active of [...this.sessions]) {
      if (active.session.transportKind !== kind) continue;
      active.session.close(reason);
      this.finishSession(active, reason);
      closed++;
    }
    return closed;
  }

  /** Stops listening on client.sock and removes it; open sessions stay, and
   * listen may be called again. */
  stopListening(): void {
    const srv = this.socketServer;
    if (!srv) return;
    this.socketServer = undefined;
    // SocketServer.close() waits for every connection to end, and would remove
    // the path only then (possibly another listener's by that time).
    srv.server.close();
    rmSync(srv.path, { force: true });
  }

  /** Whether an unknown device that came this way may enter the pairing-only mode. */
  private pairingAllowed(entry: Entry): boolean {
    const { pairingRequests, pairingCode } = this.currentPolicy;
    return entry === 'network' ? pairingCode : pairingRequests || pairingCode;
  }

  private get pairingSessionCount(): number {
    let n = 0;
    for (const active of this.sessions) if (active.session.mode === 'pairing') n++;
    return n;
  }

  private serverHello(): Hello {
    return {
      proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
      api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
      caps: [...HUBLINK_SERVER_CAPS],
      build: this.opts.build ?? VERSION,
    };
  }

  /** Listens on `client.sock` (mode 0600 inside a 0700 runtime dir; Linux & macOS only). */
  async listen(socketPath: string): Promise<SocketServer> {
    if (process.platform === 'win32') {
      throw new Error('client.sock is supported on Linux and macOS only');
    }
    if (this.closed) throw new Error('HublinkServer is closed');
    if (this.socketServer) throw new Error('HublinkServer is already listening');
    makeRun(dirname(socketPath));
    const server = await listenSocket(
      socketPath,
      (transport, info) => {
        void this.acceptTransport(transport, { relayed: info.relayed });
      },
      { detectRelay: true },
    );
    this.socketServer = server;
    return server;
  }

  /** Accepts an incoming L0 Transport (from `client.sock`, `memory`, or future L0 transports). */
  async acceptTransport(transport: Transport, info: { relayed?: boolean; remote?: string } = {}): Promise<void> {
    if (this.closed) {
      transport.close('server closed');
      return;
    }
    const relayed = info.relayed === true;
    if (relayed && !this.currentPolicy.relay) {
      transport.close(HublinkCloseReason.SshDisabled);
      return;
    }

    // Direct non-relayed connections on client.sock may invoke `socket-owner`
    // commands (`pair` and `devices` ONLY). Relayed connections (`<slug> dial`
    // sending DIAL_RELAY_MAGIC) NEVER reach this branch.
    if (!relayed && transport.kind === 'socket') {
      const peeked = await peekFirstMessage(transport, SOCKET_PEEK_TIMEOUT_MS);
      if (!peeked) return;
      if (isJsonObjectMessage(peeked.message)) {
        const reply = handleSocketOwnerCommand(peeked.message, {
          identity: this.opts.identity,
          devices: this.opts.devices,
          access: this.opts.access,
          audit: this.opts.audit,
          relayed: false,
        });
        const wire = Buffer.from(JSON.stringify(reply), 'utf8');
        transport.lanes.control.send(new Uint8Array(wire.buffer, wire.byteOffset, wire.byteLength));
        // Allow reply frame to flush before tearing down socket.
        const t = setTimeout(() => transport.close('socket-owner done'), 100);
        (t as { unref?: () => void }).unref?.();
        return;
      }
      await this.acceptNoiseSession(peeked.replay(), 'local', info.remote);
      return;
    }

    await this.acceptNoiseSession(transport, entryOf(transport, relayed), info.remote);
  }

  private async acceptNoiseSession(transport: Transport, entry: Entry, remote?: string): Promise<void> {
    if (this.closed) {
      transport.close('server closed');
      return;
    }
    const budget = budgetOf(entry);
    if (this.sessions.size >= this.maxSessions || this.handshaking[budget] >= this.maxSessions) {
      transport.close(HublinkCloseReason.MaxSessions);
      return;
    }
    const from = budget === HandshakeBudget.Network ? remoteHost(remote) : '';
    if (from && (this.handshakingFrom.get(from) ?? 0) >= this.maxHandshakesPerRemote) {
      transport.close(HublinkCloseReason.MaxHandshakes);
      return;
    }

    this.handshaking[budget]++;
    if (from) this.handshakingFrom.set(from, (this.handshakingFrom.get(from) ?? 0) + 1);
    const handshakeDone = () => {
      this.handshaking[budget]--;
      if (!from) return;
      const left = (this.handshakingFrom.get(from) ?? 1) - 1;
      if (left > 0) this.handshakingFrom.set(from, left);
      else this.handshakingFrom.delete(from);
    };
    let activeRef: ActiveSession | undefined;
    const earlyStreams: MuxStream[] = [];
    let earlyCloseReason: string | undefined;

    const lookupDevice = (clientStaticPubKey: Uint8Array): DeviceLookupResult => {
      const pubkeyHex = normalizeX25519Pubkey(clientStaticPubKey);
      if (!pubkeyHex) return { status: 'unknown', allowPairing: false };
      const dev = this.opts.devices.findByPubkey(pubkeyHex);
      if (dev) {
        this.opts.devices.touchLastSeen(dev.id);
        return { status: 'ok', deviceId: dev.id, principal: dev };
      }
      if (this.opts.devices.isRevoked(pubkeyHex)) {
        return { status: 'revoked' };
      }
      return { status: 'unknown', allowPairing: this.pairingAllowed(entry) };
    };

    let session: HublinkSession;
    try {
      session = await acceptServerSession(transport, {
        hello: this.serverHello(),
        staticKeyPair: this.opts.identity.staticKeyPair,
        lookupDevice,
        handshakeTimeoutMs: this.opts.handshakeTimeoutMs,
        mux: {
          maxStreamRecvBytes: this.maxStreamRecvBytes,
          maxSessionRecvBytes: this.maxSessionRecvBytes,
          maxSessionReassemblyBytes: this.maxSessionReassemblyBytes,
          maxConcurrentStreams: this.maxConcurrentRequests + this.maxConcurrentChannels + this.maxConcurrentForwards,
          onStream: (stream) => {
            if (activeRef) this.handleStream(activeRef, stream);
            else earlyStreams.push(stream);
          },
          onClose: (reason) => {
            if (activeRef) this.finishSession(activeRef, reason);
            else earlyCloseReason = reason;
          },
        },
      });
    } catch {
      handshakeDone();
      return;
    }
    handshakeDone();

    if (this.closed || this.sessions.size >= this.maxSessions) {
      session.close(this.closed ? 'server closed' : HublinkCloseReason.MaxSessions);
      return;
    }
    // Pairing-only sessions take at most maxPairingSessions of the slots, so
    // paired devices keep the others.
    if (session.mode === 'pairing' && this.pairingSessionCount >= this.maxPairingSessions) {
      session.close(HublinkCloseReason.MaxPairingSessions);
      return;
    }

    const device = session.mode === 'normal' ? (session.principal as PairedDevice | undefined) : undefined;
    const peerPubkeyHex = session.peerStaticPubKey ? (normalizeX25519Pubkey(session.peerStaticPubKey) ?? '') : '';

    // Re-check device and user status after async handshake completion to prevent races.
    if (session.mode === 'normal') {
      if (!device || !this.opts.devices.get(device.id)) {
        session.close(HublinkCloseReason.DeviceRevoked);
        return;
      }
      if (this.opts.access.isUserDisabled({ user: device.user })) {
        session.close(HublinkCloseReason.UserDisabled);
        return;
      }
    }

    const active: ActiveSession = {
      session,
      entry,
      device,
      peerPubkeyHex,
      abort: new AbortController(),
      remote,
      forwards: new Set(),
      activeRequests: 0,
      activeChannels: 0,
      activeForwards: 0,
      closed: false,
    };
    activeRef = active;
    this.sessions.add(active);

    if (session.mode === 'pairing' && this.pairingIdleMs > 0) {
      active.pairingTimer = setTimeout(() => {
        if (!active.closed) active.session.close(HublinkCloseReason.PairingTimeout);
      }, this.pairingIdleMs);
      (active.pairingTimer as { unref?: () => void }).unref?.();
    }

    this.opts.audit.log(
      device ? { user: device.user, ...(remote ? { remote } : {}) } : remote ? { remote } : null,
      'hublink.session_open',
      {
        subject: device?.user ?? null,
        device: device?.id ?? null,
        device_class: device?.deviceClass ?? null,
        transport: session.transportKind,
        build: session.peerBuild,
        mode: session.mode,
      },
    );

    for (const s of earlyStreams.splice(0)) {
      if (active.closed) break;
      this.handleStream(active, s);
    }
    if (earlyCloseReason !== undefined) {
      this.finishSession(active, earlyCloseReason);
    }
  }

  private finishSession(active: ActiveSession, reason: string): void {
    if (active.closed) return;
    active.closed = true;
    if (active.pairingTimer !== undefined) {
      clearTimeout(active.pairingTimer);
      active.pairingTimer = undefined;
    }
    this.sessions.delete(active);
    active.abort.abort();
    for (const fw of [...active.forwards]) fw.close(reason);
    active.forwards.clear();

    const { device, session, remote } = active;
    this.opts.audit.log(
      device ? { user: device.user, ...(remote ? { remote } : {}) } : remote ? { remote } : null,
      'hublink.session_close',
      {
        subject: device?.user ?? null,
        device: device?.id ?? null,
        device_class: device?.deviceClass ?? null,
        transport: session.transportKind,
        build: session.peerBuild,
        mode: session.mode,
        reason,
      },
    );
  }

  private handleStream(active: ActiveSession, stream: MuxStream): void {
    if (active.closed) {
      stream.cancel(CancelCode.CANCELLED, 'session closed');
      return;
    }

    // P6 Restricted SSH / unknown-device pairing-only mode:
    // ONLY submitting a pending pair request is permitted; everything else is refused.
    if (active.session.mode === 'pairing') {
      this.handlePairingStream(active, stream);
      return;
    }

    const device = active.device;
    if (!device) {
      stream.cancel(CancelCode.REFUSED, 'unauthenticated');
      return;
    }
    this.opts.devices.touchLastSeen(device.id);

    if (stream.kind === 'forward') {
      if (active.activeForwards >= this.maxConcurrentForwards) {
        stream.cancel(CancelCode.REFUSED, 'too_many_forwards');
        return;
      }
      active.activeForwards++;
      void serveForwardStream(stream, {
        device,
        access: this.opts.access,
        audit: this.opts.audit,
        machines: this.opts.hub.machines,
        settings: this.opts.settings,
        dialForward: this.opts.dialForward,
        sessionSignal: active.abort.signal,
        onTrack: (entry) => {
          active.forwards.add(entry);
          return () => {
            active.forwards.delete(entry);
          };
        },
      }).finally(() => {
        active.activeForwards = Math.max(0, active.activeForwards - 1);
      });
      return;
    }

    let envelope: { t?: unknown; head?: unknown };
    try {
      envelope = JSON.parse(
        Buffer.from(stream.openPayload.buffer, stream.openPayload.byteOffset, stream.openPayload.byteLength).toString('utf8'),
      ) as { t?: unknown; head?: unknown };
    } catch {
      stream.cancel(CancelCode.PROTOCOL_ERROR, 'invalid stream open envelope');
      return;
    }
    if (typeof envelope !== 'object' || envelope === null || typeof envelope.t !== 'string') {
      stream.cancel(CancelCode.PROTOCOL_ERROR, 'invalid stream open envelope');
      return;
    }

    const peerBase: Peer = {
      desktop: false,
      user: device.user,
      deviceClass: device.deviceClass,
      deviceId: device.id,
      verifyKey: active.session.verifyKey,
      ...(active.remote ? { remote: active.remote } : {}),
    };

    if (stream.kind === 'channel') {
      if (envelope.t !== 'channel') {
        stream.cancel(CancelCode.PROTOCOL_ERROR, 'expected channel envelope');
        return;
      }
      const head = parseChannelHead(envelope.head);
      if (!head) {
        stream.cancel(CancelCode.PROTOCOL_ERROR, 'invalid channel head');
        return;
      }
      if (active.activeChannels >= this.maxConcurrentChannels) {
        stream.cancel(CancelCode.REFUSED, 'too_many_channels');
        return;
      }
      active.activeChannels++;
      const port = new HublinkStreamPort('server', stream);
      void serveHublinkChannel(port, head, (req, upgrade) => this.opts.hub.fetch(req, { ...peerBase, upgrade }), {
        sessionSignal: active.abort.signal,
        onDone: () => {
          active.activeChannels = Math.max(0, active.activeChannels - 1);
        },
      }).catch((err) => {
        this.opts.logger(`hublink channel: ${(err as Error).message}`);
      });
      return;
    }

    // request | upload | download
    if (envelope.t !== 'request') {
      stream.cancel(CancelCode.PROTOCOL_ERROR, 'expected request envelope');
      return;
    }
    const head = parseRequestHead(envelope.head);
    if (!head) {
      stream.cancel(CancelCode.PROTOCOL_ERROR, 'invalid request head');
      return;
    }
    if (active.activeRequests >= this.maxConcurrentRequests) {
      stream.cancel(CancelCode.REFUSED, 'too_many_requests');
      return;
    }
    active.activeRequests++;
    const port = new HublinkStreamPort('server', stream);
    void serveHublinkRequest(port, head, (req) => this.opts.hub.fetch(req, peerBase), active.abort.signal)
      .catch((err) => {
        this.opts.logger(`hublink request: ${(err as Error).message}`);
      })
      .finally(() => {
        active.activeRequests = Math.max(0, active.activeRequests - 1);
      });
  }

  private handlePairingStream(active: ActiveSession, stream: MuxStream): void {
    if (stream.kind !== 'request') {
      stream.cancel(CancelCode.REFUSED, 'pairing_only');
      return;
    }
    if (active.activeRequests >= 4) {
      stream.cancel(CancelCode.REFUSED, 'too_many_requests');
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(
        Buffer.from(stream.openPayload.buffer, stream.openPayload.byteOffset, stream.openPayload.byteLength).toString('utf8'),
      );
    } catch {
      stream.cancel(CancelCode.REFUSED, 'pairing_only');
      return;
    }
    const parsed = pairRequestEnvelopeSchema.safeParse(raw);
    if (!parsed.success) {
      // Any normal HTTP request (`{ t: 'request', ... }`) or malformed envelope
      // is strictly refused in pairing-only mode.
      stream.cancel(CancelCode.REFUSED, 'pairing_only');
      return;
    }

    if (parsed.data.code !== undefined) {
      void this.claimWithCode(active, stream, { ...parsed.data, code: parsed.data.code });
      return;
    }

    active.activeRequests++;
    const reply = (r: PairReply) => stream.trySend(encodePairMessage(r), { fin: true });
    try {
      if (!active.peerPubkeyHex) throw new Fail('handshake_failed', 400, 'missing peer public key');
      this.checkPairRequest(active);
      const deviceName = (parsed.data.deviceName ?? parsed.data.name ?? '').trim();
      const deviceClass: DeviceClass = parsed.data.deviceClass ?? 'desktop';
      // Bind pubkey strictly to the Noise-authenticated peerStaticPubKey.
      const request = this.opts.access.submitPairRequest({
        pubkey: active.peerPubkeyHex,
        deviceName,
        deviceClass,
        remote: active.remote ?? parsed.data.remote,
      });
      this.opts.audit.log(active.remote ? { remote: active.remote } : null, 'access.pair_request', {
        request_id: request.id,
        device_class: request.deviceClass,
        transport: active.session.transportKind,
        build: active.session.peerBuild,
      });
      reply({ ok: true, hubId: this.opts.identity.hubId, request });
    } catch (err) {
      const f = failOf(err);
      reply(pairRefusal(this.opts.identity.hubId, f.code, f.message));
    } finally {
      active.activeRequests = Math.max(0, active.activeRequests - 1);
    }
  }

  /** Refuses a pair request without a code the policy does not take from
   * this session: one is taken over a relay or client.sock while pair
   * requests are on, and never over WSS or another network transport. */
  private checkPairRequest(active: ActiveSession): void {
    const { pairingRequests, pairingCode } = this.currentPolicy;
    if (active.entry === 'network' || !pairingRequests) {
      throw pairingCode
        ? new Fail(PairingErrorCode.CodeRequired, 403, 'pairing here needs a code')
        : new Fail(PairingErrorCode.RequestsDisabled, 403, 'pair requests are off');
    }
  }

  /** Whose wrong pairing codes are counted together: the WSS peer's IP,
   * `ssh` for every connection relayed by dial, `local` for direct
   * client.sock ones. */
  private limitKeyOf(active: ActiveSession): string {
    if (active.entry === 'relay') return 'ssh';
    if (active.entry === 'local') return 'local';
    return remoteHost(active.remote) || active.session.transportKind;
  }

  /** Closes a pairing-only session shortly after its final reply. */
  private closeSoon(active: ActiveSession, reason: string): void {
    const t = setTimeout(() => {
      if (active.closed) return;
      active.session.close(reason);
      this.finishSession(active, reason);
    }, CLOSE_AFTER_REPLY_MS);
    (t as { unref?: () => void }).unref?.();
  }

  /** A pair request with a code: the claim binds the code to the session's
   * key and the device waits, its session kept until the claim's decideBy,
   * for the administrator's decision. Replies `pending` (without fin), then
   * the decision with fin, and the session closes. Any refusal is one reply
   * with fin, and the session closes too: one code per session. */
  private async claimWithCode(
    active: ActiveSession,
    stream: MuxStream,
    req: { code: string; deviceName?: string; name?: string; deviceClass?: DeviceClass; remote?: string },
  ): Promise<void> {
    const { access, audit, identity } = this.opts;
    const send = (r: PairReply, fin: boolean) => stream.trySend(encodePairMessage(r), { fin });
    const end = (r: PairReply, reason: string) => {
      send(r, true);
      this.closeSoon(active, reason);
    };
    if (active.codeAttempted) {
      send(pairRefusal(identity.hubId, PairingErrorCode.CodeAttempts, 'one pairing code per session'), true);
      return;
    }
    active.codeAttempted = true;
    const who = active.remote ? { remote: active.remote } : null;
    const deviceClass: DeviceClass = req.deviceClass ?? 'desktop';
    let claimed;
    try {
      if (!this.currentPolicy.pairingCode) throw new Fail(PairingErrorCode.CodeDisabled, 403, 'pairing codes are off');
      if (!active.peerPubkeyHex) throw new Fail('handshake_failed', 400, 'missing peer public key');
      claimed = access.claimPairCode({
        code: req.code,
        pubkey: active.peerPubkeyHex,
        deviceName: (req.deviceName ?? req.name ?? '').trim(),
        deviceClass,
        transport: claimTransportOf(active.session.transportKind),
        // Only an address the hub observed: what the device says of itself is
        // not shown to the administrator deciding the claim as if it were.
        ...(active.remote ? { remote: active.remote } : {}),
        limitKey: this.limitKeyOf(active),
      });
    } catch (err) {
      const f = failOf(err);
      const report = f instanceof PairCodeFail ? f.report : undefined;
      // Wrong codes are audited once per remote and window (and when a limit
      // is reached), with how many were left out.
      if (!report || report.audit) {
        audit.log(who, 'pairing.code_fail', {
          error: f.code,
          device_class: deviceClass,
          transport: active.session.transportKind,
          build: active.session.peerBuild,
          ...(report?.suppressed ? { suppressed: report.suppressed } : {}),
          ...(report?.burned ? { burned: report.burned } : {}),
        });
      }
      end(pairRefusal(identity.hubId, f.code, f.message), HublinkCloseReason.PairingDone);
      return;
    }
    const claim = claimed.claim!;
    audit.log(who, 'pairing.code_claim', {
      code_id: claimed.id,
      target_user: claimed.user,
      device_class: claimed.deviceClass,
      fingerprint: claim.fingerprint,
      transport: active.session.transportKind,
      build: active.session.peerBuild,
    });
    send(
      {
        ok: true,
        status: PairReplyStatus.Pending,
        hubId: identity.hubId,
        request: { id: claimed.id, user: claimed.user, deviceClass: claimed.deviceClass, decideBy: claim.decideBy },
      },
      false,
    );
    // The session waits for the decision, not the pairing-only idle timeout:
    // at decideBy the claim lapses (its outcome is then `expired`).
    if (active.pairingTimer !== undefined) clearTimeout(active.pairingTimer);
    active.pairingTimer = setTimeout(
      () => {
        access.pairCodes.prune();
        active.pairingTimer = setTimeout(() => {
          if (active.closed) return;
          active.session.close(HublinkCloseReason.PairingTimeout);
          this.finishSession(active, HublinkCloseReason.PairingTimeout);
        }, DECISION_GRACE_MS);
        (active.pairingTimer as { unref?: () => void }).unref?.();
      },
      access.pairCodes.remainingMs(claimed.id) + 25,
    );
    (active.pairingTimer as { unref?: () => void }).unref?.();

    let outcome: PairCodeOutcome;
    try {
      outcome = await access.pairCodes.outcome(claimed.id, active.abort.signal);
    } catch {
      return; // the session ended first; an approval pairs the device all the same
    }
    if (active.closed) return;
    if (outcome === 'approved') {
      const decided = access.pairCodes.get(claimed.id);
      end(
        {
          ok: true,
          status: PairReplyStatus.Approved,
          hubId: identity.hubId,
          device: { id: decided?.deviceId ?? '', user: claimed.user, deviceClass: claimed.deviceClass },
        },
        HublinkCloseReason.Paired,
      );
      return;
    }
    end(
      outcome === 'rejected'
        ? pairRefusal(identity.hubId, PairingErrorCode.Rejected, 'the pairing was declined')
        : pairRefusal(identity.hubId, PairingErrorCode.CodeExpired, 'no administrator approved the pairing in time'),
      HublinkCloseReason.PairingDone,
    );
  }

  /** Disconnects every active hublink session belonging to deviceId immediately. */
  disconnectDevice(deviceId: string, reason: string = HublinkCloseReason.DeviceRevoked): number {
    let closed = 0;
    for (const active of [...this.sessions]) {
      if (active.device?.id === deviceId) {
        active.session.close(reason);
        this.finishSession(active, reason);
        closed++;
      }
    }
    return closed;
  }

  private reconcileAccess(_ev: AccessChangeEvent): void {
    for (const active of [...this.sessions]) {
      if (!active.device) continue;
      const who = { user: active.device.user };
      if (this.opts.access.isUserDisabled(who)) {
        active.session.close(HublinkCloseReason.UserDisabled);
        this.finishSession(active, HublinkCloseReason.UserDisabled);
        continue;
      }
      // Close any active forward streams whose user lost operate access on that machine.
      for (const fw of [...active.forwards]) {
        const tags = [...new Set([...this.opts.access.tagsFor('machine', fw.machineId), ...this.opts.access.tagsFor('plugin', 'browser')])];
        const dec = this.opts.access.evaluate({
          user: who,
          client: 'browser',
          deviceClass: fw.deviceClass,
          resourceTags: tags,
          requiredLevel: 'operate',
          operation: 'forward',
        });
        if (!dec.allowed) fw.close(dec.reason ?? 'forbidden');
      }
    }
  }

  /** Stops accepting connections and closes all active hublink sessions. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const fn of this.unsubs.splice(0)) fn();
    for (const active of [...this.sessions]) {
      active.session.close(HublinkCloseReason.ServerShutdown);
      this.finishSession(active, HublinkCloseReason.ServerShutdown);
    }
    const srv = this.socketServer;
    this.socketServer = undefined;
    if (srv) await srv.close();
  }
}

/** Client helper: submits a pairing request over a `mode === 'pairing'` HublinkSession. */
export function submitHublinkPairRequest(
  session: HublinkSession,
  req: { deviceName: string; deviceClass?: DeviceClass; remote?: string },
  timeoutMs = 5000,
): Promise<
  | {
      ok: true;
      hubId: string;
      request: {
        id: string;
        pubkey: string;
        deviceName: string;
        deviceClass: DeviceClass;
        remote?: string;
        createdAt: number;
        expiresAt: number;
      };
    }
  | { ok: false; error: string; message: string }
> {
  const payload = Buffer.from(
    JSON.stringify({
      t: 'pair_request',
      deviceName: req.deviceName,
      deviceClass: req.deviceClass ?? 'desktop',
      ...(req.remote ? { remote: req.remote } : {}),
    }),
    'utf8',
  );
  const stream = session.openStream({ kind: 'request', payload, fin: true });
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      stream.cancel(CancelCode.CANCELLED, 'timeout');
      reject(new Error(`pair request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();

    const finish = (err: Error | null, res?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(res as never);
    };

    stream.onMessage((msg) => {
      try {
        finish(null, JSON.parse(Buffer.from(msg.buffer, msg.byteOffset, msg.byteLength).toString('utf8')));
      } catch (e) {
        finish(e instanceof Error ? e : new Error(String(e)));
      }
    });
    stream.onCancel((code, reason) => finish(new Error(`pair request cancelled (${code}): ${reason}`)));
    stream.onEnd(() => finish(new Error('pair request ended without reply')));
  });
}

/** Client helper: opens a `forward` stream on the `bulk` lane for machine `m`, loopback `port`. */
export function openHublinkForward(session: HublinkSession, m: string, port: number): MuxStream {
  const payload = Buffer.from(JSON.stringify({ t: 'forward', m, port }), 'utf8');
  return session.openStream({ kind: 'forward', payload });
}
