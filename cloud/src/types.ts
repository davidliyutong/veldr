import type { SqlDatabase } from './db/adapter';

export type DeviceClass = 'desktop' | 'mobile';
export type SigningAlgorithm = 'Ed25519' | 'ES256';
export type AuthMethod = 'email_otp' | 'device_code' | 'oidc';
export type SignalingRole = 'client' | 'hub';

export class CloudError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message?: string, details?: Record<string, unknown>) {
    super(message ?? code);
    this.name = 'CloudError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface AccountRecord {
  id: string;
  email: string;
  emailVerified: boolean;
  displayName: string | null;
  oidcIssuer: string | null;
  oidcSubject: string | null;
  disabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface SessionRecord {
  id: string;
  accountId: string;
  deviceId: string | null;
  authMethod: AuthMethod;
  expiresAt: number;
  revokedAt: number | null;
  lastSeenAt: number;
  createdAt: number;
}

export interface AuthenticatedSession {
  session: SessionRecord;
  account: AccountRecord;
}

export interface DeviceRecord {
  id: string;
  accountId: string;
  name: string;
  pubkey: string;
  signingPubkey: string;
  signingAlg: SigningAlgorithm;
  deviceClass: DeviceClass;
  pushPubkey: string | null;
  revokedAt: number | null;
  lastSeenAt: number;
  createdAt: number;
}

export interface EndpointCandidate {
  kind: 'wss' | 'rtc' | 'lan';
  url?: string;
  certPin?: string;
  priority: number;
}

export interface HubDirectoryRecord {
  hubId: string;
  accountId: string;
  name: string;
  hubPubkey: string;
  published: boolean;
  endpoints: EndpointCandidate[];
  version: string | null;
  online: boolean;
  lastSeenAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface PairingSessionRecord {
  id: string;
  hubId: string;
  accountId: string;
  hubPubkey: string;
  challenge: string;
  status: 'open' | 'claimed' | 'confirmed' | 'expired' | 'cancelled';
  claimedDeviceId: string | null;
  claimedDevicePubkey: string | null;
  claimedSigningPubkey: string | null;
  claimedSigningAlg: SigningAlgorithm | null;
  claimedDeviceClass: DeviceClass | null;
  claimedDeviceName: string | null;
  claimedPushPubkey: string | null;
  claimedPopVerified: boolean;
  claimedAt: number | null;
  confirmedBy: string | null;
  confirmedDeviceId: string | null;
  confirmedAt: number | null;
  expiresAt: number;
  createdAt: number;
}

export interface SessionLeaseRecord {
  id: string;
  accountId: string;
  hubId: string;
  deviceId: string;
  expiresAt: number;
  renewedCount: number;
  revokedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface PushSubscriptionRecord {
  routingId: string;
  accountId: string;
  deviceId: string;
  hubId: string | null;
  endpoint: string;
  p256dh: string;
  auth: string;
  disabledAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface PushRelayPayload {
  routingId: string;
  eventId: string;
  ciphertext: string;
}

export interface TurnCredentials {
  urls: string[];
  username: string;
  credential: string;
  ttlSeconds: number;
  expiresAt: number;
}

export interface OidcProviderConfig {
  id: string;
  issuer: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  scopes?: string[];
  discoveryUrl?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  jwksUri?: string;
}

export interface VapidConfig {
  subject: string;
  publicKey: string; // base64url uncompressed 65-byte P-256 public key
  privateKeyJwk: JsonWebKey;
}

export interface RateLimitPolicy {
  otpSendPerEmail: { limit: number; windowMs: number };
  otpSendPerCaller: { limit: number; windowMs: number };
  otpVerifyPerEmail: { limit: number; windowMs: number };
  deviceCodeStartPerCaller: { limit: number; windowMs: number };
  deviceCodePollPerCode: { limit: number; windowMs: number };
  ticketIssuePerAccount: { limit: number; windowMs: number };
  ticketIssuePerDevice: { limit: number; windowMs: number };
  pushRelayPerRouting: { limit: number; windowMs: number };
}

export interface OtpEmailMessage {
  email: string;
  code: string;
  expiresAt: number;
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface PushQueueSink {
  enqueue(payload: PushRelayPayload): Promise<void>;
}

export interface SignalingHubNotifier {
  revokeDevice(deviceId: string, hubIds: string[]): Promise<void>;
  getHubStatus?(hubId: string): Promise<{ hubOnline: boolean; clientCount: number }>;
}

export interface CloudConfig {
  /** Secret pepper mixed into OTP/token hashes. */
  otpPepper: string;
  /** Shared secret used for TURN REST HMAC credentials. */
  turnSharedSecret: string;
  /** TURN server URIs returned alongside credentials. */
  turnUrls: string[];
  /** TURN HMAC hash algorithm: SHA-1 (RFC/coturn default) or SHA-256. */
  turnHmacAlgorithm?: 'SHA-1' | 'SHA-256';
  /** Verification page URL shown for headless CLI device-code login. */
  deviceVerifyUrl: string;
  /** Whether Set-Cookie emits the Secure attribute (true in production Worker). */
  secureCookies: boolean;
  /** Optional cookie domain override. */
  cookieDomain?: string;
  /** Allowed CORS origins (exact match). */
  allowedOrigins?: string[];
  /** Configured external OIDC providers keyed by provider id. */
  oidcProviders?: Record<string, OidcProviderConfig>;
  /** VAPID keys for Web Push delivery. */
  vapid?: VapidConfig;
  /** Allow http:// push endpoints (only for local mock tests; false in production). */
  allowInsecurePushEndpoints?: boolean;
  /** TTL overrides (upper bounds are still enforced for security-critical limits). */
  otpTtlMs?: number;
  deviceCodeTtlMs?: number;
  deviceCodePollIntervalMs?: number;
  sessionTtlMs?: number;
  ticketTtlMs?: number;
  turnTtlSeconds?: number;
  rateLimits?: Partial<RateLimitPolicy>;
}

export interface CloudServiceContext {
  db: SqlDatabase;
  config: CloudConfig;
  now: () => number;
  sendOtpEmail: (msg: OtpEmailMessage) => Promise<void>;
  pushQueue: PushQueueSink;
  fetchImpl: FetchLike;
  signalingNotifier?: SignalingHubNotifier;
}
