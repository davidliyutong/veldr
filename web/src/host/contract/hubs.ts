// Paired remote Hub addresses, connection snapshots, notifications, and lifecycle IPC contract.

import {
  ALL_MODES,
  booleanSchema,
  CONTRACT_LIMITS,
  CONTROL_CHARS,
  fail,
  hasExactKeys,
  HEX64_RE,
  HUB_ID_RE,
  INSTANCE_RE,
  isPlainObject,
  MAIN_ONLY,
  ok,
  voidSchema,
  type EndpointSpec,
  type Schema,
} from './schema';

/** Known paired Hub transport address variants (PLAN.md §6.6, §8.1): an SSH
 * target running `<slug> dial` (with the remote hub's executable as an
 * absolute path when it is not on the non-interactive PATH), a `wss://`
 * endpoint (its certificate's SPKI pin `sha256/<base64>` when the system's
 * trust does not cover it), or a WebRTC peer. */
export type KnownHubAddress =
  | { kind: 'ssh'; target: string; instance?: string; binary?: string }
  | { kind: 'wss'; url: string; spkiPin?: string }
  | { kind: 'rtc'; hubId: string; cloudUrl?: string };

/** Preserved future address kind from a newer desktop build. */
export type UnknownHubAddress = { kind: string; [key: string]: unknown };

/** Discriminated Hub address union preserving unknown future kinds untouched. */
export type HubAddress = KnownHubAddress | UnknownHubAddress;

/** Connection lifecycle state for a paired remote Hub. */
export type HubConnectionState =
  | 'local'
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'pairing'
  | 'revoked'
  | 'upgrade_required'
  | 'unsupported_address'
  | 'key_mismatch'
  | 'error';

/** Summary of one paired remote Hub presented to the UI. */
export interface PairedHubSummary {
  id: string;
  name: string;
  address: HubAddress;
  pubkey: string;
  notifications: boolean;
  build?: string;
  apiVersion?: number;
  caps?: string[];
  supportedAddress: boolean;
  state: HubConnectionState;
  error?: string;
  errorCode?: string;
  stderr?: string;
}

/** Snapshot of paired Hubs and the window's active Hub. */
export interface HubListSnapshot {
  activeHubId: string;
  devicePubkey: string;
  hubs: PairedHubSummary[];
}

/** Parameters for toggling background notifications for a paired Hub. */
export interface HubNotificationsArgs {
  hubId: string;
  enabled: boolean;
}

/** Live status update pushed by the desktop shell when a paired Hub changes state. */
export interface HubStatusEvent {
  hubId: string;
  state: HubConnectionState;
  build?: string;
  apiVersion?: number;
  caps?: string[];
  error?: string;
  errorCode?: string;
  stderr?: string;
  activeHubId?: string;
}

// ---- Validators & decoders ----

const HUB_CONN_STATES: ReadonlySet<string> = new Set([
  'local',
  'disconnected',
  'connecting',
  'connected',
  'pairing',
  'revoked',
  'upgrade_required',
  'unsupported_address',
  'key_mismatch',
  'error',
]);
// Standard base64 of a 32-byte SHA-256: 43 characters, the last with two zero bits, and one '='.
const SPKI_PIN_RE = /^sha256\/[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;
// An X25519 public key: 64 hex, or unpadded base64url of 32 bytes (a pairing offer's form).
const HUB_KEY_RE = /^(?:[0-9a-fA-F]{64}|[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048])$/;

/** Whether v is a hub's WSS endpoint as an address may hold it: `wss://`
 * with a host, without credentials, bounded, without control characters. */
export function isValidWssHubUrl(v: unknown): v is string {
  if (typeof v !== 'string' || !v || v.length > CONTRACT_LIMITS.maxHubUrlLen || CONTROL_CHARS.test(v) || /\s/.test(v)) return false;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  return u.protocol === 'wss:' && u.hostname !== '' && u.username === '' && u.password === '';
}

/** Whether v is a certificate's SPKI pin: `sha256/<base64 of 32 bytes>`. */
export function isValidSpkiPin(v: unknown): v is string {
  return typeof v === 'string' && SPKI_PIN_RE.test(v);
}

/** Whether v is the path of a remote hub's executable: absolute, at most
 * maxHubBinaryBytes of UTF-8, without control characters. */
export function isValidHubBinary(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    v.startsWith('/') &&
    !CONTROL_CHARS.test(v) &&
    new TextEncoder().encode(v).byteLength <= CONTRACT_LIMITS.maxHubBinaryBytes
  );
}

/** Whether v is a hub's static public key as PairOfferArgs `hubKey` takes it. */
export function isValidHubKey(v: unknown): v is string {
  return typeof v === 'string' && HUB_KEY_RE.test(v);
}

