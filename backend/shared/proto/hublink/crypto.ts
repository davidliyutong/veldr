// Node/Bun cryptographic provider for Noise_IK_25519_ChaChaPoly_BLAKE2s.
//
// Builds on the pure-TypeScript primitives in `./cryptoCore.ts` and uses
// `node:crypto` wherever supported by the runtime:
//   - X25519 & CSPRNG: `node:crypto` on Node, Bun, and Electron.
//   - BLAKE2s-256: `node:crypto` on Node & Bun; pure-TS RFC 7693 fallback when
//     the runtime's BoringSSL omits `blake2s256` (Electron).
//   - ChaCha20-Poly1305: `node:crypto` on Node; pure-TS constant-time RFC 8439
//     fallback when BoringSSL omits the EVP_CIPHER binding (Bun & Electron).
//   - HMAC-BLAKE2s / Noise HKDF: RFC 2104 over `blake2s256` (BLOCKLEN=64, HASHLEN=32).
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes as nodeRandomBytes,
} from 'node:crypto';
import {
  AEAD_KEY_LEN,
  AEAD_NONCE_LEN,
  AEAD_TAG_LEN,
  BLOCK_LEN,
  CryptoError,
  DH_LEN,
  HASH_LEN,
  blake2s256Pure,
  chacha20Poly1305DecryptPure,
  chacha20Poly1305EncryptPure,
  constantTimeEqual,
  hmacBlake2sWith,
  noiseHkdf2With,
  noiseHkdf3With,
  zeroize,
  type CryptoProvider,
  type SymmetricPrimitives,
  type SyncCryptoProvider,
  type X25519KeyPair,
} from './cryptoCore';

export {
  AEAD_KEY_LEN,
  AEAD_NONCE_LEN,
  AEAD_TAG_LEN,
  BLOCK_LEN,
  CryptoError,
  DH_LEN,
  HASH_LEN,
  blake2s256Pure,
  chacha20Poly1305DecryptPure,
  chacha20Poly1305EncryptPure,
  constantTimeEqual,
  zeroize,
  type CryptoProvider,
  type SymmetricPrimitives,
  type SyncCryptoProvider,
  type X25519KeyPair,
};

// DER prefixes for raw 32-byte X25519 PKCS#8 private and SPKI public keys.
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

/** Generates a fresh X25519 key pair (raw 32-byte private & public keys). */
export function generateX25519KeyPair(): X25519KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  const privDer = privateKey.export({ format: 'der', type: 'pkcs8' });
  const pubDer = publicKey.export({ format: 'der', type: 'spki' });
  return {
    privateKey: new Uint8Array(privDer.subarray(privDer.length - DH_LEN)),
    publicKey: new Uint8Array(pubDer.subarray(pubDer.length - DH_LEN)),
  };
}

/** Derives the raw 32-byte X25519 public key from a raw 32-byte private key. */
export function x25519PublicFromPrivate(privateKey: Uint8Array): Uint8Array {
  if (privateKey.byteLength !== DH_LEN) throw new CryptoError('invalid_key', `X25519 private key must be ${DH_LEN} bytes`);
  const der = Buffer.concat([X25519_PKCS8_PREFIX, privateKey]);
  try {
    const priv = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    const pubDer = createPublicKey(priv).export({ format: 'der', type: 'spki' });
    return new Uint8Array(pubDer.subarray(pubDer.length - DH_LEN));
  } finally {
    der.fill(0);
  }
}

