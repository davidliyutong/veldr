// Publishes one Hub using a revocable registration. Cloud names signaling
// peers, while only the pinned Noise session authenticates a device.
// The shared Cloud client also runs in Electron's main process.
import { network } from '#shared/host/network.ts';
import { VERSION } from '#shared/proto/agentproto/index.ts';
import { PublisherAccess } from './cloud/access.ts';
import type { ActiveSession } from './server/types.ts';
import type { DeviceClass } from '../access/index.ts';
import { Fail } from '../fail.ts';
import { cloudNetwork, type CloudHttpClient, type CloudSession } from '#shared/cloud/http.ts';
import { CloudDeviceLogin } from '#shared/cloud/login.ts';
import { CloudQrPairing } from './cloud/pairing.ts';
import { CloudRevocationSync } from './cloud/revocation.ts';
import { CloudRtcBridge } from './cloud/rtc.ts';
import { CloudSignalingClient } from './cloud/signaling.ts';
import {
  DEFAULT_PING_INTERVAL_MS,
  DEFAULT_RECONNECT_BASE_MS,
  DEFAULT_RECONNECT_MAX_MS,
  DEFAULT_RTC_OPEN_TIMEOUT_MS,
  MAX_CLOUD_DEVICE_MAP,
  directoryEndpoints,
  hubPubkeyBase64Url,
  sanitizeHubName,
  type CloudBinding,
  type CloudCredentials,
  type CloudDesiredConfig,
  type CloudPairStatusResult,
  type ConfirmCloudPairResult,
  type HubCloudActions,
  type HubCloudConnectorOptions as BaseHubCloudConnectorOptions,
  type StartCloudPairResult,
} from './cloud/types.ts';
import { registerPublisher, type PublisherGrant } from '#shared/cloud/registration.ts';
import { normalizeCloudUrl } from './listen.ts';
import { RemoteErrorCode, type CloudLoginPending, type OfferEndpoints, type RemoteCloudStatus } from './remote-types.ts';

export interface HubCloudConnectorOptions extends BaseHubCloudConnectorOptions {
  /** Disable all outbound Cloud HTTP & signaling WebSocket traffic (--offline). */
  readonly offline?: boolean;
}

export { loadCloudCredentials, removeCloudCredentials, saveCloudCredentials } from './cloud/credentials.ts';
export {
  hubPubkeyBase64Url,
  type CloudCredentials,
  type HubRegistration,
  type CloudDesiredConfig,
  type CloudEndpointCandidate,
  type CloudFetch,
  type CloudPairStatusResult,
  type CloudPairingSessionInfo,
  type CloudQrPayload,
  type CloudRtcHelper,
  type CloudWebSocketFactory,
  type CloudWebSocketLike,
  type CloudWebSocketOptions,
  type ConfirmCloudPairResult,
  type HubCloudActions,
  type StartCloudPairResult,
} from './cloud/types.ts';

export class HubCloudConnector implements HubCloudActions {
  private readonly o: HubCloudConnectorOptions;
  private readonly offline: boolean;
  private readonly http: CloudHttpClient;
  private readonly login: CloudDeviceLogin;
  private readonly pairing: CloudQrPairing;
  private readonly rtc: CloudRtcBridge;
  private readonly revocation: CloudRevocationSync;
  private readonly signaling: CloudSignalingClient;

  private cloudUrl = '';
  private desiredPublish = false;
  private urlLocked = false;
  private readonly account: PublisherAccess;
  private get creds(): CloudCredentials | null {
    return this.account.current;
  }
  private published = false;
  private publishedEndpointsKey = '';
  private registration?: AbortController;
  private configuration = 0;
  private lastError?: RemoteErrorCode;
  private unsubRevoke?: () => void;
  private closed = false;

