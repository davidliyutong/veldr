// Only a direct local socket may carry an owner command. A relayed
// connection must always complete Noise IK. A new phone session must also
// answer a probe before replacing an existing session, so replaying a
// handshake cannot disconnect a phone.
import { dirname } from 'node:path';
import { network, ServiceMux, type ServiceConnection } from '#shared/host/network.ts';
import { makeRun } from '#shared/host/hostdirs.ts';
import {
  getLoadedNativeAddonSync,
  type NativeSocketRequest,
  type NativeSocketListener,
  type LoadNativeAddonOptions,
} from '#shared/native/index.ts';
import { VERSION } from '#shared/proto/agentproto/index.ts';
import { HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION, type Hello } from '#shared/proto/hublink/hello.ts';
import type { MuxStream } from '#shared/proto/hublink/mux.ts';
import { keepAlive, probePeer } from '#shared/proto/hublink/liveness.ts';
import { acceptServerSession, type DeviceLookupResult, type HublinkSession } from '#shared/proto/hublink/session.ts';
import { nativeTransport } from '#shared/proto/hublink-transports/native.ts';
import { MIN_MAX_MESSAGE, type Transport, type TransportKind } from '#shared/proto/hublink/transport.ts';
import { startFusedRtcServer, type FusedRtcServer } from '#shared/proto/hublink/rtcSession.ts';
import type { RtcSessionOptions } from '#shared/proto/hublink-transports/rtc.ts';
import { DEFAULT_MAX_PAIRING_SESSIONS } from '../access/index.ts';
import { normalizeX25519Pubkey, type PairedDevice } from '../devices/index.ts';
import type { HublinkPolicy } from './remote-types.ts';
import { dispatchSessionStream } from './server/dispatch.ts';
import { closePairingAfter, handlePairingStream } from './server/pairing.ts';
import {
  DEFAULT_MAX_CONCURRENT_CHANNELS,
  DEFAULT_MAX_CONCURRENT_FORWARDS,
  DEFAULT_MAX_CONCURRENT_REQUESTS,
  DEFAULT_MAX_HANDSHAKES_PER_REMOTE,
  DEFAULT_MAX_SESSIONS,
  DEFAULT_MAX_SESSION_REASSEMBLY_BYTES,
  DEFAULT_MAX_SESSION_RECV_BYTES,
  DEFAULT_MAX_STREAM_RECV_BYTES,
  DEFAULT_PAIRING_IDLE_MS,
  DEFAULT_PROBE_INTERVAL_MS,
  DEFAULT_PROBE_MISSES,
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_REPLACE_CONFIRM_MS,
  GOAWAY_GRACE_MS,
  HandshakeBudget,
  HublinkCloseReason,
  budgetOf,
  entryOf,
  remoteHost,
  replacesOwnSessions,
  type ActiveSession,
  type DeviceSession,
  type Entry,
  type HublinkServerOptions,
} from './server/types.ts';
import { type CloudOwnerHandler, handleSocketOwnerCommand } from './socket-owner.ts';

