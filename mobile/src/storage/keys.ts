// Non-extractable Web Crypto device identity & HPKE push keys for Mobile PWA (PLAN.md §8.4).
//
// Security & browser compatibility invariants:
//   - All runtime private keys exposed to JS are strictly non-extractable (`extractable: false`).
//   - Raw private key bytes NEVER enter JavaScript memory or localStorage.
//   - For IndexedDB persistence, private keys are wrapped (PKCS#8 inside AES-256-GCM)
//     under a per-bundle non-extractable `AES-GCM` `CryptoKey` (`extractable: false`,
//     usages `['wrapKey', 'unwrapKey']`). Only that symmetric wrapping CryptoKey and
//     the encrypted PKCS#8 ciphertexts are stored in IndexedDB — completely bypassing
//     WebKit/Safari Bug #312279 where structured-cloning X25519 `CryptoKey` handles
//     into IndexedDB returns `null` on read, while keeping every key non-extractable.

import { base64UrlEncode, toBuffer, utf8Encode } from '../../../backend/shared/push/hpke.ts';

export type MobileSigningAlg = 'ES256' | 'Ed25519';

/** AES-256-GCM wrapped PKCS#8 ciphertext produced by `crypto.subtle.wrapKey`. */
export interface WrappedPrivateKey {
  readonly format: 'pkcs8';
  readonly iv: Uint8Array;
  readonly ciphertext: Uint8Array;
}

/**
 * Safari/WebKit-safe persistence payload stored in IndexedDB `device_keys`.
 * Contains ONLY a non-extractable symmetric `AES-GCM` wrapping key plus
 * AES-GCM wrapped PKCS#8 ciphertexts — zero X25519/ECDSA/Ed25519 `CryptoKey`
 * objects touch IndexedDB structured cloning.
 */
export interface WrappedDeviceKeyPersistence {
  readonly version: 1;
  readonly wrapKey: CryptoKey;
  readonly noise: WrappedPrivateKey;
  readonly signing: WrappedPrivateKey;
  readonly push: WrappedPrivateKey;
}

/** Safari/WebKit-safe persistence payload stored in IndexedDB `push_keys`. */
export interface WrappedPushKeyPersistence {
  readonly version: 1;
  readonly wrapKey: CryptoKey;
  readonly key: WrappedPrivateKey;
}

/** Persisted IndexedDB record format for `device_keys` (version 1 wrapped). */
export interface PersistedDeviceKeyRecord {
  readonly version: 1;
  readonly accountId: string;
  readonly createdAt: number;
  readonly wrapKey: CryptoKey;
  readonly wrappedNoise: WrappedPrivateKey;
  readonly noisePublicKeyRaw: Uint8Array;
  readonly noisePublicKeyB64Url: string;
  readonly signingAlg: MobileSigningAlg;
  readonly wrappedSigning: WrappedPrivateKey;
  readonly signingPublicKeyRaw: Uint8Array;
  readonly signingPublicKeyB64Url: string;
  readonly wrappedPush: WrappedPrivateKey;
  readonly pushPublicKeyRaw: Uint8Array;
  readonly pushPublicKeyB64Url: string;
}

/** Persisted IndexedDB record format for `push_keys` (version 1 wrapped). */
export interface PersistedPushKeyRecord {
  readonly version: 1;
  readonly id: string;
  readonly accountId: string;
  readonly hubId: string;
  readonly wrapKey: CryptoKey;
  readonly wrappedKey: WrappedPrivateKey;
  readonly publicKeyRaw: Uint8Array;
  readonly publicKeyB64Url: string;
  readonly createdAt: number;
}

/**
 * Complete per-account mobile device cryptographic identity.
 * Every `*PrivateKey` is a non-extractable Web Crypto `CryptoKey`.
 */
