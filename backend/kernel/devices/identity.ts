// Hub identity and X25519 static keypair for remote hublink sessions
// (PLAN.md §6.3, §6.5). Persisted in backend state beside settings.json
// (`hub-identity.json`, mode 0600) so hubId and the pinned backend static
// public key remain stable across restarts.
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DH_LEN, generateX25519KeyPair, x25519PublicFromPrivate, type X25519KeyPair } from '#shared/proto/hublink/crypto.ts';

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const HUB_ID_RE = /^[a-z0-9][a-z0-9-]{7,62}$/;
const B64_STD_RE = /^[A-Za-z0-9+/]{43}=?$/;
const B64_URL_RE = /^[A-Za-z0-9_-]{43}=?$/;

export interface HubIdentity {
  /** Stable random identifier safe for DNS labels (`https://<hubId>.hub.<slug>.localhost`) and partitions. */
  readonly hubId: string;
  /** Backend's X25519 static keypair used for Noise_IK_25519_ChaChaPoly_BLAKE2s. */
  readonly staticKeyPair: X25519KeyPair;
  /** 64-character lowercase hex encoding of `staticKeyPair.publicKey`. */
  readonly publicKeyHex: string;
  /** Epoch milliseconds when this identity was generated. */
  readonly createdAt: number;
}

interface PersistedIdentity {
  version: 1;
  hubId: string;
  privateKey: string;
  publicKey: string;
  createdAt: number;
}

/** Normalizes a 32-byte X25519 public key (Uint8Array, 64-char hex, or base64/base64url)
 * into canonical 64-character lowercase hex; returns null if invalid. */
export function normalizeX25519Pubkey(raw: string | Uint8Array): string | null {
  if (raw instanceof Uint8Array) {
    if (raw.byteLength !== DH_LEN) return null;
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('hex');
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (HEX_64_RE.test(trimmed)) return trimmed.toLowerCase();
  if (B64_URL_RE.test(trimmed)) {
    const buf = Buffer.from(trimmed.replace(/=+$/, ''), 'base64url');
    return buf.byteLength === DH_LEN ? buf.toString('hex') : null;
  }
  if (B64_STD_RE.test(trimmed)) {
    const buf = Buffer.from(trimmed, 'base64');
    return buf.byteLength === DH_LEN ? buf.toString('hex') : null;
  }
  return null;
}

/** Parses a 64-char hex X25519 key into a fresh 32-byte Uint8Array. */
export function pubkeyHexToBytes(hex: string): Uint8Array {
  const norm = normalizeX25519Pubkey(hex);
  if (!norm) throw new RangeError('invalid X25519 public key');
  return new Uint8Array(Buffer.from(norm, 'hex'));
}

/** Creates an ephemeral in-memory HubIdentity (for hubs without persistent state). */
export function ephemeralHubIdentity(now: number = Date.now()): HubIdentity {
  const hubId = randomBytes(16).toString('hex');
  const staticKeyPair = generateX25519KeyPair();
  return {
    hubId,
    staticKeyPair,
    publicKeyHex: Buffer.from(staticKeyPair.publicKey).toString('hex'),
    createdAt: now,
  };
}

function writeAtomicPrivate(path: string, content: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.hub-identity-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  let fd = -1;
  try {
    fd = openSync(tmp, 'wx', 0o600);
    writeSync(fd, content, 0, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;
    if (process.platform !== 'win32') chmodSync(tmp, 0o600);
    renameSync(tmp, path);
    if (process.platform !== 'win32') chmodSync(path, 0o600);
  } catch (err) {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function parsePersisted(raw: string, path: string): HubIdentity {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch (e) {
    throw new Error(`${path}: invalid JSON: ${(e as Error).message}`);
  }
  if (typeof obj !== 'object' || obj === null) throw new Error(`${path}: expected JSON object`);
  const d = obj as Partial<PersistedIdentity>;
  if (d.version !== 1) throw new Error(`${path}: unsupported identity version ${String(d.version)}`);
  if (typeof d.hubId !== 'string' || !HUB_ID_RE.test(d.hubId)) throw new Error(`${path}: invalid hubId`);
  if (typeof d.privateKey !== 'string' || !HEX_64_RE.test(d.privateKey)) throw new Error(`${path}: invalid privateKey`);
  if (typeof d.publicKey !== 'string' || !HEX_64_RE.test(d.publicKey)) throw new Error(`${path}: invalid publicKey`);
  const privateKey = new Uint8Array(Buffer.from(d.privateKey, 'hex'));
  const derivedPub = x25519PublicFromPrivate(privateKey);
  const derivedHex = Buffer.from(derivedPub).toString('hex');
  if (derivedHex !== d.publicKey.toLowerCase()) {
    throw new Error(`${path}: publicKey does not match privateKey`);
  }
  const createdAt = typeof d.createdAt === 'number' && Number.isFinite(d.createdAt) ? d.createdAt : Date.now();
  return {
    hubId: d.hubId,
    staticKeyPair: { privateKey, publicKey: derivedPub },
    publicKeyHex: derivedHex,
    createdAt,
  };
}

/** Loads the persisted HubIdentity from `filePath`, or generates and persists a
 * new one atomically with mode 0600 when missing. Refuses symlinks. */
export function loadOrCreateHubIdentity(filePath: string, now: () => number = () => Date.now()): HubIdentity {
  if (!filePath) return ephemeralHubIdentity(now());
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (st) {
    if (!st.isFile()) throw new Error(`${filePath}: not a regular file`);
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      chmodSync(filePath, 0o600);
    }
    return parsePersisted(readFileSync(filePath, 'utf8'), filePath);
  }
  const id = ephemeralHubIdentity(now());
  const persisted: PersistedIdentity = {
    version: 1,
    hubId: id.hubId,
    privateKey: Buffer.from(id.staticKeyPair.privateKey).toString('hex'),
    publicKey: id.publicKeyHex,
    createdAt: id.createdAt,
  };
  writeAtomicPrivate(filePath, JSON.stringify(persisted, null, 2) + '\n');
  return id;
}