export {
  DEFAULT_MAX_CONCURRENT_CHANNELS,
  DEFAULT_MAX_CONCURRENT_FORWARDS,
  DEFAULT_MAX_CONCURRENT_REQUESTS,
  DEFAULT_MAX_HANDSHAKES_PER_REMOTE,
  DEFAULT_MAX_SESSIONS,
  DEFAULT_MAX_SESSION_REASSEMBLY_BYTES,
  DEFAULT_MAX_SESSION_RECV_BYTES,
  DEFAULT_MAX_STREAM_RECV_BYTES,
  DEFAULT_PAIRING_IDLE_MS,
  DEFAULT_PROBE_INTERVAL_MS,
  DEFAULT_PROBE_MISSES,
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_REPLACE_CONFIRM_MS,
  HublinkCloseReason,
  replacesOwnSessions,
  type HublinkServerOptions,
} from './server/types.ts';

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
  private readonly probeIntervalMs: number;
  private readonly probeTimeoutMs: number;
  private readonly probeMisses: number;
  private readonly replaceConfirmMs: number;
  private readonly sessions = new Set<ActiveSession>();
  private readonly stopWatchingRevocations: () => void;
  private socketServer?: { path: string; listener: { close(): void | Promise<void> } };
  private startingSocket = false;
  /** Handshakes under way, per budget (HandshakeBudget). */
  private readonly handshaking: Record<HandshakeBudget, number> = { socket: 0, network: 0 };
  /** Network handshakes under way, per remote address. */
  private readonly handshakingFrom = new Map<string, number>();
  private closed = false;
  private cloudOwner?: CloudOwnerHandler;

  setCloudOwner(handler: CloudOwnerHandler | undefined) {
    this.cloudOwner = handler;
  }

  private currentPolicy: HublinkPolicy;
  private readonly presenceFns = new Set<(deviceId: string) => void>();
  /** The devices whose presence changed since the listeners were last told. */
  private readonly presenceChanged = new Set<string>();
  private devicesNotifyTimer?: ReturnType<typeof setTimeout>;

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
    this.probeIntervalMs = opts.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS;
    this.probeTimeoutMs = opts.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.probeMisses = opts.probeMisses ?? DEFAULT_PROBE_MISSES;
    this.replaceConfirmMs = opts.replaceConfirmMs ?? DEFAULT_REPLACE_CONFIRM_MS;

    // Revoking a device immediately closes all of its active hublink sessions.
    this.stopWatchingRevocations = opts.access.devices.onRevoke((dev) => this.disconnectDevice(dev.id));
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

  /** The ids of the paired mobile devices with an open session whose client
   * shows its app (one that never said otherwise does). Paired desktop
   * sessions are tracked by PresenceArbitrator instead and never count as
   * foreground mobile devices. */
  foregroundDeviceIds(): string[] {
    const ids = new Set<string>();
    for (const active of this.sessions) {
      if (active.device && active.device.deviceClass === 'mobile' && active.foreground) ids.add(active.device.id);
    }
    return [...ids];
  }

  /** Calls fn with a device whose sessions, or whether they show its app,
   * changed: a session of it opened or ended, or its client said its app was
   * shown or hidden. It is called once the change settled (a microtask
   * later), so a phone's new session that took the place of its old ones is
   * one change, never the device gone in between; nothing is told while the
   * server closes. Returns what stops it. */
  onPresence(fn: (deviceId: string) => void): () => void {
    this.presenceFns.add(fn);
    return () => void this.presenceFns.delete(fn);
  }

  private presenceChange(deviceId: string): void {
    if (this.closed || this.presenceFns.size === 0) return;
    const first = this.presenceChanged.size === 0;
    this.presenceChanged.add(deviceId);
    if (!first) return;
    queueMicrotask(() => {
      const ids = [...this.presenceChanged];
      this.presenceChanged.clear();
      if (this.closed) return;
      for (const id of ids)
        for (const fn of [...this.presenceFns]) {
          try {
            fn(id);
          } catch (e) {
            this.opts.logger(`hublink presence: ${(e as Error).message}`);
          }
        }
    });
  }

  /** Coalesce device list updates when a phone reconnects. */
  private scheduleDevicesNotify(): void {
    if (this.closed || this.devicesNotifyTimer !== undefined) return;
    this.devicesNotifyTimer = setTimeout(() => {
      this.devicesNotifyTimer = undefined;
      if (!this.closed) this.opts.hub.pages.deviceSessionsChanged();
    }, 500);
    (this.devicesNotifyTimer as { unref?: () => void }).unref?.();
  }

  /** Sets whether the mobile client of active shows its app (Peer.presence). */
  private setForeground(active: DeviceSession, foreground: boolean): void {
    if (active.abort.signal.aborted || active.device.deviceClass !== 'mobile' || active.foreground === foreground) return;
    active.foreground = foreground;
    this.presenceChange(active.device.id);
  }

  /** Closes every session relayed by dial (SSH), paired or pairing-only. */
  closeRelayed(reason: string): number {
    return this.closeWhere((active) => active.entry === 'relay', reason);
  }

  private closeWhere(matches: (active: ActiveSession) => boolean, reason: string): number {
    let closed = 0;
    for (const active of [...this.sessions]) {
      if (!matches(active)) continue;
      active.session.close(reason);
      closed++;
    }
    return closed;
  }

  /** Counts open sessions over transports of kind (`socket` or `wss`). */
  countTransportKind(kind: TransportKind): number {
    let n = 0;
    for (const active of this.sessions) {
      if (active.session.transportKind === kind) n++;
    }
    return n;
  }

  /** Closes every session, paired or pairing-only, over transports of kind
   * (`socket` covers dial relays and direct client.sock connections alike). */
  closeTransportKind(kind: TransportKind, reason: string): number {
    return this.closeWhere((active) => active.session.transportKind === kind, reason);
  }

  /** Stops listening on client.sock and removes it; open sessions stay, and
   * listen may be called again. */
  async stopListening(): Promise<void> {
    const srv = this.socketServer;
    if (!srv) return;
    this.socketServer = undefined;
    await srv.listener.close();
  }

  /** Whether an unknown device that came this way may enter the pairing-only mode. */
  private pairingAllowed(entry: Entry): boolean {
    const { pairingRequests, pairingCode } = this.currentPolicy;
    return entry === 'network' ? pairingCode : pairingRequests || pairingCode;
  }

  private get pairingSessionCount(): number {
    let n = 0;
    for (const active of this.sessions) if (active.device === null) n++;
    return n;
  }

  /** The open sessions of a paired device. */
  private sessionsOf(deviceId: string): ActiveSession[] {
    return [...this.sessions].filter((a) => a.device?.id === deviceId);
  }

  /** Whether a new session of device would end others of its own. */
  private replaces(device: PairedDevice): boolean {
    return replacesOwnSessions(device) && this.sessionsOf(device.id).length > 0;
  }

  private serverHello(): Hello {
    return {
      proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
      api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
      caps: [...this.opts.hub.plugins.capabilities],
      build: this.opts.build ?? VERSION,
    };
  }

  /** Listens on `client.sock` (mode 0600 inside a 0700 runtime dir; Linux & macOS only). */
  async listen(socketPath: string): Promise<void> {
    if (process.platform === 'win32') throw new Error('client.sock is supported on Linux and macOS only');
    if (this.closed) throw new Error('HublinkServer is closed');
    if (this.socketServer || this.startingSocket) throw new Error('HublinkServer is already listening');
    makeRun(dirname(socketPath));
    this.startingSocket = true;
    try {
      if (network) {
        const listener = await network.listen(
          { op: 'socket', path: socketPath, limit: this.maxSessions },
          {
            owner: (message) => this.ownerResponse(message),
            accept: (connection, relayed) => this.acceptCore(connection, relayed ? 'relay' : 'local'),
          },
        );
        if (this.closed) {
          await listener.close();
          throw Error('HublinkServer is closed');
        }
        this.socketServer = {
          path: socketPath,
          listener: {
            close: () => listener.close(),
          },
        };
        return;
      }
      const addon = getLoadedNativeAddonSync();
      if (!addon?.listenHubSocket) throw new Error('native socket listener unavailable');
      const listener = await addon.listenHubSocket(socketPath, this.maxSessions);
      if (this.closed) {
        listener.close();
        throw Error('HublinkServer is closed');
      }
      this.socketServer = { path: socketPath, listener };
      void this.receiveSockets(listener).catch((e) => {
        if (this.socketServer?.listener === listener) void this.stopListening();
        this.opts.logger('socket listener: ' + String(e));
      });
    } finally {
      this.startingSocket = false;
    }
  }

  private async receiveSockets(listener: NativeSocketListener) {
    const pending = new Set<Promise<void>>();
    while (!this.closed && this.socketServer?.listener === listener) {
      const request = await listener.accept();
      if (!request) return;
      if (this.closed || this.socketServer?.listener !== listener) {
        request.close();
        return;
      }
      const work = this.acceptSocket(request)
        .catch(() => request.close())
        .finally(() => pending.delete(work));
      pending.add(work);
      if (pending.size >= this.maxSessions) await Promise.race(pending);
    }
  }

  private async acceptSocket(request: NativeSocketRequest) {
    // Only the transport which classified a direct same-user connection
    // has a management reply handle. A Noise stream cannot acquire one.
    const command = request.ownerMessage;
    if (command) {
      await request.respond(await this.ownerResponse(command));
      return;
    }
    const relayed = request.relayed;
    await this.acceptTransport(nativeTransport(request.attach(), 'socket', MIN_MAX_MESSAGE), { relayed });
  }

  private async ownerResponse(message: Buffer) {
    const response = await handleSocketOwnerCommand(message, {
      cloud: this.cloudOwner,
      identity: this.opts.identity,
      access: this.opts.access,
      audit: this.opts.audit,
      relayed: false,
    });
    return Buffer.from(JSON.stringify(response));
  }

  private capabilitiesKey(): string {
    return [...this.opts.hub.plugins.capabilities].sort().join('\0');
  }

  onCapabilitiesChange(fn: () => void): () => void {
    const plugins = this.opts.hub.plugins;
    if (!plugins?.onCatalogChange) return () => {};
    let last = this.capabilitiesKey();
    return plugins.onCatalogChange(() => {
      const next = this.capabilitiesKey();
      if (next === last) return;
      last = next;
      fn();
    });
  }

  async publishAdmission(opts: { syncListeners?: boolean } = {}) {
    if (!network) return;
    await this.opts.hub.ready;
    await network.configure(
      {
        relay: this.currentPolicy.relay,
        localPairing: this.pairingAllowed('local'),
        networkPairing: this.pairingAllowed('network'),
        maxSessions: this.maxSessions,
        maxPairingSessions: this.maxPairingSessions,
        maxHandshakesPerRemote: this.maxHandshakesPerRemote,
        replaceConfirmMs: this.replaceConfirmMs,
        graceMs: GOAWAY_GRACE_MS,
        probeIntervalMs: this.probeIntervalMs,
        probeTimeoutMs: this.probeTimeoutMs,
        probeMisses: this.probeMisses,
        hello: this.serverHello(),
        handshakeTimeoutMs: this.opts.handshakeTimeoutMs,
        maxStreamRecvBytes: this.maxStreamRecvBytes,
        maxSessionRecvBytes: this.maxSessionRecvBytes,
        maxSessionReassemblyBytes: this.maxSessionReassemblyBytes,
        maxConcurrentStreams: this.maxConcurrentRequests + this.maxConcurrentChannels + this.maxConcurrentForwards,
      },
      this.opts.identity.staticKeyPair.privateKey,
      opts.syncListeners ?? true,
    );
  }

  async acceptCore(connection: ServiceConnection, entry: Entry, remote?: string, onAdmitted?: (active: ActiveSession) => void) {
    if (this.closed) return;
    await this.completeHandshakeAdmission(null, entry, remote, async (hooks) => connection(hooks), onAdmitted);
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

    await this.acceptNoiseSession(transport, entryOf(transport, relayed), info.remote);
  }

  private makeLookupDevice(entry: Entry): (clientStaticPubKey: Uint8Array) => DeviceLookupResult {
    return (clientStaticPubKey: Uint8Array): DeviceLookupResult => {
      const pubkeyHex = normalizeX25519Pubkey(clientStaticPubKey);
      if (!pubkeyHex) return { status: 'unknown', allowPairing: false };
      const full = this.sessions.size >= this.maxSessions;
      const dev = this.opts.access.devices.findByPubkey(pubkeyHex);
      if (dev) {
        if (full && !this.replaces(dev)) return { status: 'drop', reason: HublinkCloseReason.MaxSessions };
        return { status: 'ok', deviceId: dev.id };
      }
      if (this.opts.access.devices.isRevoked(pubkeyHex)) {
        return { status: 'revoked' };
      }
      const allowPairing = this.pairingAllowed(entry);
      if (allowPairing && full) return { status: 'drop', reason: HublinkCloseReason.MaxSessions };
      return { status: 'unknown', allowPairing };
    };
  }

  private tryReserveHandshake(
    entry: Entry,
    remote?: string,
  ): { budget: HandshakeBudget; from: string } | (typeof HublinkCloseReason)[keyof typeof HublinkCloseReason] {
    const budget = budgetOf(entry);
    if (this.handshaking[budget] >= this.maxSessions) return HublinkCloseReason.MaxSessions;
    const from = budget === HandshakeBudget.Network ? remoteHost(remote) : '';
    if (from && (this.handshakingFrom.get(from) ?? 0) >= this.maxHandshakesPerRemote) return HublinkCloseReason.MaxHandshakes;
    this.handshaking[budget]++;
    if (from) this.handshakingFrom.set(from, (this.handshakingFrom.get(from) ?? 0) + 1);
    return { budget, from };
  }

  private releaseHandshake(slot: { budget: HandshakeBudget; from: string }): void {
    this.handshaking[slot.budget]--;
    if (slot.from) {
      const left = (this.handshakingFrom.get(slot.from) ?? 1) - 1;
      if (left > 0) this.handshakingFrom.set(slot.from, left);
      else this.handshakingFrom.delete(slot.from);
    }
  }

  private async completeHandshakeAdmission(
    slot: { budget: HandshakeBudget; from: string } | null,
    entry: Entry,
    remote: string | undefined,
    awaitSession: (hooks: { onStream: (s: MuxStream) => void; onClose: (reason: string) => void }) => Promise<HublinkSession>,
    onAdmitted?: (active: ActiveSession) => void,
  ): Promise<void> {
    let activeRef: ActiveSession | undefined;
    const earlyStreams: MuxStream[] = [];
    let session: HublinkSession;
    try {
      session = await awaitSession({
        onStream: (stream) => {
          if (activeRef) this.handleStream(activeRef, stream);
          else earlyStreams.push(stream);
        },
        onClose: (reason) => {
          if (activeRef) this.finishSession(activeRef, reason);
        },
      });
      // Replacing a live phone requires proof that the new peer holds the
      // session keys. A replayed handshake alone cannot answer this probe.
      const pending = session.deviceId ? this.opts.access.devices.get(session.deviceId) : undefined;
      if (slot && pending && this.replaces(pending)) {
        const confirmed = await probePeer(session.mux, this.replaceConfirmMs);
        if (!confirmed || this.closed || session.mux.closed) {
          session.close(this.closed ? HublinkCloseReason.ServerShutdown : HublinkCloseReason.PeerUnresponsive);
          return;
        }
        for (const old of this.sessionsOf(pending.id)) this.dismissSession(old, HublinkCloseReason.SessionReplaced);
      }
    } catch {
      return;
    } finally {
      if (slot) this.releaseHandshake(slot);
    }

    const active = this.admit(session, entry, remote, slot === null);
    if (!active) return;
    activeRef = active;
    this.sessions.add(active);
    if (active.device) {
      this.opts.access.devices.touchLastSeen(active.device.id);
      this.presenceChange(active.device.id);
      this.scheduleDevicesNotify();
    } else if (this.pairingIdleMs > 0) {
      closePairingAfter(active, this.pairingIdleMs);
    }

    if (slot && this.probeIntervalMs > 0) {
      active.stopProbe = keepAlive(session.mux, {
        intervalMs: this.probeIntervalMs,
        timeoutMs: this.probeTimeoutMs,
        misses: this.probeMisses,
        onDead: () => session.close(HublinkCloseReason.PeerUnresponsive),
      });
    }

    this.auditSession(active);
    onAdmitted?.(active);
    for (const stream of earlyStreams.splice(0)) this.handleStream(active, stream);
  }

  /** Opens an in-process fused Rust WebRTC + Noise IK + 3-lane L1 answerer
   * session (`str0m` directly into `net-hublink` in Rust memory) under the
   * same handshake budgets, device lookup, replacement probe, and admission
   * controls as `acceptTransport`. Returns `null` when closed or over budget. */
  async openFusedRtc(
    rtcOpts: Omit<RtcSessionOptions, 'role'>,
    info: { readonly remote?: string; readonly addonOpts?: LoadNativeAddonOptions } = {},
  ): Promise<FusedRtcServer | null> {
    if (this.closed) return null;
    const entry: Entry = 'network';
    const service = network;
    const slot = service ? null : this.tryReserveHandshake(entry, info.remote);
    if (typeof slot === 'string') return null;

    let fused: FusedRtcServer;
    try {
      await this.opts.hub.ready;
      if (this.closed) {
        if (slot) this.releaseHandshake(slot);
        return null;
      }
      fused = await startFusedRtcServer(
        rtcOpts,
        service
          ? (config) => service.rtc(config, info.remote)
          : {
              hello: this.serverHello(),
              staticKeyPair: this.opts.identity.staticKeyPair,
              lookupDevice: this.makeLookupDevice(entry),
              handshakeTimeoutMs: this.opts.handshakeTimeoutMs,
              mux: {
                maxStreamRecvBytes: this.maxStreamRecvBytes,
                maxSessionRecvBytes: this.maxSessionRecvBytes,
                maxSessionReassemblyBytes: this.maxSessionReassemblyBytes,
                maxConcurrentStreams: this.maxConcurrentRequests + this.maxConcurrentChannels + this.maxConcurrentForwards,
              },
            },
        info.addonOpts,
      );
    } catch (err) {
      if (slot) this.releaseHandshake(slot);
      throw err;
    }

    void this.completeHandshakeAdmission(slot, entry, info.remote, (hooks) => fused.waitSession(hooks));
    return fused;
  }

  private async acceptNoiseSession(transport: Transport, entry: Entry, remote?: string): Promise<void> {
    if (this.closed) {
      transport.close('server closed');
      return;
    }
    // With every session slot taken the handshake still runs (within its
    // budget): a phone's new session may take the place of its own, else
    // lookupDevice drops the connection with max_sessions.
    const slot = this.tryReserveHandshake(entry, remote);
    if (typeof slot === 'string') {
      transport.close(slot);
      return;
    }

    await this.completeHandshakeAdmission(slot, entry, remote, async (hooks) => {
      // A transport can arrive in the same turn that queued the initial
      // catalog. Negotiate from its committed reservations, never the empty
      // bootstrap view. Admission limits already cover this wait.
      try {
        await this.opts.hub.ready;
      } catch (err) {
        transport.close('hub unavailable');
        throw err;
      }
      if (this.closed) {
        transport.close('server closed');
        throw new Error('server closed');
      }
      const options = {
        hello: this.serverHello(),
        staticKeyPair: this.opts.identity.staticKeyPair,
        lookupDevice: this.makeLookupDevice(entry),
        handshakeTimeoutMs: this.opts.handshakeTimeoutMs,
        mux: {
          maxStreamRecvBytes: this.maxStreamRecvBytes,
          maxSessionRecvBytes: this.maxSessionRecvBytes,
          maxSessionReassemblyBytes: this.maxSessionReassemblyBytes,
          maxConcurrentStreams: this.maxConcurrentRequests + this.maxConcurrentChannels + this.maxConcurrentForwards,
          onStream: hooks.onStream,
          onClose: hooks.onClose,
        },
      };
      return acceptServerSession(transport, options);
    });
  }

  private admit(session: HublinkSession, entry: Entry, remote: string | undefined, native: boolean): ActiveSession | undefined {
    if (session.mux.closed) return;
    if (this.closed || (!native && this.sessions.size >= this.maxSessions)) {
      session.close(this.closed ? HublinkCloseReason.ServerShutdown : HublinkCloseReason.MaxSessions);
      return;
    }
    const base = { session, entry, remote, abort: new AbortController() };
    if (session.mode === 'pairing') {
      if (!native && this.pairingSessionCount >= this.maxPairingSessions) {
        session.close(HublinkCloseReason.MaxPairingSessions);
        return;
      }
      const peerPubkeyHex = normalizeX25519Pubkey(session.peerStaticPubKey);
      if (!peerPubkeyHex) {
        session.close('handshake_failed');
        return;
      }
      return { ...base, device: null, peerPubkeyHex, codeAttempted: false };
    }

    // Revocation can happen while the handshake or the replacement probe waits.
    // In supervised mode Rust already authenticated against SQLite; reload TS's
    // cache on miss before rejecting a Rust-admitted session as device_revoked.
    let device = session.deviceId ? this.opts.access.devices.get(session.deviceId) : undefined;
    if (!device && native && session.deviceId) {
      try {
        this.opts.access.devices.reload();
      } catch (e) {
        this.opts.logger(`hublink devices reload: ${(e as Error).message}`);
      }
      device = this.opts.access.devices.get(session.deviceId);
    }
    if (!device) {
      session.close(HublinkCloseReason.DeviceRevoked);
      return;
    }
    return { ...base, device, activeRequests: 0, activeChannels: 0, activeForwards: 0, foreground: device.deviceClass === 'mobile' };
  }

  private finishSession(active: ActiveSession, reason: string): void {
    if (!this.sessions.delete(active)) return;
    active.stopProbe?.();
    active.abort.abort();
    if (active.device) {
      this.presenceChange(active.device.id);
      this.scheduleDevicesNotify();
    } else {
      clearTimeout(active.pairingTimer);
    }
    this.auditSession(active, reason);
  }

  private auditSession({ device, session, remote }: ActiveSession, reason?: string): void {
    this.opts.audit.log(
      device ? { user: device.user, ...(remote ? { remote } : {}) } : remote ? { remote } : null,
      reason === undefined ? 'hublink.session_open' : 'hublink.session_close',
      {
        subject: device?.user ?? null,
        device: device?.id ?? null,
        device_class: device?.deviceClass ?? null,
        transport: session.transportKind,
        build: session.peerBuild,
        mode: session.mode,
        ...(reason === undefined ? {} : { reason }),
      },
    );
  }

  private handleStream(active: ActiveSession, stream: MuxStream): void {
    if (active.abort.signal.aborted) return stream.cancel(undefined, 'session closed');
    if (active.device === null) {
      return handlePairingStream({ opts: this.opts, policy: this.currentPolicy }, active, stream);
    }
    dispatchSessionStream(
      {
        opts: this.opts,
        maxConcurrentRequests: this.maxConcurrentRequests,
        maxConcurrentChannels: this.maxConcurrentChannels,
        maxConcurrentForwards: this.maxConcurrentForwards,
        setForeground: (a, foreground) => this.setForeground(a, foreground),
      },
      active,
      stream,
    );
  }

  /** Queue the authenticated reason before aborting the requests. Otherwise
   * the FIN for a self-revocation can reach the caller before its GOAWAY.
   * The grace period is for transport delivery only. Work stops immediately. */
  private dismissSession(active: ActiveSession, reason: string): void {
    try {
      active.session.mux.goaway(0, reason, GOAWAY_GRACE_MS);
    } finally {
      this.finishSession(active, reason);
    }
  }

  /** Disconnects every active hublink session belonging to deviceId immediately. */
  disconnectDevice(deviceId: string, reason: string = HublinkCloseReason.DeviceRevoked): number {
    const sessions = this.sessionsOf(deviceId);
    if (network && reason === HublinkCloseReason.DeviceRevoked) {
      // The native registry retired the transport before publishing the deletion.
      for (const active of sessions) {
        if (active.session.mux instanceof ServiceMux) active.session.mux.finish(reason);
        this.finishSession(active, reason);
      }
    } else {
      for (const active of sessions) this.dismissSession(active, reason);
    }
    return sessions.length;
  }

  /** Stops accepting connections and closes all active hublink sessions. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.devicesNotifyTimer !== undefined) {
      clearTimeout(this.devicesNotifyTimer);
      this.devicesNotifyTimer = undefined;
    }
    this.stopWatchingRevocations();
    this.closeWhere(() => true, HublinkCloseReason.ServerShutdown);
    await this.stopListening().catch((e) => this.opts.logger(String(e)));
  }
}