export interface MobileDeviceKeyBundle {
  readonly accountId: string;
  readonly createdAt: number;
  /** Non-extractable X25519 static private key for Noise IK (`deriveBits`). */
  readonly noisePrivateKey: CryptoKey;
  readonly noisePublicKeyRaw: Uint8Array;
  readonly noisePublicKeyB64Url: string;
  /** Non-extractable signing private key for QR pairing Proof-of-Possession (`sign`). */
  readonly signingAlg: MobileSigningAlg;
  readonly signingPrivateKey: CryptoKey;
  readonly signingPublicKeyRaw: Uint8Array;
  readonly signingPublicKeyB64Url: string;
  /** Non-extractable X25519 private key for E2E HPKE Web Push decryption (`deriveBits`). */
  readonly pushPrivateKey: CryptoKey;
  readonly pushPublicKeyRaw: Uint8Array;
  readonly pushPublicKeyB64Url: string;
  /** Optional AES-GCM wrapped persistence material for IndexedDB (bypasses Safari X25519 IDB bug). */
  readonly wrappedPersistence?: WrappedDeviceKeyPersistence;
}

export interface HpkePushKeyRecord {
  readonly id: string;
  readonly accountId: string;
  readonly hubId: string;
  readonly privateKey: CryptoKey;
  readonly publicKeyRaw: Uint8Array;
  readonly publicKeyB64Url: string;
  readonly createdAt: number;
  /** Optional AES-GCM wrapped persistence material for IndexedDB (bypasses Safari X25519 IDB bug). */
  readonly wrappedPersistence?: WrappedPushKeyPersistence;
}

function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto SubtleCrypto is unavailable');
  }
  return subtle;
}

function randomAesGcmIv(): Uint8Array<ArrayBuffer> {
  const iv = new Uint8Array(new ArrayBuffer(12));
  globalThis.crypto.getRandomValues(iv);
  return iv;
}

function signingImportAlgorithm(alg: MobileSigningAlg): EcKeyImportParams | AlgorithmIdentifier {
  return alg === 'ES256' ? { name: 'ECDSA', namedCurve: 'P-256' } : { name: 'Ed25519' };
}

async function generateNonExtractableWrapKey(subtle: SubtleCrypto): Promise<CryptoKey> {
  const wrapKey = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['wrapKey', 'unwrapKey']);
  if (wrapKey.extractable) {
    throw new Error('Wrapping key must be non-extractable');
  }
  return wrapKey;
}

async function wrapPrivateKeyPkcs8(subtle: SubtleCrypto, privateKey: CryptoKey, wrapKey: CryptoKey): Promise<WrappedPrivateKey> {
  const iv = randomAesGcmIv();
  const wrapped = await subtle.wrapKey('pkcs8', privateKey, wrapKey, { name: 'AES-GCM', iv });
  return {
    format: 'pkcs8',
    iv,
    ciphertext: new Uint8Array(wrapped),
  };
}

async function unwrapPrivateKeyPkcs8(
  subtle: SubtleCrypto,
  wrapped: WrappedPrivateKey,
  wrapKey: CryptoKey,
  unwrappedKeyAlgorithm: AlgorithmIdentifier | EcKeyImportParams,
  keyUsages: KeyUsage[],
): Promise<CryptoKey> {
  if (wrapKey.extractable) {
    throw new Error('Refusing to unwrap with extractable wrapping key');
  }
  const key = await subtle.unwrapKey(
    'pkcs8',
    toBuffer(wrapped.ciphertext),
    wrapKey,
    { name: 'AES-GCM', iv: toBuffer(wrapped.iv) },
    unwrappedKeyAlgorithm,
    false,
    keyUsages,
  );
  if (key.extractable) {
    throw new Error('Unwrapped private key must be non-extractable');
  }
  return key;
}

/**
 * Generates a fresh set of non-extractable Web Crypto keys (`extractable: false`)
 * alongside an AES-256-GCM wrapped persistence bundle (under a non-extractable
 * symmetric `wrapKey`) so IndexedDB never structured-clones X25519/OKP handles:
 *   - Noise IK static X25519 keypair (`deriveBits`)
 *   - QR Pairing PoP signing keypair (`ES256` P-256 default for universal iOS/Android support, or `Ed25519`)
 *   - HPKE Web Push X25519 keypair (`deriveBits`)
 */
