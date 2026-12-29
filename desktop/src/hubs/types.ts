// Shared types, constants, and key/address validation helpers for desktop remote Hubs.
import type { LoadNativeAddonOptions } from '../../../backend/shared/native/index';
import type { ChannelClient } from '../../../backend/shared/proto/hublink/bridge';
import type { RemoteSessionSnapshot } from '../remoteRouter';
import {
  BROWSER_CONTROL_CAPABILITY,
  FORWARD_CAPABILITY,
  PAIRING_REQUEST_CAPABILITY,
  VAULT_PROOF_CAPABILITY,
  SAVE_PRECONDITIONS_CAPABILITY,
  SAVE_RECREATE_CAPABILITY,
  type HublinkSession,
  type Transport,
} from '../../../backend/shared/proto/hublink/index';
import { PAIRING_CODE_CAPABILITY } from '../../../backend/shared/proto/pairing/request';
import {
  CONTRACT_LIMITS,
  type HubAddress,
  type PartitionEvidence,
  type HubPairProgress,
  type HubStatusEvent,
  type KnownHubAddress,
} from '@workspace/desktop-contract';
import type { OfferPairingDeps } from '../hubPairing';
import type { Prepared, SafeStorage } from '../unlockStore';

export const DEVICE_KEY_FILE = 'device-key.json';
export const HUBS_FILE = 'hubs.json';
export const MAX_PAIRED_HUBS = CONTRACT_LIMITS.maxHubs;
export const CLIENT_HUBLINK_CAPS = [
  FORWARD_CAPABILITY,
  PAIRING_REQUEST_CAPABILITY,
  PAIRING_CODE_CAPABILITY,
  VAULT_PROOF_CAPABILITY,
  BROWSER_CONTROL_CAPABILITY,
  SAVE_PRECONDITIONS_CAPABILITY,
  SAVE_RECREATE_CAPABILITY,
] as const;

const HEX64_RE = /^[0-9a-fA-F]{64}$/;
export const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

