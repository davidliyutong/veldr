// HTTP client and types of the hub's remote publishing, Cloud connectivity
// and one-time / QR pairing (docs/features/46-remote-mode.md), mirroring the
// hub's RemoteStatus (backend/kernel/hublink/remote-types.ts), Cloud QR
// pairing results (backend/kernel/hublink/cloud.ts), PairCodeView
// (backend/kernel/access/types.ts) and the pairing code's shape
// (backend/shared/proto/hublink/pairing.ts), as accessApi.ts mirrors the
// access types.
import type { DeviceClass, Level } from '../../access';
import { apiResult, type ApiResult } from '../../accessApi';
import { jsonInit } from '../../lib/api';
import type { PairedDeviceInfo } from '../hubs/devicesApi';

/** remote.ssh: whether the hub takes connections relayed by `<slug> dial`. */
export const SshSetting = { Auto: 'auto', On: 'on', Off: 'off' } as const;
export type SshSetting = (typeof SshSetting)[keyof typeof SshSetting];
export const SSH_SETTINGS: readonly SshSetting[] = [SshSetting.Auto, SshSetting.On, SshSetting.Off];

/** The hub's settings of remote publishing (backend-owned, admin only). */
export const RemoteSetting = {
  Name: 'remote.name',
  Ssh: 'remote.ssh',
  WssListen: 'remote.wss.listen',
  WssCert: 'remote.wss.cert',
  WssKey: 'remote.wss.key',
  WssAdvertise: 'remote.wss.advertise',
  PairingCode: 'remote.pairing.code',
  PairingRequests: 'remote.pairing.requests',
  CloudUrl: 'remote.cloud.url',
  CloudPublish: 'remote.cloud.publish',
} as const;
export type RemoteSetting = (typeof RemoteSetting)[keyof typeof RemoteSetting];

/** The address the WSS switch suggests when it is turned on: every interface. */
export const DEFAULT_WSS_LISTEN = '0.0.0.0:8443';

/** The codes of RemoteStatus's ssh.error, wss.error and cloud.error (texts: `error.<code>`). */
export const RemoteErrorCode = {
  SshListenFailed: 'ssh_listen_failed',
  WssAddressInUse: 'wss_address_in_use',
  WssListenDenied: 'wss_listen_denied',
  WssCertUnreadable: 'wss_cert_unreadable',
  WssCertKeyPair: 'wss_cert_key_pair',
  SshUnsupportedPlatform: 'ssh_unsupported_platform',
  CloudUnreachable: 'cloud_unreachable',
  CloudAuthExpired: 'cloud_auth_expired',
  CloudLoginDenied: 'cloud_login_denied',
  CloudLoginExpired: 'cloud_login_expired',
  CloudPublishFailed: 'cloud_publish_failed',
  CloudRtcUnavailable: 'cloud_rtc_unavailable',
} as const;
export type RemoteErrorCode = (typeof RemoteErrorCode)[keyof typeof RemoteErrorCode];

/** The failure codes of the pairing code routes the page says more about. */
export const PairCodeError = {
  CodesFull: 'pairing_codes_full',
  NotPublished: 'remote_not_published',
  NotClaimed: 'pairing_code_not_claimed',
  Conflict: 'conflict',
} as const;

/** Pending device-code login details returned to the admin UI (never contains device_code). */
export interface CloudLoginPending {
  userCode: string;
  verificationUrl: string;
  verificationUrlComplete: string;
  expiresAt: number;
}

/** Signed-in Cloud account summary (never contains bearer tokens). */
export interface RemoteCloudUser {
  id: string;
  username: string;
  email: string | null;
  displayName: string | null;
}

/** Cloud connectivity and publishing state inside RemoteStatus. */
export interface RemoteCloudStatus {
  url: string;
  locked: boolean;
  publish: boolean;
  signedIn: boolean;
  user?: RemoteCloudUser;
  pendingLogin?: CloudLoginPending;
  published: boolean;
  connected: boolean;
  activeSessions: number;
  rtcAvailable: boolean;
  error?: string;
}