  constructor(opts: HubCloudConnectorOptions) {
    this.o = opts;
    this.offline = Boolean(opts.offline);
    const { http, createWs } = cloudNetwork(opts);
    this.http = http;
    const now = opts.now ?? (() => Date.now());
    const reconnectBaseMs = Math.max(10, opts.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS);
    const reconnectMaxMs = Math.max(reconnectBaseMs, opts.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS);
    const pingIntervalMs = Math.max(100, opts.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS);
    const rtcOpenTimeoutMs = Math.max(100, opts.rtcOpenTimeoutMs ?? DEFAULT_RTC_OPEN_TIMEOUT_MS);

    this.account = new PublisherAccess({
      file: opts.credentialsFile,
      http,
      now,
      hubId: opts.identity.hubId,
      report: (error) => opts.logger('cloud credentials: ' + String(error)),
      onExpired: () => this.registrationExpired(),
      onRestored: () => {
        this.lastError = undefined;
        if (this.desiredPublish && !this.closed) void this.startPublishing(opts.offerEndpoints());
        opts.onStateChange();
      },
    });

    this.rtc = new CloudRtcBridge({
      hubId: opts.identity.hubId,
      hublink: opts.hublink,
      logger: opts.logger,
      http: this.http,
      now,
      rtcOpenTimeoutMs,
      nativeAddonPath: opts.nativeAddonPath,
      instance: opts.instance,
      env: opts.env,
      devDir: opts.devDir,
      platform: opts.platform,
      rtcHelper: opts.rtcHelper,
      isClosed: () => this.closed,
      getCloudUrl: () => this.cloudUrl,
      getCreds: () => this.creds,
      getSignalPeer: (peerId) => this.signaling.getPeer(peerId),
      sendSignal: (payload) => this.signaling.send(payload),
      setLastError: (err) => {
        this.lastError = err;
      },
      onStateChange: opts.onStateChange,
    });

    this.revocation = new CloudRevocationSync({
      devices: opts.access.devices,
      audit: opts.audit,
      logger: opts.logger,
      http: this.http,
      getCloudUrl: () => this.cloudUrl,
      getCreds: () => this.creds,
      hubId: opts.identity.hubId,
      saveDeviceMap: (map) => this.account.saveDevices(map),
      closeRtcPeersForCloudDevice: (cloudDeviceId, reason) => this.rtc.closeForCloudDevice(cloudDeviceId, reason),
      onStateChange: opts.onStateChange,
    });

    this.signaling = new CloudSignalingClient({
      hubId: opts.identity.hubId,
      logger: opts.logger,
      http: this.http,
      createWs,
      now,
      reconnectBaseMs,
      reconnectMaxMs,
      pingIntervalMs,
      isClosed: () => this.closed,
      getCloudUrl: () => this.cloudUrl,
      getCreds: () => this.creds,
      getDesiredPublish: () => this.desiredPublish,
      setLastError: (err) => {
        this.lastError = err;
      },
      handlePublishError: (err, token) => this.handlePublishError(err, token),
      onReconnectTick: (gen) => this.handleReconnectTick(gen),
      onTurnCredentials: (turn) => this.rtc.setLastTurn(turn),
      onSignalingClosed: () => this.rtc.closeUnopened('signaling_closed'),
      onPeerLeft: (peerId, deviceId, reason, isRevoked) => this.rtc.handlePeerLeft(peerId, deviceId, reason, isRevoked),
      onRevoked: (deviceId, reason) => {
        if (deviceId) {
          this.rtc.closeForCloudDevice(deviceId, reason);
          if (reason === 'device_revoked') {
            this.pairing.onCloudRevoke(deviceId);
            this.revocation.revokeLocalDeviceForCloudDevice(deviceId);
          }
        } else {
          this.rtc.closeAll(reason);
          if (reason === 'registration_revoked' || reason === 'account_disabled') this.registrationExpired();
        }
      },
      onOffer: (fromPeerId, sessionId, sdp, fromDeviceId) => {
        void this.rtc.handleIncomingOffer(fromPeerId, sessionId, sdp, fromDeviceId);
      },
      onIce: (fromPeerId, sessionId, cand) => this.rtc.handleIncomingIce(fromPeerId, sessionId, cand),
      onStateChange: opts.onStateChange,
    });

    this.login = new CloudDeviceLogin({
      clientName: () => sanitizeHubName(opts.hubName(), opts.identity.hubId),
      http: this.http,
      now,
      isClosed: () => this.closed,
      getCloudUrl: () => this.cloudUrl,
      requireConfiguredUrl: () => this.requireConfiguredUrl(),
      saveCredentials: async (creds, signal) => {
        try {
          await this.bindAccount(creds, signal);
        } finally {
          void http.cloudJson(creds.url, '/api/auth/logout', { method: 'POST', token: creds.token }).catch(() => {});
        }
      },
      setLastError: (err) => {
        this.lastError = err;
      },
      onSignedIn: async (creds) => {
        opts.audit.log(null, 'remote.publish', { endpoint: 'cloud', state: 'signed_in', username: creds.user.username });
        if (this.desiredPublish) await this.startPublishing(opts.offerEndpoints());
      },
      onStateChange: opts.onStateChange,
    });

    this.pairing = new CloudQrPairing({
      identity: opts.identity,
      access: opts.access,
      audit: opts.audit,
      logger: opts.logger,
      http: this.http,
      now,
      offerEndpoints: opts.offerEndpoints,
      isClosed: () => this.closed,
      getDesiredPublish: () => this.desiredPublish,
      requireSignedIn: () => this.requireSignedIn(),
      registerHubOnCloud: (published, endpoints, signal) => this.registerHubOnCloud(published, endpoints, signal),
      rememberCloudDeviceMapping: (pubkeyHex, binding) => this.rememberCloudDeviceMapping(pubkeyHex, binding),
      onStateChange: opts.onStateChange,
    });

    // Local PairedDevices revoke: close matching RTC sessions and best-effort notify Cloud.
    this.unsubRevoke = opts.access.devices.onRevoke((dev) => {
      this.revocation.handleLocalDeviceRevoked(dev, this.pairing.signal);
    });
  }

