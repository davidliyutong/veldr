// RemoteHubManager: Noise IK hublink session lifecycle, reconnect backoff,
// multi-hub background notifications, and partition cleanup.
import {
  HUBLINK_PROTO_VERSION,
  HublinkHandshakeError,
  keepAlive,
  openClientSession,
  probePeer,
  sshTransport,
  type Hello,
  type Transport,
} from '../../../backend/shared/proto/hublink/index';
import {
  CONTRACT_LIMITS,
  type HubListSnapshot,
  type DesktopCloudCommand,
  type DesktopCloudResult,
  type KnownHubAddress,
  type PairedHubSummary,
  type PairOfferArgs,
  type PairOfferResult,
  type PairSshArgs,
  type PairSshResult,
} from '@workspace/desktop-contract';
import { remoteHubPartition } from '../origin';
import type { DesktopPresencePayload } from '../presence';
import {
  openHublinkChannel,
  SUPPORTED_API_MAX,
  SUPPORTED_API_MIN,
  type RemoteSessionProvider,
  type RemoteSessionSnapshot,
} from '../remoteRouter';
import { DesktopCloud, cloudError } from './cloud';
import { CloudApiError } from '../../../backend/shared/cloud/lease';
import { authenticatedDevice, connectByPriority } from '../../../backend/shared/cloud/routes';
import { sendHublinkRequest } from '../remoteRouter';
import { DeviceKeyStore } from './deviceKey';
import { dialWss, HubDialError, HubDialErrorCode, hubDialErrorCode, parseRevokedCloseReason, TLS_DIAL_FAILURES } from './dial';
import { bestEffortSelfRevoke, runCodeOfferPairing, runSshPairing, type HubPairingContext } from './pairing';
import { HubsStore } from './persistence';
import {
  CLIENT_HUBLINK_CAPS,
  isKnownAddressKind,
  isPlainObject,
  pubkeyHexToBytes,
  type HubAttempt,
  type HubConnection,
  type HubLink,
  type HubOffline,
  type HubRuntime,
  type RemoteHubActivityKind,
  type RemoteHubManagerOptions,
  type StoredHubRecord,
} from './types';

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const KEEP_ALIVE_INTERVAL_MS = 30_000;
const KEEP_ALIVE_TIMEOUT_MS = 15_000;
const KEEP_ALIVE_MISSES = 2;
const RESUME_PROBE_TIMEOUT_MS = 5_000;

const pendingApproval = {
  state: 'pairing',
  errorCode: 'pending_approval',
  error: 'Device pairing request is awaiting approval on the remote Hub.',
} as const;

function viewOf(connection: HubConnection): RemoteSessionSnapshot {
  switch (connection.state) {
    case 'removing':
      return { state: 'disconnected' };
    case 'connecting':
      return { state: 'connecting', stderr: connection.stderr };
    case 'connected':
      return { state: 'connected', session: connection.session, stderr: connection.stderr };
    default: {
      const { state, error, errorCode, stderr } = connection;
      return { state, error, errorCode, stderr };
    }
  }
}

function handshakeFailure(err: unknown, stderr?: string): HubOffline {
  const error = err instanceof Error ? err.message : String(err);
  if (!(err instanceof HublinkHandshakeError)) return { state: 'disconnected', errorCode: 'connect_failed', error };
  const errorCode = err.code;
  switch (errorCode) {
    case 'device_revoked':
      return { state: 'revoked', errorCode, error };
    case 'proto_mismatch':
    case 'api_mismatch':
      return { state: 'upgrade_required', errorCode, error };
    case 'handshake_failed':
      // SSH's own failure can also break Noise before the peer responds.
      return !stderr && /noise handshake failed|AEAD|decrypt|static|ChaCha20-Poly1305|authentication failed/i.test(error)
        ? { state: 'key_mismatch', errorCode: 'key_mismatch', error }
        : { state: 'disconnected', errorCode, error };
    default:
      return { state: 'error', errorCode, error };
  }
}

function closeChannel(link: HubLink): void {
  const channel = link.channel;
  link.channel = undefined;
  channel?.close();
}

/** Manages device identity, `hubs.json`, SSH pairing, Noise IK hublink sessions,
 * explicit `hub-*` partition cleanup, and multi-hub background notifications. */
