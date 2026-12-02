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
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { WebSocket as WsWebSocket, type RawData } from 'ws';
import { env as brandEnv, SLUG } from '#shared/lib/brand.ts';
import type { Logger } from '#shared/lib/log.ts';
import { VERSION } from '#shared/proto/agentproto/index.ts';
import { keyFingerprint, PairingErrorCode } from '#shared/proto/hublink/pairing.ts';
import { RtcHelperManager, type RtcSessionOptions, type RtcTransport } from '#shared/proto/hublink-transports/rtc.ts';
import type { RtcIceCandidate, RtcIceServer } from '#shared/proto/hublink-transports/rtcProto.ts';
import { isDeviceClass, OWNER_USER, validUserId, type Access, type DeviceClass } from '../access/index.ts';
import type { Audit } from '../audit.ts';
import { normalizeX25519Pubkey, pubkeyHexToBytes, type HubIdentity, type PairedDevice, type PairedDevices } from '../devices/index.ts';
import { Fail } from '../fail.ts';
import { cloudUrlRefusal, isLoopbackCloudUrl, normalizeCloudUrl } from './listen.ts';
import {
  RemoteErrorCode,
  type CloudLoginPending,
  type OfferEndpoints,
  type RemoteCloudStatus,
  type RemoteCloudUser,
} from './remote-types.ts';
import type { HublinkServer } from './server.ts';

/** Standard fetch-compatible signature for offline testing injection. */
export type CloudFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Minimal WebSocket client contract matching browser/ws APIs for offline tests. */
export interface CloudWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: string | Uint8Array | ArrayBuffer }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
}

export interface CloudWebSocketOptions {
  readonly headers?: Record<string, string>;
}

export type CloudWebSocketFactory = (url: string, options?: CloudWebSocketOptions) => CloudWebSocketLike;

/** Minimal RTC helper interface satisfied directly by RtcHelperManager (injectable in tests). */
export interface CloudRtcHelper {
  readonly isEnabled: boolean;
  readonly isRunning: boolean;
  setEnabled(enabled: boolean): Promise<void>;
  openSession(opts: RtcSessionOptions): Promise<RtcTransport>;
  shutdown(reason?: string): Promise<void>;
}

/** Persisted Cloud credentials at `<data>/hub-cloud.json` (mode 0600). */
export interface CloudCredentials {
  readonly url: string;
  readonly token: string;
  readonly user: RemoteCloudUser;
  readonly savedAt: number;
  /** Optional map of canonical 64-char hex local device pubkey -> cloud deviceId. */
  readonly cloudDevices?: Readonly<Record<string, string>>;
}

export interface CloudEndpointCandidate {
  readonly kind: 'wss' | 'rtc' | 'lan';
  readonly url?: string;
  readonly certPin?: string;
  readonly priority: number;
}

export interface CloudQrPayload {
  readonly v: 1;
  readonly sessionId: string;
  readonly hubId: string;
  readonly hubPubkey: string;
  readonly credential: string;
  readonly challenge: string;
  readonly expiresAt: number;
  readonly directEndpoints?: readonly CloudEndpointCandidate[];
}

export interface CloudPairingSessionInfo {
  readonly id: string;
  readonly hubId: string;
  readonly status: 'open' | 'claimed' | 'confirmed' | 'expired' | 'cancelled';
  readonly claimedDeviceId: string | null;
  readonly claimedDevicePubkey: string | null;
  readonly claimedDeviceClass: DeviceClass | null;
  readonly claimedDeviceName: string | null;
  readonly claimedPopVerified: boolean;
  readonly confirmedDeviceId: string | null;
  readonly expiresAt: number;
}

export interface StartCloudPairResult {
  readonly sessionId: string;
  readonly qrPayload: CloudQrPayload;
  readonly qrText: string;
  readonly expiresAt: number;
}

export interface CloudPairStatusResult {
  readonly sessionId: string;
  readonly status: CloudPairingSessionInfo['status'];
  readonly deviceName?: string;
  readonly fingerprint?: string;
  readonly devicePubkey?: string;
  readonly deviceClass?: DeviceClass;
  readonly expiresAt: number;
}

export interface ConfirmCloudPairResult {
  readonly device: PairedDevice;
  readonly session: CloudPairingSessionInfo;
}

/** Actions exposed to HTTP routes (`/api/remote/cloud/*`). */
export interface HubCloudActions {
  startLogin(): Promise<CloudLoginPending>;
  cancelLogin(): void;
  logout(): Promise<void>;
  startCloudPair(opts?: { user?: string; deviceClass?: DeviceClass }): Promise<StartCloudPairResult>;
  getCloudPair(sessionId: string): Promise<CloudPairStatusResult>;
  confirmCloudPair(
    sessionId: string,
    opts?: { user?: string; deviceClass?: DeviceClass; expectedDevicePubkey?: string; confirmedBy?: string },
  ): Promise<ConfirmCloudPairResult>;
}

export interface CloudDesiredConfig {
  readonly url: string;
  readonly publish: boolean;
  readonly locked: boolean;
  readonly endpoints: OfferEndpoints;
}

export interface HubCloudConnectorOptions {
  readonly hublink: HublinkServer;
  readonly identity: HubIdentity;
  readonly devices: PairedDevices;
  readonly access: Access;
  readonly audit: Audit;
  readonly logger: Logger;
  /** Path to `<data>/hub-cloud.json` ('' for in-memory only). */
  readonly credentialsFile: string;
  /** Optional explicit path to the Go/Pion WebRTC helper binary. */
  readonly rtcBin?: string;
  /** Returns the hub's display name (e.g. hostname). */
  readonly hubName: () => string;
  /** Returns current direct offer endpoints (trusted WSS endpoints included in cloud registration & QR). */
  readonly offerEndpoints: () => OfferEndpoints;
  /** Notifies listeners (e.g. Access.notify('remote')) when cloud state changes. */
  readonly onStateChange: () => void;
  readonly platform?: NodeJS.Platform;
  readonly execPath?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: CloudFetch;
  readonly createWebSocket?: CloudWebSocketFactory;
  readonly rtcHelper?: CloudRtcHelper;
  readonly now?: () => number;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly pingIntervalMs?: number;
  readonly rtcOpenTimeoutMs?: number;
  readonly httpTimeoutMs?: number;
}

interface TurnCredentials {
  readonly urls: string[];
  readonly username: string;
  readonly credential: string;
  readonly ttlSeconds: number;
  readonly expiresAt: number;
}

interface SignalPeerInfo {
  readonly peerId: string;
  readonly deviceId: string | null;
  readonly deviceClass: DeviceClass | null;
  readonly leaseId: string | null;
}

interface ActiveRtcPeer {
  readonly key: string;
  readonly peerId: string;
  readonly sessionId: string;
  cloudDeviceId: string | null;
  transport?: RtcTransport;
  remoteDescSet: boolean;
  opened: boolean;
  closed: boolean;
  readonly pendingIce: RtcIceCandidate[];
  opChain: Promise<void>;
}

interface PendingCloudPairMeta {
  readonly sessionId: string;
  readonly user: string;
  readonly deviceClass: DeviceClass;
  readonly expiresAt: number;
}

const WS_OPEN = 1;
const MAX_RTC_SESSIONS = 16;
const MAX_PENDING_ICE = 64;
const MAX_PENDING_PAIR_CACHE = 32;
const MAX_CLOUD_DEVICE_MAP = 128;
const DEFAULT_RECONNECT_BASE_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_PING_INTERVAL_MS = 30_000;
const DEFAULT_RTC_OPEN_TIMEOUT_MS = 30_000;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const REVOCATION_REASONS = new Set(['device_revoked', 'pairing_revoked', 'account_disabled', 'lease_revoked', 'user_disabled']);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function hubSignalingWsUrl(baseUrl: string, hubId: string): string {
  const norm = normalizeCloudUrl(baseUrl);
  const u = new URL(norm);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  const prefix = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '');
  u.pathname = `${prefix}/v1/signal/${encodeURIComponent(hubId)}`;
  return u.toString();
}

function defaultWebSocketFactory(url: string, options?: CloudWebSocketOptions): CloudWebSocketLike {
  const ws = options?.headers ? new WsWebSocket(url, { headers: options.headers }) : new WsWebSocket(url);
  const adapter: CloudWebSocketLike = {
    get readyState() {
      return ws.readyState;
    },
    send(data: string) {
      ws.send(data);
    },
    close(code?: number, reason?: string) {
      try {
        if (code !== undefined) ws.close(code, reason);
        else ws.close();
      } catch {
        // ignore close on already-closing socket
      }
    },
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
  };
  ws.on('open', () => adapter.onopen?.());
  ws.on('message', (data) => adapter.onmessage?.({ data: rawDataToString(data) }));
  ws.on('error', (err) => adapter.onerror?.(err));
  ws.on('close', (code, reason) => adapter.onclose?.({ code, reason: reason.toString('utf8') }));
  return adapter;
}

