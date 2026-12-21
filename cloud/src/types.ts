import type { SqlDatabase } from './db/adapter';

export type DeviceClass = 'desktop' | 'mobile';
export type SigningAlgorithm = 'Ed25519' | 'ES256';
export type UserRole = 'admin' | 'user';
export type UserStatus = 'active' | 'disabled';
export type SessionKind = 'web' | 'cli';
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

export interface UserRow {
  id: string;
  username: string;
  email: string | null;
  display_name: string | null;
  password_hash: string | null;
  oidc_issuer: string | null;
  oidc_subject: string | null;
  role: UserRole;
  status: UserStatus;
  totp_secret: string | null;
  totp_enabled: number;
  totp_last_step: number | null;
  created_at: number;
  last_login_at: number | null;
  updated_at: number;
}

export interface PublicUser {
  id: string;
  username: string;
  email: string | null;
  display_name: string | null;
  role: UserRole;
  status: UserStatus;
  totp_enabled: boolean;
  has_password: boolean;
  oidc_linked: boolean;
  created_at: number;
  last_login_at: number | null;
}

export interface SessionRecord {
  id: string;
  userId: string;
  kind: SessionKind;
  name: string | null;
  deviceId: string | null;
  mfaPending: boolean;
  mfaFailures: number;
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number;
  revokedAt: number | null;
}

export interface PublicSession {
  id: string;
  kind: SessionKind;
  name: string | null;
  created_at: number;
  last_used_at: number;
  expires_at: number;
  current: boolean;
}

export interface AuthenticatedSession {
  user: UserRow;
  session: SessionRecord;
}

export interface SiteSettings {
  name: string;
}

export interface OidcSettings {
  enabled: boolean;
  issuer: string;
  client_id: string;
  /** AES-GCM encrypted with APP_SECRET in D1; never returned to clients. */
  client_secret: string;
  scopes: string;
  button_label: string;
  admin_group: string;
  auto_register: boolean;
  allow_email_link: boolean;
}

export interface CloudSettings {
  site: SiteSettings;
  oidc: OidcSettings;
}

export interface PublicCloudSettings {
  site: SiteSettings;
  oidc: {
    enabled: boolean;
    issuer: string;
    client_id: string;
    client_secret_set: boolean;
    scopes: string;
    button_label: string;
    admin_group: string;
    auto_register: boolean;
    allow_email_link: boolean;
    redirect_uri: string;
  };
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
  registrationId?: string;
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
  directoryWindow?: string;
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
  /** Non-secret diagnostic code when TURN provider lookup failed and fell back to STUN-only. */
  fallbackReason?: string;
}

export interface VapidConfig {
  subject: string;
  publicKey: string; // base64url uncompressed 65-byte P-256 public key
  privateKeyJwk: JsonWebKey;
}

export interface RateLimitPolicy {
  setupPerCaller: { limit: number; windowMs: number };
  loginPerCaller: { limit: number; windowMs: number };
  loginPerIdentity: { limit: number; windowMs: number };
  totpManagePerUser: { limit: number; windowMs: number };
  deviceCodeStartPerCaller: { limit: number; windowMs: number };
  deviceCodePollPerCode: { limit: number; windowMs: number };
  ticketIssuePerAccount: { limit: number; windowMs: number };
  ticketIssuePerDevice: { limit: number; windowMs: number };
  pushRelayPerRouting: { limit: number; windowMs: number };
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface PushQueueSink {
  enqueue(payload: PushRelayPayload): Promise<void>;
}

export interface SignalingHubNotifier {
  revokeDevice(deviceId: string, hubIds: string[]): Promise<void>;
  revokeHub?(hubId: string, reason?: string): Promise<void>;
  getHubStatus?(hubId: string): Promise<{ hubOnline: boolean; clientCount: number }>;
}

export interface CloudConfig {
  /** Secret key used to derive AES-GCM encryption and HS256 JWT keys. */
  appSecret: string;
  /** Optional one-time bootstrap secret for creating the initial admin via POST /api/setup. */
  bootstrapSecret?: string;
  /** Optional canonical public origin (e.g. https://cloud.veldr.app). */
  publicUrl?: string;
  /** Public STUN server URIs (returned alone when no TURN is configured, or merged with TURN). */
  stunUrls?: string[];
  /** Shared secret used for TURN REST HMAC credentials (coturn). */
  turnSharedSecret?: string;
  /** TURN server URIs returned alongside coturn HMAC credentials. */
  turnUrls: string[];
  /** TURN HMAC hash algorithm: SHA-1 (RFC/coturn default) or SHA-256. */
  turnHmacAlgorithm?: 'SHA-1' | 'SHA-256';
  /** Optional Cloudflare Realtime TURN key ID (used with cfTurnApiToken). */
  cfTurnKeyId?: string;
  /** Optional Cloudflare Realtime TURN API token (secret; used with cfTurnKeyId). */
  cfTurnApiToken?: string;
  /** Whether Set-Cookie emits the Secure attribute. When undefined, inferred from request/publicUrl scheme. */
  secureCookies?: boolean;
  /** Optional cookie domain override (e.g. veldr.app for same-site sharing). */
  cookieDomain?: string;
  /** Allowed CORS / cross-origin OIDC redirect origins (exact match). */
  allowedOrigins?: string[];
  /** VAPID keys for Web Push delivery. */
  vapid?: VapidConfig;
  /** Allow http:// push endpoints (only for local mock tests; false in production). */
  allowInsecurePushEndpoints?: boolean;
  /** Allow loopback http:// OIDC endpoints (127.0.0.1/localhost/[::1]; local dev/tests only, false in production). */
  allowLoopbackOidc?: boolean;
  /** TTL overrides (upper bounds are still enforced for security-critical limits). */
  deviceCodeTtlMs?: number;
  deviceCodePollIntervalMs?: number;
  sessionTtlMs?: number;
  cliSessionTtlMs?: number;
  ticketTtlMs?: number;
  turnTtlSeconds?: number;
  rateLimits?: Partial<RateLimitPolicy>;
}

export interface CloudServiceContext {
  db: SqlDatabase;
  config: CloudConfig;
  now: () => number;
  pushQueue: PushQueueSink;
  fetchImpl: FetchLike;
  signalingNotifier?: SignalingHubNotifier;
}
