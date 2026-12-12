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
  type HublinkSession,
  type Transport,
} from '../../../backend/shared/proto/hublink/index';
import {
  CONTRACT_LIMITS,
  type HubConnectionState,
  type HubListSnapshot,
  type KnownHubAddress,
  type PairedHubSummary,
  type PairOfferArgs,
  type PairOfferResult,
  type PairSshArgs,
  type PairSshResult,
} from '../../../web/src/host/contract';
import { remoteHubPartition } from '../origin';
import type { DesktopPresencePayload } from '../presence';
import {
  openHublinkChannel,
  SUPPORTED_API_MAX,
  SUPPORTED_API_MIN,
  type RemoteSessionProvider,
  type RemoteSessionSnapshot,
} from '../remoteRouter';
import { DeviceKeyStore } from './deviceKey';
import { dialWss, HubDialError, HubDialErrorCode, hubDialErrorCode, parseRevokedCloseReason, TLS_DIAL_FAILURES } from './dial';
import { bestEffortSelfRevoke, runCodeOfferPairing, runSshPairing, type HubPairingContext } from './pairing';
import { cleanupOrphanedHubDirs, HubsStore, removeHubPartitionDir } from './persistence';
import {
  CLIENT_HUBLINK_CAPS,
  isKnownAddressKind,
  isPlainObject,
  pubkeyHexToBytes,
  type HubRuntime,
  type RemoteHubManagerOptions,
  type StoredHubRecord,
} from './types';

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const KEEP_ALIVE_INTERVAL_MS = 30_000;
const KEEP_ALIVE_TIMEOUT_MS = 15_000;
const KEEP_ALIVE_MISSES = 2;
const RESUME_PROBE_TIMEOUT_MS = 5_000;

/** Manages device identity, `hubs.json`, SSH pairing, Noise IK hublink sessions,
 * orphan `hub-*` partition cleanup, and multi-hub background notifications. */
export class RemoteHubManager implements RemoteSessionProvider {
  readonly deviceKeys: DeviceKeyStore;
  readonly store: HubsStore;
  private readonly runtimes = new Map<string, HubRuntime>();
  private readonly apiRange: { min: number; max: number };
  private readonly reconnectMinMs: number;
  private readonly reconnectMaxMs: number;
  private disposed = false;
  /** The pairing by code under way (one at a time). */
  private pairing?: AbortController;
  /** Latest desktop presence snapshot forwarded to background `/ws` channels. */
  private lastPresence?: DesktopPresencePayload;

  constructor(private readonly opts: RemoteHubManagerOptions) {
    this.deviceKeys = new DeviceKeyStore(opts.userDataDir, opts.safeStorage, { prepare: opts.prepareKeychain });
    this.store = new HubsStore(opts.userDataDir);
    this.apiRange = opts.apiRange ?? { min: SUPPORTED_API_MIN, max: SUPPORTED_API_MAX };
    this.reconnectMinMs = opts.reconnectMinMs ?? RECONNECT_MIN_MS;
    this.reconnectMaxMs = opts.reconnectMaxMs ?? RECONNECT_MAX_MS;
  }

  /** Loads `hubs.json`, sweeps orphaned `hub-*` partition dirs, reads the
   * plaintext device pubkey when remote hubs are configured, and starts
   * background sessions for hubs with notifications enabled. Never touches
   * the system keychain or `safeStorage` when no remote hub connects. */
  async start(): Promise<{ removedPartitions: string[] }> {
    const records = await this.store.load();
    if (records.length > 0) {
      await this.deviceKeys.readPublicKeyHex().catch(() => '');
    }
    const allowed = new Set(records.map((r) => r.id));
    const removedPartitions = cleanupOrphanedHubDirs(this.opts.userDataDir, allowed, this.opts.platform);
    for (const rec of records) {
      const rt = this.ensureRuntime(rec.id);
      if (!isKnownAddressKind(rec.address)) {
        rt.state = 'unsupported_address';
        rt.errorCode = 'unsupported_address';
        rt.error = 'Update desktop app to connect to this Hub.';
        continue;
      }
      if (rec.notifications) {
        void this.connect(rec.id);
      }
    }
    return { removedPartitions };
  }