export class RemoteHubManager implements RemoteSessionProvider {
  readonly deviceKeys: DeviceKeyStore;
  readonly store: HubsStore;
  private readonly cloud: DesktopCloud;
  private readonly runtimes = new Map<string, HubRuntime>();
  private readonly apiRange: { min: number; max: number };
  private readonly reconnectMinMs: number;
  private readonly reconnectMaxMs: number;
  private disposed = false;
  private loadPromise?: Promise<readonly StoredHubRecord[]>;
  /** The pairing by code under way (one at a time). */
  private pairing?: AbortController;
  // SSH can reveal the hub id only in its reply. Keep exclusions in request
  // order until each attempt ends, without keeping tombstones for past hubs.
  private readonly pairingAttempts = new Set<Set<string>>();
  /** Latest desktop presence snapshot forwarded to background `/ws` channels. */
  private lastPresence?: DesktopPresencePayload;

  constructor(private readonly opts: RemoteHubManagerOptions) {
    this.deviceKeys = new DeviceKeyStore(opts.userDataDir, opts.safeStorage, { prepare: opts.prepareKeychain });
    this.store = new HubsStore(opts.userDataDir, opts.onPartitionDecision);
    this.cloud = new DesktopCloud(opts, {
      existing: (id) => this.store.get(id),
      change: (active) => {
        for (const rec of this.store.list()) {
          if (rec.address.kind !== 'rtc') continue;
          const rt = this.ensureRuntime(rec.id);
          if (rt.connection.state === 'removing') continue;
          if (active) {
            if (this.shouldMaintainSession(rt)) void this.connect(rec.id);
          } else {
            this.transition(rt, { state: 'error', errorCode: 'cloud_auth_expired' }, 'signed_out');
            this.opts.onRevoked?.(rt.id, 'signed_out');
            this.emitStatus(rt.id);
          }
        }
      },
      save: async (record, key, signal) => {
        if (this.store.get(record.id) || !this.store.writable || this.disposed) throw new CloudApiError(409, 'pairing_changed');
        this.cloud.store.save(record.id, key);
        try {
          await this.runPairing((ctx) => ctx.save(record), signal);
        } catch (error) {
          if (!this.store.get(record.id)) this.cloud.store.remove(record.id);
          throw error;
        }
        if (!this.disposed && !signal.aborted) void this.connect(record.id);
      },
    });
    this.apiRange = opts.apiRange ?? { min: SUPPORTED_API_MIN, max: SUPPORTED_API_MAX };
    this.reconnectMinMs = opts.reconnectMinMs ?? RECONNECT_MIN_MS;
    this.reconnectMaxMs = opts.reconnectMaxMs ?? RECONNECT_MAX_MS;
  }

  /** Ensures `hubs.json` has been loaded at least once (single-flight) before
   * store-dependent IPC handlers read or mutate paired hubs. */
  async ensureLoaded(): Promise<readonly StoredHubRecord[]> {
    if (this.store.status !== 'initial') return this.store.list();
    if (!this.loadPromise) {
      this.loadPromise = this.store.load().finally(() => {
        this.loadPromise = undefined;
      });
    }
    return this.loadPromise;
  }

  /** Loads `hubs.json`, reads the
   * plaintext device pubkey when remote hubs are configured, and starts
   * background sessions for hubs with notifications enabled. Never touches
   * the system keychain or `safeStorage` when no remote hub connects. */
  async start(): Promise<{ removedPartitions: string[] }> {
    const records = await this.ensureLoaded();
    if (!this.store.writable) return { removedPartitions: [] };
    if (records.length > 0) {
      await this.deviceKeys.readPublicKeyHex().catch(() => '');
    }
    for (const rec of this.store.list()) {
      if (rec.notifications) void this.connect(rec.id);
    }
    return { removedPartitions: [] };
  }

  private register(id: string, connection: HubOffline = { state: 'disconnected' }): HubRuntime {
    const prior = this.runtimes.get(id);
    const rt: HubRuntime = {
      id,
      connection,
      backoffMs: this.reconnectMinMs,
      attachedWindows: prior?.attachedWindows ?? new Set<string>(),
      activities: prior?.activities ?? new Set<symbol>(),
    };
    this.runtimes.set(id, rt);
    if (prior) this.transition(prior, { state: 'disconnected' }, 'replaced');
    return rt;
  }

  private ensureRuntime(id: string): HubRuntime {
    return this.runtimes.get(id) ?? this.register(id);
  }

