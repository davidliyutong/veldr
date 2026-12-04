// Desktop remote mode Hub store, device X25519 identity, SSH pairing, pairing
// by code (hubPairing.ts), dialing over SSH and WSS, orphan `hub-*` partition
// cleanup, hublink session lifecycle, and multi-hub background notification
// aggregation (PLAN.md §6.1, §6.3, §6.6, §7, §8.1; docs/features/46-remote-mode.md).
import { spawn } from 'node:child_process';
import { readdirSync, rmSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve, sep } from 'node:path';
import tls from 'node:tls';
import type { ChannelClient } from '../../backend/hosts/desktop/bridge';
import { HUB_BIN, validInstance } from '../../backend/shared/lib/brand';
import { UNSET_FOREIGN_RUNTIME_VARS } from '../../backend/shared/lib/bunenv';
import {
  generateX25519KeyPair,
  HUBLINK_PROTO_VERSION,
  HublinkHandshakeError,
  openClientSession,
  PAIRING_CODE_CAPABILITY,
  remoteSh,
  shQuote,
  sshControlArgs,
  sshTransport,
  x25519PublicFromPrivate,
  type Hello,
  type HublinkSession,
  type Transport,
  type X25519KeyPair,
} from '../../backend/shared/proto/hublink/index';
// The WSS client directly: the transports' barrel pulls in WebRTC.
import { connectWssTransport, WssTransportError } from '../../backend/shared/proto/hublink-transports/wss';
import {
  CONTRACT_LIMITS,
  isValidHubBinary,
  isValidSpkiPin,
  isValidWssHubUrl,
  type HubAddress,
  type HubConnectionState,
  type HubListSnapshot,
  type HubPairProgress,
  type HubStatusEvent,
  type KnownHubAddress,
  type PairedHubSummary,
  type PairOfferArgs,
  type PairOfferResult,
  type PairSshArgs,
  type PairSshResult,
} from '../../web/src/host/contract';
import { runOfferPairing, type OfferPairingDeps } from './hubPairing';
import { HUB_DIR_PREFIX, remoteHubPartition } from './origin';
import { isValidHubId } from './policy';
import {
  openHublinkChannel,
  sendHublinkRequest,
  submitHublinkPairRequest,
  SUPPORTED_API_MAX,
  SUPPORTED_API_MIN,
  type RemoteSessionProvider,
  type RemoteSessionSnapshot,
} from './remoteRouter';
import { readSmall, writeAtomic, type Prepared, type SafeStorage } from './unlockStore';

export const DEVICE_KEY_FILE = 'device-key.json';
export const HUBS_FILE = 'hubs.json';
export const MAX_PAIRED_HUBS = CONTRACT_LIMITS.maxHubs;
export const CLIENT_HUBLINK_CAPS = [
  'forward.stream',
  'pairing.request',
  PAIRING_CODE_CAPABILITY,
  'vault.proof',
  'browser.control',
] as const;

