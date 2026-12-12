// Hub Cloud connectivity, credentials, signaling WebSocket, WebRTC answerer
// bridge and Cloud QR pairing (docs/features/46-remote-mode.md).
//
// Connects both the headless Hub (`serve`) and Desktop built-in Hub (`desktop`)
// to any self-hosted or official Cloud server configured via `remote.cloud.url`
// with ZERO hardcoded Cloud URLs:
//   - Credentials stored atomically at `<data>/hub-cloud.json` (0600, refusing
//     symlinks) and bound strictly to the normalized Cloud URL.
//   - Device-code login flow (start + AbortController-backed background poll)
//     emitting `/ws` `{ t: 'access', kind: 'remote' }` updates on transitions.
//   - Hub registration (`PUT /v1/hubs/:hubId`), signaling ticket exchange, and
//     auto-reconnecting signaling WebSocket (`/v1/signal/:hubId`, `X-Signaling-Ticket`).
//   - Lazy Go/Pion WebRTC L0 helper (`RtcHelperManager`) handling incoming SDP
//     offers, ICE candidates and in-process ICE restarts, handing opened `rtc`
//     Transports straight into `HublinkServer.acceptTransport` for Noise IK.
//   - Bidirectional device revocation (Cloud signaling -> close RTC sessions +
//     local PairedDevices revoke; local PairedDevices revoke -> best-effort Cloud revoke).
//   - Cloud QR pairing lifecycle (`startCloudPair`, `getCloudPair`,
//     `confirmCloudPair` with local rollback on Cloud confirm failure).
//
// Node APIs only (no Bun.* / bun:*) so both Bun and Electron/Node run it.
import { VERSION } from '#shared/proto/agentproto/index.ts';
import { defaultRedactor } from '#shared/lib/redact.ts';
import type { DeviceClass } from '../access/index.ts';
import { Fail } from '../fail.ts';
import { loadCloudCredentials, removeCloudCredentials, saveCloudCredentials } from './cloud/credentials.ts';
import { CloudHttpClient, defaultWebSocketFactory } from './cloud/http.ts';
import { CloudDeviceLogin } from './cloud/login.ts';
import { CloudQrPairing } from './cloud/pairing.ts';
import { CloudRevocationSync } from './cloud/revocation.ts';
import { CloudRtcBridge } from './cloud/rtc.ts';
import { CloudSignalingClient } from './cloud/signaling.ts';
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  DEFAULT_PING_INTERVAL_MS,
  DEFAULT_RECONNECT_BASE_MS,
  DEFAULT_RECONNECT_MAX_MS,
  DEFAULT_RTC_OPEN_TIMEOUT_MS,
  MAX_CLOUD_DEVICE_MAP,
  directoryEndpoints,
  hubPubkeyBase64Url,
  sanitizeHubName,
  type CloudCredentials,
  type CloudDesiredConfig,
  type CloudPairStatusResult,
  type ConfirmCloudPairResult,
  type HubCloudActions,
  type HubCloudConnectorOptions,
  type StartCloudPairResult,
} from './cloud/types.ts';
import { normalizeCloudUrl } from './listen.ts';
import { RemoteErrorCode, type CloudLoginPending, type OfferEndpoints, type RemoteCloudStatus } from './remote-types.ts';

export { loadCloudCredentials, removeCloudCredentials, saveCloudCredentials } from './cloud/credentials.ts';
export { resolveRtcBinary } from './cloud/rtc.ts';
export {
  hubPubkeyBase64Url,
  type CloudCredentials,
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
  type HubCloudConnectorOptions,
  type StartCloudPairResult,
} from './cloud/types.ts';

export class HubCloudConnector implements HubCloudActions {
  private readonly o: HubCloudConnectorOptions;
  private readonly http: CloudHttpClient;
  private readonly login: CloudDeviceLogin;
  private readonly pairing: CloudQrPairing;
  private readonly rtc: CloudRtcBridge;
  private readonly revocation: CloudRevocationSync;
  private readonly signaling: CloudSignalingClient;

