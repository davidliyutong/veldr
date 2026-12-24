// Public interfaces, internal shared types, constants and pure helpers for
// Hub Cloud connectivity (`backend/kernel/hublink/cloud.ts`).
import type {
  CloudEndpointCandidate,
  CloudPairingWindow,
  StartCloudPairResult,
  CloudPairStatusResult,
  ConfirmCloudPairResult,
} from '../../../../packages/hub-contract/src/remote.ts';
import type { Logger } from '#shared/lib/log.ts';
import type { FusedRtcServer } from '#shared/proto/hublink/rtcSession.ts';
import type { RtcIceCandidate, RtcSessionOptions, RtcTransport } from '#shared/proto/hublink-transports/rtc.ts';
import type { Access, DeviceClass } from '../../access/index.ts';
import type { Audit } from '../../audit.ts';
import type { HubIdentity } from '../../devices/index.ts';
import type { CloudLoginPending, OfferEndpoints } from '../remote-types.ts';
import type { HublinkServer } from '../server.ts';

import type { CloudFetch, CloudSession, CloudWebSocketFactory } from '#shared/cloud/http.ts';
export {
  isRecord,
  type CloudFetch,
  type CloudWebSocketFactory,
  type CloudWebSocketLike,
  type CloudWebSocketOptions,
} from '#shared/cloud/http.ts';
/** Minimal RTC helper interface satisfied directly by RtcHelperManager (injectable in tests). */
export interface CloudRtcHelper {
  readonly isEnabled: boolean;
  readonly isRunning: boolean;
  setEnabled(enabled: boolean): Promise<void>;
  openSession(opts: RtcSessionOptions): Promise<RtcTransport>;
  shutdown(reason?: string): Promise<void>;
}

export interface CloudBinding {
  readonly id: string;
  readonly pairingId: string;
}
import type { PublisherGrant } from '#shared/cloud/registration.ts';
export interface HubRegistration extends PublisherGrant {
  readonly cloudDevices?: Readonly<Record<string, CloudBinding>>;
}

export interface CloudCredentials extends CloudSession {
  readonly registrationId: string;
  readonly cloudDevices?: Readonly<Record<string, CloudBinding>>;
}

export type {
  CloudEndpointCandidate,
  CloudQrPayload,
  CloudPairingSessionInfo,
  StartCloudPairResult,
  CloudPairStatusResult,
  ConfirmCloudPairResult,
} from '../../../../packages/hub-contract/src/remote.ts';

/** Actions exposed to HTTP routes (`/api/remote/cloud/*`). */
export interface HubCloudActions {
  revokeSelf(localId: string, cloudId: string, pairingId: string): Promise<void>;
  openWindow(): Promise<CloudPairingWindow>;
  readWindow(id: string): Promise<CloudPairingWindow>;
  closeWindow(id: string): Promise<void>;
  decideWindow(id: string, sessionId: string, devicePubkey: string, approve: boolean): Promise<void>;
  bindDesktop(grant: PublisherGrant, signal: AbortSignal): Promise<void>;
  startLogin(): Promise<CloudLoginPending>;
  cancelLogin(): void;
  logout(): Promise<void>;
  startCloudPair(opts?: { deviceClass?: DeviceClass }): Promise<StartCloudPairResult>;
  getCloudPair(sessionId: string): Promise<CloudPairStatusResult>;
  confirmCloudPair(
    sessionId: string,
    opts?: { deviceClass?: DeviceClass; expectedDevicePubkey?: string; confirmedBy?: string },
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
  readonly access: Access;
  readonly audit: Audit;
  readonly logger: Logger;
  /** Path to `<data>/hub-cloud.json` ('' for in-memory only). */
  readonly credentialsFile: string;
  /** Optional explicit path to the core native addon (`native.node`) for tests. */
  readonly nativeAddonPath?: string;
  /** Hub/node instance name used to derive hostDir for embedded native addon extraction. */
  readonly instance?: string;
  /** Returns the hub's display name (e.g. hostname). */
  readonly hubName: () => string;
  /** Returns current direct offer endpoints (trusted WSS endpoints included in cloud registration & QR). */
  readonly offerEndpoints: () => OfferEndpoints;
  /** Notifies listeners (e.g. Access.notify('remote')) when cloud state changes. */
  readonly onStateChange: () => void;
  readonly platform?: NodeJS.Platform;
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

export { parseTurnCredentials, type TurnCredentials } from '#shared/cloud/ice.ts';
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
  fused?: FusedRtcServer;
  openTimer?: ReturnType<typeof setTimeout>;
  remoteDescSet: boolean;
  opened: boolean;
  closed: boolean;
  readonly pendingIce: RtcIceCandidate[];
  opChain: Promise<void>;
}

export interface PendingCloudPairMeta {
  readonly sessionId: string;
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
export const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export const REVOCATION_REASONS = new Set([
  'device_revoked',
  'pairing_revoked',
  'account_disabled',
  'lease_revoked',
  'registration_revoked',
]);

/** Formats the hub's 32-byte X25519 static public key as unpadded base64url for Cloud APIs. */
export function hubPubkeyBase64Url(identity: HubIdentity): string {
  return Buffer.from(identity.staticKeyPair.publicKey).toString('base64url');
}

export { sanitizeHubName } from '#shared/cloud/registration.ts';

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