  /** Applies desired Cloud settings from HubPublisher (`remote.cloud.url`, `remote.cloud.publish`). */
  async reconcile(cfg: CloudDesiredConfig): Promise<void> {
    if (this.closed) return;
    const configuration = ++this.configuration;
    const nextUrl = cfg.url ? normalizeCloudUrl(cfg.url) : '';
    const urlChanged = nextUrl !== this.cloudUrl;
    this.urlLocked = cfg.locked;

    if (urlChanged) {
      const hadUrl = this.cloudUrl !== '';
      this.cloudUrl = nextUrl;
      this.login.cancel(false);
      // Clearing or changing remote.cloud.url invalidates credentials bound to another URL.
      if (this.account.bound && (!nextUrl || normalizeCloudUrl(this.account.bound.url) !== nextUrl)) {
        this.clearCredentials();
      }
      if (hadUrl) {
        await this.stopPublishing(false, 'cloud_url_changed');
        if (configuration !== this.configuration || this.closed) return;
      }
      this.lastError = undefined;
    } else if (!nextUrl && this.account.bound) {
      // Initial start with empty cloudUrl invalidates stale credentials on disk.
      this.clearCredentials();
    } else if (nextUrl && this.account.bound && normalizeCloudUrl(this.account.bound.url) !== nextUrl) {
      // Initial start where on-disk credentials belong to a different URL.
      this.clearCredentials();
    }

    this.desiredPublish = cfg.publish;
    if (!this.offline && this.cloudUrl && this.account.bound && !this.creds) {
      await this.account.ensure();
      if (configuration !== this.configuration || this.closed) return;
      if (this.account.bound && !this.creds) this.lastError = RemoteErrorCode.CloudUnreachable;
    }

    if (this.offline || !this.cloudUrl || !this.creds || !this.desiredPublish) {
      if (this.published || this.registration || this.signaling.hasSocketOrReconnect) {
        const shouldUnpublish = !this.offline && Boolean(this.cloudUrl && this.creds && (this.published || this.registration));
        await this.stopPublishing(shouldUnpublish, this.offline ? 'hub_offline' : 'cloud_disabled');
      } else if ((this.offline || !this.cloudUrl || !this.signedIn || !this.desiredPublish) && network?.liveListener(3)) {
        await this.syncRtcListener(undefined).catch((e) => this.o.logger(`cloud rtc unpublish: ${(e as Error).message}`));
      }
      return;
    }

    const endpointsKey = this.directoryKey(cfg.endpoints);
    if (
      this.published &&
      (this.signaling.isConnected || this.signaling.hasSocket) &&
      !this.registration &&
      endpointsKey === this.publishedEndpointsKey
    ) {
      return;
    }
    if (this.published && this.signaling.isConnected) {
      // Update published endpoints without tearing down signaling WS.
      await this.publishDirectory(cfg.endpoints);
      return;
    }

    // Start publishing & connect signaling WebSocket.
    await this.startPublishing(cfg.endpoints);
  }

  get signedIn(): boolean {
    const account = this.account.bound;
    return Boolean(this.cloudUrl && account?.url === this.cloudUrl);
  }

  /** Whether persisted credentials match the normalized Cloud URL (also before the first reconcile). */
  signedInFor(url: string): boolean {
    const normalized = url ? normalizeCloudUrl(url) : '';
    const account = this.account.bound;
    return Boolean(normalized && account && normalizeCloudUrl(account.url) === normalized);
  }