  private cloudUrl = '';
  private desiredPublish = false;
  private urlLocked = false;
  private creds: CloudCredentials | null = null;
  private disposeCredToken?: () => void;
  private published = false;
  private publishedEndpointsKey = '';
  private lastError?: RemoteErrorCode;
  private unsubRevoke?: () => void;
  private closed = false;

  constructor(opts: HubCloudConnectorOptions) {
    this.o = opts;
    const fetchImpl = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
    const createWs = opts.createWebSocket ?? defaultWebSocketFactory;
    const now = opts.now ?? (() => Date.now());
    const reconnectBaseMs = Math.max(10, opts.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS);
    const reconnectMaxMs = Math.max(reconnectBaseMs, opts.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS);
    const pingIntervalMs = Math.max(100, opts.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS);
    const rtcOpenTimeoutMs = Math.max(100, opts.rtcOpenTimeoutMs ?? DEFAULT_RTC_OPEN_TIMEOUT_MS);
    const httpTimeoutMs = Math.max(100, opts.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS);

    this.http = new CloudHttpClient(fetchImpl, httpTimeoutMs);

    if (opts.credentialsFile) {
      try {
        this.creds = loadCloudCredentials(opts.credentialsFile);
        if (this.creds?.token) this.disposeCredToken = defaultRedactor.register(this.creds.token, 'cloud:token');
      } catch (e) {
        opts.logger(`cloud credentials: ${(e as Error).message}`);
        this.creds = null;
      }
    }

    this.rtc = new CloudRtcBridge({
      hubId: opts.identity.hubId,
      hublink: opts.hublink,
      logger: opts.logger,
      http: this.http,
      now,
      rtcOpenTimeoutMs,
      rtcBin: opts.rtcBin,
      env: opts.env,
      execPath: opts.execPath,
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
      devices: opts.devices,
      audit: opts.audit,
      logger: opts.logger,
      http: this.http,
      getCloudUrl: () => this.cloudUrl,
      getCreds: () => this.creds,
      saveCredentials: (creds) => this.saveCredentials(creds),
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
      handlePublishError: (err) => this.handlePublishError(err),
      onReconnectTick: (gen) => this.handleReconnectTick(gen),
      onTurnCredentials: (turn) => this.rtc.setLastTurn(turn),
      onSignalingClosed: () => this.rtc.closeUnopened('signaling_closed'),
      onPeerLeft: (peerId, deviceId, reason, isRevoked) => this.rtc.handlePeerLeft(peerId, deviceId, reason, isRevoked),
      onRevoked: (deviceId, reason) => {
        if (deviceId) {
          this.rtc.closeForCloudDevice(deviceId, reason);
          if (reason === 'device_revoked') {
            this.revocation.revokeLocalDeviceForCloudDevice(deviceId);
          }
        } else {
          this.rtc.closeAll(reason);
        }
      },
      onOffer: (fromPeerId, sessionId, sdp, fromDeviceId) => {
        void this.rtc.handleIncomingOffer(fromPeerId, sessionId, sdp, fromDeviceId);
      },
      onIce: (fromPeerId, sessionId, cand) => this.rtc.handleIncomingIce(fromPeerId, sessionId, cand),
      onStateChange: opts.onStateChange,
    });

    this.login = new CloudDeviceLogin({
      hubId: opts.identity.hubId,
      hubName: opts.hubName,
      offerEndpoints: opts.offerEndpoints,
      audit: opts.audit,
      http: this.http,
      now,
      isClosed: () => this.closed,
      getCloudUrl: () => this.cloudUrl,
      requireConfiguredUrl: () => this.requireConfiguredUrl(),
      getDesiredPublish: () => this.desiredPublish,
      saveCredentials: (creds) => this.saveCredentials(creds),
      setLastError: (err) => {
        this.lastError = err;
      },
      startPublishing: (endpoints) => this.startPublishing(endpoints),
      onStateChange: opts.onStateChange,
    });

    this.pairing = new CloudQrPairing({
      identity: opts.identity,
      devices: opts.devices,
      access: opts.access,
      audit: opts.audit,
      logger: opts.logger,
      http: this.http,
      now,
      offerEndpoints: opts.offerEndpoints,
      isClosed: () => this.closed,
      getDesiredPublish: () => this.desiredPublish,
      requireSignedIn: () => this.requireSignedIn(),
      registerHubOnCloud: (published, endpoints) => this.registerHubOnCloud(published, endpoints),
      rememberCloudDeviceMapping: (pubkeyHex, cloudDeviceId) => this.rememberCloudDeviceMapping(pubkeyHex, cloudDeviceId),
      withSuppressedRevoke: (deviceId, fn) => this.revocation.withSuppressedRevoke(deviceId, fn),
      onStateChange: opts.onStateChange,
    });

    // Local PairedDevices revoke: close matching RTC sessions and best-effort notify Cloud.
    this.unsubRevoke = opts.devices.onRevoke((dev) => {
      this.revocation.handleLocalDeviceRevoked(dev);
    });
  }