export async function generateMobileDeviceKeyBundle(
  accountId: string,
  opts?: { readonly signingAlg?: MobileSigningAlg; readonly now?: number },
): Promise<MobileDeviceKeyBundle> {
  const subtle = getSubtle();
  const signingAlg: MobileSigningAlg = opts?.signingAlg ?? 'ES256';
  const createdAt = opts?.now ?? Date.now();
  const wrapKey = await generateNonExtractableWrapKey(subtle);

  // 1. X25519 Noise IK static keypair -> wrap immediately -> unwrap as non-extractable
  const noiseKp = (await subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const noisePublicKeyRaw = new Uint8Array(await subtle.exportKey('raw', noiseKp.publicKey));
  const wrappedNoise = await wrapPrivateKeyPkcs8(subtle, noiseKp.privateKey, wrapKey);
  const noisePrivateKey = await unwrapPrivateKeyPkcs8(subtle, wrappedNoise, wrapKey, { name: 'X25519' }, ['deriveBits']);

  // 2. PoP signing keypair (ES256 P-256 or Ed25519) -> wrap immediately -> unwrap as non-extractable
  const signingGenAlg = signingAlg === 'ES256' ? { name: 'ECDSA', namedCurve: 'P-256' } : { name: 'Ed25519' };
  const signingKp = (await subtle.generateKey(signingGenAlg, true, ['sign', 'verify'])) as CryptoKeyPair;
  const signingPublicKeyRaw = new Uint8Array(await subtle.exportKey('raw', signingKp.publicKey));
  const wrappedSigning = await wrapPrivateKeyPkcs8(subtle, signingKp.privateKey, wrapKey);
  const signingPrivateKey = await unwrapPrivateKeyPkcs8(subtle, wrappedSigning, wrapKey, signingImportAlgorithm(signingAlg), ['sign']);

  // 3. X25519 HPKE push keypair -> wrap immediately -> unwrap as non-extractable
  const pushKp = (await subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const pushPublicKeyRaw = new Uint8Array(await subtle.exportKey('raw', pushKp.publicKey));
  const wrappedPush = await wrapPrivateKeyPkcs8(subtle, pushKp.privateKey, wrapKey);
  const pushPrivateKey = await unwrapPrivateKeyPkcs8(subtle, wrappedPush, wrapKey, { name: 'X25519' }, ['deriveBits']);

  return {
    accountId,
    createdAt,
    noisePrivateKey,
    noisePublicKeyRaw,
    noisePublicKeyB64Url: base64UrlEncode(noisePublicKeyRaw),
    signingAlg,
    signingPrivateKey,
    signingPublicKeyRaw,
    signingPublicKeyB64Url: base64UrlEncode(signingPublicKeyRaw),
    pushPrivateKey,
    pushPublicKeyRaw,
    pushPublicKeyB64Url: base64UrlEncode(pushPublicKeyRaw),
    wrappedPersistence: {
      version: 1,
      wrapKey,
      noise: wrappedNoise,
      signing: wrappedSigning,
      push: wrappedPush,
    },
  };
}

/** Generates a dedicated non-extractable HPKE push keypair scoped to `(accountId, hubId)`. */
export async function generateScopedPushKey(id: string, accountId: string, hubId: string, now = Date.now()): Promise<HpkePushKeyRecord> {
  const subtle = getSubtle();
  const wrapKey = await generateNonExtractableWrapKey(subtle);
  const kp = (await subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const publicKeyRaw = new Uint8Array(await subtle.exportKey('raw', kp.publicKey));
  const wrappedKey = await wrapPrivateKeyPkcs8(subtle, kp.privateKey, wrapKey);
  const privateKey = await unwrapPrivateKeyPkcs8(subtle, wrappedKey, wrapKey, { name: 'X25519' }, ['deriveBits']);

  return {
    id,
    accountId,
    hubId,
    privateKey,
    publicKeyRaw,
    publicKeyB64Url: base64UrlEncode(publicKeyRaw),
    createdAt: now,
    wrappedPersistence: {
      version: 1,
      wrapKey,
      key: wrappedKey,
    },
  };
}

/** Unwraps a version-1 AES-GCM persisted device key record back into non-extractable runtime CryptoKeys. */
export async function unwrapDeviceKeyRecord(record: PersistedDeviceKeyRecord): Promise<MobileDeviceKeyBundle> {
  const subtle = getSubtle();
  const [noisePrivateKey, signingPrivateKey, pushPrivateKey] = await Promise.all([
    unwrapPrivateKeyPkcs8(subtle, record.wrappedNoise, record.wrapKey, { name: 'X25519' }, ['deriveBits']),
    unwrapPrivateKeyPkcs8(subtle, record.wrappedSigning, record.wrapKey, signingImportAlgorithm(record.signingAlg), ['sign']),
    unwrapPrivateKeyPkcs8(subtle, record.wrappedPush, record.wrapKey, { name: 'X25519' }, ['deriveBits']),
  ]);

  return {
    accountId: record.accountId,
    createdAt: record.createdAt,
    noisePrivateKey,
    noisePublicKeyRaw: new Uint8Array(record.noisePublicKeyRaw),
    noisePublicKeyB64Url: record.noisePublicKeyB64Url,
    signingAlg: record.signingAlg,
    signingPrivateKey,
    signingPublicKeyRaw: new Uint8Array(record.signingPublicKeyRaw),
    signingPublicKeyB64Url: record.signingPublicKeyB64Url,
    pushPrivateKey,
    pushPublicKeyRaw: new Uint8Array(record.pushPublicKeyRaw),
    pushPublicKeyB64Url: record.pushPublicKeyB64Url,
    wrappedPersistence: {
      version: 1,
      wrapKey: record.wrapKey,
      noise: record.wrappedNoise,
      signing: record.wrappedSigning,
      push: record.wrappedPush,
    },
  };
}

/** Unwraps a version-1 AES-GCM persisted scoped push key record back into a non-extractable runtime CryptoKey. */
export async function unwrapScopedPushKeyRecord(record: PersistedPushKeyRecord): Promise<HpkePushKeyRecord> {
  const subtle = getSubtle();
  const privateKey = await unwrapPrivateKeyPkcs8(subtle, record.wrappedKey, record.wrapKey, { name: 'X25519' }, ['deriveBits']);
  return {
    id: record.id,
    accountId: record.accountId,
    hubId: record.hubId,
    privateKey,
    publicKeyRaw: new Uint8Array(record.publicKeyRaw),
    publicKeyB64Url: record.publicKeyB64Url,
    createdAt: record.createdAt,
    wrappedPersistence: {
      version: 1,
      wrapKey: record.wrapKey,
      key: record.wrappedKey,
    },
  };
}

/**
 * Signs a canonical QR Pairing Proof-of-Possession message using the device's
 * non-extractable signing `CryptoKey`. Returns base64url 64-byte signature
 * matching `cloud/src/core/crypto.ts` `verifyPopSignature`.
 */
export async function signPairingPopMessage(
  bundle: Pick<MobileDeviceKeyBundle, 'signingAlg' | 'signingPrivateKey'>,
  canonicalMessage: string,
): Promise<string> {
  const subtle = getSubtle();
  const data = utf8Encode(canonicalMessage);
  const sigBuf =
    bundle.signingAlg === 'ES256'
      ? await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, bundle.signingPrivateKey, data)
      : await subtle.sign('Ed25519', bundle.signingPrivateKey, data);
  return base64UrlEncode(new Uint8Array(sigBuf));
}

/**
 * Performs X25519 Diffie-Hellman using a non-extractable `CryptoKey`, rejecting
 * low-order all-zero shared secrets. Used by the browser Noise IK client so the
 * device static private key never leaves Web Crypto.
 */
export async function x25519DeriveWithCryptoKey(privateKey: CryptoKey, peerPublicKeyRaw: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  if (peerPublicKeyRaw.byteLength !== 32) {
    throw new Error(`X25519 peer public key must be 32 bytes, got ${peerPublicKeyRaw.byteLength}`);
  }
  const subtle = getSubtle();
  const peerKey = await subtle.importKey('raw', toBuffer(peerPublicKeyRaw), { name: 'X25519' }, false, []);
  const bits = await subtle.deriveBits({ name: 'X25519', public: peerKey }, privateKey, 256);
  const shared = new Uint8Array(bits);
  let nonZero = 0;
  for (let i = 0; i < shared.byteLength; i++) nonZero |= shared[i]!;
  if (shared.byteLength !== 32 || nonZero === 0) {
    shared.fill(0);
    throw new Error('X25519 DH produced low-order all-zero shared secret');
  }
  return shared;
}

/** Formats a short human-readable fingerprint for a pinned Hub/device public key. */
export function formatKeyFingerprint(pubkeyB64Url: string): string {
  const clean = pubkeyB64Url.trim();
  if (clean.length <= 12) return clean;
  return `${clean.slice(0, 6)}…${clean.slice(-6)}`;
}