/** The hub's remote publishing (RemoteStatus). */
export interface RemoteStatus {
  hubId: string;
  /** The hub's static X25519 public key (hex). */
  pubkey: string;
  /** Its fingerprint, as devices show it (`7K3M 9QX2 …`). */
  fingerprint: string;
  /** The Hub's name as its devices show it; '' from a Hub of an earlier release. */
  name?: string;
  /** The name it has while `remote.name` is empty: the computer's. */
  defaultName?: string;
  host: string;
  user: string;
  platform: string;
  /** A headless hub (`serve`), not the desktop app's built-in one. */
  headless: boolean;
  ssh: {
    setting: SshSetting;
    supported: boolean;
    enabled: boolean;
    listening: boolean;
    socket: string;
    binary: string;
    binaryStable: boolean;
    instance: string;
    dialCommand: string;
    authorizedKeysPrefix: string;
    pairExample: string;
    activeSessions?: number;
    error?: string;
  };
  wss: {
    listen: string;
    locked: boolean;
    listening: boolean;
    bound?: string;
    urls: string[];
    spkiPin?: string;
    selfSigned?: boolean;
    cert?: { subject: string; dnsNames: string[]; notAfter: number };
    activeSessions?: number;
    error?: string;
  };
  pairing: {
    code: boolean;
    requests: boolean;
    codeTtlMs: number;
    maxCodes: number;
    liveCodes: number;
    pendingRequests: number;
  };
  cloud: RemoteCloudStatus;
}

export interface CloudEndpointCandidate {
  kind: 'wss' | 'rtc' | 'lan';
  url?: string;
  certPin?: string;
  priority: number;
}

export interface CloudQrPayload {
  v: 1;
  sessionId: string;
  hubId: string;
  hubPubkey: string;
  credential: string;
  challenge: string;
  expiresAt: number;
  directEndpoints?: readonly CloudEndpointCandidate[];
}

export const CloudPairState = {
  Open: 'open',
  Claimed: 'claimed',
  Confirmed: 'confirmed',
  Expired: 'expired',
  Cancelled: 'cancelled',
} as const;
export type CloudPairState = (typeof CloudPairState)[keyof typeof CloudPairState];

export interface CloudPairingSessionInfo {
  id: string;
  hubId: string;
  status: CloudPairState;
  claimedDeviceId: string | null;
  claimedDevicePubkey: string | null;
  claimedDeviceClass: DeviceClass | null;
  claimedDeviceName: string | null;
  claimedPopVerified: boolean;
  confirmedDeviceId: string | null;
  expiresAt: number;
}

/** Response of POST /api/remote/cloud/pair (StartCloudPairResult). */
export interface CloudPairCreated {
  sessionId: string;
  qrPayload: CloudQrPayload;
  qrText: string;
  expiresAt: number;
}

/** Response of GET /api/remote/cloud/pair/:sid (CloudPairStatusResult). */
export interface CloudPairStatus {
  sessionId: string;
  status: CloudPairState;
  deviceName?: string;
  fingerprint?: string;
  devicePubkey?: string;
  deviceClass?: DeviceClass;
  expiresAt: number;
}

/** Response of POST /api/remote/cloud/pair/:sid/confirm (ConfirmCloudPairResult). */
export interface CloudPairConfirmed {
  device: PairedDeviceInfo;
  session: CloudPairingSessionInfo;
}

export const PairCodeState = {
  /** Issued, not claimed yet. */
  Waiting: 'waiting',
  /** A device presented it and waits for an administrator. */
  Claimed: 'claimed',
  Approved: 'approved',
  Rejected: 'rejected',
  Expired: 'expired',
  /** Withdrawn by an administrator. */
  Cancelled: 'cancelled',
  /** Refused after too many wrong attempts. */
  Burned: 'burned',
} as const;
export type PairCodeState = (typeof PairCodeState)[keyof typeof PairCodeState];

/** Whether a code can still change: not decided, expired or withdrawn. */
export const isLiveCode = (state: PairCodeState): boolean => state === PairCodeState.Waiting || state === PairCodeState.Claimed;

export const PairCodeTransport = { Socket: 'socket', Wss: 'wss', Memory: 'memory' } as const;
export type PairCodeTransport = (typeof PairCodeTransport)[keyof typeof PairCodeTransport];

/** The device that presented a pairing code. */
export interface PairCodeClaim {
  pubkey: string;
  fingerprint: string;
  deviceName: string;
  transport: PairCodeTransport;
  remote?: string;
  claimedAt: number;
  /** When the claim lapses unless an administrator decides (the hub's clock). */
  decideBy: number;
}

/** A pairing code as administrators see it (never the code itself). */
export interface PairCodeView {
  id: string;
  user: string;
  deviceClass: DeviceClass;
  issuedBy: string;
  createdAt: number;
  expiresAt: number;
  state: PairCodeState;
  claim?: PairCodeClaim;
  deviceId?: string;
}

export interface PairCodesSnapshot {
  rev: number;
  codes: PairCodeView[];
  limits: { max: number; ttlMs: number };
}

/** A code just issued: the code the administrator reads out (returned only
 * once), the pairing offer's text form (`<slug>-pair:<base64url>`) that the
 * QR code holds and devices parse, the target user's effective level, and
 * whether the default `*` admin grant applies. */
export interface IssuedPairCode {
  rev: number;
  code: PairCodeView;
  secret: string;
  offer: string;
  level?: Level | null;
  defaultGrant?: boolean;
}