/** Computes X25519 Diffie-Hellman shared secret and rejects all-zero / low-order outputs. */
export function x25519DH(privateKey: Uint8Array, publicKey: Uint8Array): Uint8Array {
  if (privateKey.byteLength !== DH_LEN) throw new CryptoError('invalid_key', `X25519 private key must be ${DH_LEN} bytes`);
  if (publicKey.byteLength !== DH_LEN) throw new CryptoError('invalid_key', `X25519 public key must be ${DH_LEN} bytes`);
  const privDer = Buffer.concat([X25519_PKCS8_PREFIX, privateKey]);
  const pubDer = Buffer.concat([X25519_SPKI_PREFIX, publicKey]);
  try {
    const priv = createPrivateKey({ key: privDer, format: 'der', type: 'pkcs8' });
    const pub = createPublicKey({ key: pubDer, format: 'der', type: 'spki' });
    const shared = diffieHellman({ privateKey: priv, publicKey: pub });
    let nonZero = 0;
    for (let i = 0; i < shared.length; i++) nonZero |= shared[i]!;
    if (shared.length !== DH_LEN || nonZero === 0) {
      shared.fill(0);
      throw new CryptoError('invalid_dh', 'X25519 DH produced low-order all-zero shared secret');
    }
    return new Uint8Array(shared.buffer, shared.byteOffset, shared.byteLength).slice();
  } catch (err) {
    if (err instanceof CryptoError) throw err;
    throw new CryptoError('invalid_dh', `X25519 DH failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    privDer.fill(0);
  }
}

// ---- BLAKE2s-256 (RFC 7693)

export const HAS_NATIVE_BLAKE2S = (() => {
  try {
    createHash('blake2s256').update(Buffer.alloc(0)).digest();
    return true;
  } catch {
    return false;
  }
})();

/** Pure TypeScript RFC 7693 BLAKE2s-256 (alias of `blake2s256Pure`). */
export const blake2s256Fallback = blake2s256Pure;

/** Unkeyed BLAKE2s-256 hash over one or more byte slices. */
export function blake2s256(...parts: Uint8Array[]): Uint8Array {
  if (HAS_NATIVE_BLAKE2S) {
    const h = createHash('blake2s256');
    for (const p of parts) {
      if (p.byteLength > 0) h.update(p);
    }
    const d = h.digest();
    return new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
  }
  return blake2s256Pure(...parts);
}

/** RFC 2104 HMAC-BLAKE2s (BLOCKLEN=64, HASHLEN=32). */
export function hmacBlake2s(key: Uint8Array, ...parts: Uint8Array[]): Uint8Array {
  return hmacBlake2sWith(blake2s256, key, ...parts);
}

/** Noise Protocol Framework §4.3 HKDF with 2 outputs. */
export function noiseHkdf2(chainingKey: Uint8Array, ikm: Uint8Array): [Uint8Array, Uint8Array] {
  return noiseHkdf2With(blake2s256, chainingKey, ikm);
}

/** Noise Protocol Framework §4.3 HKDF with 3 outputs. */
export function noiseHkdf3(chainingKey: Uint8Array, ikm: Uint8Array): [Uint8Array, Uint8Array, Uint8Array] {
  return noiseHkdf3With(blake2s256, chainingKey, ikm);
}

// ---- ChaCha20-Poly1305 AEAD (RFC 8439)

export const HAS_NATIVE_CHACHAPOLY = (() => {
  try {
    createCipheriv('chacha20-poly1305', Buffer.alloc(AEAD_KEY_LEN), Buffer.alloc(AEAD_NONCE_LEN), { authTagLength: AEAD_TAG_LEN });
    return true;
  } catch {
    return false;
  }
})();

/** Pure TypeScript RFC 8439 ChaCha20-Poly1305 AEAD encryption (alias of `chacha20Poly1305EncryptPure`). */
export const chacha20Poly1305EncryptFallback = chacha20Poly1305EncryptPure;

/** Pure TypeScript RFC 8439 ChaCha20-Poly1305 AEAD decryption (alias of `chacha20Poly1305DecryptPure`). */
export const chacha20Poly1305DecryptFallback = chacha20Poly1305DecryptPure;

/** RFC 8439 ChaCha20-Poly1305 AEAD encryption (native `node:crypto` when available, else fallback). */
export function chacha20Poly1305Encrypt(key: Uint8Array, nonce: Uint8Array, ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
  if (HAS_NATIVE_CHACHAPOLY) {
    if (key.byteLength !== AEAD_KEY_LEN) throw new CryptoError('invalid_key', 'ChaCha20-Poly1305 key must be 32 bytes');
    if (nonce.byteLength !== AEAD_NONCE_LEN) throw new CryptoError('invalid_nonce', 'ChaCha20-Poly1305 nonce must be 12 bytes');
    const c = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: AEAD_TAG_LEN });
    if (ad.byteLength > 0) c.setAAD(ad);
    const enc = plaintext.byteLength > 0 ? c.update(plaintext) : Buffer.alloc(0);
    const fin = c.final();
    const tag = c.getAuthTag();
    const out = new Uint8Array(enc.length + fin.length + AEAD_TAG_LEN);
    out.set(enc, 0);
    out.set(fin, enc.length);
    out.set(tag, enc.length + fin.length);
    return out;
  }
  return chacha20Poly1305EncryptPure(key, nonce, ad, plaintext);
}

/** RFC 8439 ChaCha20-Poly1305 AEAD decryption (native `node:crypto` when available, else fallback). */
export function chacha20Poly1305Decrypt(key: Uint8Array, nonce: Uint8Array, ad: Uint8Array, ciphertextWithTag: Uint8Array): Uint8Array {
  if (HAS_NATIVE_CHACHAPOLY) {
    if (key.byteLength !== AEAD_KEY_LEN) throw new CryptoError('invalid_key', 'ChaCha20-Poly1305 key must be 32 bytes');
    if (nonce.byteLength !== AEAD_NONCE_LEN) throw new CryptoError('invalid_nonce', 'ChaCha20-Poly1305 nonce must be 12 bytes');
    if (ciphertextWithTag.byteLength < AEAD_TAG_LEN) {
      throw new CryptoError('decrypt_failed', 'ciphertext shorter than AEAD tag');
    }
    const ctLen = ciphertextWithTag.byteLength - AEAD_TAG_LEN;
    const d = createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: AEAD_TAG_LEN });
    if (ad.byteLength > 0) d.setAAD(ad);
    d.setAuthTag(ciphertextWithTag.subarray(ctLen));
    try {
      const dec = ctLen > 0 ? d.update(ciphertextWithTag.subarray(0, ctLen)) : Buffer.alloc(0);
      const fin = d.final();
      const out = new Uint8Array(dec.length + fin.length);
      out.set(dec, 0);
      out.set(fin, dec.length);
      return out;
    } catch {
      throw new CryptoError('decrypt_failed', 'ChaCha20-Poly1305 authentication failed');
    }
  }
  return chacha20Poly1305DecryptPure(key, nonce, ad, ciphertextWithTag);
}

/** Default synchronous `node:crypto`-backed provider for Node, Bun, and Electron. */
export const nodeCryptoProvider: SyncCryptoProvider<Uint8Array> = {
  generateKeyPair: generateX25519KeyPair,
  dh: x25519DH,
  randomBytes(length: number): Uint8Array {
    const buf = nodeRandomBytes(length);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  },
  blake2s256,
  chacha20Poly1305Encrypt,
  chacha20Poly1305Decrypt,
};
