// Types of the hub's remote publishing (docs/features/46-remote-mode.md):
// what the hublink server lets in, the endpoints a pairing offer names, and
// the status the settings show.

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
  /** Device-code login expired before approval. */
  CloudLoginExpired: 'cloud_login_expired',
  /** Cloud rejected hub registration or publication. */
  CloudPublishFailed: 'cloud_publish_failed',
  /** The WebRTC transport helper binary is unavailable or failed to start. */
  CloudRtcUnavailable: 'cloud_rtc_unavailable',
} as const;
export type RemoteErrorCode = (typeof RemoteErrorCode)[keyof typeof RemoteErrorCode];

/** What the hublink server accepts beyond paired devices on client.sock. */
export interface HublinkPolicy {
  /** Connections relayed by `<slug> dial` (DIAL_RELAY_MAGIC, SSH); refused with `ssh_disabled` when off. */
  relay: boolean;
  /** Unknown devices may submit a pair request without a code (over a relay or client.sock). */
  pairingRequests: boolean;
  /** Unknown devices may pair with a one-time code (over any transport). */
  pairingCode: boolean;
}

/** Where a pairing offer says the hub can be reached (PairingOffer's wss and ssh). */
export interface OfferEndpoints {
  wss?: { url: string; pin?: string }[];
  ssh?: { user?: string; host?: string; instance?: string; bin?: string };
}

/** Pending device-code login details returned to the admin UI (never contains device_code). */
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
    setting: 'auto' | 'on' | 'off';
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