  /** Applies desired Cloud settings from HubPublisher (`remote.cloud.url`, `remote.cloud.publish`). */
  async reconcile(cfg: CloudDesiredConfig): Promise<void> {
    if (this.closed) return;
    const nextUrl = cfg.url ? normalizeCloudUrl(cfg.url) : '';
    const urlChanged = nextUrl !== this.cloudUrl;
    this.urlLocked = cfg.locked;

    if (urlChanged) {
      this.cloudUrl = nextUrl;
      this.login.cancel(false);
      // Clearing or changing remote.cloud.url invalidates credentials bound to another URL.
      if (this.creds && (!nextUrl || normalizeCloudUrl(this.creds.url) !== nextUrl)) {
        this.clearCredentials();
      }
      await this.stopPublishing(false, 'cloud_url_changed');
      this.lastError = undefined;
    } else if (!nextUrl && this.creds) {
      // Initial start with empty cloudUrl invalidates stale credentials on disk.
      this.clearCredentials();
    } else if (nextUrl && this.creds && normalizeCloudUrl(this.creds.url) !== nextUrl) {
      // Initial start where on-disk credentials belong to a different URL.
      this.clearCredentials();
    }

    this.desiredPublish = cfg.publish;

    if (!this.cloudUrl || !this.creds || !this.desiredPublish) {
      if (this.published || this.signaling.hasSocketOrReconnect) {
        const shouldUnpublish = Boolean(this.cloudUrl && this.creds && this.published);
        await this.stopPublishing(shouldUnpublish, 'cloud_disabled');
      }
      return;
    }

    const endpointsKey = this.directoryKey(cfg.endpoints);
    if (this.published && (this.signaling.isConnected || this.signaling.hasSocket) && endpointsKey === this.publishedEndpointsKey) {
      return;
    }
    if (this.published && this.signaling.isConnected && endpointsKey !== this.publishedEndpointsKey) {
      // Update published endpoints without tearing down signaling WS.
      try {
        await this.registerHubOnCloud(true, cfg.endpoints);
        this.publishedEndpointsKey = endpointsKey;
        this.lastError = undefined;
      } catch (e) {
        this.handlePublishError(e);
      }
      return;
    }

    // Start publishing & connect signaling WebSocket.
    await this.startPublishing(cfg.endpoints);
  }

