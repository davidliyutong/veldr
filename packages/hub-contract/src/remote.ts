import type { DeviceClass } from './pairing';

export interface PairedDevice {
  readonly id: string;
  /** Canonical 64-char lowercase hex X25519 static public key. */
  readonly pubkey: string;
  readonly name: string;
  /** Stable identity for data owned by devices paired before the single-user hub. */
  readonly user: string;
  readonly deviceClass: DeviceClass;
  readonly createdAt: number;
  readonly lastSeen: number;
}

export interface PairedDevicesSnapshot {
  hubId: string;
  pubkey: string;
  rev: number;
  readOnly: boolean;
  maxDevices: number;
  devices: PairedDevice[];
  /** The ids of the devices with an open session. */
  online: string[];
}

export interface RevokeDeviceResult {
  rev: number;
  revoked: string;
  disconnected: number;
}

export const RemoteKey = {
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
export type RemoteKey = (typeof RemoteKey)[keyof typeof RemoteKey];

/** remote.ssh: auto is on for a headless hub (serve), off for the desktop
 * app's built-in one. */
export const SshMode = { Auto: 'auto', On: 'on', Off: 'off' } as const;
export type SshMode = (typeof SshMode)[keyof typeof SshMode];

export const SSH_SETTINGS = [SshMode.Auto, SshMode.On, SshMode.Off] as const;
export type SshSetting = SshMode;

/** Why an endpoint is not published as set (RemoteStatus ssh.error and
 * wss.error). */
export const RemoteErrorCode = {
  /** client.sock and `dial` exist on Linux and macOS only. */
  SshUnsupportedPlatform: 'ssh_unsupported_platform',
  /** client.sock could not be bound. */
  SshListenFailed: 'ssh_listen_failed',
  /** Another program listens on the WSS address. */
  WssAddressInUse: 'wss_address_in_use',
  /** The system refuses the WSS address (a privileged port, an address no interface has). */
  WssListenDenied: 'wss_listen_denied',
  /** A certificate or key file cannot be read, or is not PEM. */
  WssCertUnreadable: 'wss_cert_unreadable',
  /** A certificate without its key, a key without its certificate, or a key not the certificate's. */
  WssCertKeyPair: 'wss_cert_key_pair',
  /** Cloud server URL is unreachable or signaling disconnected with an error. */
  CloudUnreachable: 'cloud_unreachable',
  /** Stored cloud credentials were rejected (expired or revoked). */
  CloudAuthExpired: 'cloud_auth_expired',
  /** Device-code login was denied in the browser. */
  CloudLoginDenied: 'cloud_login_denied',
  CloudCredentialsSave: 'cloud_credentials_save',
  /** Device-code login expired before approval. */
  CloudLoginExpired: 'cloud_login_expired',
  /** The Cloud server has no hub registration: it is older than this program. */
  CloudOutdated: 'cloud_outdated',
  /** Cloud rejected hub registration or publication. */
  CloudPublishFailed: 'cloud_publish_failed',
  /** The WebRTC transport helper binary is unavailable or failed to start. */
  CloudRtcUnavailable: 'cloud_rtc_unavailable',
} as const;
export type RemoteErrorCode = (typeof RemoteErrorCode)[keyof typeof RemoteErrorCode];

/** Pending device-code login details returned to the pairing UI (never contains device_code). */
export interface CloudLoginPending {
  readonly userCode: string;
  readonly verificationUrl: string;
  readonly verificationUrlComplete: string;
  readonly expiresAt: number;
}

/** Signed-in Cloud account summary (never contains bearer tokens). */
export interface RemoteCloudUser {
  readonly id: string;
  readonly username: string;
  readonly email: string | null;
  readonly displayName: string | null;
}

/** Cloud connectivity and publishing state inside RemoteStatus. */
export interface RemoteCloudStatus {
  /** Configured Cloud server base URL ('' when unconfigured). */
  url: string;
  /** Set by a command-line flag (--cloud-url) or env, so settings cannot change it. */
  locked: boolean;
  /** Whether `remote.cloud.publish` is enabled. */
  publish: boolean;
  /** Whether stored credentials exist for the configured URL. */
  signedIn: boolean;
  user?: RemoteCloudUser;
  pendingLogin?: CloudLoginPending;
  /** Whether the hub is currently registered and published in the Cloud directory. */
  published: boolean;
  /** Whether the hub signaling WebSocket is connected to Cloud. */
  connected: boolean;
  /** Number of active Cloud WebRTC sessions. */
  activeSessions: number;
  /** Whether a WebRTC helper binary or custom RTC helper is available. */
  rtcAvailable: boolean;
  error?: string;
}

/** The hub's remote publishing as its settings page shows it. */
export interface RemoteStatus {
  hubId: string;
  /** The hub's static X25519 public key (hex). */
  pubkey: string;
  /** keyFingerprint of pubkey. */
  fingerprint: string;
  /** The hub's name as its devices show it (hubname.ts): the remote.name
   * setting, else defaultName; '' when there is none. */
  name: string;
  /** The name the hub has while remote.name is empty: the computer's. */
  defaultName: string;
  /** The host name and account user the hub runs as. */
  host: string;
  user: string;
  platform: string;
  /** A headless hub (`serve`), not the desktop app's built-in one. */
  headless: boolean;
  ssh: {
    setting: SshSetting;
    /** client.sock and `dial` exist on this platform (Linux, macOS). */
    supported: boolean;
    enabled: boolean;
    listening: boolean;
    /** The client.sock path. */
    socket: string;
    /** The binary `dial` runs, and whether its path survives updates. */
    binary: string;
    binaryStable: boolean;
    instance: string;
    /** The command a restricted SSH key runs. */
    dialCommand: string;
    /** The authorized_keys options before a restricted key. */
    authorizedKeysPrefix: string;
    /** An example `pair` command line. */
    pairExample: string;
    /** Number of active SSH/socket hublink sessions. */
    activeSessions: number;
    error?: string;
  };
  wss: {
    /** The configured address (`host:port`), '' when off. */
    listen: string;
    /** Set by a command-line flag, so the settings cannot change it. */
    locked: boolean;
    listening: boolean;
    /** Number of active direct WSS hublink sessions. */
    activeSessions: number;
    /** The address bound, `wss://host:port/hublink` (the port chosen for port 0). */
    bound?: string;
    /** The URLs pairing offers carry (remote.wss.advertise, else computed), at most 4. */
    urls: string[];
    spkiPin?: string;
    selfSigned?: boolean;
    /** The served certificate; notAfter in epoch ms. */
    cert?: { subject: string; dnsNames: string[]; notAfter: number };
    error?: string;
  };
  pairing: {
    /** HublinkPolicy.pairingCode and pairingRequests. */
    code: boolean;
    requests: boolean;
    codeTtlMs: number;
    maxCodes: number;
    liveCodes: number;
    pendingRequests: number;
  };
  cloud: RemoteCloudStatus;
}

export const CloudPairState = {
  Open: 'open',
  Claimed: 'claimed',
  Confirmed: 'confirmed',
  Expired: 'expired',
  Cancelled: 'cancelled',
} as const;
export type CloudPairState = (typeof CloudPairState)[keyof typeof CloudPairState];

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
  readonly status: CloudPairState;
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

export type CloudPairStatusResult = {
  readonly sessionId: string;
  readonly expiresAt: number;
} & (
  | { readonly status: Exclude<CloudPairState, 'claimed'> }
  | {
      readonly status: 'claimed';
      readonly deviceName?: string;
      readonly fingerprint: string;
      readonly devicePubkey: string;
      readonly deviceClass: DeviceClass;
    }
);

export type DirectoryClaim = Extract<CloudPairStatusResult, { status: 'claimed' }>;
export interface CloudPairingWindow {
  readonly windowId: string;
  readonly expiresAt: number;
  readonly hubId: string;
  readonly fingerprint: string;
  readonly claim?: DirectoryClaim;
}

export interface ConfirmCloudPairResult {
  readonly device: PairedDevice;
  readonly session: CloudPairingSessionInfo & {
    readonly status: 'confirmed';
    readonly claimedDevicePubkey: string;
    readonly claimedPopVerified: true;
    /** Cloud's id, independent of the local device.id. */
    readonly confirmedDeviceId: string;
  };
}

/** Maximum length of a configured Cloud server URL (`remote.cloud.url`). */
const MAX_CLOUD_URL = 512;

export const HOST_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;

export interface ListenAddress {
  readonly host: string;
  readonly port: number;
}

/** Parses `host:port` or `[ipv6]:port` (port 0: a free one). The host is
 * required, so listening on every interface (`0.0.0.0`, `[::]`) is always
 * written out. Throws a message for the flag otherwise. */
export function parseListenAddress(s: string, ipv6: (host: string) => boolean): ListenAddress {
  const m = /^\[([^\]]+)\]:(\d{1,5})$/.exec(s) ?? /^([^:[\]]+):(\d{1,5})$/.exec(s);
  if (!m) throw new Error('expected host:port or [ipv6]:port');
  const host = m[1]!;
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port > 65535) throw new Error(`port ${m[2]} out of range`);
  if (s.startsWith('[')) {
    if (!ipv6(host)) throw new Error(`${host} is not an IPv6 address`);
  } else if (!HOST_NAME_RE.test(host)) throw new Error(`${host} is not a host name`);
  return { host, port };
}