function decodeHubAddress(raw: unknown): HubAddress | undefined {
  if (!isPlainObject(raw) || typeof raw.kind !== 'string' || !raw.kind || raw.kind.length > 32 || CONTROL_CHARS.test(raw.kind)) {
    return undefined;
  }
  if (raw.kind === 'ssh') {
    if (
      typeof raw.target !== 'string' ||
      !raw.target ||
      raw.target.length > CONTRACT_LIMITS.maxSshTargetLen ||
      CONTROL_CHARS.test(raw.target)
    ) {
      return undefined;
    }
    const out: { kind: 'ssh'; target: string; instance?: string; binary?: string } = { kind: 'ssh', target: raw.target };
    if (raw.instance !== undefined && raw.instance !== '') {
      if (typeof raw.instance !== 'string' || !INSTANCE_RE.test(raw.instance)) return undefined;
      out.instance = raw.instance;
    }
    if (raw.binary !== undefined && raw.binary !== '') {
      if (!isValidHubBinary(raw.binary)) return undefined;
      out.binary = raw.binary;
    }
    return out;
  }
  if (raw.kind === 'wss') {
    if (!isValidWssHubUrl(raw.url)) return undefined;
    const out: { kind: 'wss'; url: string; spkiPin?: string } = { kind: 'wss', url: raw.url };
    if (raw.spkiPin !== undefined && raw.spkiPin !== '') {
      if (!isValidSpkiPin(raw.spkiPin)) return undefined;
      out.spkiPin = raw.spkiPin;
    }
    return out;
  }
  if (raw.kind === 'rtc') {
    if (typeof raw.hubId !== 'string' || !HUB_ID_RE.test(raw.hubId)) return undefined;
    const out: { kind: 'rtc'; hubId: string; cloudUrl?: string } = { kind: 'rtc', hubId: raw.hubId };
    if (raw.cloudUrl !== undefined && raw.cloudUrl !== '') {
      if (typeof raw.cloudUrl !== 'string' || raw.cloudUrl.length > CONTRACT_LIMITS.maxWebUrlLen || CONTROL_CHARS.test(raw.cloudUrl)) {
        return undefined;
      }
      out.cloudUrl = raw.cloudUrl;
    }
    return out;
  }
  // Preserve unknown future address kinds untouched (bounded copy).
  const keys = Object.keys(raw);
  if (keys.length > 32) return undefined;
  return { ...raw, kind: raw.kind } as UnknownHubAddress;
}

export function decodePairedHubSummary(raw: unknown): PairedHubSummary | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (typeof raw.id !== 'string' || !HUB_ID_RE.test(raw.id)) return undefined;
  if (typeof raw.name !== 'string' || !raw.name || raw.name.length > CONTRACT_LIMITS.maxHubNameLen) return undefined;
  const address = decodeHubAddress(raw.address);
  if (!address) return undefined;
  if (typeof raw.pubkey !== 'string' || !HEX64_RE.test(raw.pubkey)) return undefined;
  if (typeof raw.notifications !== 'boolean') return undefined;
  if (typeof raw.supportedAddress !== 'boolean') return undefined;
  if (typeof raw.state !== 'string' || !HUB_CONN_STATES.has(raw.state)) return undefined;
  const out: PairedHubSummary = {
    id: raw.id,
    name: raw.name,
    address,
    pubkey: raw.pubkey,
    notifications: raw.notifications,
    supportedAddress: raw.supportedAddress,
    state: raw.state as HubConnectionState,
  };
  if (raw.build !== undefined) {
    if (typeof raw.build !== 'string' || raw.build.length > CONTRACT_LIMITS.maxHubBuildLen) return undefined;
    out.build = raw.build;
  }
  if (raw.apiVersion !== undefined) {
    if (typeof raw.apiVersion !== 'number' || !Number.isInteger(raw.apiVersion) || raw.apiVersion < 1) return undefined;
    out.apiVersion = raw.apiVersion;
  }
  if (raw.caps !== undefined) {
    if (!Array.isArray(raw.caps) || raw.caps.length > CONTRACT_LIMITS.maxHubCaps) return undefined;
    const caps: string[] = [];
    for (const c of raw.caps) {
      if (typeof c !== 'string' || c.length === 0 || c.length > 64) return undefined;
      caps.push(c);
    }
    out.caps = caps;
  }
  if (raw.error !== undefined) {
    if (typeof raw.error !== 'string' || raw.error.length > CONTRACT_LIMITS.maxHubErrorLen) return undefined;
    out.error = raw.error;
  }
  if (raw.errorCode !== undefined) {
    if (typeof raw.errorCode !== 'string' || raw.errorCode.length > 64) return undefined;
    out.errorCode = raw.errorCode;
  }
  if (raw.stderr !== undefined) {
    if (typeof raw.stderr !== 'string' || raw.stderr.length > CONTRACT_LIMITS.maxHubStderrLen) return undefined;
    out.stderr = raw.stderr;
  }
  return out;
}

const hubIdSchema: Schema<string> = {
  description: 'paired hub id',
  limits: { maxLen: CONTRACT_LIMITS.maxHubIdLen },
  decode(raw) {
    return typeof raw === 'string' && HUB_ID_RE.test(raw) ? ok(raw) : fail('invalid hubId');
  },
};