  adoptRestoredRtc(active: ActiveSession, remote?: string): void {
    const pubkey = active.device?.pubkey;
    const cloudDeviceId = pubkey ? (this.account.bound?.cloudDevices?.[pubkey]?.id ?? null) : null;
    this.rtc.adoptRestored({
      remote: remote ?? active.remote,
      cloudDeviceId,
      signal: active.abort.signal,
      close: (reason) => active.session.close(reason),
    });
  }

  async syncRtcListener(url: string | undefined): Promise<void> {
    if (!network) return;
    const normalized = url ? normalizeCloudUrl(url) : '';
    const target = !this.offline && normalized ? normalized : undefined;
    await network.publishRtc(target, (connection, _relayed, remote) =>
      this.o.hublink.acceptCore(connection, 'network', remote, (active) => {
        this.adoptRestoredRtc(active, remote);
      }),
    );
  }

  /** Returns the Cloud section of RemoteStatus (never exposes bearer tokens or device codes). */
  status(): RemoteCloudStatus {
    const account = this.account.bound;
    const signedIn = this.signedIn;
    const pendingLogin = this.login.pending;
    return {
      url: this.cloudUrl,
      locked: this.urlLocked,
      publish: this.desiredPublish,
      signedIn,
      ...(signedIn && account ? { user: { ...account.user } } : {}),
      ...(pendingLogin ? { pendingLogin } : {}),
      published: this.published,
      connected: this.signaling.isConnected,
      activeSessions: this.rtc.activeSessionCount,
      rtcAvailable: this.rtc.isAvailable,
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  /** Where the hub posts its phones' encrypted notifications: the push relay
   * of the Cloud `remote.cloud.url` names, with the hub's credentials there;
   * null while none is configured or the hub is not signed in to it. For the
   * hub's own use only: routes never return it. */
  pushRelay(): { readonly url: string; readonly token: string } | null {
    if (this.offline || !this.cloudUrl || !this.creds || normalizeCloudUrl(this.creds.url) !== this.cloudUrl) return null;
    return { url: `${this.cloudUrl}/v1/push/relay`, token: this.creds.token };
  }

  /** Starts the Cloud device-code login flow and polls in the background until approved, denied, expired or cancelled. */
  startLogin(): Promise<CloudLoginPending> {
    if (this.offline) return Promise.reject(new Fail('offline', 400, 'hub is running in offline mode'));
    return this.login.start();
  }

  /** Cancels any pending device-code login flow. */
  cancelLogin(): void {
    this.login.cancel(true);
  }

  /** Signs out of Cloud (best-effort remote logout), clears local credentials and stops publishing. */
  async logout(): Promise<void> {
    this.login.cancel(false);
    const prev = this.creds;
    const binding = this.account.bound;
    this.lastError = undefined;

    // Retire local access before any network wait. An old logout reply
    // must never clear credentials from a subsequent sign-in.
    this.clearCredentials();
    const unpublishRtc = this.syncRtcListener(undefined).catch((e) => this.o.logger(`cloud rtc unpublish: ${(e as Error).message}`));
    const stopping = this.stopPublishing(false, 'cloud_signed_out');
    this.o.audit.log(null, 'remote.publish', { endpoint: 'cloud', state: 'signed_out' });
    this.o.onStateChange();
    if (binding && !this.offline) await this.account.unregister(binding, prev);
    await Promise.all([stopping, unpublishRtc]);
  }

  async revokeSelf(localId: string, cloudId: string, pairingId: string) {
    await this.revocation.revokeSelf(localId, cloudId, pairingId, this.pairing.signal);
    this.o.access.notify('devices');
  }

  openWindow() {
    if (!this.published || !this.desiredPublish || this.closed || this.offline) throw new Fail('remote_not_published', 409);
    return this.pairing.openWindow();
  }
  readWindow(id: string) {
    return this.pairing.readWindow(id);
  }
  closeWindow(id: string) {
    return this.pairing.closeWindow(id);
  }
  decideWindow(id: string, sid: string, key: string, approve: boolean) {
    return this.pairing.decideWindow(id, sid, key, approve);
  }

  /** Creates a Cloud QR pairing session (v1 payload) for pairing a Mobile PWA or remote client. */
  startCloudPair(opts: { deviceClass?: DeviceClass } = {}): Promise<StartCloudPairResult> {
    if (this.offline) return Promise.reject(new Fail('offline', 400, 'hub is running in offline mode'));
    return this.pairing.startCloudPair(opts);
  }

  /** Fetches the current status of a Cloud QR pairing session and computes the claimed device's key fingerprint. */
  getCloudPair(sessionId: string): Promise<CloudPairStatusResult> {
    if (this.offline) return Promise.reject(new Fail('offline', 400, 'hub is running in offline mode'));
    return this.pairing.getCloudPair(sessionId);
  }

  /** Register locally only after verifying the Cloud receipt for this claim. */
  confirmCloudPair(
    sessionId: string,
    opts: { deviceClass?: DeviceClass; expectedDevicePubkey?: string; confirmedBy?: string } = {},
  ): Promise<ConfirmCloudPairResult> {
    if (this.offline) return Promise.reject(new Fail('offline', 400, 'hub is running in offline mode'));
    return this.pairing.confirmCloudPair(sessionId, opts);
  }

  /** Stops all timers, signaling WebSocket, RTC sessions and helper cleanly on Hub shutdown. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.cancelRegistration();
    this.account.close();
    this.unsubRevoke?.();
    this.unsubRevoke = undefined;
    this.login.cancel(false);
    this.pairing.reset();
    this.signaling.shutdown(1000, 'server_shutdown');
    this.rtc.closeAll('server_shutdown');
    this.o.hublink.closeTransportKind('rtc', 'server_shutdown');
    await this.rtc.shutdownHelper('server_shutdown');
  }

  // ---- Internal helpers ----

  private requireConfiguredUrl(): string {
    if (!this.cloudUrl) {
      throw new Fail('not_configured', 409, 'remote.cloud.url is not configured');
    }
    return this.cloudUrl;
  }

  private requireSignedIn(): { url: string; creds: CloudCredentials } {
    const url = this.requireConfiguredUrl();
    if (!this.creds || normalizeCloudUrl(this.creds.url) !== url) {
      throw new Fail('unauthenticated', 401, 'hub is not signed in to Cloud');
    }
    return { url, creds: this.creds };
  }

  private clearCredentials(): void {
    this.cancelRegistration();
    this.pairing.reset();
    this.account.clear();
  }

  async bindDesktop(grant: PublisherGrant, signal: AbortSignal) {
    if (this.closed || this.offline || !this.cloudUrl || this.cloudUrl !== grant.url || this.account.bound) throw new Fail('conflict', 409);
    await this.acceptGrant(grant, signal);
    if (!signal.aborted && this.desiredPublish) await this.startPublishing(this.o.offerEndpoints());
  }

  private async bindAccount(creds: CloudSession, signal: AbortSignal) {
    const grant = await registerPublisher(
      this.http,
      creds,
      { hubId: this.o.identity.hubId, hubPubkey: hubPubkeyBase64Url(this.o.identity), name: this.o.hubName() },
      signal,
    );
    return this.acceptGrant(grant, signal);
  }

  private async acceptGrant(creds: PublisherGrant, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.closed || this.offline || this.cloudUrl !== creds.url) throw new Fail('conflict', 409);
    this.cancelRegistration();
    this.pairing.reset();
    await this.account.enroll(creds, signal);
    if (signal.aborted || this.closed || this.cloudUrl !== creds.url) return;
    this.o.onStateChange();
  }

  private registrationExpired() {
    this.lastError = RemoteErrorCode.CloudAuthExpired;
    this.clearCredentials();
    void this.syncRtcListener(undefined).catch((e) => this.o.logger(`cloud rtc unpublish: ${(e as Error).message}`));
    void this.stopPublishing(false, 'registration_revoked');
    this.o.onStateChange();
  }

  private rememberCloudDeviceMapping(pubkeyHex: string, binding: CloudBinding): void {
    if (!this.creds) return;
    const prev = this.creds.cloudDevices ?? {};
    const entries = Object.entries(prev).filter(([k]) => k !== pubkeyHex);
    entries.push([pubkeyHex, binding]);
    while (entries.length > MAX_CLOUD_DEVICE_MAP) entries.shift();
    this.account.saveDevices(Object.fromEntries(entries));
  }

  /** What the Cloud's directory has of the hub that settings change: its
   * endpoints and its name (a change of either registers it again). */
  private directoryKey(endpoints: OfferEndpoints): string {
    return JSON.stringify([directoryEndpoints(endpoints), sanitizeHubName(this.o.hubName(), this.o.identity.hubId)]);
  }

  private async registerHubOnCloud(published: boolean, endpoints: OfferEndpoints, signal: AbortSignal): Promise<void> {
    const { url, creds } = this.requireSignedIn();
    const candidates = directoryEndpoints(endpoints);
    await this.http.cloudJson(url, `/v1/hubs/${encodeURIComponent(this.o.identity.hubId)}`, {
      method: 'PUT',
      signal,
      token: creds.token,
      body: {
        name: sanitizeHubName(this.o.hubName(), this.o.identity.hubId),
        hubPubkey: hubPubkeyBase64Url(this.o.identity),
        published,
        endpoints: candidates,
        version: VERSION,
      },
    });
  }

  private cancelRegistration(): void {
    this.registration?.abort();
    this.registration = undefined;
  }

  // Only the latest directory write can update the advertised endpoints or
  // expire credentials. Keep a connected signaling socket on endpoint edits.
  private async publishDirectory(endpoints: OfferEndpoints, gen?: number): Promise<boolean> {
    this.cancelRegistration();
    const task = (this.registration = new AbortController());
    const key = this.directoryKey(endpoints);
    const token = this.creds?.token;
    const current = () =>
      !task.signal.aborted && this.desiredPublish && !this.closed && (gen === undefined || this.signaling.isCurrent(gen));
    try {
      await this.registerHubOnCloud(true, endpoints, task.signal);
      if (!current()) return false;
      this.published = true;
      this.publishedEndpointsKey = key;
      this.lastError = undefined;
      return true;
    } catch (e) {
      if (current()) {
        this.handlePublishError(e, token);
        if (gen !== undefined && this.creds && this.desiredPublish) this.signaling.scheduleReconnect(gen);
      }
      return false;
    } finally {
      if (this.registration === task) this.registration = undefined;
    }
  }

  private async startPublishing(endpoints: OfferEndpoints): Promise<void> {
    if (this.closed || !this.cloudUrl || !this.creds || !this.desiredPublish) return;
    const gen = this.signaling.resetForReconnect();
    if (!(await this.publishDirectory(endpoints, gen)) || !this.signaling.isCurrent(gen)) return;
    if (network) {
      await this.syncRtcListener(this.cloudUrl).catch((e) => this.o.logger(`cloud rtc publish: ${(e as Error).message}`));
      if (!this.signaling.isCurrent(gen) || this.closed || !this.creds || !this.desiredPublish) return;
    }
    this.o.audit.log(null, 'remote.publish', { endpoint: 'cloud', state: 'published', url: this.cloudUrl });
    await this.signaling.connect(gen);
  }

  private async handleReconnectTick(gen: number): Promise<void> {
    if (!this.signaling.isCurrent(gen) || this.closed || !this.desiredPublish || !this.creds) return;
    if (!this.published && !(await this.publishDirectory(this.o.offerEndpoints(), gen))) return;
    await this.signaling.connect(gen);
  }

  private async stopPublishing(unpublishRemote: boolean, reason: string): Promise<void> {
    this.cancelRegistration();
    this.pairing.retireWindow();
    this.signaling.stop(1000, reason);
    this.rtc.closeAll(reason);
    this.o.hublink.closeTransportKind('rtc', reason);
    const wasPublished = this.published;
    this.published = false;
    this.publishedEndpointsKey = '';
    this.rtc.clearTurn();
    const disabling = this.rtc.disableHelper();
    const unpublishRtc = this.syncRtcListener(undefined).catch((e) => this.o.logger(`cloud rtc unpublish: ${(e as Error).message}`));

    if (unpublishRemote && this.cloudUrl && this.creds) {
      await this.http
        .cloudJson(this.cloudUrl, `/v1/hubs/${encodeURIComponent(this.o.identity.hubId)}/publish`, {
          method: 'POST',
          token: this.creds.token,
          body: { published: false },
        })
        .catch(() => {});
    }
    await Promise.all([disabling, unpublishRtc]);
    if (wasPublished) {
      this.o.audit.log(null, 'remote.publish', { endpoint: 'cloud', state: 'stopped' });
    }
  }

  private handlePublishError(err: unknown, token?: string): void {
    if (err instanceof Fail && (err.code === 'unauthenticated' || err.code === 'upstream_unreachable')) {
      if (token && err.code === 'unauthenticated') this.account.rejected(token);
      this.lastError = RemoteErrorCode.CloudUnreachable;
    } else {
      this.lastError = RemoteErrorCode.CloudPublishFailed;
    }
    this.o.logger(`cloud publish: ${(err as Error).message}`);
    this.o.audit.log(null, 'remote.publish', { endpoint: 'cloud', state: 'failed', error: this.lastError });
    this.o.onStateChange();
  }
}