  /** Publish the next owner first. Closing a transport can synchronously call back into the manager. */
  private transition(rt: HubRuntime, next: HubConnection, reason: string): void {
    const prior = rt.connection;
    rt.connection = next;
    switch (prior.state) {
      case 'connecting':
        prior.finish(next.state === 'connecting' ? { state: 'disconnected' } : viewOf(next));
        if (next.state !== 'connected') {
          prior.controller.abort(reason);
          prior.transport?.close(reason);
        }
        break;
      case 'connected':
        prior.stopKeepAlive?.();
        closeChannel(prior);
        // A removal keeps only the original session for its best-effort self-revoke.
        if (next.state !== 'removing') prior.session.close(reason);
        break;
      case 'removing':
        prior.session?.close(reason);
        break;
      case 'disconnected':
      case 'error':
        clearTimeout(prior.retry);
        break;
    }
  }

  private clientHello(): Hello {
    return {
      proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
      api: { min: this.apiRange.min, max: this.apiRange.max },
      caps: [...CLIENT_HUBLINK_CAPS],
      build: this.opts.appVersion,
    };
  }

  private statusOf(rec: StoredHubRecord) {
    const { session, ...status } = this.snapshot(rec.id);
    return {
      ...status,
      ...(rec.build ? { build: rec.build } : {}),
      ...(rec.apiVersion ? { apiVersion: rec.apiVersion } : {}),
      ...(session
        ? {
            caps: [...session.caps],
            ...(session.transportKind === 'rtc' || session.transportKind === 'ssh' || session.transportKind === 'wss'
              ? { transport: session.transportKind as 'rtc' | 'ssh' | 'wss' }
              : {}),
          }
        : {}),
    };
  }

  private emitStatus(hubId: string): void {
    const rec = this.store.get(hubId);
    if (rec && !this.disposed) this.opts.onStatus?.({ hubId, ...this.statusOf(rec) });
  }

  private summaryOf(rec: StoredHubRecord): PairedHubSummary {
    return {
      id: rec.id,
      name: rec.name,
      address: rec.address,
      pubkey: rec.pubkey,
      notifications: Boolean(rec.notifications),
      supportedAddress: isKnownAddressKind(rec.address),
      ...this.statusOf(rec),
    };
  }

  /** Returns the current paired hubs snapshot for the UI without touching the
   * system keychain or `safeStorage`. */
  async listSnapshot(activeHubId: string): Promise<HubListSnapshot> {
    await this.ensureLoaded();
    const devicePubkey = await this.deviceKeys.readPublicKeyHex().catch(() => '');
    return {
      activeHubId,
      devicePubkey,
      ...(!this.store.writable && { catalogError: true as const }),
      hubs: this.store.list().map((r) => this.summaryOf(r)),
    };
  }

  /** RemoteSessionProvider implementation for `RemoteWindowRouter`, `RemoteForwards`, `RemoteVault`. */
  snapshot(hubId: string): RemoteSessionSnapshot {
    const rec = this.store.get(hubId);
    if (!rec) return { state: 'disconnected', error: 'unknown hub', errorCode: 'not_found' };
    if (!isKnownAddressKind(rec.address)) {
      return {
        state: 'unsupported_address',
        error: 'Update desktop app to connect to this Hub.',
        errorCode: 'unsupported_address',
      };
    }
    const rt = this.runtimes.get(hubId);
    return rt ? viewOf(rt.connection) : { state: 'disconnected' };
  }

  ensureConnected(hubId: string): Promise<RemoteSessionSnapshot> {
    return this.connect(hubId);
  }

  attachWindow(windowId: string, hubId: string): void {
    if (this.disposed || this.runtimes.get(hubId)?.attachedWindows.has(windowId)) return;
    if (this.store.status === 'initial') {
      void this.ensureLoaded().then(() => {
        if (!this.disposed) this.attachWindow(windowId, hubId);
      });
      return;
    }
    this.detachWindow(windowId);
    if (!this.store.connectionRecord(hubId)) return;
    this.ensureRuntime(hubId).attachedWindows.add(windowId);
    void this.connect(hubId);
  }

  detachWindow(windowId: string): void {
    for (const rt of this.runtimes.values()) {
      if (!rt.attachedWindows.delete(windowId) || rt.attachedWindows.size) continue;
      if (!this.shouldMaintainSession(rt)) {
        if (this.disconnectIdle(rt)) this.emitStatus(rt.id);
      } else if (rt.connection.state === 'connected' && this.lastPresence) {
        rt.connection.channel?.send(this.presenceMessage(this.lastPresence));
      }
    }
  }