/** Whether hostname is a loopback host where plaintext http:// is allowed for local development. */
export function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
}

/** Why raw is not a valid `remote.cloud.url`, or undefined when valid ('' disables cloud). */
export function cloudUrlRefusal(raw: string): string | undefined {
  if (raw === '') return undefined;
  if (raw !== raw.trim()) return 'must not have leading or trailing whitespace';
  if (raw.length > MAX_CLOUD_URL) return `at most ${MAX_CLOUD_URL} characters`;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'must be a valid URL';
  }
  if (u.username || u.password) return 'must not contain credentials';
  if (u.search || raw.includes('?')) return 'must not contain a query';
  if (u.hash || raw.includes('#')) return 'must not contain a fragment';
  if (!u.hostname) return 'must include a host';
  if (u.protocol === 'https:') return undefined;
  if (u.protocol === 'http:' && isLoopbackHostname(u.hostname)) return undefined;
  return 'must use https:// (or http://127.0.0.1 / http://localhost for local development)';
}

/** Normalizes a validated Cloud base URL by stripping trailing slashes; returns '' for empty input. */
export function normalizeCloudUrl(raw: string): string {
  const s = raw.trim();
  if (!s) return '';
  const u = new URL(s);
  return `${u.origin}${u.pathname}`.replace(/\/+$/, '');
}

/** Whether a Cloud base URL points to a loopback host (allowing http:// and loopback ICE candidates). */
export function isLoopbackCloudUrl(url: string): boolean {
  try {
    return isLoopbackHostname(new URL(url).hostname);
  } catch {
    return false;
  }
}