export class HubKeyMismatchError extends Error {
  readonly code = 'key_mismatch' as const;
  constructor(message: string) {
    super(message);
    this.name = 'HubKeyMismatchError';
  }
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function normalizePubkeyHex(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return HEX64_RE.test(trimmed) ? trimmed.toLowerCase() : undefined;
}

export function pubkeyHexToBytes(hex: string): Uint8Array {
  const norm = normalizePubkeyHex(hex);
  if (!norm) throw new RangeError('invalid 64-char hex X25519 public key');
  return new Uint8Array(Buffer.from(norm, 'hex'));
}

export function isKnownAddressKind(address: HubAddress): address is KnownHubAddress {
  return address.kind === 'ssh' || address.kind === 'wss' || address.kind === 'rtc';
}

export interface StoredHubRecord {
  id: string;
  name: string;
  address: HubAddress;
  /** Permanently pinned 64-char lowercase hex backend static X25519 pubkey. */
  pubkey: string;
  notifications?: boolean;
  build?: string;
  apiVersion?: number;
  /** Device id assigned by the backend at pair time (for best-effort self-revoke on remove). */
  deviceId?: string;
}

export interface SshPairCommandResult {
  readonly code: number | null;
  readonly stdout: string;
  /** What ssh and the remote command wrote, as they wrote it. */
  readonly stderr: string;
  /** Why the shell ended it, when it did: ssh did not start (spawn) or did
   * not finish in time (timeout). */
  readonly failure?: 'spawn' | 'timeout';
}

export type SshPairRunner = (opts: {
  target: string;
  instance?: string;
  stdinJson: string;
  controlDir?: string;
  bin?: string;
  sshBin?: string;
  timeoutMs?: number;
}) => Promise<SshPairCommandResult>;

export interface RemoteHubAgentEvent {
  readonly hubId: string;
  readonly hubName: string;
  readonly machine: string;
  readonly data: Record<string, unknown>;
  readonly sound: boolean;
}

export interface FormattedRemoteAgentNotification {
  readonly status: 'blocked' | 'done';
  readonly who: string;
  readonly title: string;
  readonly body: string;
  readonly tag: string;
  readonly urgency: 'critical' | 'normal';
  readonly silent: boolean;
}

export type HubTransportDialer = (
  address: KnownHubAddress,
  opts: {
    readonly hubId: string;
    readonly controlDir?: string;
    readonly onStderr: (line: string) => void;
    /** Aborted when the dial is no longer wanted (a pairing cancelled, another WSS endpoint won). */
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  },
) => Promise<Transport> | Transport;

/** Timing of pairing by code (hubPairing.ts defaults; tests shorten them). */
export type OfferPairingTiming = Pick<OfferPairingDeps, 'wssTimeoutMs' | 'submitTimeoutMs' | 'retryMinMs' | 'retryMaxMs' | 'now'>;

export type { PartitionEvidence };
export type CatalogStatus = PartitionEvidence['catalog'];
export type PartitionOutcome = PartitionEvidence['outcome'];

export interface RemoteHubManagerOptions {
  readonly onPartitionDecision?: (decision: PartitionEvidence) => void;
  readonly userDataDir: string;
  readonly safeStorage: SafeStorage;
  readonly appVersion: string;
  readonly platform?: string;
  readonly controlDir?: string;
  readonly defaultDeviceName?: string;
  readonly nativeAddon?: LoadNativeAddonOptions;
  readonly cloudNetwork?: Parameters<typeof import('../../../backend/shared/cloud/http').cloudNetwork>[0];
  readonly localHub?: (path: string, init?: RequestInit) => Promise<Response>;
  readonly prepareKeychain?: () => Promise<Prepared>;
  readonly runSshPair?: SshPairRunner;
  readonly dialTransport?: HubTransportDialer;
  /** Clears Electron session storage/cache for `persist:hub-<hubId>` on hub deletion. */
  readonly clearHubSession?: (partition: string) => Promise<void> | void;
  /** Called whenever a hub's connection status changes. */
  readonly onStatus?: (ev: HubStatusEvent) => void;
  /** Called as a pairing by code goes on (pairOffer). */
  readonly onPairProgress?: (p: HubPairProgress) => void;
  readonly pairTiming?: OfferPairingTiming;
  /** Called when an authenticated `mode === 'normal'` session connects. */
  readonly onConnected?: (hubId: string, session: HublinkSession, deviceId?: string) => void;
  /** Called on transient disconnect (listeners for remote forwards stay open!). */
  readonly onDisconnected?: (hubId: string, reason: string) => void;
  /** Called when a device is revoked (remote forwards MUST close immediately!). */
  readonly onRevoked?: (hubId: string, reason: string) => void;
  /** Called when a paired hub is deleted (close forwards, switch windows back to local, etc.).
   * Awaited before clearing and deleting the hub's session partition directory. */
  readonly onRemoved?: (hubId: string) => void | Promise<void>;
  /** Called when a background-subscribed hub delivers an agent status event on `/ws`. */
  readonly onAgentEvent?: (ev: RemoteHubAgentEvent) => void;
  /** Optional API version compatibility window (defaults to `[SUPPORTED_API_MIN, SUPPORTED_API_MAX]`). */
  readonly apiRange?: { readonly min: number; readonly max: number };
  readonly handshakeTimeoutMs?: number;
  readonly reconnectMinMs?: number;
  readonly reconnectMaxMs?: number;
  readonly keepAliveIntervalMs?: number;
  readonly keepAliveTimeoutMs?: number;
  readonly keepAliveMisses?: number;
  readonly resumeProbeTimeoutMs?: number;
}

export type HubOffline = (
  | { readonly state: 'disconnected' | 'error'; retry?: ReturnType<typeof setTimeout> }
  | { readonly state: 'pairing' | 'revoked' | 'upgrade_required' | 'key_mismatch' }
) & {
  error?: string;
  errorCode?: string;
  stderr?: string;
};

export interface HubAttempt {
  readonly state: 'connecting';
  readonly controller: AbortController;
  readonly task: Promise<RemoteSessionSnapshot>;
  readonly finish: (result: RemoteSessionSnapshot) => void;
  transport?: { close(reason?: string): void };
  stderr?: string;
}

export interface HubLink {
  readonly state: 'connected';
  readonly session: HublinkSession;
  stderr?: string;
  stopKeepAlive?: () => void;
  channel?: ChannelClient;
}

export type HubConnection = HubOffline | HubAttempt | HubLink | { readonly state: 'removing'; readonly session?: HublinkSession };

export type RemoteHubActivityKind = 'forward' | 'download';

export interface HubRuntime {
  readonly id: string;
  connection: HubConnection;
  backoffMs: number;
  /** Windows currently attached to this hub (keeps session connected even if notifications=false). */
  readonly attachedWindows: Set<string>;
  /** Active background activity leases (forwards, downloads) keeping the session connected. */
  readonly activities: Set<symbol>;
}