  private ensureRuntime(hubId: string): HubRuntime {
    let rt = this.runtimes.get(hubId);
    if (!rt) {
      rt = {
        state: 'disconnected',
        backoffMs: this.reconnectMinMs,
        stderr: '',
        attachedWindows: new Set(),
      };
      this.runtimes.set(hubId, rt);
    }
    return rt;
  }

  private clientHello(): Hello {
    return {
      proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
      api: { min: this.apiRange.min, max: this.apiRange.max },
      caps: [...CLIENT_HUBLINK_CAPS],
      build: this.opts.appVersion,
    };
  }

  private emitStatus(hubId: string, activeHubId?: string): void {
    const rt = this.runtimes.get(hubId);
    const rec = this.store.get(hubId);
    if (!rt) return;
    this.opts.onStatus?.({
      hubId,
      state: rt.state,
      ...(rec?.build ? { build: rec.build } : {}),
      ...(rec?.apiVersion ? { apiVersion: rec.apiVersion } : {}),
      ...(rt.session ? { caps: [...rt.session.caps] } : {}),
      ...(rt.error ? { error: rt.error } : {}),
      ...(rt.errorCode ? { errorCode: rt.errorCode } : {}),
      ...(rt.stderr ? { stderr: rt.stderr } : {}),
      ...(activeHubId ? { activeHubId } : {}),
    });
  }

  private summaryOf(rec: StoredHubRecord): PairedHubSummary {
    const rt = this.runtimes.get(rec.id);
    const known = isKnownAddressKind(rec.address);
    const state: HubConnectionState = !known ? 'unsupported_address' : (rt?.state ?? 'disconnected');
    return {
      id: rec.id,
      name: rec.name,
      address: rec.address,
      pubkey: rec.pubkey,
      notifications: Boolean(rec.notifications),
      ...(rec.build ? { build: rec.build } : {}),
      ...(rec.apiVersion ? { apiVersion: rec.apiVersion } : {}),
      ...(rt?.session ? { caps: [...rt.session.caps] } : {}),
      supportedAddress: known,
      state,
      ...(rt?.error ? { error: rt.error } : {}),
      ...(rt?.errorCode ? { errorCode: rt.errorCode } : {}),
      ...(rt?.stderr ? { stderr: rt.stderr } : {}),
    };
  }

