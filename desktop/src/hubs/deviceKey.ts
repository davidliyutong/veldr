// Device X25519 static keypair protected by safeStorage with strict lazy Keychain access.
import { join } from 'node:path';
import { generateX25519KeyPair, x25519PublicFromPrivate, type X25519KeyPair } from '../../../backend/shared/proto/hublink/index';
import { readSmall, writeAtomic, type Prepared, type SafeStorage } from '../unlockStore';
import { DEVICE_KEY_FILE, normalizePubkeyHex } from './types';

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