const HEX64_RE = /^[0-9a-fA-F]{64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_HUBS_FILE_BYTES = 256 * 1024;
const MAX_PAIR_STDOUT = 64 * 1024;
const MAX_PAIR_STDERR = 8 * 1024;
const DEFAULT_PAIR_TIMEOUT_MS = 20_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const DEFAULT_WSS_DIAL_TIMEOUT_MS = 10_000;

export class HubKeyMismatchError extends Error {
  readonly code = 'key_mismatch' as const;
  constructor(message: string) {
    super(message);
    this.name = 'HubKeyMismatchError';
  }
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

// ---- Device X25519 static keypair protected by safeStorage ----

export interface DeviceIdentity {
  readonly keyPair: X25519KeyPair;
  readonly publicKeyHex: string;
}

export interface DeviceKeyStoreOptions {
  readonly prepare?: () => Promise<Prepared>;
  readonly generateKeyPair?: () => X25519KeyPair;
}

interface PersistedDeviceKey {
  version: 1;
  publicKey: string;
  privateKey: string;
}

/** Generates and persists the desktop installation's X25519 static keypair in
 * `<userDataDir>/device-key.json` (mode `0600`), with the private key sealed
 * by Electron `safeStorage` (or an injectable keychain adapter in tests). */
export class DeviceKeyStore {
  private readonly file: string;
  private cached?: DeviceIdentity;
  private cachedPubHex?: string;
  private prepared?: Promise<Prepared>;

  constructor(
    userDataDir: string,
    private readonly safe: SafeStorage,
    private readonly opts: DeviceKeyStoreOptions = {},
  ) {
    this.file = join(userDataDir, DEVICE_KEY_FILE);
  }

  private ready(): Promise<Prepared> {
    this.prepared ??= this.opts.prepare ? this.opts.prepare().catch((): Prepared => ({ use: true })) : Promise.resolve({ use: true });
    return this.prepared;
  }

  private safeAvailable(): boolean {
    try {
      return this.safe.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  /** Returns the cached public key hex if already loaded or read, else empty string. */
  cachedPublicKeyHex(): string {
    return this.cached?.publicKeyHex ?? this.cachedPubHex ?? '';
  }

  /** Reads and validates `device-key.json` without touching `prepare()` or `safeStorage`. */
  private async readPersisted(): Promise<{ pubHex: string; privateKey: string } | null> {
    const raw = await readSmall(this.file);
    if (raw === undefined) return null;
    let parsed: Partial<PersistedDeviceKey>;
    try {
      parsed = JSON.parse(raw) as Partial<PersistedDeviceKey>;
    } catch {
      return null;
    }
    if (parsed.version !== 1 || typeof parsed.publicKey !== 'string' || typeof parsed.privateKey !== 'string') return null;
    const pubHex = normalizePubkeyHex(parsed.publicKey);
    if (!pubHex) return null;
    this.cachedPubHex = pubHex;
    return { pubHex, privateKey: parsed.privateKey };
  }

  /** Reads only the plaintext `publicKey` hex from `device-key.json` without
   * touching `prepare()` (keychain migration) or `safeStorage`. */
  async readPublicKeyHex(): Promise<string> {
    const cached = this.cachedPublicKeyHex();
    if (cached) return cached;
    const persisted = await this.readPersisted();
    return persisted?.pubHex ?? '';
  }

  /** Loads the persisted device X25519 keypair without creating one.
   * Checks `device-key.json` first so an absent or invalid file never touches
   * the system keychain or `safeStorage`. */
  async load(): Promise<DeviceIdentity | null> {
    if (this.cached) return this.cached;
    const persisted = await this.readPersisted();
    if (!persisted) return null;
    const p = await this.ready();
    if (!p.use || !this.safeAvailable()) return null;
    let privHex: string | undefined;
    try {
      privHex = normalizePubkeyHex(this.safe.decryptString(Buffer.from(persisted.privateKey, 'base64')));
    } catch {
      return null;
    }
    if (!privHex) return null;
    const privateKey = new Uint8Array(Buffer.from(privHex, 'hex'));
    const derivedPub = x25519PublicFromPrivate(privateKey);
    const derivedHex = Buffer.from(derivedPub).toString('hex');
    if (derivedHex !== persisted.pubHex) return null;
    this.cached = {
      keyPair: { privateKey, publicKey: derivedPub },
      publicKeyHex: persisted.pubHex,
    };
    return this.cached;
  }

  /** Loads the device X25519 keypair, generating and sealing a new one via
   * `safeStorage` on first use. Returns null if `safeStorage` is unavailable
   * (never persists an unencrypted private key). */
  async loadOrCreate(): Promise<DeviceIdentity | null> {
    const existing = await this.load();
    if (existing) return existing;
    // Refuse to overwrite an existing unreadable key file silently.
    const alreadyOnDisk = await readSmall(this.file);
    if (alreadyOnDisk !== undefined) return null;
    const p = await this.ready();
    if (!p.use || !this.safeAvailable()) return null;
    const kp = (this.opts.generateKeyPair ?? generateX25519KeyPair)();
    const privHex = Buffer.from(kp.privateKey).toString('hex');
    const pubHex = Buffer.from(kp.publicKey).toString('hex');
    const sealed = this.safe.encryptString(privHex);
    const body =
      JSON.stringify({ version: 1, publicKey: pubHex, privateKey: sealed.toString('base64') } satisfies PersistedDeviceKey) + '\n';
    await writeAtomic(this.file, body);
    this.cachedPubHex = pubHex;
    this.cached = { keyPair: kp, publicKeyHex: pubHex };
    return this.cached;
  }
}

// ---- Persisted hubs.json store (0600, preserving unknown future address kinds) ----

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

interface PersistedHubsFile {
  version: 1;
  hubs: StoredHubRecord[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function sanitizeStoredAddress(raw: unknown): HubAddress | undefined {
  if (!isPlainObject(raw) || typeof raw.kind !== 'string' || !raw.kind || raw.kind.length > 32 || CONTROL_CHARS.test(raw.kind)) {
    return undefined;
  }
  if (raw.kind === 'ssh') {
    if (
      typeof raw.target !== 'string' ||
      !raw.target.trim() ||
      raw.target.length > CONTRACT_LIMITS.maxSshTargetLen ||
      CONTROL_CHARS.test(raw.target)
    ) {
      return undefined;
    }
    const out: { kind: 'ssh'; target: string; instance?: string; binary?: string } = { kind: 'ssh', target: raw.target.trim() };
    if (raw.instance !== undefined && raw.instance !== '') {
      if (typeof raw.instance !== 'string' || !validInstance(raw.instance)) return undefined;
      out.instance = raw.instance;
    }
    if (raw.binary !== undefined && raw.binary !== '') {
      if (!isValidHubBinary(raw.binary)) return undefined;
      out.binary = raw.binary;
    }
    return out;
  }
  if (raw.kind === 'wss') {
    // wss:// only, without credentials, and a pin of the one form the dialer takes.
    const url = typeof raw.url === 'string' ? raw.url.trim() : undefined;
    if (!isValidWssHubUrl(url)) return undefined;
    const out: { kind: 'wss'; url: string; spkiPin?: string } = { kind: 'wss', url };
    if (raw.spkiPin !== undefined && raw.spkiPin !== '') {
      if (!isValidSpkiPin(raw.spkiPin)) return undefined;
      out.spkiPin = raw.spkiPin;
    }
    return out;
  }
  if (raw.kind === 'rtc') {
    if (typeof raw.hubId !== 'string' || !isValidHubId(raw.hubId)) return undefined;
    const out: { kind: 'rtc'; hubId: string; cloudUrl?: string } = { kind: 'rtc', hubId: raw.hubId };
    if (raw.cloudUrl !== undefined && raw.cloudUrl !== '') {
      if (typeof raw.cloudUrl !== 'string' || raw.cloudUrl.length > CONTRACT_LIMITS.maxWebUrlLen || CONTROL_CHARS.test(raw.cloudUrl)) {
        return undefined;
      }
      out.cloudUrl = raw.cloudUrl.trim();
    }
    return out;
  }
  // Preserve unknown future address kinds untouched (PLAN.md §6.6).
  return { ...raw, kind: raw.kind } as HubAddress;
}

function sanitizeStoredHub(raw: unknown): StoredHubRecord | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (typeof raw.id !== 'string' || !isValidHubId(raw.id) || raw.id === 'local') return undefined;
  if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > CONTRACT_LIMITS.maxHubNameLen || CONTROL_CHARS.test(raw.name)) {
    return undefined;
  }
  const pubkey = normalizePubkeyHex(raw.pubkey);
  if (!pubkey) return undefined;
  const address = sanitizeStoredAddress(raw.address);
  if (!address) return undefined;
  const out: StoredHubRecord = {
    id: raw.id,
    name: raw.name.trim(),
    address,
    pubkey,
  };
  if (typeof raw.notifications === 'boolean') out.notifications = raw.notifications;
  if (typeof raw.build === 'string' && raw.build.length <= CONTRACT_LIMITS.maxHubBuildLen) out.build = raw.build;
  if (typeof raw.apiVersion === 'number' && Number.isInteger(raw.apiVersion) && raw.apiVersion >= 1) out.apiVersion = raw.apiVersion;
  if (typeof raw.deviceId === 'string' && raw.deviceId.length > 0 && raw.deviceId.length <= 128 && !CONTROL_CHARS.test(raw.deviceId)) {
    out.deviceId = raw.deviceId;
  }
  return out;
}

/** Reads a file up to `maxBytes` without following symlinks (`O_NOFOLLOW`). */
async function readBoundedFile(file: string, maxBytes: number): Promise<string | undefined> {
  const { constants } = await import('node:fs');
  const { open } = await import('node:fs/promises');
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return undefined;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > maxBytes) return undefined;
    const buf = Buffer.alloc(st.size);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

/** Persistent store for `<userData>/hubs.json` (mode `0600`). Enforces permanent
 * backend pubkey pinning per `hubId` and preserves unknown future address `kind`
 * entries verbatim across load/save cycles. */
export class HubsStore {
  readonly file: string;
  private records: StoredHubRecord[] = [];
  private loaded = false;

  constructor(userDataDir: string) {
    this.file = join(userDataDir, HUBS_FILE);
  }

  async load(): Promise<readonly StoredHubRecord[]> {
    const text = await readBoundedFile(this.file, MAX_HUBS_FILE_BYTES);
    this.loaded = true;
    if (text === undefined) {
      this.records = [];
      return this.list();
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.records = [];
      return this.list();
    }
    if (!isPlainObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.hubs)) {
      this.records = [];
      return this.list();
    }
    const seen = new Set<string>();
    const out: StoredHubRecord[] = [];
    for (const item of parsed.hubs) {
      if (out.length >= MAX_PAIRED_HUBS) break;
      const rec = sanitizeStoredHub(item);
      if (!rec || seen.has(rec.id)) continue;
      seen.add(rec.id);
      out.push(rec);
    }
    this.records = out;
    return this.list();
  }

  list(): StoredHubRecord[] {
    return this.records.map((r) => ({ ...r, address: { ...r.address } }));
  }

  get(hubId: string): StoredHubRecord | undefined {
    const r = this.records.find((x) => x.id === hubId);
    return r ? { ...r, address: { ...r.address } } : undefined;
  }

  /** Persists a newly paired hub or updates metadata for an existing hub.
   * Throws `HubKeyMismatchError` if `record.id` already exists with a different
   * pinned backend static public key! */
  async upsert(record: StoredHubRecord): Promise<StoredHubRecord> {
    if (!this.loaded) await this.load();
    const clean = sanitizeStoredHub(record);
    if (!clean) throw new Error('invalid hub record');
    const idx = this.records.findIndex((x) => x.id === clean.id);
    if (idx >= 0) {
      const prev = this.records[idx]!;
      if (prev.pubkey !== clean.pubkey) {
        throw new HubKeyMismatchError(`hub ${clean.id} pubkey mismatch (pinned key differs from offered key)`);
      }
      const merged: StoredHubRecord = {
        ...prev,
        ...clean,
        pubkey: prev.pubkey, // pinned permanently
        notifications: clean.notifications ?? prev.notifications,
        build: clean.build ?? prev.build,
        apiVersion: clean.apiVersion ?? prev.apiVersion,
        deviceId: clean.deviceId ?? prev.deviceId,
      };
      this.records[idx] = merged;
      await this.save();
      return { ...merged, address: { ...merged.address } };
    }
    if (this.records.length >= MAX_PAIRED_HUBS) {
      throw new Error(`at most ${MAX_PAIRED_HUBS} paired hubs allowed`);
    }
    this.records.push(clean);
    await this.save();
    return { ...clean, address: { ...clean.address } };
  }

  /** Updates non-security metadata (build, apiVersion, notifications, deviceId, name)
   * without touching `pubkey` or unknown address fields. */
  async patchMetadata(
    hubId: string,
    patch: Partial<Pick<StoredHubRecord, 'name' | 'notifications' | 'build' | 'apiVersion' | 'deviceId'>>,
  ): Promise<StoredHubRecord | undefined> {
    if (!this.loaded) await this.load();
    const idx = this.records.findIndex((x) => x.id === hubId);
    if (idx < 0) return undefined;
    const prev = this.records[idx]!;
    const next: StoredHubRecord = { ...prev };
    if (
      typeof patch.name === 'string' &&
      patch.name.trim() &&
      patch.name.length <= CONTRACT_LIMITS.maxHubNameLen &&
      !CONTROL_CHARS.test(patch.name)
    ) {
      next.name = patch.name.trim();
    }
    if (typeof patch.notifications === 'boolean') next.notifications = patch.notifications;
    if (typeof patch.build === 'string' && patch.build.length <= CONTRACT_LIMITS.maxHubBuildLen) next.build = patch.build;
    if (typeof patch.apiVersion === 'number' && Number.isInteger(patch.apiVersion) && patch.apiVersion >= 1) {
      next.apiVersion = patch.apiVersion;
    }
    if (
      typeof patch.deviceId === 'string' &&
      patch.deviceId.length > 0 &&
      patch.deviceId.length <= 128 &&
      !CONTROL_CHARS.test(patch.deviceId)
    ) {
      next.deviceId = patch.deviceId;
    }
    this.records[idx] = next;
    await this.save();
    return { ...next, address: { ...next.address } };
  }

  async remove(hubId: string): Promise<boolean> {
    if (!this.loaded) await this.load();
    const before = this.records.length;
    this.records = this.records.filter((x) => x.id !== hubId);
    if (this.records.length === before) return false;
    await this.save();
    return true;
  }

  async save(): Promise<void> {
    const payload: PersistedHubsFile = { version: 1, hubs: this.records };
    await writeAtomic(this.file, JSON.stringify(payload, null, 2) + '\n');
  }
}

// ---- Orphaned `hub-*` partition cleanup (PLAN.md §6.6) ----

/** Deletes `<userDataDir>/Partitions/hub-<id>` directories that are not present
 * in `allowedHubIds`. Never follows symlinks and verifies strict containment
 * inside `Partitions/`. Returns the removed directory names. */
export function cleanupOrphanedHubDirs(
  userDataDir: string,
  allowedHubIds: ReadonlySet<string>,
  platform: string = process.platform,
): string[] {
  if (!userDataDir) return [];
  const partitionsDir = resolve(join(userDataDir, 'Partitions'));
  let entries;
  try {
    entries = readdirSync(partitionsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const caseInsensitive = platform === 'darwin' || platform === 'win32';
  const allowedLower = caseInsensitive ? new Set([...allowedHubIds].map((id) => id.toLowerCase())) : undefined;
  const removed: string[] = [];

  for (const entry of entries) {
    if (!entry.name.startsWith(HUB_DIR_PREFIX)) continue;
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const id = entry.name.slice(HUB_DIR_PREFIX.length);
    const keep = allowedHubIds.has(id) || (allowedLower !== undefined && allowedLower.has(id.toLowerCase()));
    if (keep) continue;
    const full = resolve(partitionsDir, entry.name);
    if (!full.startsWith(partitionsDir + sep)) continue;
    try {
      rmSync(full, { recursive: true, force: true });
      removed.push(entry.name);
    } catch {
      // ignore locked/in-use files during startup sweep
    }
  }
  return removed;
}

/** Removes `<userDataDir>/Partitions/hub-<hubId>` safely without path traversal. */
export function removeHubPartitionDir(userDataDir: string, hubId: string): boolean {
  if (!userDataDir || !isValidHubId(hubId)) return false;
  const partitionsDir = resolve(join(userDataDir, 'Partitions'));
  const target = resolve(partitionsDir, `${HUB_DIR_PREFIX}${hubId}`);
  if (!target.startsWith(partitionsDir + sep)) return false;
  try {
    rmSync(target, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

// ---- Dialing a hub's WSS endpoint (`<slug> serve --wss-listen`) ----

/** Why reaching a hub failed, by the code the UI says (`error.<code>`). */
export const HubDialErrorCode = {
  DialFailed: 'dial_failed',
  /** The certificate's key is not the pinned one: another server, or the hub's key changed. */
  TlsPinMismatch: 'tls_pin_mismatch',
  TlsCertExpired: 'tls_cert_expired',
  TlsCertInvalid: 'tls_cert_invalid',
  TlsCertMissing: 'tls_cert_missing',
  /** No pin, and neither Node's bundle nor the system trusts the certificate. */
  TlsCertUntrusted: 'tls_cert_untrusted',
  InvalidAddress: 'invalid_address',
} as const;
export type HubDialErrorCode = (typeof HubDialErrorCode)[keyof typeof HubDialErrorCode];

/** The certificate checks' failures: the session stays in `error` and retries
 * with backoff (a captive portal passes), rather than `disconnected`. */
export const TLS_DIAL_FAILURES: ReadonlySet<string> = new Set([
  HubDialErrorCode.TlsPinMismatch,
  HubDialErrorCode.TlsCertExpired,
  HubDialErrorCode.TlsCertInvalid,
  HubDialErrorCode.TlsCertMissing,
  HubDialErrorCode.TlsCertUntrusted,
]);

/** A failed dial, by its HubDialErrorCode. */
export class HubDialError extends Error {
  readonly code: HubDialErrorCode;
  constructor(code: HubDialErrorCode, message: string) {
    super(message);
    this.name = 'HubDialError';
    this.code = code;
  }
}

// What Node's TLS says of a certificate its trust store refuses (system mode).
const CERT_EXPIRED_RE = /certificate has expired|CERT_HAS_EXPIRED/i;
const CERT_UNTRUSTED_RE =
  /self[- ]signed|unable to (?:verify|get (?:local )?issuer)|certificate (?:is not yet valid|signature failure|chain)|Hostname\/IP does not match|altnames|UNABLE_TO_|CERT_/i;

/** The HubDialErrorCode of what dialing threw. */
export function hubDialErrorCode(err: unknown): HubDialErrorCode {
  if (err instanceof HubDialError) return err.code;
  if (!(err instanceof WssTransportError)) return HubDialErrorCode.DialFailed;
  switch (err.code) {
    case 'tls_pin_mismatch':
    case 'tls_cert_expired':
    case 'tls_cert_invalid':
    case 'tls_cert_missing':
      return err.code;
    case 'insecure_scheme':
    case 'invalid_config':
      return HubDialErrorCode.InvalidAddress;
    case 'connect_failed':
      if (CERT_EXPIRED_RE.test(err.message)) return HubDialErrorCode.TlsCertExpired;
      return CERT_UNTRUSTED_RE.test(err.message) ? HubDialErrorCode.TlsCertUntrusted : HubDialErrorCode.DialFailed;
    default:
      return HubDialErrorCode.DialFailed;
  }
}

let systemTrustCache: string[] | null | undefined;

/** Node's bundled roots and the operating system's trusted certificates
 * (an operator's own CA), where this Node can read them; undefined leaves
 * Node's default. Read once. */
function systemTrust(): string[] | undefined {
  if (systemTrustCache === undefined) {
    const get = (tls as { getCACertificates?: (type?: string) => string[] }).getCACertificates;
    try {
      systemTrustCache = get ? [...new Set([...get('default'), ...get('system')])] : null;
    } catch {
      systemTrustCache = null;
    }
  }
  return systemTrustCache ?? undefined;
}

export interface WssDialOptions {
  readonly signal?: AbortSignal;
  /** TCP, TLS and WebSocket upgrade together. Default 10 s. */
  readonly timeoutMs?: number;
  /** In system mode, the certificates to trust instead of the system's (tests). */
  readonly ca?: string | Buffer | ReadonlyArray<string | Buffer>;
}

/** Opens a hub's WSS endpoint as an L0 transport: with its pin, the
 * certificate's public key must hash to it (checked before any upgrade byte
 * is sent; the hub's self-signed certificate); without, the system's trust
 * and the host name decide. Throws HubDialError. */
export async function dialWss(address: Extract<KnownHubAddress, { kind: 'wss' }>, opts: WssDialOptions = {}): Promise<Transport> {
  if (!isValidWssHubUrl(address.url)) throw new HubDialError(HubDialErrorCode.InvalidAddress, 'not a wss:// hub address');
  if (address.spkiPin !== undefined && !isValidSpkiPin(address.spkiPin)) {
    throw new HubDialError(HubDialErrorCode.InvalidAddress, 'not a sha256/<base64> certificate pin');
  }
  const ca = opts.ca ?? systemTrust();
  try {
    return await connectWssTransport({
      url: address.url,
      tls: address.spkiPin ? { mode: 'pinned', pinnedSpkiSha256: address.spkiPin } : { mode: 'system', ...(ca ? { ca } : {}) },
      handshakeTimeoutMs: opts.timeoutMs ?? DEFAULT_WSS_DIAL_TIMEOUT_MS,
      signal: opts.signal,
    });
  } catch (err) {
    throw new HubDialError(hubDialErrorCode(err), err instanceof Error ? err.message : String(err));
  }
}

// ---- SSH Pairing (`<slug> pair --instance X`) ----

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

/** Builds the remote POSIX shell script running `<slug> pair [--instance X]`. */
export function remotePairCommand(opts: { bin?: string; instance?: string } = {}): string {
  const bin = opts.bin ?? HUB_BIN;
  if (!bin || /[\0\r\n]/.test(bin)) throw new Error('invalid remote pair binary');
  const instance = opts.instance ?? '';
  if (!validInstance(instance)) throw new Error(`invalid instance name: ${instance}`);
  const cmd = instance ? `exec ${shQuote(bin)} pair --instance ${shQuote(instance)}` : `exec ${shQuote(bin)} pair`;
  return `${UNSET_FOREIGN_RUNTIME_VARS}; ${cmd}`;
}

/** Builds the argv list passed to system `ssh` for `<slug> pair [--instance X]`. */
export function sshPairArgs(opts: { target: string; instance?: string; controlDir?: string; bin?: string }): string[] {
  if (!opts.target || /[\0\r\n]/.test(opts.target)) throw new Error('invalid ssh target');
  return ['-T', ...sshControlArgs({ controlDir: opts.controlDir }), '--', opts.target, remoteSh(remotePairCommand(opts))];
}

/** Default runner executing system `ssh` `<slug> pair` with `{ pubkey, name, deviceClass }` on stdin. */
export function runSystemSshPair(opts: Parameters<SshPairRunner>[0]): Promise<SshPairCommandResult> {
  const args = sshPairArgs(opts);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PAIR_TIMEOUT_MS;
  return new Promise<SshPairCommandResult>((resolveResult) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const proc = spawn(opts.sshBin ?? 'ssh', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const finish = (code: number | null, failure?: SshPairCommandResult['failure']) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult({ code, stdout: stdout.trim(), stderr: stderr.trim(), ...(failure ? { failure } : {}) });
    };
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish(124, 'timeout');
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();

    proc.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout.length < MAX_PAIR_STDOUT) stdout += chunk.slice(0, MAX_PAIR_STDOUT - stdout.length);
    });
    proc.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-MAX_PAIR_STDERR);
    });
    proc.once('error', () => finish(1, 'spawn'));
    proc.once('close', (code) => finish(code));
    try {
      proc.stdin?.end(opts.stdinJson);
    } catch {
      // ignore broken pipe
    }
  });
}

/** The hub's id over a normal session (`GET /api/devices`, an administrator's
 * route), or undefined when the session's user may not read it. */
export async function lookupHubIdOver(session: HublinkSession): Promise<string | undefined> {
  const res = await sendHublinkRequest(
    session,
    new Request('https://localhost/api/devices', { method: 'GET', signal: AbortSignal.timeout(5_000) }),
  ).catch(() => undefined);
  if (!res?.ok) return undefined;
  const j = (await res.json().catch(() => undefined)) as { hubId?: unknown } | undefined;
  return typeof j?.hubId === 'string' && isValidHubId(j.hubId) ? j.hubId : undefined;
}

// ---- Remote Hub Connection Manager & Multi-Hub Background Notifications ----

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

/** Formats a backend `/ws` `agent` `AgentStatusEvent` from a background remote
 * Hub into desktop notification options, or returns `undefined` for non-notifiable
 * states (`working`, `idle`, `unknown`). Matches `web/src/notify.ts`. */
export function formatRemoteAgentNotification(
  ev: RemoteHubAgentEvent,
  formatTitle: (status: 'blocked' | 'done', who: string) => string,
): FormattedRemoteAgentNotification | undefined {
  const status = typeof ev.data.agent_status === 'string' ? ev.data.agent_status : '';
  if (status !== 'blocked' && status !== 'done') return undefined;
  // Empty when the event names no agent: formatTitle says it in the user's language.
  const who =
    (typeof ev.data.display_agent === 'string' && ev.data.display_agent.trim()) ||
    (typeof ev.data.agent === 'string' && ev.data.agent.trim()) ||
    '';
  const eventTitle = typeof ev.data.title === 'string' ? ev.data.title.trim() : '';
  const terminal = typeof ev.data.terminal === 'string' ? ev.data.terminal.trim() : '';
  const chat = typeof ev.data.chat === 'string' ? ev.data.chat.trim() : '';
  const sourceKey = terminal || (chat ? `chat:${chat}` : 'agent');
  return {
    status,
    who,
    title: `${ev.hubName} · ${formatTitle(status, who)}`,
    body: eventTitle ? `${ev.machine}\n${eventTitle}` : ev.machine,
    tag: `remote:${ev.hubId}:${ev.machine}:${sourceKey}`,
    urgency: status === 'blocked' ? 'critical' : 'normal',
    silent: !ev.sound,
  };
}

/** Matches exact or `goaway(code): ...`-prefixed revocation close reasons. */
export function parseRevokedCloseReason(reason: string): 'device_revoked' | 'user_disabled' | undefined {
  const r = reason.trim();
  if (!r) return undefined;
  if (r === 'device_revoked' || /(?:^|[\s:(])device_revoked(?:$|[\s)])/.test(r)) return 'device_revoked';
  if (r === 'user_disabled' || /(?:^|[\s:(])user_disabled(?:$|[\s)])/.test(r)) return 'user_disabled';
  return undefined;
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

export interface RemoteHubManagerOptions {
  readonly userDataDir: string;
  readonly safeStorage: SafeStorage;
  readonly appVersion: string;
  readonly platform?: string;
  readonly controlDir?: string;
  readonly defaultDeviceName?: string;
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
  /** Called when device is revoked or user disabled (remote forwards MUST close immediately!). */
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
}

interface HubRuntime {
  state: HubConnectionState;
  session?: HublinkSession;
  connecting?: Promise<RemoteSessionSnapshot>;
  wsChannel?: ChannelClient;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  backoffMs: number;
  error?: string;
  errorCode?: string;
  stderr: string;
  /** Windows currently attached to this hub (keeps session connected even if notifications=false). */
  attachedWindows: Set<string>;
}

/** Manages device identity, `hubs.json`, SSH pairing, Noise IK hublink sessions,
 * orphan `hub-*` partition cleanup, and multi-hub background notifications. */
export class RemoteHubManager implements RemoteSessionProvider {
  readonly deviceKeys: DeviceKeyStore;
  readonly store: HubsStore;
  private readonly runtimes = new Map<string, HubRuntime>();
  private readonly apiRange: { min: number; max: number };
  private readonly reconnectMinMs: number;
  private readonly reconnectMaxMs: number;
  private disposed = false;
  /** The pairing by code under way (one at a time). */
  private pairing?: AbortController;

  constructor(private readonly opts: RemoteHubManagerOptions) {
    this.deviceKeys = new DeviceKeyStore(opts.userDataDir, opts.safeStorage, { prepare: opts.prepareKeychain });
    this.store = new HubsStore(opts.userDataDir);
    this.apiRange = opts.apiRange ?? { min: SUPPORTED_API_MIN, max: SUPPORTED_API_MAX };
    this.reconnectMinMs = opts.reconnectMinMs ?? RECONNECT_MIN_MS;
    this.reconnectMaxMs = opts.reconnectMaxMs ?? RECONNECT_MAX_MS;
  }

  /** Loads `hubs.json`, sweeps orphaned `hub-*` partition dirs, reads the
   * plaintext device pubkey when remote hubs are configured, and starts
   * background sessions for hubs with notifications enabled. Never touches
   * the system keychain or `safeStorage` when no remote hub connects. */
  async start(): Promise<{ removedPartitions: string[] }> {
    const records = await this.store.load();
    if (records.length > 0) {
      await this.deviceKeys.readPublicKeyHex().catch(() => '');
    }
    const allowed = new Set(records.map((r) => r.id));
    const removedPartitions = cleanupOrphanedHubDirs(this.opts.userDataDir, allowed, this.opts.platform);
    for (const rec of records) {
      const rt = this.ensureRuntime(rec.id);
      if (!isKnownAddressKind(rec.address)) {
        rt.state = 'unsupported_address';
        rt.errorCode = 'unsupported_address';
        rt.error = 'Update desktop app to connect to this Hub.';
        continue;
      }
      if (rec.notifications) {
        void this.connect(rec.id);
      }
    }
    return { removedPartitions };
  }

  private ensureRuntime(hubId: string): HubRuntime {
    let rt = this.runtimes.get(hubId);
    if (!rt) {
      rt = {
        state: 'disconnected',
        backoffMs: this.reconnectMinMs,
        stderr: '',
        attachedWindows: new Set(),
      };
      this.runtimes.set(hubId, rt);
    }
    return rt;
  }

  private clientHello(): Hello {
    return {
      proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
      api: { min: this.apiRange.min, max: this.apiRange.max },
      caps: [...CLIENT_HUBLINK_CAPS],
      build: this.opts.appVersion,
    };
  }

  private emitStatus(hubId: string, activeHubId?: string): void {
    const rt = this.runtimes.get(hubId);
    const rec = this.store.get(hubId);
    if (!rt) return;
    this.opts.onStatus?.({
      hubId,
      state: rt.state,
      ...(rec?.build ? { build: rec.build } : {}),
      ...(rec?.apiVersion ? { apiVersion: rec.apiVersion } : {}),
      ...(rt.session ? { caps: [...rt.session.caps] } : {}),
      ...(rt.error ? { error: rt.error } : {}),
      ...(rt.errorCode ? { errorCode: rt.errorCode } : {}),
      ...(rt.stderr ? { stderr: rt.stderr } : {}),
      ...(activeHubId ? { activeHubId } : {}),
    });
  }

  private summaryOf(rec: StoredHubRecord): PairedHubSummary {
    const rt = this.runtimes.get(rec.id);
    const known = isKnownAddressKind(rec.address);
    const state: HubConnectionState = !known ? 'unsupported_address' : (rt?.state ?? 'disconnected');
    return {
      id: rec.id,
      name: rec.name,
      address: rec.address,
      pubkey: rec.pubkey,
      notifications: Boolean(rec.notifications),
      ...(rec.build ? { build: rec.build } : {}),
      ...(rec.apiVersion ? { apiVersion: rec.apiVersion } : {}),
      ...(rt?.session ? { caps: [...rt.session.caps] } : {}),
      supportedAddress: known,
      state,
      ...(rt?.error ? { error: rt.error } : {}),
      ...(rt?.errorCode ? { errorCode: rt.errorCode } : {}),
      ...(rt?.stderr ? { stderr: rt.stderr } : {}),
    };
  }

  /** Returns the current paired hubs snapshot for the UI without touching the
   * system keychain or `safeStorage`. */
  async listSnapshot(activeHubId: string): Promise<HubListSnapshot> {
    const devicePubkey = await this.deviceKeys.readPublicKeyHex().catch(() => '');
    return {
      activeHubId,
      devicePubkey,
      hubs: this.store.list().map((r) => this.summaryOf(r)),
    };
  }

  /** RemoteSessionProvider implementation for `RemoteWindowRouter`, `RemoteForwards`, `RemoteVault`. */
  snapshot(hubId: string): RemoteSessionSnapshot {
    const rec = this.store.get(hubId);
    if (!rec) return { state: 'disconnected', error: 'unknown hub', errorCode: 'not_found' };
    if (!isKnownAddressKind(rec.address)) {
      return {
        state: 'unsupported_address',
        error: 'Update desktop app to connect to this Hub.',
        errorCode: 'unsupported_address',
      };
    }
    const rt = this.ensureRuntime(hubId);
    return {
      state: rt.state,
      session: rt.session,
      error: rt.error,
      errorCode: rt.errorCode,
      stderr: rt.stderr || undefined,
    };
  }

  async ensureConnected(hubId: string): Promise<RemoteSessionSnapshot> {
    const snap = this.snapshot(hubId);
    if (snap.state === 'connected' && snap.session) return snap;
    return await this.connect(hubId);
  }

  /** Marks a window as attached to `hubId`, initiating a hublink connection immediately. */
  attachWindow(windowId: string, hubId: string): void {
    this.detachWindow(windowId);
    if (hubId === 'local') return;
    const rec = this.store.get(hubId);
    if (!rec) return;
    const rt = this.ensureRuntime(hubId);
    rt.attachedWindows.add(windowId);
    if (isKnownAddressKind(rec.address) && rt.state !== 'connected' && rt.state !== 'connecting') {
      void this.connect(hubId);
    }
  }

  /** Detaches a window from whichever remote hub it was viewing; disconnects idle
   * hubs that do not have background notifications enabled (Rule 6). */
  detachWindow(windowId: string): void {
    for (const [hubId, rt] of this.runtimes) {
      if (!rt.attachedWindows.delete(windowId)) continue;
      const rec = this.store.get(hubId);
      if (rt.attachedWindows.size === 0 && !rec?.notifications) {
        this.disconnectIdle(hubId);
      }
    }
  }

  private shouldMaintainSession(hubId: string): boolean {
    if (this.disposed) return false;
    const rec = this.store.get(hubId);
    if (!rec || !isKnownAddressKind(rec.address)) return false;
    const rt = this.runtimes.get(hubId);
    return Boolean(rec.notifications || (rt && rt.attachedWindows.size > 0));
  }

  private disconnectIdle(hubId: string): void {
    const rt = this.runtimes.get(hubId);
    if (!rt) return;
    if (rt.reconnectTimer !== undefined) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = undefined;
    }
    rt.wsChannel?.close();
    rt.wsChannel = undefined;
    const sess = rt.session;
    rt.session = undefined;
    if (sess) sess.close('idle');
    if (rt.state === 'connected' || rt.state === 'connecting') {
      rt.state = 'disconnected';
      this.emitStatus(hubId);
    }
  }

  private async dialAddress(
    address: KnownHubAddress,
    hubId: string,
    onStderr: (line: string) => void,
    opts: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {},
  ): Promise<Transport> {
    if (this.opts.dialTransport) {
      return await this.opts.dialTransport(address, { hubId, controlDir: this.opts.controlDir, onStderr, ...opts });
    }
    if (address.kind === 'ssh') {
      return sshTransport({
        target: address.target,
        instance: address.instance,
        ...(address.binary ? { bin: address.binary } : {}),
        controlDir: this.opts.controlDir,
        onStderr,
      });
    }
    if (address.kind === 'wss') return await dialWss(address, opts);
    throw new HubDialError(HubDialErrorCode.DialFailed, `transport '${address.kind}' is not configured in this build`);
  }

  /** Connects (or returns the in-flight connection for) `hubId` with strict
   * pinned backend static pubkey Noise IK authentication. */
  connect(hubId: string): Promise<RemoteSessionSnapshot> {
    if (this.disposed) return Promise.resolve({ state: 'disconnected', error: 'disposed' });
    const rec = this.store.get(hubId);
    if (!rec) return Promise.resolve({ state: 'disconnected', error: 'unknown hub', errorCode: 'not_found' });
    const rt = this.ensureRuntime(hubId);
    if (!isKnownAddressKind(rec.address)) {
      rt.state = 'unsupported_address';
      rt.errorCode = 'unsupported_address';
      rt.error = 'Update desktop app to connect to this Hub.';
      this.emitStatus(hubId);
      return Promise.resolve(this.snapshot(hubId));
    }
    if (rt.state === 'connected' && rt.session) {
      return Promise.resolve(this.snapshot(hubId));
    }
    if (rt.connecting) return rt.connecting;
    const run = this.performConnect(rec, rt).finally(() => {
      if (rt.connecting === run) rt.connecting = undefined;
    });
    rt.connecting = run;
    return run;
  }

  /** User-triggered reconnect: cancels pending backoff timer and dials immediately. */
  async reconnect(hubId: string): Promise<boolean> {
    const rec = this.store.get(hubId);
    if (!rec || !isKnownAddressKind(rec.address)) return false;
    const rt = this.ensureRuntime(hubId);
    if (rt.reconnectTimer !== undefined) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = undefined;
    }
    rt.backoffMs = this.reconnectMinMs;
    if (rt.session) {
      const old = rt.session;
      rt.session = undefined;
      rt.wsChannel?.close();
      rt.wsChannel = undefined;
      old.close('reconnect');
    }
    const snap = await this.connect(hubId);
    return snap.state === 'connected';
  }

  private async performConnect(rec: StoredHubRecord, rt: HubRuntime): Promise<RemoteSessionSnapshot> {
    if (rt.reconnectTimer !== undefined) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = undefined;
    }
    rt.state = 'connecting';
    rt.error = undefined;
    rt.errorCode = undefined;
    rt.stderr = '';
    this.emitStatus(rec.id);

    const deviceIdentity = await this.deviceKeys.loadOrCreate();
    if (!deviceIdentity) {
      rt.state = 'error';
      rt.errorCode = 'keychain_unavailable';
      rt.error = 'System keychain (safeStorage) is unavailable; cannot load device key.';
      this.emitStatus(rec.id);
      return this.snapshot(rec.id);
    }

    const pinnedBytes = pubkeyHexToBytes(rec.pubkey);
    let transport: Transport;
    try {
      transport = await this.dialAddress(rec.address as KnownHubAddress, rec.id, (line) => {
        rt.stderr = (rt.stderr ? `${rt.stderr}\n${line}` : line).slice(-CONTRACT_LIMITS.maxHubStderrLen);
      });
    } catch (err) {
      const code = hubDialErrorCode(err);
      rt.state = TLS_DIAL_FAILURES.has(code) ? 'error' : 'disconnected';
      rt.errorCode = code;
      rt.error = err instanceof Error ? err.message : String(err);
      this.emitStatus(rec.id);
      this.scheduleReconnect(rec.id, rt);
      return this.snapshot(rec.id);
    }

    let boundSession: HublinkSession | undefined;
    let earlyCloseReason: string | undefined;
    let session: HublinkSession;
    try {
      session = await openClientSession(transport, {
        hello: this.clientHello(),
        staticKeyPair: deviceIdentity.keyPair,
        serverStaticPubKey: pinnedBytes,
        handshakeTimeoutMs: this.opts.handshakeTimeoutMs,
        mux: {
          onClose: (reason) => {
            if (boundSession) {
              this.handleSessionClosed(rec.id, boundSession, reason);
            } else {
              earlyCloseReason = reason;
            }
          },
        },
      });
    } catch (err) {
      transport.close('handshake error');
      const nextState = this.classifyHandshakeFailure(rec.id, rt, err);
      this.emitStatus(rec.id);
      if (nextState === 'disconnected' || nextState === 'error') {
        this.scheduleReconnect(rec.id, rt);
      }
      return this.snapshot(rec.id);
    }

    // Defense-in-depth: confirm authenticated remote static pubkey matches pinned key.
    if (!session.peerStaticPubKey || Buffer.compare(Buffer.from(session.peerStaticPubKey), Buffer.from(pinnedBytes)) !== 0) {
      session.close('key_mismatch');
      rt.state = 'key_mismatch';
      rt.errorCode = 'key_mismatch';
      rt.error = 'Remote Hub static public key does not match the pinned key.';
      this.emitStatus(rec.id);
      return this.snapshot(rec.id);
    }

    if (session.mode === 'pairing') {
      session.close('pairing_pending');
      rt.state = 'pairing';
      rt.errorCode = 'pending_approval';
      rt.error = 'Device pairing request is awaiting administrator approval on the remote Hub.';
      this.emitStatus(rec.id);
      return this.snapshot(rec.id);
    }

    if (this.disposed || !this.store.get(rec.id)) {
      session.close('removed');
      return this.snapshot(rec.id);
    }

    rt.session = session;
    boundSession = session;
    if (earlyCloseReason !== undefined || session.mux.closed) {
      this.handleSessionClosed(rec.id, session, earlyCloseReason ?? 'connection closed');
      return this.snapshot(rec.id);
    }
    rt.state = 'connected';
    rt.backoffMs = this.reconnectMinMs;
    rt.error = undefined;
    rt.errorCode = undefined;

    if (rec.build !== session.peerBuild || rec.apiVersion !== session.api) {
      await this.store.patchMetadata(rec.id, { build: session.peerBuild, apiVersion: session.api }).catch(() => undefined);
    }
    // Re-check in case the session closed (or hub was removed) while persisting metadata.
    if (rt.session !== session || this.disposed || !this.store.get(rec.id)) {
      return this.snapshot(rec.id);
    }

    this.opts.onConnected?.(rec.id, session, rec.deviceId);
    if (rec.notifications) {
      this.ensureNotificationSubscription(rec.id, rec.name, rt, session);
    }
    this.emitStatus(rec.id);
    return this.snapshot(rec.id);
  }

  private classifyHandshakeFailure(hubId: string, rt: HubRuntime, err: unknown): HubConnectionState {
    if (err instanceof HublinkHandshakeError) {
      rt.errorCode = err.code;
      rt.error = err.message;
      switch (err.code) {
        case 'device_revoked':
          rt.state = 'revoked';
          this.opts.onRevoked?.(hubId, 'device_revoked');
          return rt.state;
        case 'proto_mismatch':
        case 'api_mismatch':
          rt.state = 'upgrade_required';
          return rt.state;
        case 'handshake_failed':
          // When transport stayed alive until Noise msg2 or peer closed with
          // 'noise handshake failed' without an SSH exit error, flag key_mismatch.
          if (/noise handshake failed|AEAD|decrypt|static/i.test(err.message) && !rt.stderr) {
            rt.state = 'key_mismatch';
            rt.errorCode = 'key_mismatch';
          } else {
            rt.state = 'disconnected';
          }
          return rt.state;
        default:
          rt.state = 'error';
          return rt.state;
      }
    }
    rt.state = 'disconnected';
    rt.errorCode = 'connect_failed';
    rt.error = err instanceof Error ? err.message : String(err);
    return rt.state;
  }

  private handleSessionClosed(hubId: string, session: HublinkSession, reason: string): void {
    const rt = this.runtimes.get(hubId);
    if (!rt || rt.session !== session) return;
    rt.session = undefined;
    rt.wsChannel?.close();
    rt.wsChannel = undefined;

    const revokedCode = parseRevokedCloseReason(reason);
    if (revokedCode) {
      rt.state = 'revoked';
      rt.errorCode = revokedCode;
      rt.error = revokedCode === 'user_disabled' ? 'User account disabled on remote Hub.' : 'Device has been revoked by remote Hub.';
      this.opts.onRevoked?.(hubId, revokedCode);
      this.emitStatus(hubId);
      return;
    }

    if (reason === 'idle' || reason === 'removed' || reason === 'reconnect' || this.disposed) {
      rt.state = 'disconnected';
      this.emitStatus(hubId);
      return;
    }

    rt.state = 'disconnected';
    rt.errorCode = 'disconnected';
    rt.error = reason || 'Connection closed';
    this.opts.onDisconnected?.(hubId, reason);
    this.emitStatus(hubId);
    this.scheduleReconnect(hubId, rt);
  }

  private scheduleReconnect(hubId: string, rt: HubRuntime): void {
    if (!this.shouldMaintainSession(hubId)) return;
    if (rt.reconnectTimer !== undefined) return;
    const delay = rt.backoffMs;
    rt.backoffMs = Math.min(rt.backoffMs * 2, this.reconnectMaxMs);
    rt.reconnectTimer = setTimeout(() => {
      rt.reconnectTimer = undefined;
      if (this.shouldMaintainSession(hubId)) void this.connect(hubId);
    }, delay);
    (rt.reconnectTimer as { unref?: () => void }).unref?.();
  }

  /** Maintains a background `/ws` channel over `session` for multi-hub agent
   * status & notification aggregation (PLAN.md §6.1, §6.6). */
  private ensureNotificationSubscription(hubId: string, hubName: string, rt: HubRuntime, session: HublinkSession): void {
    if (rt.wsChannel || !this.opts.onAgentEvent) return;
    const ch = openHublinkChannel(session, '/ws', {
      message: (data) => {
        if (typeof data !== 'string') return;
        let msg: { t?: unknown; m?: unknown; data?: unknown; sound?: unknown };
        try {
          msg = JSON.parse(data) as typeof msg;
        } catch {
          return;
        }
        if (msg.t === 'agent' && typeof msg.m === 'string' && isPlainObject(msg.data)) {
          this.opts.onAgentEvent?.({
            hubId,
            hubName,
            machine: msg.m,
            data: msg.data,
            sound: msg.sound === true,
          });
        }
      },
      close: () => {
        if (rt.wsChannel === ch) rt.wsChannel = undefined;
      },
    });
    rt.wsChannel = ch;
  }

  /** Enables or disables multi-hub background notifications for `hubId`. */
  async setNotifications(hubId: string, enabled: boolean): Promise<boolean> {
    const rec = await this.store.patchMetadata(hubId, { notifications: enabled });
    if (!rec) return false;
    const rt = this.ensureRuntime(hubId);
    if (enabled) {
      if (rt.session && rt.state === 'connected') {
        this.ensureNotificationSubscription(hubId, rec.name, rt, rt.session);
      } else if (isKnownAddressKind(rec.address)) {
        void this.connect(hubId);
      }
    } else {
      rt.wsChannel?.close();
      rt.wsChannel = undefined;
      if (rt.attachedWindows.size === 0) {
        this.disconnectIdle(hubId);
      }
    }
    this.emitStatus(hubId);
    return true;
  }

  /** Pairs with a remote Hub over SSH (`<slug> pair --instance X`), or submits a
   * P6 non-owner pairing request over restricted dial-only SSH when `serverPubkey`
   * is supplied. Locks the returned `{hubId, pubkey}` permanently in `hubs.json`. */
  async pairSsh(args: PairSshArgs): Promise<PairSshResult> {
    const deviceIdentity = await this.deviceKeys.loadOrCreate();
    if (!deviceIdentity) {
      return {
        ok: false,
        error: 'keychain_unavailable',
        message: 'System keychain (safeStorage) is unavailable; cannot generate device key.',
      };
    }
    const deviceName = (args.deviceName || this.opts.defaultDeviceName || hostname() || 'Desktop').trim().slice(0, 128);
    const displayName = (args.name || args.target).trim().slice(0, CONTRACT_LIMITS.maxHubNameLen);
    const address: KnownHubAddress = {
      kind: 'ssh',
      target: args.target,
      ...(args.instance ? { instance: args.instance } : {}),
      ...(args.binary ? { binary: args.binary } : {}),
    };

    // P6 non-owner restricted-SSH flow (dial-only key + out-of-band Hub pubkey).
    if (args.serverPubkey) {
      const pinnedHex = normalizePubkeyHex(args.serverPubkey);
      if (!pinnedHex) return { ok: false, error: 'invalid_pubkey', message: 'Invalid 64-character hex Hub public key.' };
      return await this.submitRestrictedPairRequest(address, pinnedHex, displayName, deviceName, deviceIdentity);
    }

    const runner = this.opts.runSshPair ?? runSystemSshPair;
    const res = await runner({
      target: args.target,
      instance: args.instance,
      ...(args.binary ? { bin: args.binary } : {}),
      controlDir: this.opts.controlDir,
      stdinJson: JSON.stringify({ pubkey: deviceIdentity.publicKeyHex, name: deviceName, deviceClass: 'desktop' }) + '\n',
    });

    // The shell's own failures say their code; stderr stays ssh's.
    if (res.failure === 'timeout') return { ok: false, error: 'timeout', message: 'ssh pair timed out', stderr: res.stderr || undefined };
    if (res.failure === 'spawn')
      return { ok: false, error: 'ssh_unavailable', message: 'ssh did not start', stderr: res.stderr || undefined };
    if (res.code !== 0) {
      // Detect when remote authorized_keys forced `command="<slug> dial",restrict`.
      const combined = `${res.stderr}\n${res.stdout}`;
      if (/bad_hello|dial|restricted|forced/i.test(combined) && !/hub_not_running|Permission denied|Connection refused/i.test(combined)) {
        return {
          ok: false,
          error: 'restricted_ssh_requires_pubkey',
          message: 'This SSH key appears restricted to dial-only access. Provide the Hub public key to submit a pairing request.',
          stderr: res.stderr || undefined,
        };
      }
      let errCode = 'pair_failed';
      let errMessage = res.stderr || `SSH pairing failed (exit ${res.code ?? 'unknown'})`;
      // The remote command's failure as its JSON says it: its code, not
      // its English shown as ssh's output.
      let stderr: string | undefined = res.stderr || undefined;
      try {
        const parsedErr = JSON.parse(res.stderr) as { error?: unknown; message?: unknown };
        if (typeof parsedErr.error === 'string') {
          errCode = parsedErr.error;
          stderr = undefined;
        }
        if (typeof parsedErr.message === 'string') errMessage = parsedErr.message;
      } catch {
        // plain ssh stderr text
      }
      return { ok: false, error: errCode, message: errMessage, ...(stderr ? { stderr } : {}) };
    }

    let reply: { hubId?: unknown; pubkey?: unknown; device?: { id?: unknown } };
    try {
      reply = JSON.parse(res.stdout) as typeof reply;
    } catch {
      return {
        ok: false,
        error: 'invalid_pair_reply',
        message: 'Remote pair command did not return valid JSON.',
        stderr: res.stderr || undefined,
      };
    }
    const hubId = typeof reply.hubId === 'string' && isValidHubId(reply.hubId) ? reply.hubId : undefined;
    const pubkey = normalizePubkeyHex(reply.pubkey);
    const deviceId = typeof reply.device?.id === 'string' && reply.device.id ? reply.device.id : undefined;
    if (!hubId || !pubkey) {
      return {
        ok: false,
        error: 'invalid_pair_reply',
        message: 'Remote pair response is missing hubId or pubkey.',
        stderr: res.stderr || undefined,
      };
    }

    let saved: StoredHubRecord;
    try {
      saved = await this.store.upsert({
        id: hubId,
        name: displayName,
        address,
        pubkey,
        notifications: true,
        ...(deviceId ? { deviceId } : {}),
      });
    } catch (err) {
      if (err instanceof HubKeyMismatchError) {
        return { ok: false, error: 'key_mismatch', message: err.message };
      }
      return { ok: false, error: 'save_failed', message: err instanceof Error ? err.message : String(err) };
    }

    await this.connect(saved.id);
    return { ok: true, status: 'paired', hub: this.summaryOf(this.store.get(saved.id) ?? saved) };
  }

  private async submitRestrictedPairRequest(
    address: KnownHubAddress,
    pinnedHex: string,
    displayName: string,
    deviceName: string,
    deviceIdentity: DeviceIdentity,
  ): Promise<PairSshResult> {
    let stderr = '';
    let transport: Transport;
    try {
      transport = await this.dialAddress(address, 'pairing', (line) => {
        stderr = (stderr ? `${stderr}\n${line}` : line).slice(-CONTRACT_LIMITS.maxHubStderrLen);
      });
    } catch (err) {
      return { ok: false, error: 'dial_failed', message: err instanceof Error ? err.message : String(err), stderr: stderr || undefined };
    }

    let session: HublinkSession;
    try {
      session = await openClientSession(transport, {
        hello: this.clientHello(),
        staticKeyPair: deviceIdentity.keyPair,
        serverStaticPubKey: pubkeyHexToBytes(pinnedHex),
        handshakeTimeoutMs: this.opts.handshakeTimeoutMs,
      });
    } catch (err) {
      transport.close('pairing handshake failed');
      const code = err instanceof HublinkHandshakeError ? err.code : 'handshake_failed';
      return {
        ok: false,
        error: code,
        message: err instanceof Error ? err.message : String(err),
        stderr: stderr || undefined,
      };
    }

    try {
      if (session.mode === 'pairing') {
        const submitted = await submitHublinkPairRequest(session, { deviceName, deviceClass: 'desktop' });
        if (!submitted.ok) {
          return { ok: false, error: submitted.error, message: submitted.message };
        }
        const hubId = submitted.hubId;
        if (!isValidHubId(hubId)) {
          return { ok: false, error: 'invalid_pair_reply', message: 'Invalid hubId in pair request reply' };
        }
        try {
          await this.store.upsert({
            id: hubId,
            name: displayName,
            address,
            pubkey: pinnedHex,
            notifications: true,
          });
        } catch (err) {
          if (err instanceof HubKeyMismatchError) return { ok: false, error: 'key_mismatch', message: err.message };
          throw err;
        }
        const rt = this.ensureRuntime(hubId);
        rt.state = 'pairing';
        rt.errorCode = 'pending_approval';
        rt.error = 'Awaiting administrator approval on remote Hub.';
        this.emitStatus(hubId);
        return {
          ok: true,
          status: 'pending_approval',
          hubId,
          requestId: submitted.request.id,
          expiresAt: submitted.request.expiresAt,
        };
      }
      // Already paired and approved on the remote Hub: its id from /api/devices.
      const hubId = await lookupHubIdOver(session);
      if (!hubId) {
        return { ok: false, error: 'already_paired', message: 'Device is already paired on this Hub.' };
      }
      const saved = await this.store.upsert({
        id: hubId,
        name: displayName,
        address,
        pubkey: pinnedHex,
        notifications: true,
      });
      await this.connect(saved.id);
      return { ok: true, status: 'paired', hub: this.summaryOf(this.store.get(saved.id) ?? saved) };
    } finally {
      session.close('pairing done');
    }
  }

  /** Pairs with a hub by a one-time code (hubPairing.ts runOfferPairing):
   * one pairing at a time (`busy` while one runs), its progress through
   * `onPairProgress`, cancelled by cancelPair. */
  async pairOffer(args: PairOfferArgs): Promise<PairOfferResult> {
    if (this.disposed) return { ok: false, error: 'unavailable' };
    if (this.pairing) return { ok: false, error: 'busy' };
    const ctrl = new AbortController();
    this.pairing = ctrl;
    try {
      const identity = await this.deviceKeys.loadOrCreate();
      if (!identity) {
        return {
          ok: false,
          error: 'keychain_unavailable',
          message: 'System keychain (safeStorage) is unavailable; cannot generate device key.',
        };
      }
      return await runOfferPairing(
        { ...args, signal: ctrl.signal, onProgress: (p) => this.opts.onPairProgress?.(p) },
        {
          keyPair: identity.keyPair,
          hello: this.clientHello(),
          defaultDeviceName: this.opts.defaultDeviceName || hostname() || 'Desktop',
          handshakeTimeoutMs: this.opts.handshakeTimeoutMs,
          ...this.opts.pairTiming,
          dial: (address, o) => this.dialAddress(address, 'pairing', o.onStderr, { signal: o.signal, timeoutMs: o.timeoutMs }),
          save: (record) => this.store.upsert(record),
          connect: async (hubId) => {
            await this.connect(hubId);
            const rec = this.store.get(hubId);
            return rec ? this.summaryOf(rec) : undefined;
          },
          lookupHubId: lookupHubIdOver,
        },
      );
    } finally {
      if (this.pairing === ctrl) this.pairing = undefined;
    }
  }

  /** Cancels the pairing by code under way; false when none is. */
  cancelPair(): boolean {
    const ctrl = this.pairing;
    if (!ctrl) return false;
    ctrl.abort();
    return true;
  }

  /** Deletes a paired hub:
   *  1. Best-effort revokes this device on the remote backend over its session;
   *  2. Closes active sessions and notification channels;
   *  3. Removes the local entry from `hubs.json` BEFORE switching windows so
   *     the replacement window's `hubs.list()` never sees the deleted hub;
   *  4. Awaits `onRemoved` (closes forwards, switches/closes windows using the
   *     hub's partition);
   *  5. Clears `persist:hub-<hubId>` session storage/cache and deletes its dir. */
  async removeHub(hubId: string): Promise<boolean> {
    const rec = this.store.get(hubId);
    if (!rec) return false;
    const rt = this.runtimes.get(hubId);
    if (rt?.reconnectTimer !== undefined) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = undefined;
    }

    // 1. Best-effort self-revoke on backend if a session is live.
    if (rt?.session && rt.state === 'connected') {
      await this.bestEffortSelfRevoke(rt.session, rec.deviceId).catch(() => {});
    }

    // 2. Close notification channel and hublink session.
    if (rt) {
      rt.wsChannel?.close();
      rt.wsChannel = undefined;
      const sess = rt.session;
      rt.session = undefined;
      sess?.close('removed');
      this.runtimes.delete(hubId);
    }

    // 3. Remove from hubs.json BEFORE invoking onRemoved (which may spawn the
    //    replacement local window immediately).
    const removed = await this.store.remove(hubId);

    // 4. Close forwards, switch/destroy windows referencing this hub's partition.
    await this.opts.onRemoved?.(hubId);

    // 5. Clear Electron partition storage/cache and remove partition dir on disk.
    try {
      await this.opts.clearHubSession?.(remoteHubPartition(hubId));
    } catch {
      // ignore session cleanup error
    }
    removeHubPartitionDir(this.opts.userDataDir, hubId);

    return removed;
  }

  private async bestEffortSelfRevoke(session: HublinkSession, knownDeviceId?: string): Promise<void> {
    let deviceId = knownDeviceId;
    if (!deviceId) {
      const pubHex = this.deviceKeys.cachedPublicKeyHex();
      if (!pubHex) return;
      const listRes = await sendHublinkRequest(
        session,
        new Request('https://localhost/api/devices', { method: 'GET', signal: AbortSignal.timeout(2_000) }),
      );
      if (!listRes.ok) return;
      const body = (await listRes.json()) as { devices?: Array<{ id?: string; pubkey?: string }> };
      deviceId = body.devices?.find((d) => d.pubkey?.toLowerCase() === pubHex)?.id;
    }
    if (!deviceId) return;
    await sendHublinkRequest(
      session,
      new Request(`https://localhost/api/devices/${encodeURIComponent(deviceId)}`, {
        method: 'DELETE',
        signal: AbortSignal.timeout(2_000),
      }),
    );
  }

  /** Closes all remote sessions, reconnect timers, and notification channels on app quit. */
  dispose(): void {
    this.disposed = true;
    this.pairing?.abort();
    for (const [, rt] of this.runtimes) {
      if (rt.reconnectTimer !== undefined) {
        clearTimeout(rt.reconnectTimer);
        rt.reconnectTimer = undefined;
      }
      rt.wsChannel?.close();
      rt.wsChannel = undefined;
      rt.session?.close('app_quit');
      rt.session = undefined;
    }
    this.runtimes.clear();
  }
}