  /** Returns the current paired hubs snapshot for the UI without touching the
   * system keychain or `safeStorage`. */
  async listSnapshot(activeHubId: string): Promise<HubListSnapshot> {
    const devicePubkey = await this.deviceKeys.readPublicKeyHex().catch(() => '');
    return {
      activeHubId,
      devicePubkey,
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
    const rt = this.ensureRuntime(hubId);
    return {
      state: rt.state,
      session: rt.session,
      error: rt.error,
      errorCode: rt.errorCode,
      stderr: rt.stderr || undefined,
    };
  }

  async ensureConnected(hubId: string): Promise<RemoteSessionSnapshot> {
    const snap = this.snapshot(hubId);
    if (snap.state === 'connected' && snap.session) return snap;
    return await this.connect(hubId);
  }

  /** Marks a window as attached to `hubId`, initiating a hublink connection immediately. */
  attachWindow(windowId: string, hubId: string): void {
    this.detachWindow(windowId);
    if (hubId === 'local') return;
    const rec = this.store.get(hubId);
    if (!rec) return;
    const rt = this.ensureRuntime(hubId);
    rt.attachedWindows.add(windowId);
    if (isKnownAddressKind(rec.address) && rt.state !== 'connected' && rt.state !== 'connecting') {
      void this.connect(hubId);
    }
  }

  /** Detaches a window from whichever remote hub it was viewing; disconnects idle
   * hubs that do not have background notifications enabled (Rule 6). */
  detachWindow(windowId: string): void {
    for (const [hubId, rt] of this.runtimes) {
      if (!rt.attachedWindows.delete(windowId)) continue;
      const rec = this.store.get(hubId);
      if (rt.attachedWindows.size === 0 && !rec?.notifications) {
        this.disconnectIdle(hubId);
      } else if (rt.attachedWindows.size === 0 && rt.wsChannel && this.lastPresence) {
        rt.wsChannel.send(this.presenceMessage(this.lastPresence));
      }
    }
  }

  private shouldMaintainSession(hubId: string): boolean {
    if (this.disposed) return false;
    const rec = this.store.get(hubId);
    if (!rec || !isKnownAddressKind(rec.address)) return false;
    const rt = this.runtimes.get(hubId);
    return Boolean(rec.notifications || (rt && rt.attachedWindows.size > 0));
  }

  private disconnectIdle(hubId: string): void {
    const rt = this.runtimes.get(hubId);
    if (!rt) return;
    if (rt.reconnectTimer !== undefined) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = undefined;
    }
    rt.stopKeepAlive?.();
    rt.stopKeepAlive = undefined;
    rt.wsChannel?.close();
    rt.wsChannel = undefined;
    const sess = rt.session;
    rt.session = undefined;
    if (sess) sess.close('idle');
    if (rt.state === 'connected' || rt.state === 'connecting') {
      rt.state = 'disconnected';
      this.emitStatus(hubId);
    }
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
    throw new HubDialError(HubDialErrorCode.DialFailed, `transport '${address.kind}' is not configured in this build`);
  }

  /** Connects (or returns the in-flight connection for) `hubId` with strict
   * pinned backend static pubkey Noise IK authentication. */
  connect(hubId: string): Promise<RemoteSessionSnapshot> {
    if (this.disposed) return Promise.resolve({ state: 'disconnected', error: 'disposed' });
    const rec = this.store.get(hubId);
    if (!rec) return Promise.resolve({ state: 'disconnected', error: 'unknown hub', errorCode: 'not_found' });
    const rt = this.ensureRuntime(hubId);
    if (!isKnownAddressKind(rec.address)) {
      rt.state = 'unsupported_address';
      rt.errorCode = 'unsupported_address';
      rt.error = 'Update desktop app to connect to this Hub.';
      this.emitStatus(hubId);
      return Promise.resolve(this.snapshot(hubId));
    }
    if (rt.state === 'connected' && rt.session) {
      return Promise.resolve(this.snapshot(hubId));
    }
    if (rt.connecting) return rt.connecting;
    const run = this.performConnect(rec, rt).finally(() => {
      if (rt.connecting === run) rt.connecting = undefined;
    });
    rt.connecting = run;
    return run;
  }