/** The user the hub creates when a code for it is approved (owner recovery's). */
export const OWNER_USER = 'owner';

const PAIR_CODES = '/api/access/pair-codes';
const codeUrl = (cid: string) => `${PAIR_CODES}/${encodeURIComponent(cid)}`;
const REMOTE_CLOUD = '/api/remote/cloud';
const cloudPairUrl = (sid: string) => `${REMOTE_CLOUD}/pair/${encodeURIComponent(sid)}`;

export function fetchRemoteStatus(): Promise<ApiResult<RemoteStatus>> {
  return apiResult<RemoteStatus>('/api/remote');
}

export function startCloudLogin(): Promise<ApiResult<CloudLoginPending>> {
  return apiResult<CloudLoginPending>(`${REMOTE_CLOUD}/login`, jsonInit('POST'));
}

export function cancelCloudLogin(): Promise<ApiResult<{ ok: boolean }>> {
  return apiResult<{ ok: boolean }>(`${REMOTE_CLOUD}/login`, jsonInit('DELETE'));
}

export function logoutCloud(): Promise<ApiResult<{ ok: boolean }>> {
  return apiResult<{ ok: boolean }>(`${REMOTE_CLOUD}/logout`, jsonInit('POST'));
}

export function startCloudPair(user?: string, deviceClass?: DeviceClass): Promise<ApiResult<CloudPairCreated>> {
  const body: { user?: string; deviceClass?: DeviceClass } = {};
  if (user !== undefined) body.user = user;
  if (deviceClass !== undefined) body.deviceClass = deviceClass;
  return apiResult<CloudPairCreated>(`${REMOTE_CLOUD}/pair`, jsonInit('POST', body));
}

export function fetchCloudPair(sid: string): Promise<ApiResult<CloudPairStatus>> {
  return apiResult<CloudPairStatus>(cloudPairUrl(sid));
}

export function confirmCloudPair(
  sid: string,
  opts: { user?: string; deviceClass?: DeviceClass; expectedDevicePubkey?: string } = {},
): Promise<ApiResult<CloudPairConfirmed>> {
  const body: { user?: string; deviceClass?: DeviceClass; expectedDevicePubkey?: string } = {};
  if (opts.user !== undefined) body.user = opts.user;
  if (opts.deviceClass !== undefined) body.deviceClass = opts.deviceClass;
  if (opts.expectedDevicePubkey !== undefined) body.expectedDevicePubkey = opts.expectedDevicePubkey;
  return apiResult<CloudPairConfirmed>(`${cloudPairUrl(sid)}/confirm`, jsonInit('POST', body));
}

export function fetchPairCodes(): Promise<ApiResult<PairCodesSnapshot>> {
  return apiResult<PairCodesSnapshot>(PAIR_CODES);
}

export function issuePairCode(user: string, deviceClass: DeviceClass): Promise<ApiResult<IssuedPairCode>> {
  return apiResult<IssuedPairCode>(PAIR_CODES, jsonInit('POST', { user, deviceClass }));
}

export function fetchPairCode(cid: string): Promise<ApiResult<{ rev: number; code: PairCodeView }>> {
  return apiResult(codeUrl(cid));
}

export function approvePairCode(cid: string): Promise<ApiResult<{ rev: number; approved: unknown }>> {
  return apiResult(`${codeUrl(cid)}/approve`, jsonInit('POST'));
}

/** Cancels a code no device claimed, or rejects the device that claimed it. */
export function cancelPairCode(cid: string): Promise<ApiResult<unknown>> {
  return apiResult(codeUrl(cid), jsonInit('DELETE'));
}

// ---- the pairing code's shape (backend/shared/proto/hublink/pairing.ts) ----

const PAIR_CODE_LENGTH = 10;
/** Crockford's base32: digits and letters without I, L, O and U. */
const PAIRING_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A pairing code as people read it, `ABCDE-FGHJK` (formatPairingCode):
 * uppercased, without spaces or dashes, O read as 0 and I or L as 1; ''
 * when it is not one. */
export function formatPairingCode(input: string): string {
  let c = '';
  for (const ch of input.toUpperCase()) {
    if (ch === '-' || /\s/.test(ch)) continue;
    const x = ch === 'O' ? '0' : ch === 'I' || ch === 'L' ? '1' : ch;
    if (!PAIRING_CODE_ALPHABET.includes(x) || c.length === PAIR_CODE_LENGTH) return '';
    c += x;
  }
  if (c.length !== PAIR_CODE_LENGTH) return '';
  const half = PAIR_CODE_LENGTH / 2;
  return `${c.slice(0, half)}-${c.slice(half)}`;
}