  /** Acquires a background activity lease keeping `hubId`'s session maintained
   * across window detach and notification toggles until the returned releaser runs. */
  acquireActivity(hubId: string, kind: RemoteHubActivityKind): () => void {
    if (this.disposed) return () => {};
    if (this.store.status !== 'initial' && !this.store.connectionRecord(hubId)) return () => {};
    const token = Symbol(kind);
    let released = false;
    const attach = () => {
      if (released || this.disposed || !this.store.connectionRecord(hubId)) return;
      this.ensureRuntime(hubId).activities.add(token);
    };
    if (this.store.status === 'initial') {
      void this.ensureLoaded().then(attach);
    } else {
      attach();
    }
    return () => {
      if (released) return;
      released = true;
      const rt = this.runtimes.get(hubId);
      if (!rt || !rt.activities.delete(token)) return;
      if (!this.shouldMaintainSession(rt) && this.disconnectIdle(rt)) {
        this.emitStatus(rt.id);
      }
    };
  }

  private shouldMaintainSession(rt: HubRuntime): boolean {
    const rec = this.store.connectionRecord(rt.id);
    return (
      !this.disposed &&
      this.runtimes.get(rt.id) === rt &&
      !!rec &&
      !!(rec.notifications || rt.attachedWindows.size > 0 || rt.activities.size > 0)
    );
  }

  private disconnectIdle(rt: HubRuntime): boolean {
    if (this.shouldMaintainSession(rt)) return false;
    const connection = rt.connection;
    if (connection.state === 'connected' || connection.state === 'connecting') {
      const wasConnected = connection.state === 'connected';
      const next: HubOffline = { state: 'disconnected' };
      this.transition(rt, next, 'idle');
      if (wasConnected && rt.connection === next) {
        this.opts.onDisconnected?.(rt.id, 'idle');
      }
      return rt.connection === next;
    }
    if ('retry' in connection) {
      const { retry, ...stopped } = connection;
      this.transition(rt, stopped, 'idle');
    }
    return false;
  }

  private async dialAddress(
    address: KnownHubAddress,
    hubId: string,
    onStderr: (line: string) => void,
    opts: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {},
  ): Promise<Transport> {
    if (this.opts.dialTransport) {
      return await this.opts.dialTransport(address, { hubId, controlDir: this.opts.controlDir, onStderr, ...opts });
    }
    if (address.kind === 'ssh') {
      return sshTransport({
        target: address.target,
        instance: address.instance,
        ...(address.binary ? { bin: address.binary } : {}),
        controlDir: this.opts.controlDir,
        onStderr,
      });
    }
    if (address.kind === 'wss') return await dialWss(address, opts);
    throw new HubDialError(HubDialErrorCode.InvalidAddress, 'Cloud dials require the paired device');
  }

  /** Explicit calls may connect even without a window or a background subscription. */
  connect(hubId: string): Promise<RemoteSessionSnapshot> {
    if (this.disposed) return Promise.resolve({ state: 'disconnected', error: 'disposed' });
    if (this.store.status === 'initial') return this.ensureLoaded().then(() => this.connect(hubId));
    const rec = this.store.connectionRecord(hubId);
    if (!rec) return Promise.resolve(this.snapshot(hubId));
    const rt = this.ensureRuntime(hubId);
    const connection = rt.connection;
    if (connection.state === 'connecting') return connection.task;
    if (connection.state === 'connected' || connection.state === 'removing') return Promise.resolve(viewOf(connection));

    let finish!: HubAttempt['finish'];
    const task = new Promise<RemoteSessionSnapshot>((resolve) => {
      finish = resolve;
    });
    const attempt: HubAttempt = { state: 'connecting', controller: new AbortController(), task, finish };
    this.transition(rt, attempt, 'connect');
    this.emitStatus(hubId);
    if (rt.connection === attempt) {
      void this.performConnect(rt, rec, rec.address, attempt).catch((err) => {
        if (rt.connection !== attempt) return;
        if (rec.address.kind === 'rtc' && !(err instanceof HublinkHandshakeError)) {
          const code = cloudError(err);
          if (['cloud_auth_expired', 'cloud_rtc_unavailable', 'keychain_unavailable', 'pairing_changed'].includes(code)) {
            this.transition(rt, { state: 'error', errorCode: code }, code);
            this.emitStatus(rt.id);
          } else this.failed(rt, { state: code === 'device_revoked' ? 'revoked' : 'disconnected', errorCode: code });
          return;
        }
        this.failed(rt, handshakeFailure(err, attempt.stderr));
      });
    }
    return task;
  }

  async reconnect(hubId: string): Promise<boolean> {
    await this.ensureLoaded();
    if (this.disposed || !this.store.connectionRecord(hubId)) return false;
    const rt = this.ensureRuntime(hubId);
    if (rt.connection.state === 'removing') return false;
    rt.backoffMs = this.reconnectMinMs;
    this.transition(rt, { state: 'disconnected' }, 'reconnect');
    return (await this.connect(hubId)).state === 'connected';
  }