  /** Returns the Cloud section of RemoteStatus (never exposes bearer tokens or device codes). */
  status(): RemoteCloudStatus {
    const signedIn = Boolean(this.cloudUrl && this.creds && normalizeCloudUrl(this.creds.url) === this.cloudUrl);
    const pendingLogin = this.login.pending;
    return {
      url: this.cloudUrl,
      locked: this.urlLocked,
      publish: this.desiredPublish,
      signedIn,
      ...(signedIn && this.creds ? { user: { ...this.creds.user } } : {}),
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
    if (!this.cloudUrl || !this.creds || normalizeCloudUrl(this.creds.url) !== this.cloudUrl) return null;
    return { url: `${this.cloudUrl}/v1/push/relay`, token: this.creds.token };
  }

  /** Starts the Cloud device-code login flow and polls in the background until approved, denied, expired or cancelled. */
  startLogin(): Promise<CloudLoginPending> {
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
    const wasPublished = this.published;
    this.lastError = undefined;

    // Best-effort remote unpublish and session logout before clearing credentials.
    if (prev) {
      const base = normalizeCloudUrl(prev.url);
      if (wasPublished) {
        await this.http
          .cloudJson(base, `/v1/hubs/${encodeURIComponent(this.o.identity.hubId)}/publish`, {
            method: 'POST',
            token: prev.token,
            body: { published: false },
          })
          .catch(() => {});
      }
      await this.http
        .cloudJson(base, '/api/auth/logout', {
          method: 'POST',
          token: prev.token,
        })
        .catch(() => {});
    }

    this.clearCredentials();
    await this.stopPublishing(false, 'cloud_signed_out');
    this.o.audit.log(null, 'remote.publish', { endpoint: 'cloud', state: 'signed_out' });
    this.o.onStateChange();
  }

  /** Creates a Cloud QR pairing session (v1 payload) for pairing a Mobile PWA or remote client. */
  startCloudPair(opts: { user?: string; deviceClass?: DeviceClass } = {}): Promise<StartCloudPairResult> {
    return this.pairing.startCloudPair(opts);
  }

  /** Fetches the current status of a Cloud QR pairing session and computes the claimed device's key fingerprint. */
  getCloudPair(sessionId: string): Promise<CloudPairStatusResult> {
    return this.pairing.getCloudPair(sessionId);
  }

  /** Confirms a claimed Cloud QR pairing session: registers the device locally in PairedDevices
   * (creating `owner` if needed, audited `via: 'cloud_qr'`), then confirms on Cloud, rolling back
   * local registration cleanly if Cloud confirmation fails. */
  confirmCloudPair(
    sessionId: string,
    opts: { user?: string; deviceClass?: DeviceClass; expectedDevicePubkey?: string; confirmedBy?: string } = {},
  ): Promise<ConfirmCloudPairResult> {
    return this.pairing.confirmCloudPair(sessionId, opts);
  }

  /** Stops all timers, signaling WebSocket, RTC sessions and helper cleanly on Hub shutdown. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.disposeCredToken?.();
    this.disposeCredToken = undefined;
    this.unsubRevoke?.();
    this.unsubRevoke = undefined;
    this.login.cancel(false);
    this.signaling.stop(1000, 'server_shutdown');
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
    this.creds = null;
    this.disposeCredToken?.();
    this.disposeCredToken = undefined;
    try {
      removeCloudCredentials(this.o.credentialsFile);
    } catch (e) {
      this.o.logger(`cloud credentials cleanup: ${(e as Error).message}`);
    }
  }

  private saveCredentials(creds: CloudCredentials): void {
    this.creds = creds;
    this.disposeCredToken?.();
    this.disposeCredToken = creds.token ? defaultRedactor.register(creds.token, 'cloud:token') : undefined;
    if (this.o.credentialsFile) {
      saveCloudCredentials(this.o.credentialsFile, creds);
    }
  }

  private rememberCloudDeviceMapping(pubkeyHex: string, cloudDeviceId: string): void {
    if (!this.creds) return;
    const prev = this.creds.cloudDevices ?? {};
    const entries = Object.entries(prev).filter(([k]) => k !== pubkeyHex);
    entries.push([pubkeyHex, cloudDeviceId]);
    while (entries.length > MAX_CLOUD_DEVICE_MAP) entries.shift();
    const updated: CloudCredentials = {
      ...this.creds,
      cloudDevices: Object.fromEntries(entries),
    };
    try {
      this.saveCredentials(updated);
    } catch (e) {
      this.o.logger(`cloud credentials save: ${(e as Error).message}`);
    }
  }

  /** What the Cloud's directory has of the hub that settings change: its
   * endpoints and its name (a change of either registers it again). */
  private directoryKey(endpoints: OfferEndpoints): string {
    return JSON.stringify([directoryEndpoints(endpoints), sanitizeHubName(this.o.hubName(), this.o.identity.hubId)]);
  }

  private async registerHubOnCloud(published: boolean, endpoints: OfferEndpoints): Promise<void> {
    const { url, creds } = this.requireSignedIn();
    const candidates = directoryEndpoints(endpoints);
    await this.http.cloudJson(url, `/v1/hubs/${encodeURIComponent(this.o.identity.hubId)}`, {
      method: 'PUT',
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

  private async startPublishing(endpoints: OfferEndpoints): Promise<void> {
    if (this.closed || !this.cloudUrl || !this.creds || !this.desiredPublish) return;
    const gen = this.signaling.resetForReconnect();

    try {
      await this.registerHubOnCloud(true, endpoints);
      if (!this.signaling.isCurrent(gen) || this.closed) return;
      this.published = true;
      this.publishedEndpointsKey = this.directoryKey(endpoints);
      this.lastError = undefined;
      this.o.audit.log(null, 'remote.publish', { endpoint: 'cloud', state: 'published', url: this.cloudUrl });
    } catch (e) {
      if (!this.signaling.isCurrent(gen) || this.closed) return;
      this.handlePublishError(e);
      if (this.creds && this.desiredPublish) this.signaling.scheduleReconnect(gen);
      return;
    }

    await this.signaling.connect(gen);
  }

  private async handleReconnectTick(gen: number): Promise<void> {
    if (!this.published) {
      try {
        await this.registerHubOnCloud(true, this.o.offerEndpoints());
        if (!this.signaling.isCurrent(gen) || this.closed) return;
        this.published = true;
        this.publishedEndpointsKey = this.directoryKey(this.o.offerEndpoints());
      } catch (e) {
        if (!this.signaling.isCurrent(gen) || this.closed) return;
        this.handlePublishError(e);
        if (this.creds && this.desiredPublish) this.signaling.scheduleReconnect(gen);
        return;
      }
    }
    await this.signaling.connect(gen);
  }

  private async stopPublishing(unpublishRemote: boolean, reason: string): Promise<void> {
    this.signaling.stop(1000, reason);
    this.rtc.closeAll(reason);
    this.o.hublink.closeTransportKind('rtc', reason);
    await this.rtc.disableHelper();

    const wasPublished = this.published;
    this.published = false;
    this.publishedEndpointsKey = '';
    this.rtc.clearTurn();

    if (unpublishRemote && this.cloudUrl && this.creds) {
      await this.http
        .cloudJson(this.cloudUrl, `/v1/hubs/${encodeURIComponent(this.o.identity.hubId)}/publish`, {
          method: 'POST',
          token: this.creds.token,
          body: { published: false },
        })
        .catch(() => {});
    }
    if (wasPublished) {
      this.o.audit.log(null, 'remote.publish', { endpoint: 'cloud', state: 'stopped' });
    }
  }

  private handlePublishError(err: unknown): void {
    if (err instanceof Fail && err.code === 'unauthenticated') {
      this.lastError = RemoteErrorCode.CloudAuthExpired;
      this.clearCredentials();
    } else if (err instanceof Fail && err.code === 'upstream_unreachable') {
      this.lastError = RemoteErrorCode.CloudUnreachable;
    } else {
      this.lastError = RemoteErrorCode.CloudPublishFailed;
    }
    this.o.logger(`cloud publish: ${(err as Error).message}`);
    this.o.audit.log(null, 'remote.publish', { endpoint: 'cloud', state: 'failed', error: this.lastError });
    this.o.onStateChange();
  }
}