  /** User-triggered reconnect: cancels pending backoff timer and dials immediately. */
  async reconnect(hubId: string): Promise<boolean> {
    const rec = this.store.get(hubId);
    if (!rec || !isKnownAddressKind(rec.address)) return false;
    const rt = this.ensureRuntime(hubId);
    if (rt.reconnectTimer !== undefined) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = undefined;
    }
    rt.backoffMs = this.reconnectMinMs;
    if (rt.session) {
      const old = rt.session;
      rt.session = undefined;
      rt.stopKeepAlive?.();
      rt.stopKeepAlive = undefined;
      rt.wsChannel?.close();
      rt.wsChannel = undefined;
      old.close('reconnect');
    }
    const snap = await this.connect(hubId);
    return snap.state === 'connected';
  }

  /** Handles OS wake-from-sleep: probes open remote hub sessions immediately so
   * half-open tunnels (e.g. a VPN re-handshaking after sleep) fail fast and
   * reconnect, and wakes hubs waiting on reconnect backoff at once. */
  onSystemResume(): void {
    if (this.disposed) return;
    const probeMs = this.opts.resumeProbeTimeoutMs ?? RESUME_PROBE_TIMEOUT_MS;
    for (const [hubId, rt] of this.runtimes) {
      if (!this.shouldMaintainSession(hubId)) continue;
      const sess = rt.session;
      if (sess && rt.state === 'connected') {
        void probePeer(sess.mux, probeMs).then((alive) => {
          if (!alive && !this.disposed && rt.session === sess) {
            sess.close('resume_probe_timeout');
          }
        });
        continue;
      }
      rt.backoffMs = this.reconnectMinMs;
      if (rt.reconnectTimer !== undefined) {
        clearTimeout(rt.reconnectTimer);
        rt.reconnectTimer = undefined;
        void this.connect(hubId);
      }
    }
  }

  private async performConnect(rec: StoredHubRecord, rt: HubRuntime): Promise<RemoteSessionSnapshot> {
    if (rt.reconnectTimer !== undefined) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = undefined;
    }
    rt.state = 'connecting';
    rt.error = undefined;
    rt.errorCode = undefined;
    rt.stderr = '';
    this.emitStatus(rec.id);

    const deviceIdentity = await this.deviceKeys.loadOrCreate();
    if (!deviceIdentity) {
      rt.state = 'error';
      rt.errorCode = 'keychain_unavailable';
      rt.error = 'System keychain (safeStorage) is unavailable; cannot load device key.';
      this.emitStatus(rec.id);
      return this.snapshot(rec.id);
    }

    const pinnedBytes = pubkeyHexToBytes(rec.pubkey);
    let transport: Transport;
    try {
      transport = await this.dialAddress(rec.address as KnownHubAddress, rec.id, (line) => {
        rt.stderr = (rt.stderr ? `${rt.stderr}\n${line}` : line).slice(-CONTRACT_LIMITS.maxHubStderrLen);
      });
    } catch (err) {
      const code = hubDialErrorCode(err);
      rt.state = TLS_DIAL_FAILURES.has(code) ? 'error' : 'disconnected';
      rt.errorCode = code;
      rt.error = err instanceof Error ? err.message : String(err);
      this.emitStatus(rec.id);
      this.scheduleReconnect(rec.id, rt);
      return this.snapshot(rec.id);
    }

    let boundSession: HublinkSession | undefined;
    let earlyCloseReason: string | undefined;
    let session: HublinkSession;
    try {
      session = await openClientSession(transport, {
        hello: this.clientHello(),
        staticKeyPair: deviceIdentity.keyPair,
        serverStaticPubKey: pinnedBytes,
        handshakeTimeoutMs: this.opts.handshakeTimeoutMs,
        mux: {
          onClose: (reason) => {
            if (boundSession) {
              this.handleSessionClosed(rec.id, boundSession, reason);
            } else {
              earlyCloseReason = reason;
            }
          },
        },
      });
    } catch (err) {
      transport.close('handshake error');
      const nextState = this.classifyHandshakeFailure(rec.id, rt, err);
      this.emitStatus(rec.id);
      if (nextState === 'disconnected' || nextState === 'error') {
        this.scheduleReconnect(rec.id, rt);
      }
      return this.snapshot(rec.id);
    }

    // Defense-in-depth: confirm authenticated remote static pubkey matches pinned key.
    if (!session.peerStaticPubKey || Buffer.compare(Buffer.from(session.peerStaticPubKey), Buffer.from(pinnedBytes)) !== 0) {
      session.close('key_mismatch');
      rt.state = 'key_mismatch';
      rt.errorCode = 'key_mismatch';
      rt.error = 'Remote Hub static public key does not match the pinned key.';
      this.emitStatus(rec.id);
      return this.snapshot(rec.id);
    }

    if (session.mode === 'pairing') {
      session.close('pairing_pending');
      rt.state = 'pairing';
      rt.errorCode = 'pending_approval';
      rt.error = 'Device pairing request is awaiting administrator approval on the remote Hub.';
      this.emitStatus(rec.id);
      return this.snapshot(rec.id);
    }

    if (this.disposed || !this.store.get(rec.id)) {
      session.close('removed');
      return this.snapshot(rec.id);
    }

    rt.session = session;
    boundSession = session;
    if (earlyCloseReason !== undefined || session.mux.closed) {
      this.handleSessionClosed(rec.id, session, earlyCloseReason ?? 'connection closed');
      return this.snapshot(rec.id);
    }
    rt.state = 'connected';
    rt.backoffMs = this.reconnectMinMs;
    rt.error = undefined;
    rt.errorCode = undefined;

    if (rec.build !== session.peerBuild || rec.apiVersion !== session.api) {
      await this.store.patchMetadata(rec.id, { build: session.peerBuild, apiVersion: session.api }).catch(() => undefined);
    }
    // Re-check in case the session closed (or hub was removed) while persisting metadata.
    if (rt.session !== session || this.disposed || !this.store.get(rec.id)) {
      return this.snapshot(rec.id);
    }

    const keepAliveIntervalMs = this.opts.keepAliveIntervalMs ?? KEEP_ALIVE_INTERVAL_MS;
    if (keepAliveIntervalMs > 0) {
      rt.stopKeepAlive?.();
      rt.stopKeepAlive = keepAlive(session.mux, {
        intervalMs: keepAliveIntervalMs,
        timeoutMs: this.opts.keepAliveTimeoutMs ?? KEEP_ALIVE_TIMEOUT_MS,
        misses: this.opts.keepAliveMisses ?? KEEP_ALIVE_MISSES,
        onDead: () => {
          if (rt.session === session) session.close('keepalive_timeout');
        },
      });
    }

    this.opts.onConnected?.(rec.id, session, rec.deviceId);
    if (rec.notifications) {
      this.ensureNotificationSubscription(rec.id, rec.name, rt, session);
    }
    this.emitStatus(rec.id);
    return this.snapshot(rec.id);
  }

  private classifyHandshakeFailure(hubId: string, rt: HubRuntime, err: unknown): HubConnectionState {
    if (err instanceof HublinkHandshakeError) {
      rt.errorCode = err.code;
      rt.error = err.message;
      switch (err.code) {
        case 'device_revoked':
          rt.state = 'revoked';
          this.opts.onRevoked?.(hubId, 'device_revoked');
          return rt.state;
        case 'proto_mismatch':
        case 'api_mismatch':
          rt.state = 'upgrade_required';
          return rt.state;
        case 'handshake_failed':
          // When transport stayed alive until Noise msg2 or peer closed with
          // 'noise handshake failed' without an SSH exit error, flag key_mismatch.
          if (/noise handshake failed|AEAD|decrypt|static/i.test(err.message) && !rt.stderr) {
            rt.state = 'key_mismatch';
            rt.errorCode = 'key_mismatch';
          } else {
            rt.state = 'disconnected';
          }
          return rt.state;
        default:
          rt.state = 'error';
          return rt.state;
      }
    }
    rt.state = 'disconnected';
    rt.errorCode = 'connect_failed';
    rt.error = err instanceof Error ? err.message : String(err);
    return rt.state;
  }

  private handleSessionClosed(hubId: string, session: HublinkSession, reason: string): void {
    const rt = this.runtimes.get(hubId);
    if (!rt || rt.session !== session) return;
    rt.session = undefined;
    rt.stopKeepAlive?.();
    rt.stopKeepAlive = undefined;
    rt.wsChannel?.close();
    rt.wsChannel = undefined;

    const revokedCode = parseRevokedCloseReason(reason);
    if (revokedCode) {
      rt.state = 'revoked';
      rt.errorCode = revokedCode;
      rt.error = revokedCode === 'user_disabled' ? 'User account disabled on remote Hub.' : 'Device has been revoked by remote Hub.';
      this.opts.onRevoked?.(hubId, revokedCode);
      this.emitStatus(hubId);
      return;
    }

    if (reason === 'idle' || reason === 'removed' || reason === 'reconnect' || this.disposed) {
      rt.state = 'disconnected';
      this.emitStatus(hubId);
      return;
    }

    rt.state = 'disconnected';
    rt.errorCode = 'disconnected';
    rt.error = reason || 'Connection closed';
    this.opts.onDisconnected?.(hubId, reason);
    this.emitStatus(hubId);
    this.scheduleReconnect(hubId, rt);
  }

  private scheduleReconnect(hubId: string, rt: HubRuntime): void {
    if (!this.shouldMaintainSession(hubId)) return;
    if (rt.reconnectTimer !== undefined) return;
    const delay = rt.backoffMs;
    rt.backoffMs = Math.min(rt.backoffMs * 2, this.reconnectMaxMs);
    rt.reconnectTimer = setTimeout(() => {
      rt.reconnectTimer = undefined;
      if (this.shouldMaintainSession(hubId)) void this.connect(hubId);
    }, delay);
    (rt.reconnectTimer as { unref?: () => void }).unref?.();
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
      if (!rt.wsChannel) continue;
      // When a window is attached to this hub, that window's renderer /ws owns
      // normal active heartbeats (avoiding stealing soundPage), while urgent
      // updates (OS lock-screen/suspend or policy changes) always push from main.
      if (rt.attachedWindows.size > 0 && !urgent && !payload.screenLocked) continue;
      rt.wsChannel.send(msg);
    }
  }

  /** Maintains a background `/ws` channel over `session` for multi-hub agent
   * status & notification aggregation (PLAN.md §6.1, §6.6). */
  private ensureNotificationSubscription(hubId: string, hubName: string, rt: HubRuntime, session: HublinkSession): void {
    if (rt.wsChannel || !this.opts.onAgentEvent) return;
    const ch = openHublinkChannel(session, '/ws', {
      open: () => {
        if (rt.wsChannel !== ch || !this.lastPresence) return;
        if (rt.attachedWindows.size === 0 || this.lastPresence.screenLocked) {
          ch.send(this.presenceMessage(this.lastPresence));
        }
      },
      message: (data) => {
        if (typeof data !== 'string') return;
        let msg: { t?: unknown; m?: unknown; data?: unknown; sound?: unknown };
        try {
          msg = JSON.parse(data) as typeof msg;
        } catch {
          return;
        }
        if (msg.t === 'agent' && typeof msg.m === 'string' && isPlainObject(msg.data)) {
          this.opts.onAgentEvent?.({
            hubId,
            hubName,
            machine: msg.m,
            data: msg.data,
            sound: msg.sound === true,
          });
        }
      },
      close: () => {
        if (rt.wsChannel === ch) rt.wsChannel = undefined;
      },
    });
    rt.wsChannel = ch;
  }

  /** Enables or disables multi-hub background notifications for `hubId`. */
  async setNotifications(hubId: string, enabled: boolean): Promise<boolean> {
    const rec = await this.store.patchMetadata(hubId, { notifications: enabled });
    if (!rec) return false;
    const rt = this.ensureRuntime(hubId);
    if (enabled) {
      if (rt.session && rt.state === 'connected') {
        this.ensureNotificationSubscription(hubId, rec.name, rt, rt.session);
      } else if (isKnownAddressKind(rec.address)) {
        void this.connect(hubId);
      }
    } else {
      rt.wsChannel?.close();
      rt.wsChannel = undefined;
      if (rt.attachedWindows.size === 0) {
        this.disconnectIdle(hubId);
      }
    }
    this.emitStatus(hubId);
    return true;
  }

  private pairingContext(): HubPairingContext {
    return {
      opts: this.opts,
      deviceKeys: this.deviceKeys,
      store: this.store,
      clientHello: () => this.clientHello(),
      ensureRuntime: (hubId) => this.ensureRuntime(hubId),
      emitStatus: (hubId, activeHubId) => this.emitStatus(hubId, activeHubId),
      summaryOf: (rec) => this.summaryOf(rec),
      dialAddress: (address, hubId, onStderr, opts) => this.dialAddress(address, hubId, onStderr, opts),
      connect: (hubId) => this.connect(hubId),
    };
  }

  /** Pairs with a remote Hub over SSH (`<slug> pair --instance X`), or submits a
   * P6 non-owner pairing request over restricted dial-only SSH when `serverPubkey`
   * is supplied. Locks the returned `{hubId, pubkey}` permanently in `hubs.json`. */
  async pairSsh(args: PairSshArgs): Promise<PairSshResult> {
    return await runSshPairing(this.pairingContext(), args);
  }

  /** Pairs with a hub by a one-time code (hubPairing.ts runOfferPairing):
   * one pairing at a time (`busy` while one runs), its progress through
   * `onPairProgress`, cancelled by cancelPair. */
  async pairOffer(args: PairOfferArgs): Promise<PairOfferResult> {
    if (this.disposed) return { ok: false, error: 'unavailable' };
    if (this.pairing) return { ok: false, error: 'busy' };
    const ctrl = new AbortController();
    this.pairing = ctrl;
    try {
      return await runCodeOfferPairing(this.pairingContext(), args, ctrl.signal);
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

  /** Deletes a paired hub:
   *  1. Best-effort revokes this device on the remote backend over its session;
   *  2. Closes active sessions and notification channels;
   *  3. Removes the local entry from `hubs.json` BEFORE switching windows so
   *     the replacement window's `hubs.list()` never sees the deleted hub;
   *  4. Awaits `onRemoved` (closes forwards, switches/closes windows using the
   *     hub's partition);
   *  5. Clears `persist:hub-<hubId>` session storage/cache and deletes its dir. */
  async removeHub(hubId: string): Promise<boolean> {
    const rec = this.store.get(hubId);
    if (!rec) return false;
    const rt = this.runtimes.get(hubId);
    if (rt?.reconnectTimer !== undefined) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = undefined;
    }

    // 1. Best-effort self-revoke on backend if a session is live.
    if (rt?.session && rt.state === 'connected') {
      await bestEffortSelfRevoke(this.deviceKeys, rt.session, rec.deviceId).catch(() => {});
    }

    // 2. Close notification channel and hublink session.
    if (rt) {
      rt.stopKeepAlive?.();
      rt.stopKeepAlive = undefined;
      rt.wsChannel?.close();
      rt.wsChannel = undefined;
      const sess = rt.session;
      rt.session = undefined;
      sess?.close('removed');
      this.runtimes.delete(hubId);
    }

    // 3. Remove from hubs.json BEFORE invoking onRemoved (which may spawn the
    //    replacement local window immediately).
    const removed = await this.store.remove(hubId);

    // 4. Close forwards, switch/destroy windows referencing this hub's partition.
    await this.opts.onRemoved?.(hubId);

    // 5. Clear Electron partition storage/cache and remove partition dir on disk.
    try {
      await this.opts.clearHubSession?.(remoteHubPartition(hubId));
    } catch {
      // ignore session cleanup error
    }
    removeHubPartitionDir(this.opts.userDataDir, hubId);

    return removed;
  }

  /** Closes all remote sessions, reconnect timers, and notification channels on app quit. */
  dispose(): void {
    this.disposed = true;
    this.pairing?.abort();
    for (const [, rt] of this.runtimes) {
      if (rt.reconnectTimer !== undefined) {
        clearTimeout(rt.reconnectTimer);
        rt.reconnectTimer = undefined;
      }
      rt.stopKeepAlive?.();
      rt.stopKeepAlive = undefined;
      rt.wsChannel?.close();
      rt.wsChannel = undefined;
      rt.session?.close('app_quit');
      rt.session = undefined;
    }
    this.runtimes.clear();
  }
}