  /** Probe live sessions and reset backoff, including a dial still pending at wake. */
  onSystemResume(): void {
    const probeMs = this.opts.resumeProbeTimeoutMs ?? RESUME_PROBE_TIMEOUT_MS;
    for (const rt of this.runtimes.values()) {
      if (!this.shouldMaintainSession(rt)) continue;
      const connection = rt.connection;
      rt.backoffMs = this.reconnectMinMs;
      if (connection.state === 'connected') {
        void probePeer(connection.session.mux, probeMs).then((alive) => {
          if (!alive && rt.connection === connection) connection.session.close('resume_probe_timeout');
        });
      } else if ('retry' in connection) {
        void this.connect(rt.id);
      }
    }
  }

  private async performConnect(rt: HubRuntime, rec: StoredHubRecord, address: KnownHubAddress, attempt: HubAttempt): Promise<void> {
    const { signal } = attempt.controller;
    const route =
      address.kind === 'rtc' ? await this.cloud.connection(rt.id, address.hubId, address.cloudUrl, rec.pubkey, signal) : undefined;
    const device = route ?? (await this.deviceKeys.loadOrCreate());
    if (rt.connection !== attempt) return;
    if (!device) {
      this.transition(
        rt,
        {
          state: 'error',
          errorCode: 'keychain_unavailable',
          error: 'System keychain (safeStorage) is unavailable; cannot load device key.',
        },
        'keychain_unavailable',
      );
      this.emitStatus(rt.id);
      return;
    }

    // This closure follows the one transport from handshake to live session.
    // A replacement, even for the same hub id and key, has a different owner.
    let owner: HubAttempt | HubLink = attempt;
    const current = () => rt.connection === owner;
    const pinned = pubkeyHexToBytes(rec.pubkey);
    const dial = (target: KnownHubAddress) =>
      this.dialAddress(
        target,
        rt.id,
        (line) => {
          if (current()) owner.stderr = (owner.stderr ? owner.stderr + '\n' + line : line).slice(-CONTRACT_LIMITS.maxHubStderrLen);
        },
        { signal },
      );
    const handshake = async (transport: Transport) => {
      if (!current()) {
        transport.close('cancelled');
        throw new Error('cancelled');
      }
      attempt.transport = transport;
      return openClientSession(transport, {
        hello: this.clientHello(),
        staticKeyPair: device.keyPair,
        serverStaticPubKey: pinned,
        handshakeTimeoutMs: this.opts.handshakeTimeoutMs,
        mux: {
          onClose: (reason) => {
            if (current() && attempt.transport === transport) this.sessionClosed(rt, reason);
          },
        },
      });
    };
    let session;
    if (route) {
      session = await connectByPriority({
        endpoints: route.endpoints,
        signal,
        wss: (url) => dial({ kind: 'wss', url }),
        rtcSession: () => {
          let activeHandle: { close(reason?: string): void } | undefined;
          return route.rtcSession(
            {
              hello: this.clientHello(),
              staticKeyPair: device.keyPair,
              serverStaticPubKey: pinned,
              handshakeTimeoutMs: this.opts.handshakeTimeoutMs,
              mux: {
                onClose: (reason) => {
                  if (current() && attempt.transport === activeHandle) this.sessionClosed(rt, reason);
                },
              },
            },
            (handle) => {
              activeHandle = handle;
              attempt.transport = handle;
            },
          );
        },
        handshake,
        transportLost: (err) => err instanceof HublinkHandshakeError && err.transportLost,
        unreachable: () => new CloudApiError(503, 'hub_offline'),
      });
    } else {
      let transport: Transport;
      try {
        transport = await dial(address);
      } catch (err) {
        if (!current()) return;
        const errorCode = hubDialErrorCode(err);
        this.failed(rt, {
          state: TLS_DIAL_FAILURES.has(errorCode) ? 'error' : 'disconnected',
          errorCode,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      session = await handshake(transport);
    }
    if (!current()) return session.close('cancelled');
    if (session.mux.closed) return this.sessionClosed(rt, 'connection closed');
    if (!session.peerStaticPubKey || !Buffer.from(session.peerStaticPubKey).equals(pinned)) {
      return this.failed(rt, {
        state: 'key_mismatch',
        errorCode: 'key_mismatch',
        error: 'Remote Hub static public key does not match the pinned key.',
      });
    }
    if (session.mode === 'pairing') return this.failed(rt, pendingApproval);

    let deviceId = rec.deviceId;
    if (address.kind === 'rtc') {
      const response = await sendHublinkRequest(
        session,
        new Request('https://localhost/api/devices', { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) }),
      );
      if (!response.ok) throw new CloudApiError(503, 'hub_offline');
      deviceId = authenticatedDevice(await response.json(), address.hubId, device.keyPair.publicKey);
      if (!current()) return;
      if (!deviceId) return this.failed(rt, { state: 'key_mismatch', errorCode: 'key_mismatch' });
    }
    if (rec.build !== session.peerBuild || rec.apiVersion !== session.api || rec.deviceId !== deviceId) {
      await this.store.whenIdle();
      if (!current()) return;
      await this.store.patchMetadata(rt.id, { build: session.peerBuild, apiVersion: session.api, deviceId }).catch(() => undefined);
      if (!current()) return;
    }
    const saved = this.store.connectionRecord(rt.id);
    if (!saved || saved.pubkey !== rec.pubkey) return this.transition(rt, { state: 'disconnected' }, 'removed');

    const link: HubLink = { state: 'connected', session, stderr: attempt.stderr };
    owner = link;
    rt.backoffMs = this.reconnectMinMs;
    this.transition(rt, link, 'connected');
    const intervalMs = this.opts.keepAliveIntervalMs ?? KEEP_ALIVE_INTERVAL_MS;
    if (intervalMs > 0) {
      link.stopKeepAlive = keepAlive(session.mux, {
        intervalMs,
        timeoutMs: this.opts.keepAliveTimeoutMs ?? KEEP_ALIVE_TIMEOUT_MS,
        misses: this.opts.keepAliveMisses ?? KEEP_ALIVE_MISSES,
        onDead: () => {
          if (current()) session.close('keepalive_timeout');
        },
      });
    }
    this.opts.onConnected?.(rt.id, session, saved.deviceId);
    if (!current()) return;
    this.updateNotifications(rt, link);
    if (current()) this.emitStatus(rt.id);
  }

  private sessionClosed(rt: HubRuntime, reason: string): void {
    const revoked = parseRevokedCloseReason(reason);
    if (revoked) return this.failed(rt, { state: 'revoked', errorCode: revoked, error: 'Device has been revoked by remote Hub.' });
    if (reason === 'idle' || reason === 'removed' || reason === 'reconnect') {
      this.transition(rt, { state: 'disconnected' }, reason);
      this.emitStatus(rt.id);
      return;
    }
    this.failed(rt, { state: 'disconnected', errorCode: 'disconnected', error: reason || 'Connection closed' }, reason);
  }

  private failed(rt: HubRuntime, failure: HubOffline, disconnected?: string): void {
    const previous = rt.connection;
    if (previous.state !== 'connecting' && previous.state !== 'connected') return;
    const next = { ...failure, stderr: previous.stderr };
    if ((next.state === 'disconnected' || next.state === 'error') && this.shouldMaintainSession(rt)) {
      next.retry = setTimeout(() => {
        if (rt.connection === next && this.shouldMaintainSession(rt)) void this.connect(rt.id);
      }, rt.backoffMs);
      next.retry.unref?.();
      rt.backoffMs = Math.min(rt.backoffMs * 2, this.reconnectMaxMs);
    }
    this.transition(rt, next, failure.errorCode ?? 'failed');
    if (rt.connection !== next) return;
    if (next.state === 'revoked') this.opts.onRevoked?.(rt.id, 'device_revoked');
    else if (disconnected !== undefined) this.opts.onDisconnected?.(rt.id, disconnected);
    if (rt.connection === next) this.emitStatus(rt.id);
  }

  private presenceMessage(payload: DesktopPresencePayload): string {
    return JSON.stringify({
      t: 'active',
      idle: payload.idleMs,
      focused: payload.screenLocked ? false : payload.focused,
      screenLocked: payload.screenLocked,
      mobilePolicy: payload.mobilePolicy,
    });
  }

  /** Pushes desktop presence heartbeats or urgent lock-screen/policy updates to
   * connected background remote Hub `/ws` notification channels. */
  sendPresence(payload: DesktopPresencePayload, urgent = false): void {
    this.lastPresence = payload;
    if (this.disposed) return;
    const msg = this.presenceMessage(payload);
    for (const rt of this.runtimes.values()) {
      if (rt.connection.state !== 'connected' || !rt.connection.channel) continue;
      // When a window is attached to this hub, that window's renderer /ws owns
      // normal active heartbeats (avoiding stealing soundPage), while urgent
      // updates (OS lock-screen/suspend or policy changes) always push from main.
      if (rt.attachedWindows.size > 0 && !urgent && !payload.screenLocked) continue;
      rt.connection.channel.send(msg);
    }
  }

  /** Only a live subscription for the current registration may deliver events. */
  private updateNotifications(rt: HubRuntime, link: HubLink): void {
    const rec = this.store.connectionRecord(rt.id);
    if (!rec?.notifications || !this.opts.onAgentEvent) return closeChannel(link);
    if (link.channel) return;
    const current = () => rt.connection === link && link.channel === channel;
    const channel = openHublinkChannel(link.session, '/ws', {
      open: () => {
        if (!current() || !this.lastPresence) return;
        if (rt.attachedWindows.size === 0 || this.lastPresence.screenLocked) {
          channel.send(this.presenceMessage(this.lastPresence));
        }
      },
      message: (data) => {
        if (!current() || typeof data !== 'string') return;
        let msg: { t?: unknown; m?: unknown; data?: unknown; sound?: unknown };
        try {
          msg = JSON.parse(data) as typeof msg;
        } catch {
          return;
        }
        if (msg.t === 'agent' && typeof msg.m === 'string' && isPlainObject(msg.data)) {
          this.opts.onAgentEvent?.({
            hubId: rt.id,
            hubName: rec.name,
            machine: msg.m,
            data: msg.data,
            sound: msg.sound === true,
          });
        }
      },
      close: () => {
        if (current()) link.channel = undefined;
      },
    });
    if (rt.connection === link) link.channel = channel;
    else channel.close();
  }

  async setNotifications(hubId: string, enabled: boolean): Promise<boolean> {
    await this.ensureLoaded();
    if (this.disposed || !this.store.connectionRecord(hubId)) return false;
    const rt = this.ensureRuntime(hubId);
    const prior = rt.connection;
    if (prior.state === 'removing') return false;
    const rec = await this.store.patchMetadata(hubId, { notifications: enabled });
    if (!rec || this.runtimes.get(hubId) !== rt || rt.connection.state === 'removing') return false;
    if (!this.shouldMaintainSession(rt)) this.disconnectIdle(rt);
    else if (rt.connection.state === 'connected') this.updateNotifications(rt, rt.connection);
    else if (rec.notifications) {
      void this.connect(hubId);
      return true;
    }
    this.emitStatus(hubId);
    return true;
  }

  private supersedePairings(id: string, until?: Set<string>): void {
    for (const earlier of this.pairingAttempts) {
      if (earlier === until) break;
      earlier.add(id);
    }
  }

  private async runPairing<T>(run: (ctx: HubPairingContext) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const superseded = new Set<string>();
    this.pairingAttempts.add(superseded);
    let registration: HubRuntime | undefined;
    const ctx: HubPairingContext = {
      opts: this.opts,
      deviceKeys: this.deviceKeys,
      clientHello: () => this.clientHello(),
      dialAddress: (address, hubId, onStderr, opts) => this.dialAddress(address, hubId, onStderr, opts),
      save: async (record, status) => {
        const current = () =>
          !this.disposed && !signal?.aborted && !superseded.has(record.id) && this.runtimes.get(record.id)?.connection.state !== 'removing';
        if (!current()) throw new Error('Pairing superseded');
        this.supersedePairings(record.id, superseded);
        const saved = await this.store.upsert(record, current);
        if (!this.disposed) {
          registration = this.register(saved.id, status === 'pending_approval' ? pendingApproval : undefined);
          if (status === 'pending_approval') this.emitStatus(saved.id);
        }
        return saved;
      },
      connect: async (hubId) => {
        const current = () => registration && this.runtimes.get(hubId) === registration && !superseded.has(hubId);
        if (!current()) return;
        await this.connect(hubId);
        const rec = this.store.get(hubId);
        return rec && current() ? this.summaryOf(rec) : undefined;
      },
    };
    try {
      return await run(ctx);
    } finally {
      this.pairingAttempts.delete(superseded);
    }
  }

  /** Pairs with a remote Hub over SSH (`<slug> pair --instance X`), or submits a
   * P6 non-owner pairing request over restricted dial-only SSH when `serverPubkey`
   * is supplied. Locks the returned `{hubId, pubkey}` permanently in `hubs.json`. */
  async pairSsh(args: PairSshArgs): Promise<PairSshResult> {
    await this.ensureLoaded();
    if (this.disposed || !this.store.writable) return { ok: false, error: 'unavailable' };
    return this.runPairing((ctx) => runSshPairing(ctx, args));
  }

  /** Pairs with a hub by a one-time code (hubPairing.ts runOfferPairing):
   * one pairing at a time (`busy` while one runs), its progress through
   * `onPairProgress`, cancelled by cancelPair. */
  async pairOffer(args: PairOfferArgs): Promise<PairOfferResult> {
    await this.ensureLoaded();
    if (this.disposed || !this.store.writable) return { ok: false, error: 'unavailable' };
    if (this.pairing) return { ok: false, error: 'busy' };
    const ctrl = new AbortController();
    this.pairing = ctrl;
    try {
      return await this.runPairing((ctx) => runCodeOfferPairing(ctx, args, ctrl.signal), ctrl.signal);
    } finally {
      if (this.pairing === ctrl) this.pairing = undefined;
    }
  }

  /** Cancels the pairing by code under way; false when none is. */
  cancelPair(): boolean {
    const ctrl = this.pairing;
    if (!ctrl) return false;
    ctrl.abort();
    return true;
  }

  async cloudCommand(cmd: DesktopCloudCommand): Promise<DesktopCloudResult> {
    try {
      await this.ensureLoaded();
      if (this.disposed) return { phase: 'error', error: 'unavailable' };
      if (cmd.action === 'remove' || cmd.action === 'forget') {
        if (this.store.get(cmd.id)?.address.kind !== 'rtc') return { phase: 'error', error: 'not_found' };
        return (await this.removeHub(cmd.id, cmd.action === 'forget'))
          ? { phase: 'removed' }
          : { phase: 'error', error: 'cloud_revoke_failed' };
      }
      if (cmd.action === 'pair' && !this.store.writable) return { phase: 'error', error: 'unavailable' };
      return await this.cloud.command(cmd);
    } catch (error) {
      return { phase: 'error', error: cloudError(error) };
    }
  }

  private async revokeCloud(id: string, key: string) {
    const { session } = await this.connect(id);
    if (!session) return false;
    const { deviceId, pairingId } = await this.cloud.store.device(id, key);
    if (this.snapshot(id).session !== session) return false;
    try {
      const response = await sendHublinkRequest(
        session,
        new Request('https://localhost/api/remote/cloud/pairing', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId, pairingId }),
          signal: AbortSignal.timeout(20000),
        }),
      );
      if (response.ok) return true;
    } catch {
      /* An authenticated GOAWAY can overtake the HTTP reply. */
    }
    return session.mux.peerGoaway === 'device_revoked';
  }

  /** The partition can be cleared only after the original registration is gone
   * from the catalog and its windows have closed. */
  async removeHub(hubId: string, forget = false): Promise<boolean> {
    if (this.disposed) return false;
    await this.ensureLoaded();
    if (this.disposed) return false;
    const rec = this.store.get(hubId);
    if (!rec || !this.store.writable) return false;
    const rt = this.ensureRuntime(hubId);
    if (rec.address.kind === 'rtc' && !forget && (!(await this.revokeCloud(hubId, rec.pubkey)) || this.runtimes.get(hubId) !== rt))
      return false;
    const removal = this.store.prepareRemoval(hubId);
    if (!removal) return false;
    const prior = rt.connection;
    if (prior.state === 'removing') return false;
    this.supersedePairings(hubId);
    const session = prior.state === 'connected' ? prior.session : undefined;
    const removing = { state: 'removing', session } as const;
    this.transition(rt, removing, 'removed');
    try {
      if (session && rec.address.kind !== 'rtc') await bestEffortSelfRevoke(this.deviceKeys, session, rec.deviceId).catch(() => {});
      if (!removal.current() || rt.connection !== removing) return false;
      return await removal.commit(
        {
          detach: async () => {
            if (this.disposed || rt.connection !== removing) return false;
            this.runtimes.delete(hubId);
            if (rec.address.kind === 'rtc' && /^rtc-[0-9a-f]{40}$/.test(hubId)) this.cloud.store.remove(hubId);
            this.transition(rt, { state: 'disconnected' }, 'removed');
            await this.opts.onRemoved?.(hubId);
            return !this.disposed;
          },
          clear: async () => {
            if (this.disposed) return false;
            await this.opts.clearHubSession?.(remoteHubPartition(hubId));
            return !this.disposed;
          },
        },
        () => !this.disposed && rt.connection === removing,
      );
    } finally {
      if (rt.connection === removing) this.transition(rt, { state: 'disconnected' }, 'removed');
    }
  }

  dispose(): void {
    this.disposed = true;
    void this.cloud.close();
    this.pairing?.abort();
    for (const rt of this.runtimes.values()) this.transition(rt, { state: 'disconnected' }, 'app_quit');
    this.runtimes.clear();
  }
}