const hubListSnapshotSchema: Schema<HubListSnapshot> = {
  description: 'paired hubs snapshot',
  limits: { maxHubs: CONTRACT_LIMITS.maxHubs },
  decode(raw) {
    if (!hasExactKeys(raw, ['activeHubId', 'devicePubkey', 'hubs'])) return fail('expected {activeHubId, devicePubkey, hubs}');
    if (typeof raw.activeHubId !== 'string' || !HUB_ID_RE.test(raw.activeHubId)) return fail('invalid activeHubId');
    if (typeof raw.devicePubkey !== 'string' || (raw.devicePubkey !== '' && !HEX64_RE.test(raw.devicePubkey))) {
      return fail('invalid devicePubkey');
    }
    if (!Array.isArray(raw.hubs) || raw.hubs.length > CONTRACT_LIMITS.maxHubs) return fail('invalid hubs array');
    const hubs: PairedHubSummary[] = [];
    for (const item of raw.hubs) {
      const parsed = decodePairedHubSummary(item);
      if (!parsed) return fail('invalid hub summary');
      hubs.push(parsed);
    }
    return ok({ activeHubId: raw.activeHubId, devicePubkey: raw.devicePubkey, hubs });
  },
};

const hubNotificationsArgsSchema: Schema<HubNotificationsArgs> = {
  description: 'set hub background notifications',
  decode(raw) {
    if (!hasExactKeys(raw, ['hubId', 'enabled'])) return fail('expected {hubId, enabled}');
    if (typeof raw.hubId !== 'string' || !HUB_ID_RE.test(raw.hubId)) return fail('invalid hubId');
    if (typeof raw.enabled !== 'boolean') return fail('invalid enabled');
    return ok({ hubId: raw.hubId, enabled: raw.enabled });
  },
};

const hubStatusEventSchema: Schema<HubStatusEvent> = {
  description: 'hub connection status update',
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    if (typeof raw.hubId !== 'string' || !HUB_ID_RE.test(raw.hubId)) return fail('invalid hubId');
    if (typeof raw.state !== 'string' || !HUB_CONN_STATES.has(raw.state)) return fail('invalid state');
    const out: HubStatusEvent = { hubId: raw.hubId, state: raw.state as HubConnectionState };
    if (typeof raw.build === 'string' && raw.build.length <= CONTRACT_LIMITS.maxHubBuildLen) out.build = raw.build;
    if (typeof raw.apiVersion === 'number' && Number.isInteger(raw.apiVersion) && raw.apiVersion >= 1) out.apiVersion = raw.apiVersion;
    if (
      Array.isArray(raw.caps) &&
      raw.caps.length <= CONTRACT_LIMITS.maxHubCaps &&
      raw.caps.every((c) => typeof c === 'string' && c.length <= 64)
    ) {
      out.caps = [...raw.caps];
    }
    if (typeof raw.error === 'string' && raw.error.length <= CONTRACT_LIMITS.maxHubErrorLen) out.error = raw.error;
    if (typeof raw.errorCode === 'string' && raw.errorCode.length <= 64) out.errorCode = raw.errorCode;
    if (typeof raw.stderr === 'string' && raw.stderr.length <= CONTRACT_LIMITS.maxHubStderrLen) out.stderr = raw.stderr;
    if (typeof raw.activeHubId === 'string' && HUB_ID_RE.test(raw.activeHubId)) out.activeHubId = raw.activeHubId;
    return ok(out);
  },
};

// ---- Endpoints ----

export const HUB_CORE_ENDPOINTS = {
  'hubs.list': {
    name: 'hubs.list',
    channel: 'desktop:hubs-list',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: voidSchema,
    result: hubListSnapshotSchema,
    fallback: { activeHubId: 'local', devicePubkey: '', hubs: [] } as HubListSnapshot,
  },
  'hubs.remove': {
    name: 'hubs.remove',
    channel: 'desktop:hubs-remove',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: hubIdSchema,
    result: booleanSchema,
    fallback: false,
  },
  'hubs.switchWindowHub': {
    name: 'hubs.switchWindowHub',
    channel: 'desktop:hubs-switch-window',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: hubIdSchema,
    result: booleanSchema,
    fallback: false,
  },
  'hubs.reconnect': {
    name: 'hubs.reconnect',
    channel: 'desktop:hubs-reconnect',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: hubIdSchema,
    result: booleanSchema,
    fallback: false,
  },
  'hubs.setNotifications': {
    name: 'hubs.setNotifications',
    channel: 'desktop:hubs-set-notifications',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: hubNotificationsArgsSchema,
    result: booleanSchema,
    fallback: false,
  },
  'hubs.status': {
    name: 'hubs.status',
    channel: 'desktop:hubs-status',
    kind: 'event',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: hubStatusEventSchema,
  },
} as const satisfies Record<string, EndpointSpec<unknown, unknown>>;
