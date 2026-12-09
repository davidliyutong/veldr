// Public interfaces, internal shared types, constants and pure helpers for
// Hub Cloud connectivity (`backend/kernel/hublink/cloud.ts`).
import type { Logger } from '#shared/lib/log.ts';
import type { RtcSessionOptions, RtcTransport } from '#shared/proto/hublink-transports/rtc.ts';
import type { RtcIceCandidate } from '#shared/proto/hublink-transports/rtcProto.ts';
import type { Access, DeviceClass } from '../../access/index.ts';
import type { Audit } from '../../audit.ts';
import type { HubIdentity, PairedDevice, PairedDevices } from '../../devices/index.ts';
import { isLoopbackCloudUrl } from '../listen.ts';
import type { CloudLoginPending, OfferEndpoints, RemoteCloudUser } from '../remote-types.ts';
import type { HublinkServer } from '../server.ts';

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
  /** The X25519 key the claiming phone's notifications are encrypted to (any
   * form; the hub keeps a valid 32-byte one, docs/features/53-mobile-pwa.md). */
  readonly claimedPushPubkey: string | null;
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
  /** dist/native of a run from the sources (nativeDevDir); none in a compiled hub. */
  readonly devDir?: string | null;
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

export interface TurnCredentials {
  readonly urls: string[];
  readonly username: string;
  readonly credential: string;
  readonly ttlSeconds: number;
  readonly expiresAt: number;
}

export interface SignalPeerInfo {
  readonly peerId: string;
  readonly deviceId: string | null;
  readonly deviceClass: DeviceClass | null;
  readonly leaseId: string | null;
}

export interface ActiveRtcPeer {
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

export interface PendingCloudPairMeta {
  readonly sessionId: string;
  readonly user: string;
  readonly deviceClass: DeviceClass;
  readonly expiresAt: number;
}

export const WS_OPEN = 1;
export const MAX_RTC_SESSIONS = 16;
export const MAX_PENDING_ICE = 64;
export const MAX_PENDING_PAIR_CACHE = 32;
export const MAX_CLOUD_DEVICE_MAP = 128;
export const DEFAULT_RECONNECT_BASE_MS = 1_000;
export const DEFAULT_RECONNECT_MAX_MS = 30_000;
export const DEFAULT_PING_INTERVAL_MS = 30_000;
export const DEFAULT_RTC_OPEN_TIMEOUT_MS = 30_000;
export const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
export const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export const REVOCATION_REASONS = new Set(['device_revoked', 'pairing_revoked', 'account_disabled', 'lease_revoked', 'user_disabled']);

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Formats the hub's 32-byte X25519 static public key as unpadded base64url for Cloud APIs. */
export function hubPubkeyBase64Url(identity: HubIdentity): string {
  return Buffer.from(identity.staticKeyPair.publicKey).toString('base64url');
}

export function sanitizeHubName(name: string, fallback: string): string {
  const cleaned = name
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .trim()
    .slice(0, 64);
  return cleaned || fallback.slice(0, 64);
}

/** Builds trusted WSS direct endpoints (no self-signed SPKI pin) from OfferEndpoints. */
export function trustedWssEndpoints(endpoints: OfferEndpoints): CloudEndpointCandidate[] {
  const out: CloudEndpointCandidate[] = [];
  for (const ep of endpoints.wss ?? []) {
    if (ep.pin) continue;
    out.push({ kind: 'wss', url: ep.url, priority: 10 + out.length });
  }
  return out;
}

/** Builds the endpoint candidate list published to Cloud hub directory (trusted WSS + WebRTC). */
export function directoryEndpoints(endpoints: OfferEndpoints): CloudEndpointCandidate[] {
  const trusted = trustedWssEndpoints(endpoints);
  return [...trusted, { kind: 'rtc', priority: 100 }];
}

export function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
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

export function isSafeVerificationUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:') return Boolean(u.hostname);
    if (u.protocol === 'http:') return isLoopbackCloudUrl(raw);
    return false;
  } catch {
    return false;
  }
}

export function parseTurnCredentials(raw: unknown, now: () => number): TurnCredentials | undefined {
  if (!isRecord(raw)) return undefined;
  return {
    urls: Array.isArray(raw.urls) ? raw.urls.filter((x): x is string => typeof x === 'string' && x.length > 0) : [],
    username: typeof raw.username === 'string' ? raw.username : '',
    credential: typeof raw.credential === 'string' ? raw.credential : '',
    ttlSeconds: typeof raw.ttlSeconds === 'number' ? raw.ttlSeconds : 300,
    expiresAt: typeof raw.expiresAt === 'number' ? raw.expiresAt : now() + 300_000,
  };
}