/** Resolves the Go/Pion WebRTC helper binary (`<slug>-rtc[.exe]`) in priority order:
 * 1. Injected `rtcBin` option
 * 2. `${ENV_PREFIX}RTC_BIN` environment variable
 * 3. Sibling of the hub executable
 * 4. `dist/webrtc/<slug>-rtc[.exe]` relative to cwd (or parent of cwd)
 */
export function resolveRtcBinary(opts: {
  readonly rtcBin?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly execPath?: string;
  readonly cwd?: string;
  readonly platform?: NodeJS.Platform;
  readonly exists?: (path: string) => boolean;
}): string | undefined {
  const explicit = opts.rtcBin?.trim();
  if (explicit) return explicit;
  const fromEnv = opts.env?.[brandEnv('RTC_BIN')]?.trim();
  if (fromEnv) return fromEnv;

  const platform = opts.platform ?? process.platform;
  const ext = platform === 'win32' ? '.exe' : '';
  const binName = `${SLUG}-rtc${ext}`;
  const exists = opts.exists ?? existsSync;

  const execPath = opts.execPath ?? process.execPath;
  if (execPath) {
    const sibling = join(dirname(execPath), binName);
    if (exists(sibling)) return sibling;
  }

  const cwd = opts.cwd ?? process.cwd();
  for (const candidate of [join(cwd, 'dist', 'webrtc', binName), join(cwd, '..', 'dist', 'webrtc', binName)]) {
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

interface PersistedCloudFile {
  version?: 1;
  url: string;
  token: string;
  user: {
    id: string;
    username: string;
    email?: string | null;
    displayName?: string | null;
  };
  savedAt: number;
  cloudDevices?: Record<string, string>;
}

/** Loads persisted Cloud credentials from `filePath` (refuses symlinks, enforces mode 0600). */
export function loadCloudCredentials(filePath: string): CloudCredentials | null {
  if (!filePath) return null;
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile()) throw new Error(`${filePath}: not a regular file`);
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    chmodSync(filePath, 0o600);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (e) {
    throw new Error(`${filePath}: invalid JSON: ${(e as Error).message}`);
  }
  if (!isRecord(parsed)) throw new Error(`${filePath}: expected JSON object`);
  const d = parsed as Partial<PersistedCloudFile>;
  if (d.version !== undefined && d.version !== 1) throw new Error(`${filePath}: unsupported credentials version ${String(d.version)}`);
  if (typeof d.url !== 'string' || !d.url.trim() || cloudUrlRefusal(d.url.trim())) {
    throw new Error(`${filePath}: invalid cloud url`);
  }
  if (typeof d.token !== 'string' || !d.token.trim()) {
    throw new Error(`${filePath}: invalid token`);
  }
  if (!isRecord(d.user) || typeof d.user.id !== 'string' || !d.user.id || typeof d.user.username !== 'string' || !d.user.username) {
    throw new Error(`${filePath}: invalid user`);
  }
  const savedAt = typeof d.savedAt === 'number' && Number.isFinite(d.savedAt) ? d.savedAt : Date.now();
  const cloudDevices: Record<string, string> = {};
  if (isRecord(d.cloudDevices)) {
    for (const [k, v] of Object.entries(d.cloudDevices)) {
      const hex = normalizeX25519Pubkey(k);
      if (hex && typeof v === 'string' && v.trim()) {
        cloudDevices[hex] = v.trim();
      }
    }
  }
  return {
    url: normalizeCloudUrl(d.url),
    token: d.token,
    user: {
      id: d.user.id,
      username: d.user.username,
      email: typeof d.user.email === 'string' ? d.user.email : null,
      displayName: typeof d.user.displayName === 'string' ? d.user.displayName : null,
    },
    savedAt,
    ...(Object.keys(cloudDevices).length > 0 ? { cloudDevices } : {}),
  };
}

/** Saves Cloud credentials atomically with mode 0600, refusing symlinks. */
export function saveCloudCredentials(filePath: string, creds: CloudCredentials): void {
  if (!filePath) return;
  const existing = lstatSync(filePath, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) {
    throw new Error(`${filePath}: refusing to overwrite non-regular file`);
  }
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.hub-cloud-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  const payload: PersistedCloudFile = {
    version: 1,
    url: normalizeCloudUrl(creds.url),
    token: creds.token,
    user: {
      id: creds.user.id,
      username: creds.user.username,
      email: creds.user.email,
      displayName: creds.user.displayName,
    },
    savedAt: creds.savedAt,
    ...(creds.cloudDevices && Object.keys(creds.cloudDevices).length > 0 ? { cloudDevices: { ...creds.cloudDevices } } : {}),
  };
  let fd = -1;
  try {
    fd = openSync(tmp, 'wx', 0o600);
    writeSync(fd, JSON.stringify(payload, null, 2) + '\n', 0, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;
    if (process.platform !== 'win32') chmodSync(tmp, 0o600);
    renameSync(tmp, filePath);
    if (process.platform !== 'win32') chmodSync(filePath, 0o600);
  } catch (err) {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/** Removes persisted Cloud credentials file when present (refuses symlinks). */
export function removeCloudCredentials(filePath: string): void {
  if (!filePath) return;
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isFile()) throw new Error(`${filePath}: refusing to remove non-regular file`);
  unlinkSync(filePath);
}

/** Formats the hub's 32-byte X25519 static public key as unpadded base64url for Cloud APIs. */
export function hubPubkeyBase64Url(identity: HubIdentity): string {
  return Buffer.from(identity.staticKeyPair.publicKey).toString('base64url');
}

function sanitizeHubName(name: string, fallback: string): string {
  const cleaned = name
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .trim()
    .slice(0, 64);
  return cleaned || fallback.slice(0, 64);
}

/** Builds trusted WSS direct endpoints (no self-signed SPKI pin) from OfferEndpoints. */
function trustedWssEndpoints(endpoints: OfferEndpoints): CloudEndpointCandidate[] {
  const out: CloudEndpointCandidate[] = [];
  for (const ep of endpoints.wss ?? []) {
    if (ep.pin) continue;
    out.push({ kind: 'wss', url: ep.url, priority: 10 + out.length });
  }
  return out;
}

/** Builds the endpoint candidate list published to Cloud hub directory (trusted WSS + WebRTC). */
function directoryEndpoints(endpoints: OfferEndpoints): CloudEndpointCandidate[] {
  const trusted = trustedWssEndpoints(endpoints);
  return [...trusted, { kind: 'rtc', priority: 100 }];
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    (timer as { unref?: () => void }).unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class HubCloudConnector implements HubCloudActions {
  private readonly o: HubCloudConnectorOptions;
  private readonly fetchImpl: CloudFetch;
  private readonly createWs: CloudWebSocketFactory;
  private readonly now: () => number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly pingIntervalMs: number;
  private readonly rtcOpenTimeoutMs: number;
  private readonly httpTimeoutMs: number;

  private rtcHelper?: CloudRtcHelper;
  private readonly rtcHelperInjected: boolean;

  private cloudUrl = '';
  private desiredPublish = false;
  private urlLocked = false;
  private creds: CloudCredentials | null = null;
  private pendingLogin?: CloudLoginPending;
  private loginAbort?: AbortController;

  private published = false;
  private publishedEndpointsKey = '';
  private connected = false;
  private lastError?: RemoteErrorCode;
  private connectGen = 0;
  private reconnectAttempts = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private pingTimer?: ReturnType<typeof setInterval>;
  private ws?: CloudWebSocketLike;
  private lastTurn?: TurnCredentials;

  private readonly peers = new Map<string, SignalPeerInfo>();
  private readonly rtcPeers = new Map<string, ActiveRtcPeer>();
  private readonly pendingPairs = new Map<string, PendingCloudPairMeta>();
  private readonly confirming = new Set<string>();
  private readonly rollingBackDevices = new Set<string>();
  private unsubRevoke?: () => void;
  private closed = false;

  constructor(opts: HubCloudConnectorOptions) {
    this.o = opts;
    this.fetchImpl = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.createWs = opts.createWebSocket ?? defaultWebSocketFactory;
    this.now = opts.now ?? (() => Date.now());
    this.reconnectBaseMs = Math.max(10, opts.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS);
    this.reconnectMaxMs = Math.max(this.reconnectBaseMs, opts.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS);
    this.pingIntervalMs = Math.max(100, opts.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS);
    this.rtcOpenTimeoutMs = Math.max(100, opts.rtcOpenTimeoutMs ?? DEFAULT_RTC_OPEN_TIMEOUT_MS);
    this.httpTimeoutMs = Math.max(100, opts.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS);

    if (opts.rtcHelper) {
      this.rtcHelper = opts.rtcHelper;
      this.rtcHelperInjected = true;
    } else {
      this.rtcHelperInjected = false;
    }

    if (opts.credentialsFile) {
      try {
        this.creds = loadCloudCredentials(opts.credentialsFile);
      } catch (e) {
        opts.logger(`cloud credentials: ${(e as Error).message}`);
        this.creds = null;
      }
    }

    // Local PairedDevices revoke: close matching RTC sessions and best-effort notify Cloud.
    this.unsubRevoke = opts.devices.onRevoke((dev) => {
      this.handleLocalDeviceRevoked(dev);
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
      this.cancelLoginInternal(false);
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
      if (this.published || this.ws || this.reconnectTimer) {
        const shouldUnpublish = Boolean(this.cloudUrl && this.creds && this.published);
        await this.stopPublishing(shouldUnpublish, 'cloud_disabled');
      }
      return;
    }

    const endpointsKey = JSON.stringify(directoryEndpoints(cfg.endpoints));
    if (this.published && (this.connected || this.ws) && endpointsKey === this.publishedEndpointsKey) {
      return;
    }
    if (this.published && this.connected && endpointsKey !== this.publishedEndpointsKey) {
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
    return {
      url: this.cloudUrl,
      locked: this.urlLocked,
      publish: this.desiredPublish,
      signedIn,
      ...(signedIn && this.creds ? { user: { ...this.creds.user } } : {}),
      ...(this.pendingLogin ? { pendingLogin: { ...this.pendingLogin } } : {}),
      published: this.published,
      connected: this.connected,
      activeSessions: this.rtcPeers.size,
      rtcAvailable: this.rtcHelperInjected || Boolean(this.resolveRtcBin()),
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  /** Starts the Cloud device-code login flow and polls in the background until approved, denied, expired or cancelled. */
  async startLogin(): Promise<CloudLoginPending> {
    if (this.closed) throw new Fail('unavailable', 503, 'hub is shutting down');
    const url = this.requireConfiguredUrl();
    // Cancel any previous pending login cleanly before starting a new one.
    this.cancelLoginInternal(false);
    this.lastError = undefined;

    const clientName = sanitizeHubName(this.o.hubName(), this.o.identity.hubId);
    const res = await this.cloudJson<{
      device_code?: unknown;
      user_code?: unknown;
      verification_url?: unknown;
      verification_url_complete?: unknown;
      interval?: unknown;
      expires_in?: unknown;
    }>(url, '/api/device-code/start', {
      method: 'POST',
      body: { client_name: clientName, device_class: 'desktop' },
    });

    const deviceCode = typeof res.device_code === 'string' ? res.device_code.trim() : '';
    const userCode = typeof res.user_code === 'string' ? res.user_code.trim() : '';
    const verificationUrl = typeof res.verification_url === 'string' ? res.verification_url.trim() : '';
    const verificationUrlComplete =
      typeof res.verification_url_complete === 'string' && res.verification_url_complete.trim()
        ? res.verification_url_complete.trim()
        : verificationUrl;
    const intervalSec = typeof res.interval === 'number' && Number.isFinite(res.interval) ? res.interval : 5;
    const expiresInSec = typeof res.expires_in === 'number' && Number.isFinite(res.expires_in) ? res.expires_in : 600;

    if (!deviceCode || !userCode || !verificationUrl || !this.isSafeVerificationUrl(verificationUrl)) {
      throw new Fail('upstream_error', 502, 'cloud server returned an invalid device-code response');
    }
    if (!this.isSafeVerificationUrl(verificationUrlComplete)) {
      throw new Fail('upstream_error', 502, 'cloud server returned an invalid verification URL');
    }

    const expiresAt = this.now() + Math.max(10, Math.min(3600, Math.floor(expiresInSec))) * 1000;
    const intervalMs = Math.max(50, Math.min(60_000, Math.floor(intervalSec * 1000)));
    const pending: CloudLoginPending = {
      userCode,
      verificationUrl,
      verificationUrlComplete,
      expiresAt,
    };

    const ac = new AbortController();
    this.loginAbort = ac;
    this.pendingLogin = pending;
    this.o.onStateChange();

    void this.pollDeviceCodeLoop(url, deviceCode, intervalMs, expiresAt, ac.signal);
    return { ...pending };
  }

  /** Cancels any pending device-code login flow. */
  cancelLogin(): void {
    this.cancelLoginInternal(true);
  }

  /** Signs out of Cloud (best-effort remote logout), clears local credentials and stops publishing. */
  async logout(): Promise<void> {
    this.cancelLoginInternal(false);
    const prev = this.creds;
    const wasPublished = this.published;
    this.lastError = undefined;

    // Best-effort remote unpublish and session logout before clearing credentials.
    if (prev) {
      const base = normalizeCloudUrl(prev.url);
      if (wasPublished) {
        await this.cloudJson(base, `/v1/hubs/${encodeURIComponent(this.o.identity.hubId)}/publish`, {
          method: 'POST',
          token: prev.token,
          body: { published: false },
        }).catch(() => {});
      }
      await this.cloudJson(base, '/api/auth/logout', {
        method: 'POST',
        token: prev.token,
      }).catch(() => {});
    }

    this.clearCredentials();
    await this.stopPublishing(false, 'cloud_signed_out');
    this.o.audit.log(null, 'remote.publish', { endpoint: 'cloud', state: 'signed_out' });
    this.o.onStateChange();
  }

  /** Creates a Cloud QR pairing session (v1 payload) for pairing a Mobile PWA or remote client. */
  async startCloudPair(opts: { user?: string; deviceClass?: DeviceClass } = {}): Promise<StartCloudPairResult> {
    if (this.closed) throw new Fail('unavailable', 503, 'hub is shutting down');
    const { url, creds } = this.requireSignedIn();
    const user = (opts.user ?? OWNER_USER).trim();
    if (!validUserId(user)) throw new Fail('invalid', 400, 'invalid user id');
    const deviceClass: DeviceClass = opts.deviceClass ?? 'mobile';
    if (!isDeviceClass(deviceClass)) throw new Fail('invalid', 400, 'invalid device class');

    // Verify target user exists (or is 'owner') and is not disabled.
    const existingUser = this.o.access.getUser(user);
    if (existingUser?.disabled) throw new Fail('user_disabled', 400, `user ${user} is disabled`);
    if (!existingUser && user !== OWNER_USER) throw new Fail('unknown_user', 404, `unknown user ${user}`);

    // Ensure Hub exists in Cloud directory before creating a pairing session.
    const currentEndpoints = this.o.offerEndpoints();
    await this.registerHubOnCloud(this.desiredPublish, currentEndpoints);

    const direct = trustedWssEndpoints(currentEndpoints);
    const created = await this.cloudJson<{
      session?: unknown;
      credential?: unknown;
      qrPayload?: unknown;
    }>(url, '/v1/pairing/sessions', {
      method: 'POST',
      token: creds.token,
      body: {
        hubId: this.o.identity.hubId,
        ...(direct.length > 0 ? { directEndpoints: direct } : {}),
      },
    });

    const qr = this.parseQrPayload(created.qrPayload);
    const qrText = JSON.stringify(qr);

    this.prunePendingPairs();
    if (this.pendingPairs.size >= MAX_PENDING_PAIR_CACHE) {
      const oldest = this.pendingPairs.keys().next().value;
      if (oldest) this.pendingPairs.delete(oldest);
    }
    this.pendingPairs.set(qr.sessionId, {
      sessionId: qr.sessionId,
      user,
      deviceClass,
      expiresAt: qr.expiresAt,
    });

    return {
      sessionId: qr.sessionId,
      qrPayload: qr,
      qrText,
      expiresAt: qr.expiresAt,
    };
  }

  /** Fetches the current status of a Cloud QR pairing session and computes the claimed device's key fingerprint. */
  async getCloudPair(sessionId: string): Promise<CloudPairStatusResult> {
    if (this.closed) throw new Fail('unavailable', 503, 'hub is shutting down');
    const sid = this.validateSessionId(sessionId);
    const { url, creds } = this.requireSignedIn();

    const res = await this.cloudJson<{ session?: unknown }>(url, `/v1/pairing/sessions/${encodeURIComponent(sid)}`, {
      method: 'GET',
      token: creds.token,
    });
    const session = this.parsePairingSession(res.session);
    if (session.hubId !== this.o.identity.hubId) {
      throw new Fail('not_found', 404, 'pairing session belongs to another hub');
    }

    let fingerprint: string | undefined;
    if (session.claimedDevicePubkey) {
      const hex = normalizeX25519Pubkey(session.claimedDevicePubkey);
      if (hex) fingerprint = keyFingerprint(pubkeyHexToBytes(hex));
    }

    return {
      sessionId: session.id,
      status: session.status,
      ...(session.claimedDeviceName ? { deviceName: session.claimedDeviceName } : {}),
      ...(fingerprint ? { fingerprint } : {}),
      ...(session.claimedDevicePubkey ? { devicePubkey: session.claimedDevicePubkey } : {}),
      ...(session.claimedDeviceClass ? { deviceClass: session.claimedDeviceClass } : {}),
      expiresAt: session.expiresAt,
    };
  }

  /** Confirms a claimed Cloud QR pairing session: registers the device locally in PairedDevices
   * (creating `owner` if needed, audited `via: 'cloud_qr'`), then confirms on Cloud, rolling back
   * local registration cleanly if Cloud confirmation fails. */
  async confirmCloudPair(
    sessionId: string,
    opts: { user?: string; deviceClass?: DeviceClass; expectedDevicePubkey?: string; confirmedBy?: string } = {},
  ): Promise<ConfirmCloudPairResult> {
    if (this.closed) throw new Fail('unavailable', 503, 'hub is shutting down');
    const sid = this.validateSessionId(sessionId);
    const { url, creds } = this.requireSignedIn();

    if (this.confirming.has(sid)) {
      throw new Fail('conflict', 409, `pairing session ${sid} confirmation is already in progress`);
    }
    this.confirming.add(sid);
    try {
      const current = await this.cloudJson<{ session?: unknown }>(url, `/v1/pairing/sessions/${encodeURIComponent(sid)}`, {
        method: 'GET',
        token: creds.token,
      });
      const session = this.parsePairingSession(current.session);
      if (session.hubId !== this.o.identity.hubId) {
        throw new Fail('not_found', 404, 'pairing session belongs to another hub');
      }
      if (session.status === 'confirmed') {
        throw new Fail('conflict', 409, 'cloud pairing session has already been confirmed');
      }
      if (session.status === 'expired' || session.expiresAt <= this.now()) {
        throw new Fail(PairingErrorCode.CodeExpired, 410, 'cloud pairing session has expired');
      }
      if (session.status === 'cancelled') {
        throw new Fail('cancelled', 410, 'cloud pairing session was cancelled');
      }
      if (session.status !== 'claimed' || !session.claimedDevicePubkey || !session.claimedPopVerified) {
        throw new Fail(PairingErrorCode.CodeNotClaimed, 409, 'cloud pairing session has not been claimed');
      }

      const claimedHex = normalizeX25519Pubkey(session.claimedDevicePubkey);
      if (!claimedHex) {
        throw new Fail('invalid', 400, 'claimed device public key is not a valid 32-byte X25519 key');
      }
      if (opts.expectedDevicePubkey !== undefined) {
        const expectedHex = normalizeX25519Pubkey(opts.expectedDevicePubkey);
        if (!expectedHex || expectedHex !== claimedHex) {
          throw new Fail('conflict', 409, 'claimed device public key does not match expectedDevicePubkey');
        }
      }

      if (opts.deviceClass !== undefined && !isDeviceClass(opts.deviceClass)) {
        throw new Fail('invalid', 400, 'invalid device class');
      }

      const cachedMeta = this.pendingPairs.get(sid);
      const expectedClass: DeviceClass = cachedMeta?.deviceClass ?? opts.deviceClass ?? 'mobile';
      if (session.claimedDeviceClass && session.claimedDeviceClass !== expectedClass) {
        throw new Fail('conflict', 409, 'claimed device class does not match the pairing session');
      }

      const userId = (opts.user ?? cachedMeta?.user ?? OWNER_USER).trim();
      if (!validUserId(userId)) throw new Fail('invalid', 400, 'invalid user id');
      this.o.access.ensurePairingUser(userId);

      const deviceName = session.claimedDeviceName?.trim() || 'Mobile PWA';

      // Snapshot any existing local device record so rollback restores it cleanly on failure.
      const existedBefore = this.o.devices.findByPubkey(claimedHex);
      const localDevice = this.o.devices.register({
        pubkey: claimedHex,
        name: deviceName,
        user: userId,
        deviceClass: expectedClass,
      });

      let confirmedRes: {
        session?: unknown;
        device?: { id?: unknown };
        pairing?: { deviceId?: unknown };
      };
      try {
        confirmedRes = await this.cloudJson(url, `/v1/pairing/sessions/${encodeURIComponent(sid)}/confirm`, {
          method: 'POST',
          token: creds.token,
          body: {
            confirmedBy: opts.confirmedBy?.trim() || creds.user.username || 'admin',
            expectedDevicePubkey: opts.expectedDevicePubkey ?? session.claimedDevicePubkey,
          },
        });
      } catch (err) {
        // Roll back local registration so Hub and Cloud never diverge.
        try {
          if (existedBefore) {
            this.o.devices.register({
              pubkey: existedBefore.pubkey,
              name: existedBefore.name,
              user: existedBefore.user,
              deviceClass: existedBefore.deviceClass,
            });
          } else {
            this.rollingBackDevices.add(localDevice.id);
            try {
              this.o.devices.revoke(localDevice.id);
            } finally {
              this.rollingBackDevices.delete(localDevice.id);
            }
          }
        } catch (rollbackErr) {
          this.o.logger(`cloud pair rollback failed: ${(rollbackErr as Error).message}`);
        }
        throw err;
      }

      const confirmedSession = this.parsePairingSession(confirmedRes.session);
      const cloudDeviceId =
        (typeof confirmedRes.pairing?.deviceId === 'string' && confirmedRes.pairing.deviceId) ||
        (typeof confirmedRes.device?.id === 'string' && confirmedRes.device.id) ||
        confirmedSession.confirmedDeviceId ||
        undefined;
      if (cloudDeviceId) {
        this.rememberCloudDeviceMapping(claimedHex, cloudDeviceId);
      }

      this.pendingPairs.delete(sid);
      this.o.audit.log(opts.confirmedBy ? { user: opts.confirmedBy } : { user: userId }, 'device.pair', {
        subject: localDevice.user,
        device: localDevice.id,
        device_class: localDevice.deviceClass,
        session_id: sid,
        via: 'cloud_qr',
      });
      this.o.onStateChange();

      return {
        device: localDevice,
        session: confirmedSession,
      };
    } finally {
      this.confirming.delete(sid);
    }
  }

  /** Stops all timers, signaling WebSocket, RTC sessions and helper cleanly on Hub shutdown. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubRevoke?.();
    this.unsubRevoke = undefined;
    this.cancelLoginInternal(false);
    this.connectGen++;
    this.clearTimers();
    this.closeSignalingSocket(1000, 'server_shutdown');
    this.closeAllRtcPeers('server_shutdown');
    this.o.hublink.closeTransportKind('rtc', 'server_shutdown');
    if (this.rtcHelper) {
      await this.rtcHelper.shutdown('server_shutdown').catch(() => {});
    }
  }

  // ---- Internal helpers ----

  private resolveRtcBin(): string | undefined {
    return resolveRtcBinary({
      rtcBin: this.o.rtcBin,
      env: this.o.env ?? process.env,
      execPath: this.o.execPath ?? process.execPath,
      cwd: this.o.cwd ?? process.cwd(),
      platform: this.o.platform ?? process.platform,
    });
  }

  private ensureRtcHelper(): CloudRtcHelper {
    if (this.rtcHelper) return this.rtcHelper;
    const bin = this.resolveRtcBin();
    if (!bin) {
      this.lastError = RemoteErrorCode.CloudRtcUnavailable;
      this.o.onStateChange();
      throw new Error('WebRTC transport helper binary is unavailable');
    }
    this.rtcHelper = new RtcHelperManager({
      enabled: true,
      binaryPath: bin,
      maxSessions: MAX_RTC_SESSIONS,
      onStderr: (line) => this.o.logger(`rtc-helper: ${line}`),
    });
    return this.rtcHelper;
  }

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

  private validateSessionId(sid: string): string {
    const trimmed = sid.trim();
    if (!SESSION_ID_RE.test(trimmed)) {
      throw new Fail('invalid', 400, 'invalid pairing session id');
    }
    return trimmed;
  }

  private isSafeVerificationUrl(raw: string): boolean {
    try {
      const u = new URL(raw);
      if (u.protocol === 'https:') return Boolean(u.hostname);
      if (u.protocol === 'http:') return isLoopbackCloudUrl(raw);
      return false;
    } catch {
      return false;
    }
  }

  private clearCredentials(): void {
    this.creds = null;
    try {
      removeCloudCredentials(this.o.credentialsFile);
    } catch (e) {
      this.o.logger(`cloud credentials cleanup: ${(e as Error).message}`);
    }
  }

  private saveCredentials(creds: CloudCredentials): void {
    this.creds = creds;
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

  private cancelLoginInternal(notify: boolean): void {
    const had = Boolean(this.pendingLogin || this.loginAbort);
    this.loginAbort?.abort();
    this.loginAbort = undefined;
    this.pendingLogin = undefined;
    if (notify && had) this.o.onStateChange();
  }

  private async pollDeviceCodeLoop(
    url: string,
    deviceCode: string,
    initialIntervalMs: number,
    expiresAt: number,
    signal: AbortSignal,
  ): Promise<void> {
    let intervalMs = initialIntervalMs;
    while (!signal.aborted && !this.closed) {
      const remaining = expiresAt - this.now();
      if (remaining <= 0) {
        this.pendingLogin = undefined;
        this.loginAbort = undefined;
        this.lastError = RemoteErrorCode.CloudLoginExpired;
        this.o.onStateChange();
        return;
      }
      const ok = await sleepAbortable(Math.min(intervalMs, remaining), signal);
      if (!ok || signal.aborted || this.closed || this.cloudUrl !== url) return;

      try {
        const res = await this.rawFetchJson(url, '/api/device-code/poll', {
          method: 'POST',
          body: { device_code: deviceCode },
          signal,
        });
        if (signal.aborted || this.closed || this.cloudUrl !== url) return;

        if (res.ok) {
          const body = isRecord(res.body) ? res.body : {};
          const token = typeof body.token === 'string' ? body.token.trim() : '';
          const rawUser = isRecord(body.user) ? body.user : null;
          if (!token || !rawUser || typeof rawUser.id !== 'string' || typeof rawUser.username !== 'string') {
            this.pendingLogin = undefined;
            this.loginAbort = undefined;
            this.lastError = RemoteErrorCode.CloudUnreachable;
            this.o.onStateChange();
            return;
          }
          const creds: CloudCredentials = {
            url,
            token,
            user: {
              id: rawUser.id,
              username: rawUser.username,
              email: typeof rawUser.email === 'string' ? rawUser.email : null,
              displayName:
                typeof rawUser.display_name === 'string'
                  ? rawUser.display_name
                  : typeof rawUser.displayName === 'string'
                    ? rawUser.displayName
                    : null,
            },
            savedAt: this.now(),
          };
          this.saveCredentials(creds);
          this.pendingLogin = undefined;
          this.loginAbort = undefined;
          this.lastError = undefined;
          this.o.audit.log(null, 'remote.publish', {
            endpoint: 'cloud',
            state: 'signed_in',
            username: creds.user.username,
          });
          if (this.desiredPublish) {
            await this.startPublishing(this.o.offerEndpoints());
          }
          this.o.onStateChange();
          return;
        }

        const errCode = isRecord(res.body) && typeof res.body.error === 'string' ? res.body.error : '';
        if (errCode === 'authorization_pending') {
          continue;
        }
        if (errCode === 'slow_down') {
          intervalMs = Math.min(30_000, intervalMs + 5_000);
          continue;
        }
        if (errCode === 'access_denied') {
          this.pendingLogin = undefined;
          this.loginAbort = undefined;
          this.lastError = RemoteErrorCode.CloudLoginDenied;
          this.o.onStateChange();
          return;
        }
        if (errCode === 'expired_token') {
          this.pendingLogin = undefined;
          this.loginAbort = undefined;
          this.lastError = RemoteErrorCode.CloudLoginExpired;
          this.o.onStateChange();
          return;
        }
        if (res.status >= 400 && res.status < 500) {
          this.pendingLogin = undefined;
          this.loginAbort = undefined;
          this.lastError = RemoteErrorCode.CloudUnreachable;
          this.o.onStateChange();
          return;
        }
        // Transient 5xx: back off and keep polling until expiry.
        intervalMs = Math.min(30_000, Math.max(intervalMs, 2_000) * 2);
      } catch {
        if (signal.aborted || this.closed) return;
        intervalMs = Math.min(30_000, Math.max(intervalMs, 2_000) * 2);
      }
    }
  }

  private async registerHubOnCloud(published: boolean, endpoints: OfferEndpoints): Promise<void> {
    const { url, creds } = this.requireSignedIn();
    const candidates = directoryEndpoints(endpoints);
    await this.cloudJson(url, `/v1/hubs/${encodeURIComponent(this.o.identity.hubId)}`, {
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
    const gen = ++this.connectGen;
    this.clearTimers();
    this.closeSignalingSocket(1000, 'reconnect');
    this.reconnectAttempts = 0;

    try {
      await this.registerHubOnCloud(true, endpoints);
      if (gen !== this.connectGen || this.closed) return;
      this.published = true;
      this.publishedEndpointsKey = JSON.stringify(directoryEndpoints(endpoints));
      this.lastError = undefined;
      this.o.audit.log(null, 'remote.publish', { endpoint: 'cloud', state: 'published', url: this.cloudUrl });
    } catch (e) {
      if (gen !== this.connectGen || this.closed) return;
      this.handlePublishError(e);
      if (this.creds && this.desiredPublish) this.scheduleReconnect(gen);
      return;
    }

    await this.connectSignaling(gen);
  }

  private async stopPublishing(unpublishRemote: boolean, reason: string): Promise<void> {
    this.connectGen++;
    this.clearTimers();
    this.closeSignalingSocket(1000, reason);
    this.peers.clear();
    this.closeAllRtcPeers(reason);
    this.o.hublink.closeTransportKind('rtc', reason);
    if (this.rtcHelper) {
      await this.rtcHelper.setEnabled(false).catch(() => {});
    }

    const wasPublished = this.published;
    this.published = false;
    this.publishedEndpointsKey = '';
    this.connected = false;
    this.lastTurn = undefined;

    if (unpublishRemote && this.cloudUrl && this.creds) {
      await this.cloudJson(this.cloudUrl, `/v1/hubs/${encodeURIComponent(this.o.identity.hubId)}/publish`, {
        method: 'POST',
        token: this.creds.token,
        body: { published: false },
      }).catch(() => {});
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

  private async connectSignaling(gen: number): Promise<void> {
    if (gen !== this.connectGen || this.closed || !this.cloudUrl || !this.creds || !this.desiredPublish) return;
    const url = this.cloudUrl;
    const token = this.creds.token;

    let ticketRes: {
      ticket?: unknown;
      turn?: unknown;
    };
    try {
      ticketRes = await this.cloudJson(url, '/v1/signal/tickets', {
        method: 'POST',
        token,
        body: { hubId: this.o.identity.hubId, role: 'hub' },
      });
    } catch (e) {
      if (gen !== this.connectGen || this.closed) return;
      this.handlePublishError(e);
      if (this.creds && this.desiredPublish) this.scheduleReconnect(gen);
      return;
    }
    if (gen !== this.connectGen || this.closed) return;

    const ticket = typeof ticketRes.ticket === 'string' ? ticketRes.ticket : '';
    if (!ticket) {
      this.lastError = RemoteErrorCode.CloudUnreachable;
      this.o.onStateChange();
      this.scheduleReconnect(gen);
      return;
    }

    if (isRecord(ticketRes.turn)) {
      const t = ticketRes.turn;
      this.lastTurn = {
        urls: Array.isArray(t.urls) ? t.urls.filter((x): x is string => typeof x === 'string' && x.length > 0) : [],
        username: typeof t.username === 'string' ? t.username : '',
        credential: typeof t.credential === 'string' ? t.credential : '',
        ttlSeconds: typeof t.ttlSeconds === 'number' ? t.ttlSeconds : 300,
        expiresAt: typeof t.expiresAt === 'number' ? t.expiresAt : this.now() + 300_000,
      };
    }

    const wsUrl = hubSignalingWsUrl(url, this.o.identity.hubId);
    let ws: CloudWebSocketLike;
    try {
      ws = this.createWs(wsUrl, { headers: { 'X-Signaling-Ticket': ticket } });
    } catch (e) {
      this.o.logger(`cloud signaling socket: ${(e as Error).message}`);
      this.lastError = RemoteErrorCode.CloudUnreachable;
      this.o.onStateChange();
      this.scheduleReconnect(gen);
      return;
    }

    this.ws = ws;

    ws.onopen = () => {
      if (gen !== this.connectGen || this.ws !== ws || this.closed) return;
      this.connected = true;
      this.reconnectAttempts = 0;
      this.lastError = undefined;
      this.startPingTimer(gen, ws);
      this.o.onStateChange();
    };

    ws.onmessage = (ev) => {
      if (gen !== this.connectGen || this.ws !== ws || this.closed) return;
      let text: string;
      if (typeof ev.data === 'string') text = ev.data;
      else if (ev.data instanceof Uint8Array) text = Buffer.from(ev.data).toString('utf8');
      else text = Buffer.from(ev.data).toString('utf8');
      this.handleSignalingMessage(text);
    };

    ws.onerror = () => {
      if (gen !== this.connectGen || this.ws !== ws || this.closed) return;
      this.lastError = RemoteErrorCode.CloudUnreachable;
    };

    ws.onclose = (ev) => {
      if (gen !== this.connectGen || this.ws !== ws) return;
      this.ws = undefined;
      this.clearPingTimer();
      const wasConnected = this.connected;
      this.connected = false;
      this.peers.clear();
      // Abort negotiating sessions that have not opened DataChannels yet; keep already-open P2P sessions alive.
      for (const peer of [...this.rtcPeers.values()]) {
        if (!peer.opened) this.closeRtcPeer(peer, 'signaling_closed');
      }
      if (wasConnected) this.o.onStateChange();
      if (!this.closed && this.desiredPublish && this.creds) {
        if (ev?.reason && REVOCATION_REASONS.has(ev.reason)) {
          this.lastError = RemoteErrorCode.CloudAuthExpired;
          this.o.onStateChange();
          return;
        }
        this.scheduleReconnect(gen);
      }
    };
  }

  private startPingTimer(gen: number, ws: CloudWebSocketLike): void {
    this.clearPingTimer();
    this.pingTimer = setInterval(() => {
      if (gen !== this.connectGen || this.ws !== ws || this.closed) return;
      this.sendSignal({ type: 'ping', ts: this.now() });
    }, this.pingIntervalMs);
    (this.pingTimer as { unref?: () => void }).unref?.();
  }

  private clearPingTimer(): void {
    if (this.pingTimer !== undefined) {
      clearInterval(this.pingTimer);
      this.pingTimer = undefined;
    }
  }

  private clearTimers(): void {
    this.clearPingTimer();
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private closeSignalingSocket(code?: number, reason?: string): void {
    const ws = this.ws;
    this.ws = undefined;
    this.connected = false;
    if (!ws) return;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    ws.close(code, reason);
  }

  private scheduleReconnect(gen: number): void {
    if (gen !== this.connectGen || this.closed || !this.desiredPublish || !this.creds) return;
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer);
    const delay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** Math.min(this.reconnectAttempts, 10));
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (gen !== this.connectGen || this.closed || !this.desiredPublish || !this.creds) return;
      void (async () => {
        if (!this.published) {
          try {
            await this.registerHubOnCloud(true, this.o.offerEndpoints());
            if (gen !== this.connectGen || this.closed) return;
            this.published = true;
            this.publishedEndpointsKey = JSON.stringify(directoryEndpoints(this.o.offerEndpoints()));
          } catch (e) {
            if (gen !== this.connectGen || this.closed) return;
            this.handlePublishError(e);
            if (this.creds && this.desiredPublish) this.scheduleReconnect(gen);
            return;
          }
        }
        await this.connectSignaling(gen);
      })();
    }, delay);
    (this.reconnectTimer as { unref?: () => void }).unref?.();
  }

  private sendSignal(payload: Record<string, unknown>): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WS_OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // socket close handler will clean up
    }
  }

  private handleSignalingMessage(raw: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isRecord(msg) || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'welcome': {
        if (!this.connected) {
          this.connected = true;
          this.lastError = undefined;
          this.o.onStateChange();
        }
        return;
      }
      case 'pong':
        return;
      case 'peer_joined': {
        const peerId = typeof msg.peerId === 'string' ? msg.peerId : '';
        if (!peerId) return;
        this.peers.set(peerId, {
          peerId,
          deviceId: typeof msg.deviceId === 'string' ? msg.deviceId : null,
          deviceClass: msg.deviceClass === 'desktop' || msg.deviceClass === 'mobile' ? msg.deviceClass : null,
          leaseId: typeof msg.leaseId === 'string' ? msg.leaseId : null,
        });
        return;
      }
      case 'peer_left': {
        const peerId = typeof msg.peerId === 'string' ? msg.peerId : '';
        const deviceId = typeof msg.deviceId === 'string' ? msg.deviceId : null;
        const reason = typeof msg.reason === 'string' ? msg.reason : 'peer_left';
        if (peerId) this.peers.delete(peerId);
        const isRevoked = REVOCATION_REASONS.has(reason);
        for (const peer of [...this.rtcPeers.values()]) {
          const matchesPeer = Boolean(peerId && peer.peerId === peerId);
          const matchesDevice = Boolean(deviceId && peer.cloudDeviceId === deviceId);
          if (isRevoked && (matchesPeer || matchesDevice)) {
            this.closeRtcPeer(peer, reason);
          } else if (matchesPeer && !peer.opened) {
            this.closeRtcPeer(peer, reason);
          }
        }
        return;
      }
      case 'revoked': {
        const deviceId = typeof msg.deviceId === 'string' ? msg.deviceId : null;
        const reason = typeof msg.reason === 'string' ? msg.reason : 'device_revoked';
        if (deviceId) {
          this.closeRtcPeersForCloudDevice(deviceId, reason);
          if (reason === 'device_revoked') {
            this.revokeLocalDeviceForCloudDevice(deviceId);
          }
        } else {
          this.closeAllRtcPeers(reason);
        }
        return;
      }
      case 'offer': {
        const fromPeerId = typeof msg.fromPeerId === 'string' ? msg.fromPeerId : '';
        const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
        const sdp = typeof msg.sdp === 'string' ? msg.sdp : '';
        const fromDeviceId = typeof msg.fromDeviceId === 'string' ? msg.fromDeviceId : null;
        if (!fromPeerId || !sessionId || !sdp) return;
        void this.handleIncomingOffer(fromPeerId, sessionId, sdp, fromDeviceId);
        return;
      }
      case 'sdp': {
        // Fallback compatibility if a server sends { type: 'sdp', sdpType: 'offer', ... }.
        const sdpType = typeof msg.sdpType === 'string' ? msg.sdpType : '';
        const fromPeerId = typeof msg.fromPeerId === 'string' ? msg.fromPeerId : '';
        const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
        const sdp = typeof msg.sdp === 'string' ? msg.sdp : '';
        const fromDeviceId = typeof msg.fromDeviceId === 'string' ? msg.fromDeviceId : null;
        if (sdpType === 'offer' && fromPeerId && sessionId && sdp) {
          void this.handleIncomingOffer(fromPeerId, sessionId, sdp, fromDeviceId);
        }
        return;
      }
      case 'ice': {
        const fromPeerId = typeof msg.fromPeerId === 'string' ? msg.fromPeerId : '';
        const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
        const candidate = typeof msg.candidate === 'string' ? msg.candidate : '';
        if (!fromPeerId || !sessionId || !candidate) return;
        const cand: RtcIceCandidate = {
          candidate,
          ...(typeof msg.sdpMid === 'string' ? { sdpMid: msg.sdpMid } : {}),
          ...(typeof msg.sdpMLineIndex === 'number' && Number.isInteger(msg.sdpMLineIndex) ? { sdpMLineIndex: msg.sdpMLineIndex } : {}),
        };
        this.handleIncomingIce(fromPeerId, sessionId, cand);
        return;
      }
      case 'ice_restart': {
        // Next `offer` with the same (fromPeerId, sessionId) renegotiates in place.
        return;
      }
      case 'error': {
        const code = typeof msg.code === 'string' ? msg.code : 'unknown';
        const text = typeof msg.message === 'string' ? msg.message : '';
        this.o.logger(`cloud signaling error (${code}): ${text}`);
        return;
      }
    }
  }

  private async resolveIceServers(): Promise<RtcIceServer[]> {
    // Refresh TURN credentials if close to expiry (best-effort).
    if (this.lastTurn && this.lastTurn.expiresAt <= this.now() + 30_000 && this.cloudUrl && this.creds) {
      try {
        const refreshed = await this.cloudJson<{ turn?: unknown }>(this.cloudUrl, '/v1/turn/credentials', {
          method: 'POST',
          token: this.creds.token,
          body: { hubId: this.o.identity.hubId },
        });
        if (isRecord(refreshed.turn)) {
          const t = refreshed.turn;
          this.lastTurn = {
            urls: Array.isArray(t.urls) ? t.urls.filter((x): x is string => typeof x === 'string' && x.length > 0) : [],
            username: typeof t.username === 'string' ? t.username : '',
            credential: typeof t.credential === 'string' ? t.credential : '',
            ttlSeconds: typeof t.ttlSeconds === 'number' ? t.ttlSeconds : 300,
            expiresAt: typeof t.expiresAt === 'number' ? t.expiresAt : this.now() + 300_000,
          };
        }
      } catch {
        // Use previously issued TURN credentials if refresh fails.
      }
    }
    const servers: RtcIceServer[] = [];
    if (this.lastTurn && this.lastTurn.urls.length > 0) {
      const stunUrls: string[] = [];
      const turnUrls: string[] = [];
      const seen = new Set<string>();
      for (const raw of this.lastTurn.urls) {
        const u = raw.trim();
        if (!u || seen.has(u)) continue;
        seen.add(u);
        if (/^stuns?:/i.test(u)) stunUrls.push(u);
        else if (/^turns?:/i.test(u)) turnUrls.push(u);
      }
      if (stunUrls.length > 0) {
        servers.push({ urls: stunUrls });
      }
      const username = this.lastTurn.username.trim();
      const credential = this.lastTurn.credential.trim();
      if (turnUrls.length > 0 && username && credential) {
        servers.push({ urls: turnUrls, username, credential });
      }
    }
    return servers;
  }

  private async handleIncomingOffer(fromPeerId: string, sessionId: string, sdp: string, fromDeviceId: string | null): Promise<void> {
    const key = `${fromPeerId}\0${sessionId}`;
    const existing = this.rtcPeers.get(key);
    if (existing && !existing.closed) {
      // In-process ICE restart / renegotiation on the existing L0 RtcTransport.
      existing.opChain = existing.opChain.then(async () => {
        if (existing.closed || !existing.transport) return;
        try {
          await existing.transport.setRemoteDescription({ type: 'offer', sdp });
          const ans = await existing.transport.createAnswer();
          if (existing.closed) return;
          this.sendSignal({
            type: 'answer',
            targetPeerId: fromPeerId,
            sessionId,
            sdp: ans.sdp,
          });
        } catch (e) {
          this.o.logger(`cloud rtc renegotiation (${fromPeerId}): ${(e as Error).message}`);
          this.closeRtcPeer(existing, 'renegotiation_failed');
        }
      });
      return;
    }

    if (this.rtcPeers.size >= MAX_RTC_SESSIONS) {
      this.o.logger(`cloud rtc: max concurrent sessions (${MAX_RTC_SESSIONS}) reached; dropping offer from ${fromPeerId}`);
      return;
    }

    const peerInfo = this.peers.get(fromPeerId);
    const entry: ActiveRtcPeer = {
      key,
      peerId: fromPeerId,
      sessionId,
      cloudDeviceId: fromDeviceId ?? peerInfo?.deviceId ?? null,
      remoteDescSet: false,
      opened: false,
      closed: false,
      pendingIce: [],
      opChain: Promise.resolve(),
    };
    this.rtcPeers.set(key, entry);
    this.o.onStateChange();

    const run = async () => {
      let helper: CloudRtcHelper;
      try {
        helper = this.ensureRtcHelper();
        if (!helper.isEnabled) await helper.setEnabled(true);
      } catch (e) {
        this.o.logger(`cloud rtc helper unavailable: ${(e as Error).message}`);
        this.closeRtcPeer(entry, 'helper_unavailable');
        return;
      }

      const iceServers = await this.resolveIceServers();
      if (entry.closed || this.closed) {
        this.rtcPeers.delete(key);
        return;
      }

      const sessionOpts: RtcSessionOptions = {
        role: 'answerer',
        ...(iceServers.length > 0 ? { iceServers } : {}),
        enableMedia: false,
        includeLoopback: isLoopbackCloudUrl(this.cloudUrl),
      };

      let transport: RtcTransport;
      try {
        transport = await helper.openSession(sessionOpts);
      } catch (e) {
        this.o.logger(`cloud rtc openSession (${fromPeerId}): ${(e as Error).message}`);
        this.lastError = RemoteErrorCode.CloudRtcUnavailable;
        this.closeRtcPeer(entry, 'rtc_open_failed');
        return;
      }

      if (entry.closed || this.closed) {
        transport.close('cancelled');
        this.rtcPeers.delete(key);
        return;
      }

      entry.transport = transport;
      transport.onClose(() => {
        if (this.rtcPeers.delete(key)) {
          entry.closed = true;
          this.o.onStateChange();
        }
      });

      // Attach ICE listener BEFORE setRemoteDescription / createAnswer so zero candidates are lost,
      // and hold early candidates until the SDP answer has been sent on the wire so the remote peer
      // never receives trickle ICE ahead of the answer.
      let answerSent = false;
      const pendingOutgoingIce: RtcIceCandidate[] = [];
      const emitOutgoingIce = (cand: RtcIceCandidate) => {
        if (entry.closed || !cand.candidate) return;
        this.sendSignal({
          type: 'ice',
          targetPeerId: fromPeerId,
          sessionId,
          candidate: cand.candidate,
          sdpMid: cand.sdpMid ?? null,
          sdpMLineIndex: cand.sdpMLineIndex ?? null,
        });
      };
      transport.onIceCandidate((cand) => {
        if (entry.closed || !cand.candidate) return;
        if (!answerSent) {
          if (pendingOutgoingIce.length < MAX_PENDING_ICE) pendingOutgoingIce.push(cand);
          return;
        }
        emitOutgoingIce(cand);
      });

      try {
        await transport.setRemoteDescription({ type: 'offer', sdp });
        if (entry.closed) return;
        entry.remoteDescSet = true;
        for (const cand of entry.pendingIce.splice(0)) {
          transport.addIceCandidate(cand);
        }
        const answer = await transport.createAnswer();
        if (entry.closed) return;
        this.sendSignal({
          type: 'answer',
          targetPeerId: fromPeerId,
          sessionId,
          sdp: answer.sdp,
        });
        answerSent = true;
        for (const cand of pendingOutgoingIce.splice(0)) {
          emitOutgoingIce(cand);
        }
      } catch (e) {
        this.o.logger(`cloud rtc handshake (${fromPeerId}): ${(e as Error).message}`);
        this.closeRtcPeer(entry, 'sdp_failed');
        return;
      }

      // Wait for all 3 ordered hublink DataChannels (`control`, `events`, `bulk`) to open,
      // then hand the L0 `rtc` Transport directly to HublinkServer for Noise IK authentication.
      void transport
        .waitForOpen(this.rtcOpenTimeoutMs)
        .then(() => {
          if (entry.closed || this.closed) return;
          entry.opened = true;
          const remote = entry.cloudDeviceId ? `cloud:${entry.cloudDeviceId}` : `cloud:${fromPeerId}`;
          void this.o.hublink.acceptTransport(transport, { remote });
        })
        .catch((e) => {
          if (!entry.closed) {
            this.o.logger(`cloud rtc open timeout (${fromPeerId}): ${(e as Error).message}`);
            this.closeRtcPeer(entry, 'rtc_open_timeout');
          }
        });
    };

    entry.opChain = run();
  }

  private handleIncomingIce(fromPeerId: string, sessionId: string, cand: RtcIceCandidate): void {
    const key = `${fromPeerId}\0${sessionId}`;
    const entry = this.rtcPeers.get(key);
    if (!entry || entry.closed) return;
    if (entry.transport && entry.remoteDescSet) {
      entry.transport.addIceCandidate(cand);
      return;
    }
    if (entry.pendingIce.length < MAX_PENDING_ICE) {
      entry.pendingIce.push(cand);
    }
  }

  private closeRtcPeer(entry: ActiveRtcPeer, reason: string): void {
    if (entry.closed) return;
    entry.closed = true;
    entry.pendingIce.length = 0;
    const removed = this.rtcPeers.delete(entry.key);
    try {
      entry.transport?.close(reason);
    } catch {
      // ignore close errors
    }
    if (removed) this.o.onStateChange();
  }

  private closeRtcPeersForCloudDevice(cloudDeviceId: string, reason: string): void {
    for (const peer of [...this.rtcPeers.values()]) {
      if (peer.cloudDeviceId === cloudDeviceId) {
        this.closeRtcPeer(peer, reason);
      }
    }
  }

  private closeAllRtcPeers(reason: string): void {
    for (const peer of [...this.rtcPeers.values()]) {
      this.closeRtcPeer(peer, reason);
    }
  }

  private revokeLocalDeviceForCloudDevice(cloudDeviceId: string): void {
    const map = this.creds?.cloudDevices;
    if (!map) return;
    const matchingPubkeys: string[] = [];
    for (const [pubkeyHex, mappedId] of Object.entries(map)) {
      if (mappedId === cloudDeviceId) matchingPubkeys.push(pubkeyHex);
    }
    if (matchingPubkeys.length === 0) return;

    let revokedAny = false;
    for (const pubkeyHex of matchingPubkeys) {
      const localDev = this.o.devices.findByPubkey(pubkeyHex);
      if (!localDev) continue;
      // Suppress handleLocalDeviceRevoked so we do not echo a redundant revoke HTTP call back to Cloud.
      this.rollingBackDevices.add(localDev.id);
      try {
        const { disconnected } = this.o.devices.revoke(localDev.id);
        revokedAny = true;
        this.o.audit.log(null, 'device.revoke', {
          subject: localDev.user,
          device: localDev.id,
          device_class: localDev.deviceClass,
          disconnected,
          cloud_device_id: cloudDeviceId,
          via: 'cloud_revocation',
        });
      } catch (e) {
        this.o.logger(`cloud device local revoke (${localDev.id}): ${(e as Error).message}`);
      } finally {
        this.rollingBackDevices.delete(localDev.id);
      }
    }

    if (this.creds?.cloudDevices) {
      const nextMap = { ...this.creds.cloudDevices };
      let changed = false;
      for (const pubkeyHex of matchingPubkeys) {
        if (pubkeyHex in nextMap) {
          delete nextMap[pubkeyHex];
          changed = true;
        }
      }
      if (changed) {
        const { cloudDevices: _drop, ...baseCreds } = this.creds;
        try {
          this.saveCredentials(Object.keys(nextMap).length > 0 ? { ...baseCreds, cloudDevices: nextMap } : baseCreds);
        } catch (e) {
          this.o.logger(`cloud credentials save: ${(e as Error).message}`);
        }
      }
    }

    if (revokedAny) {
      this.o.onStateChange();
    }
  }

  private handleLocalDeviceRevoked(dev: PairedDevice): void {
    if (this.rollingBackDevices.has(dev.id)) return;
    const creds = this.creds;
    if (!creds || !this.cloudUrl) return;
    const cachedCloudId = creds.cloudDevices?.[dev.pubkey];
    if (cachedCloudId) {
      this.closeRtcPeersForCloudDevice(cachedCloudId, 'device_revoked');
    }
    void this.notifyCloudDeviceRevoked(creds, dev, cachedCloudId).catch(() => {});
  }

  private async notifyCloudDeviceRevoked(creds: CloudCredentials, dev: PairedDevice, cachedCloudId?: string): Promise<void> {
    const base = normalizeCloudUrl(creds.url);
    let targetId = cachedCloudId;
    if (!targetId) {
      // Best-effort lookup by X25519 pubkey so devices paired before restart also propagate revocations.
      const listed = await this.cloudJson<{ devices?: unknown }>(base, '/v1/devices', {
        method: 'GET',
        token: creds.token,
      });
      if (Array.isArray(listed.devices)) {
        for (const item of listed.devices) {
          if (!isRecord(item) || typeof item.id !== 'string' || typeof item.pubkey !== 'string') continue;
          if (normalizeX25519Pubkey(item.pubkey) === dev.pubkey) {
            targetId = item.id;
            break;
          }
        }
      }
    }
    if (!targetId) return;
    this.closeRtcPeersForCloudDevice(targetId, 'device_revoked');
    await this.cloudJson(base, `/v1/devices/${encodeURIComponent(targetId)}/revoke`, {
      method: 'POST',
      token: creds.token,
    });
    // Prune mapping from credentials once revoked.
    if (this.creds?.cloudDevices && dev.pubkey in this.creds.cloudDevices) {
      const nextMap = { ...this.creds.cloudDevices };
      delete nextMap[dev.pubkey];
      try {
        this.saveCredentials({ ...this.creds, cloudDevices: nextMap });
      } catch {
        // ignore metadata cleanup failure
      }
    }
  }

  private prunePendingPairs(): void {
    const now = this.now();
    for (const [sid, meta] of this.pendingPairs) {
      if (meta.expiresAt <= now) this.pendingPairs.delete(sid);
    }
  }

  private parseQrPayload(raw: unknown): CloudQrPayload {
    if (!isRecord(raw) || raw.v !== 1) {
      throw new Fail('upstream_error', 502, 'cloud server returned an invalid QR pairing payload');
    }
    const reqStr = (k: string): string => {
      const v = raw[k];
      if (typeof v !== 'string' || !v.trim()) throw new Fail('upstream_error', 502, `cloud QR payload missing ${k}`);
      return v.trim();
    };
    const expiresAt = typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt) ? raw.expiresAt : 0;
    if (expiresAt <= 0) throw new Fail('upstream_error', 502, 'cloud QR payload missing expiresAt');

    const directEndpoints: CloudEndpointCandidate[] | undefined = Array.isArray(raw.directEndpoints)
      ? raw.directEndpoints
          .filter((ep): ep is Record<string, unknown> => isRecord(ep) && (ep.kind === 'wss' || ep.kind === 'rtc' || ep.kind === 'lan'))
          .map((ep, idx) => ({
            kind: ep.kind as 'wss' | 'rtc' | 'lan',
            ...(typeof ep.url === 'string' && ep.url ? { url: ep.url } : {}),
            ...(typeof ep.certPin === 'string' && ep.certPin ? { certPin: ep.certPin } : {}),
            priority: typeof ep.priority === 'number' && Number.isFinite(ep.priority) ? ep.priority : idx,
          }))
      : undefined;

    return {
      v: 1,
      sessionId: reqStr('sessionId'),
      hubId: reqStr('hubId'),
      hubPubkey: reqStr('hubPubkey'),
      credential: reqStr('credential'),
      challenge: reqStr('challenge'),
      expiresAt,
      ...(directEndpoints && directEndpoints.length > 0 ? { directEndpoints } : {}),
    };
  }

  private parsePairingSession(raw: unknown): CloudPairingSessionInfo {
    if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.hubId !== 'string' || typeof raw.status !== 'string') {
      throw new Fail('upstream_error', 502, 'cloud server returned an invalid pairing session');
    }
    const status = raw.status;
    if (status !== 'open' && status !== 'claimed' && status !== 'confirmed' && status !== 'expired' && status !== 'cancelled') {
      throw new Fail('upstream_error', 502, `cloud server returned unexpected pairing status ${status}`);
    }
    return {
      id: raw.id,
      hubId: raw.hubId,
      status,
      claimedDeviceId: typeof raw.claimedDeviceId === 'string' ? raw.claimedDeviceId : null,
      claimedDevicePubkey: typeof raw.claimedDevicePubkey === 'string' ? raw.claimedDevicePubkey : null,
      claimedDeviceClass: raw.claimedDeviceClass === 'desktop' || raw.claimedDeviceClass === 'mobile' ? raw.claimedDeviceClass : null,
      claimedDeviceName: typeof raw.claimedDeviceName === 'string' ? raw.claimedDeviceName : null,
      claimedPopVerified: raw.claimedPopVerified === true,
      confirmedDeviceId: typeof raw.confirmedDeviceId === 'string' ? raw.confirmedDeviceId : null,
      expiresAt: typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt) ? raw.expiresAt : 0,
    };
  }

  private async rawFetchJson(
    baseUrl: string,
    path: string,
    opts: { method: string; token?: string; body?: unknown; signal?: AbortSignal },
  ): Promise<{ ok: boolean; status: number; body: unknown }> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    let payload: string | undefined;
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(opts.body);
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.httpTimeoutMs);
    (timer as { unref?: () => void }).unref?.();
    const onExternalAbort = () => ac.abort();
    opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const res = await this.fetchImpl(`${normalizeCloudUrl(baseUrl)}${path}`, {
        method: opts.method,
        headers,
        ...(payload !== undefined ? { body: payload } : {}),
        signal: ac.signal,
      });
      const text = await res.text();
      let body: unknown = {};
      if (text.trim()) {
        try {
          body = JSON.parse(text);
        } catch {
          body = {};
        }
      }
      return { ok: res.ok, status: res.status, body };
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  private async cloudJson<T = Record<string, unknown>>(
    baseUrl: string,
    path: string,
    opts: { method: string; token?: string; body?: unknown; signal?: AbortSignal },
  ): Promise<T> {
    let res: { ok: boolean; status: number; body: unknown };
    try {
      res = await this.rawFetchJson(baseUrl, path, opts);
    } catch (e) {
      throw new Fail('upstream_unreachable', 502, `cloud server unreachable: ${(e as Error).message}`);
    }
    if (res.ok) return res.body as T;

    const errCode = isRecord(res.body) && typeof res.body.error === 'string' ? res.body.error : `http_${res.status}`;
    const errMsg = isRecord(res.body) && typeof res.body.message === 'string' ? res.body.message : `cloud HTTP ${res.status}`;
    if (res.status === 401 || (res.status === 403 && errCode === 'account_disabled')) {
      throw new Fail('unauthenticated', 401, errMsg);
    }
    if (res.status === 404) {
      throw new Fail('not_found', 404, errMsg);
    }
    if (res.status === 409) {
      if (errCode === 'pairing_not_claimed') throw new Fail(PairingErrorCode.CodeNotClaimed, 409, errMsg);
      throw new Fail('conflict', 409, errMsg);
    }
    if (res.status === 410) {
      if (errCode === 'pairing_expired') throw new Fail(PairingErrorCode.CodeExpired, 410, errMsg);
      if (errCode === 'pairing_cancelled') throw new Fail('cancelled', 410, errMsg);
      throw new Fail('upstream_rejected', 410, errMsg);
    }
    if (res.status === 429) {
      throw new Fail('rate_limited', 429, errMsg);
    }
    if (res.status >= 400 && res.status < 500) {
      throw new Fail('upstream_rejected', res.status, errMsg);
    }
    throw new Fail('upstream_error', 502, errMsg);
  }
}
