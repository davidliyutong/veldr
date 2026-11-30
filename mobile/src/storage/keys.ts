// Non-extractable Web Crypto device identity & HPKE push keys for Mobile PWA (PLAN.md §8.4).
//
// All private keys are generated with `extractable: false` and stored directly
// as structured-cloned `CryptoKey` objects in IndexedDB. Raw private key bytes
// are NEVER exposed to JavaScript or persisted to localStorage.

import { base64UrlEncode, generateHpkeKeyPair, toBuffer, utf8Encode } from '../../../backend/shared/push/hpke.ts';

export type MobileSigningAlg = 'ES256' | 'Ed25519';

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
}

export interface HpkePushKeyRecord {
  readonly id: string;
  readonly accountId: string;
  readonly hubId: string;
  readonly privateKey: CryptoKey;
  readonly publicKeyRaw: Uint8Array;
  readonly publicKeyB64Url: string;
  readonly createdAt: number;
}

function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto SubtleCrypto is unavailable');
  }
  return subtle;
}

/**
 * Generates a fresh set of non-extractable Web Crypto keys (`extractable: false`):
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

  // 1. Non-extractable X25519 Noise IK static keypair
  const noiseKp = (await subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])) as CryptoKeyPair;
  if (noiseKp.privateKey.extractable) {
    throw new Error('Noise private key must be non-extractable');
  }
  const noisePublicKeyRaw = new Uint8Array(await subtle.exportKey('raw', noiseKp.publicKey));

  // 2. Non-extractable PoP signing keypair (ES256 P-256 or Ed25519)
  let signingKp: CryptoKeyPair;
  let signingPublicKeyRaw: Uint8Array;
  if (signingAlg === 'ES256') {
    signingKp = (await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])) as CryptoKeyPair;
    signingPublicKeyRaw = new Uint8Array(await subtle.exportKey('raw', signingKp.publicKey));
  } else {
    signingKp = (await subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair;
    signingPublicKeyRaw = new Uint8Array(await subtle.exportKey('raw', signingKp.publicKey));
  }
  if (signingKp.privateKey.extractable) {
    throw new Error('Signing private key must be non-extractable');
  }

  // 3. Non-extractable X25519 HPKE push keypair
  const pushKp = await generateHpkeKeyPair({ extractable: false });
  if (pushKp.privateKey.extractable) {
    throw new Error('Push HPKE private key must be non-extractable');
  }

  return {
    accountId,
    createdAt,
    noisePrivateKey: noiseKp.privateKey,
    noisePublicKeyRaw,
    noisePublicKeyB64Url: base64UrlEncode(noisePublicKeyRaw),
    signingAlg,
    signingPrivateKey: signingKp.privateKey,
    signingPublicKeyRaw,
    signingPublicKeyB64Url: base64UrlEncode(signingPublicKeyRaw),
    pushPrivateKey: pushKp.privateKey,
    pushPublicKeyRaw: pushKp.publicKeyRaw,
    pushPublicKeyB64Url: pushKp.publicKeyB64Url,
  };
}

/** Generates a dedicated non-extractable HPKE push keypair scoped to `(accountId, hubId)`. */
export async function generateScopedPushKey(id: string, accountId: string, hubId: string, now = Date.now()): Promise<HpkePushKeyRecord> {
  const kp = await generateHpkeKeyPair({ extractable: false });
  if (kp.privateKey.extractable) {
    throw new Error('Scoped push private key must be non-extractable');
  }
  return {
    id,
    accountId,
    hubId,
    privateKey: kp.privateKey,
    publicKeyRaw: kp.publicKeyRaw,
    publicKeyB64Url: kp.publicKeyB64Url,
    createdAt: now,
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
