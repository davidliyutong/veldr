// Pure TypeScript cryptographic primitives and provider interface for
// Noise_IK_25519_ChaChaPoly_BLAKE2s.
//
// Uses NO Node built-in modules and NO Buffer global: both the backend/desktop
// hub (`./crypto.ts`) and the browser Mobile PWA run this module directly.
//   - RFC 7693 BLAKE2s-256 + RFC 2104 HMAC-BLAKE2s + Noise §4.3 HKDF.
//   - Constant-time RFC 8439 ChaCha20-Poly1305 AEAD.
//   - Narrow `CryptoProvider` interface for X25519 DH + random bytes, supporting
//     async `Promise<Uint8Array>` so browsers can operate directly on
//     non-extractable WebCrypto `CryptoKey` handles while Node/Bun injects
//     synchronous `node:crypto` primitives.

export const DH_LEN = 32;
export const HASH_LEN = 32;
export const BLOCK_LEN = 64;
export const AEAD_TAG_LEN = 16;
export const AEAD_KEY_LEN = 32;
export const AEAD_NONCE_LEN = 12;

export interface X25519KeyPair<TPriv = Uint8Array> {
  readonly privateKey: TPriv;
  readonly publicKey: Uint8Array;
}

/** Optional symmetric primitive overrides (e.g. native OpenSSL in Node/Bun).
 * Any omitted primitive falls back to the pure-TS implementation in this module. */
export interface SymmetricPrimitives {
  readonly blake2s256?: (...parts: Uint8Array[]) => Uint8Array;
  readonly chacha20Poly1305Encrypt?: (key: Uint8Array, nonce: Uint8Array, ad: Uint8Array, plaintext: Uint8Array) => Uint8Array;
  readonly chacha20Poly1305Decrypt?: (key: Uint8Array, nonce: Uint8Array, ad: Uint8Array, ciphertextWithTag: Uint8Array) => Uint8Array;
}

/** Narrow platform crypto provider injected into hublink's Noise IK kernel.
 * Supports async X25519 DH (`Promise<Uint8Array>`) so browsers can use
 * non-extractable WebCrypto `CryptoKey` handles without exporting raw bytes. */
export interface CryptoProvider<TPriv = Uint8Array> extends SymmetricPrimitives {
  /** Generates a fresh ephemeral X25519 key pair. */
  generateKeyPair(): X25519KeyPair<TPriv> | Promise<X25519KeyPair<TPriv>>;
  /** Computes X25519 DH shared secret and rejects all-zero / low-order outputs. */
  dh(privateKey: TPriv, publicKey: Uint8Array): Uint8Array | Promise<Uint8Array>;
  /** Cryptographically secure random bytes. */
  randomBytes(length: number): Uint8Array;
}

/** Synchronous specialization of `CryptoProvider` for Node/Bun callers. */
export interface SyncCryptoProvider<TPriv = Uint8Array> extends CryptoProvider<TPriv> {
  generateKeyPair(): X25519KeyPair<TPriv>;
  dh(privateKey: TPriv, publicKey: Uint8Array): Uint8Array;
}

export class CryptoError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CryptoError';
    this.code = code;
  }
}

/** Zeroizes a sensitive byte buffer in place. */
export function zeroize(buf: Uint8Array): void {
  buf.fill(0);
}

/** Constant-time byte-slice equality (no early exit on mismatch). */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

// ---- BLAKE2s-256 (RFC 7693)

const BLAKE2S_IV = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);

const BLAKE2S_SIGMA = new Uint8Array([
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3, 11, 8, 12, 0, 5, 2, 15, 13,
  10, 14, 3, 6, 7, 1, 9, 4, 7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8, 9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13, 2,
  12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9, 12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11, 13, 11, 7, 14, 12, 1, 3, 9, 5, 0,
  15, 4, 8, 6, 2, 10, 6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5, 10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0,
]);

function rotr32(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function blake2sCompress(h: Uint32Array, block: Uint8Array, tLo: number, tHi: number, isLast: boolean): void {
  const v = new Uint32Array(16);
  const m = new Uint32Array(16);
  for (let i = 0; i < 8; i++) {
    v[i] = h[i]!;
    v[i + 8] = BLAKE2S_IV[i]!;
  }
  v[12] = (v[12]! ^ tLo) >>> 0;
  v[13] = (v[13]! ^ tHi) >>> 0;
  if (isLast) v[14] = ~v[14]! >>> 0;

  for (let i = 0; i < 16; i++) {
    const o = i * 4;
    m[i] = (block[o]! | (block[o + 1]! << 8) | (block[o + 2]! << 16) | (block[o + 3]! << 24)) >>> 0;
  }

  for (let r = 0; r < 10; r++) {
    const s = r * 16;
    const mix = (a: number, b: number, c: number, d: number, x: number, y: number) => {
      v[a] = (v[a]! + v[b]! + x) >>> 0;
      v[d] = rotr32(v[d]! ^ v[a]!, 16) >>> 0;
      v[c] = (v[c]! + v[d]!) >>> 0;
      v[b] = rotr32(v[b]! ^ v[c]!, 12) >>> 0;
      v[a] = (v[a]! + v[b]! + y) >>> 0;
      v[d] = rotr32(v[d]! ^ v[a]!, 8) >>> 0;
      v[c] = (v[c]! + v[d]!) >>> 0;
      v[b] = rotr32(v[b]! ^ v[c]!, 7) >>> 0;
    };
    mix(0, 4, 8, 12, m[BLAKE2S_SIGMA[s]!]!, m[BLAKE2S_SIGMA[s + 1]!]!);
    mix(1, 5, 9, 13, m[BLAKE2S_SIGMA[s + 2]!]!, m[BLAKE2S_SIGMA[s + 3]!]!);
    mix(2, 6, 10, 14, m[BLAKE2S_SIGMA[s + 4]!]!, m[BLAKE2S_SIGMA[s + 5]!]!);
    mix(3, 7, 11, 15, m[BLAKE2S_SIGMA[s + 6]!]!, m[BLAKE2S_SIGMA[s + 7]!]!);
    mix(0, 5, 10, 15, m[BLAKE2S_SIGMA[s + 8]!]!, m[BLAKE2S_SIGMA[s + 9]!]!);
    mix(1, 6, 11, 12, m[BLAKE2S_SIGMA[s + 10]!]!, m[BLAKE2S_SIGMA[s + 11]!]!);
    mix(2, 7, 8, 13, m[BLAKE2S_SIGMA[s + 12]!]!, m[BLAKE2S_SIGMA[s + 13]!]!);
    mix(3, 4, 9, 14, m[BLAKE2S_SIGMA[s + 14]!]!, m[BLAKE2S_SIGMA[s + 15]!]!);
  }

  for (let i = 0; i < 8; i++) {
    h[i] = (h[i]! ^ v[i]! ^ v[i + 8]!) >>> 0;
  }
}

/** Pure TypeScript RFC 7693 BLAKE2s-256 (unkeyed, 32-byte digest). */
export function blake2s256Pure(...parts: Uint8Array[]): Uint8Array {
  const h = new Uint32Array(BLAKE2S_IV);
  // Parameter block: digest_length=32, key_length=0, fanout=1, depth=1.
  h[0] = (h[0]! ^ 0x01010020) >>> 0;
  const buf = new Uint8Array(BLOCK_LEN);
  let bufLen = 0;
  let tLo = 0;
  let tHi = 0;

  const advance = (n: number) => {
    const next = tLo + n;
    if (next > 0xffffffff) {
      tHi = (tHi + Math.floor(next / 0x100000000)) >>> 0;
    }
    tLo = next >>> 0;
  };

  for (const part of parts) {
    let off = 0;
    while (off < part.byteLength) {
      if (bufLen === BLOCK_LEN) {
        advance(BLOCK_LEN);
        blake2sCompress(h, buf, tLo, tHi, false);
        bufLen = 0;
      }
      const take = Math.min(BLOCK_LEN - bufLen, part.byteLength - off);
      buf.set(part.subarray(off, off + take), bufLen);
      bufLen += take;
      off += take;
    }
  }

  advance(bufLen);
  buf.fill(0, bufLen);
  blake2sCompress(h, buf, tLo, tHi, true);

  const out = new Uint8Array(HASH_LEN);
  for (let i = 0; i < 8; i++) {
    const w = h[i]!;
    out[i * 4] = w & 0xff;
    out[i * 4 + 1] = (w >>> 8) & 0xff;
    out[i * 4 + 2] = (w >>> 16) & 0xff;
    out[i * 4 + 3] = (w >>> 24) & 0xff;
  }
  return out;
}

/** RFC 2104 HMAC-BLAKE2s (BLOCKLEN=64, HASHLEN=32) over the given BLAKE2s hash function. */
export function hmacBlake2sWith(hashFn: (...parts: Uint8Array[]) => Uint8Array, key: Uint8Array, ...parts: Uint8Array[]): Uint8Array {
  const k = key.byteLength > BLOCK_LEN ? hashFn(key) : key;
  const ipad = new Uint8Array(BLOCK_LEN).fill(0x36);
  const opad = new Uint8Array(BLOCK_LEN).fill(0x5c);
  for (let i = 0; i < k.byteLength; i++) {
    const b = k[i]!;
    ipad[i] = b ^ 0x36;
    opad[i] = b ^ 0x5c;
  }
  const inner = hashFn(ipad, ...parts);
  try {
    return hashFn(opad, inner);
  } finally {
    ipad.fill(0);
    opad.fill(0);
    inner.fill(0);
    if (k !== key) k.fill(0);
  }
}

/** Pure TypeScript RFC 2104 HMAC-BLAKE2s (BLOCKLEN=64, HASHLEN=32). */
export function hmacBlake2sPure(key: Uint8Array, ...parts: Uint8Array[]): Uint8Array {
  return hmacBlake2sWith(blake2s256Pure, key, ...parts);
}

const BYTE_01 = Uint8Array.of(0x01);
const BYTE_02 = Uint8Array.of(0x02);
const BYTE_03 = Uint8Array.of(0x03);

/** Noise Protocol Framework §4.3 HKDF with 2 outputs over the given BLAKE2s hash function. */
export function noiseHkdf2With(
  hashFn: (...parts: Uint8Array[]) => Uint8Array,
  chainingKey: Uint8Array,
  ikm: Uint8Array,
): [Uint8Array, Uint8Array] {
  const tempKey = hmacBlake2sWith(hashFn, chainingKey, ikm);
  try {
    const out1 = hmacBlake2sWith(hashFn, tempKey, BYTE_01);
    const out2 = hmacBlake2sWith(hashFn, tempKey, out1, BYTE_02);
    return [out1, out2];
  } finally {
    tempKey.fill(0);
  }
}

/** Noise Protocol Framework §4.3 HKDF with 3 outputs over the given BLAKE2s hash function. */
export function noiseHkdf3With(
  hashFn: (...parts: Uint8Array[]) => Uint8Array,
  chainingKey: Uint8Array,
  ikm: Uint8Array,
): [Uint8Array, Uint8Array, Uint8Array] {
  const tempKey = hmacBlake2sWith(hashFn, chainingKey, ikm);
  try {
    const out1 = hmacBlake2sWith(hashFn, tempKey, BYTE_01);
    const out2 = hmacBlake2sWith(hashFn, tempKey, out1, BYTE_02);
    const out3 = hmacBlake2sWith(hashFn, tempKey, out2, BYTE_03);
    return [out1, out2, out3];
  } finally {
    tempKey.fill(0);
  }
}

/** Pure TypeScript Noise Protocol Framework §4.3 HKDF with 2 outputs. */
export function noiseHkdf2Pure(chainingKey: Uint8Array, ikm: Uint8Array): [Uint8Array, Uint8Array] {
  return noiseHkdf2With(blake2s256Pure, chainingKey, ikm);
}

/** Pure TypeScript Noise Protocol Framework §4.3 HKDF with 3 outputs. */
export function noiseHkdf3Pure(chainingKey: Uint8Array, ikm: Uint8Array): [Uint8Array, Uint8Array, Uint8Array] {
  return noiseHkdf3With(blake2s256Pure, chainingKey, ikm);
}

// ---- ChaCha20-Poly1305 AEAD (RFC 8439)

function rotl32(x: number, n: number): number {
  return (x << n) | (x >>> (32 - n));
}

function readU32LE(b: Uint8Array, o: number): number {
  return (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
}

function writeU32LE(b: Uint8Array, o: number, v: number): void {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
  b[o + 2] = (v >>> 16) & 0xff;
  b[o + 3] = (v >>> 24) & 0xff;
}

function chacha20Block(key: Uint8Array, counter: number, nonce: Uint8Array, out: Uint8Array): void {
  const s0 = 0x61707865;
  const s1 = 0x3320646e;
  const s2 = 0x79622d32;
  const s3 = 0x6b206574;
  const s4 = readU32LE(key, 0);
  const s5 = readU32LE(key, 4);
  const s6 = readU32LE(key, 8);
  const s7 = readU32LE(key, 12);
  const s8 = readU32LE(key, 16);
  const s9 = readU32LE(key, 20);
  const s10 = readU32LE(key, 24);
  const s11 = readU32LE(key, 28);
  const s12 = counter >>> 0;
  const s13 = readU32LE(nonce, 0);
  const s14 = readU32LE(nonce, 4);
  const s15 = readU32LE(nonce, 8);

  let x0 = s0,
    x1 = s1,
    x2 = s2,
    x3 = s3,
    x4 = s4,
    x5 = s5,
    x6 = s6,
    x7 = s7,
    x8 = s8,
    x9 = s9,
    x10 = s10,
    x11 = s11,
    x12 = s12,
    x13 = s13,
    x14 = s14,
    x15 = s15;

  for (let i = 0; i < 10; i++) {
    // Column rounds
    x0 = (x0 + x4) >>> 0;
    x12 = rotl32(x12 ^ x0, 16) >>> 0;
    x8 = (x8 + x12) >>> 0;
    x4 = rotl32(x4 ^ x8, 12) >>> 0;
    x0 = (x0 + x4) >>> 0;
    x12 = rotl32(x12 ^ x0, 8) >>> 0;
    x8 = (x8 + x12) >>> 0;
    x4 = rotl32(x4 ^ x8, 7) >>> 0;

    x1 = (x1 + x5) >>> 0;
    x13 = rotl32(x13 ^ x1, 16) >>> 0;
    x9 = (x9 + x13) >>> 0;
    x5 = rotl32(x5 ^ x9, 12) >>> 0;
    x1 = (x1 + x5) >>> 0;
    x13 = rotl32(x13 ^ x1, 8) >>> 0;
    x9 = (x9 + x13) >>> 0;
    x5 = rotl32(x5 ^ x9, 7) >>> 0;

    x2 = (x2 + x6) >>> 0;
    x14 = rotl32(x14 ^ x2, 16) >>> 0;
    x10 = (x10 + x14) >>> 0;
    x6 = rotl32(x6 ^ x10, 12) >>> 0;
    x2 = (x2 + x6) >>> 0;
    x14 = rotl32(x14 ^ x2, 8) >>> 0;
    x10 = (x10 + x14) >>> 0;
    x6 = rotl32(x6 ^ x10, 7) >>> 0;

    x3 = (x3 + x7) >>> 0;
    x15 = rotl32(x15 ^ x3, 16) >>> 0;
    x11 = (x11 + x15) >>> 0;
    x7 = rotl32(x7 ^ x11, 12) >>> 0;
    x3 = (x3 + x7) >>> 0;
    x15 = rotl32(x15 ^ x3, 8) >>> 0;
    x11 = (x11 + x15) >>> 0;
    x7 = rotl32(x7 ^ x11, 7) >>> 0;

    // Diagonal rounds
    x0 = (x0 + x5) >>> 0;
    x15 = rotl32(x15 ^ x0, 16) >>> 0;
    x10 = (x10 + x15) >>> 0;
    x5 = rotl32(x5 ^ x10, 12) >>> 0;
    x0 = (x0 + x5) >>> 0;
    x15 = rotl32(x15 ^ x0, 8) >>> 0;
    x10 = (x10 + x15) >>> 0;
    x5 = rotl32(x5 ^ x10, 7) >>> 0;

    x1 = (x1 + x6) >>> 0;
    x12 = rotl32(x12 ^ x1, 16) >>> 0;
    x11 = (x11 + x12) >>> 0;
    x6 = rotl32(x6 ^ x11, 12) >>> 0;
    x1 = (x1 + x6) >>> 0;
    x12 = rotl32(x12 ^ x1, 8) >>> 0;
    x11 = (x11 + x12) >>> 0;
    x6 = rotl32(x6 ^ x11, 7) >>> 0;

    x2 = (x2 + x7) >>> 0;
    x13 = rotl32(x13 ^ x2, 16) >>> 0;
    x8 = (x8 + x13) >>> 0;
    x7 = rotl32(x7 ^ x8, 12) >>> 0;
    x2 = (x2 + x7) >>> 0;
    x13 = rotl32(x13 ^ x2, 8) >>> 0;
    x8 = (x8 + x13) >>> 0;
    x7 = rotl32(x7 ^ x8, 7) >>> 0;

    x3 = (x3 + x4) >>> 0;
    x14 = rotl32(x14 ^ x3, 16) >>> 0;
    x9 = (x9 + x14) >>> 0;
    x4 = rotl32(x4 ^ x9, 12) >>> 0;
    x3 = (x3 + x4) >>> 0;
    x14 = rotl32(x14 ^ x3, 8) >>> 0;
    x9 = (x9 + x14) >>> 0;
    x4 = rotl32(x4 ^ x9, 7) >>> 0;
  }

  writeU32LE(out, 0, (x0 + s0) >>> 0);
  writeU32LE(out, 4, (x1 + s1) >>> 0);
  writeU32LE(out, 8, (x2 + s2) >>> 0);
  writeU32LE(out, 12, (x3 + s3) >>> 0);
  writeU32LE(out, 16, (x4 + s4) >>> 0);
  writeU32LE(out, 20, (x5 + s5) >>> 0);
  writeU32LE(out, 24, (x6 + s6) >>> 0);
  writeU32LE(out, 28, (x7 + s7) >>> 0);
  writeU32LE(out, 32, (x8 + s8) >>> 0);
  writeU32LE(out, 36, (x9 + s9) >>> 0);
  writeU32LE(out, 40, (x10 + s10) >>> 0);
  writeU32LE(out, 44, (x11 + s11) >>> 0);
  writeU32LE(out, 48, (x12 + s12) >>> 0);
  writeU32LE(out, 52, (x13 + s13) >>> 0);
  writeU32LE(out, 56, (x14 + s14) >>> 0);
  writeU32LE(out, 60, (x15 + s15) >>> 0);
}

function chacha20Xor(key: Uint8Array, counter: number, nonce: Uint8Array, input: Uint8Array, output: Uint8Array): void {
  const block = new Uint8Array(64);
  let ctr = counter >>> 0;
  let off = 0;
  while (off < input.byteLength) {
    chacha20Block(key, ctr, nonce, block);
    ctr = (ctr + 1) >>> 0;
    const n = Math.min(64, input.byteLength - off);
    for (let i = 0; i < n; i++) {
      output[off + i] = input[off + i]! ^ block[i]!;
    }
    off += n;
  }
  block.fill(0);
}

// Constant-time Poly1305 using 10 x 13-bit limbs (10 * 13 = 130 bits exact;
// max intermediate product sum < 2^34 << 2^53 Number.MAX_SAFE_INTEGER).
const LIMB_BITS = 13;
const LIMB_BASE = 1 << LIMB_BITS; // 8192
const LIMB_MASK = LIMB_BASE - 1; // 8191

function poly1305AeadTag(otk: Uint8Array, ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  // Clamp r (first 16 bytes of otk) per RFC 8439 §2.5.
  const rb = new Uint8Array(16);
  rb.set(otk.subarray(0, 16));
  rb[3] = rb[3]! & 15;
  rb[7] = rb[7]! & 15;
  rb[11] = rb[11]! & 15;
  rb[15] = rb[15]! & 15;
  rb[4] = rb[4]! & 252;
  rb[8] = rb[8]! & 252;
  rb[12] = rb[12]! & 252;

  const r0 = (rb[0]! | (rb[1]! << 8)) & LIMB_MASK;
  const r1 = ((rb[1]! >>> 5) | (rb[2]! << 3) | (rb[3]! << 11)) & LIMB_MASK;
  const r2 = ((rb[3]! >>> 2) | (rb[4]! << 6)) & LIMB_MASK;
  const r3 = ((rb[4]! >>> 7) | (rb[5]! << 1) | (rb[6]! << 9)) & LIMB_MASK;
  const r4 = ((rb[6]! >>> 4) | (rb[7]! << 4) | (rb[8]! << 12)) & LIMB_MASK;
  const r5 = ((rb[8]! >>> 1) | (rb[9]! << 7)) & LIMB_MASK;
  const r6 = ((rb[9]! >>> 6) | (rb[10]! << 2) | (rb[11]! << 10)) & LIMB_MASK;
  const r7 = ((rb[11]! >>> 3) | (rb[12]! << 5)) & LIMB_MASK;
  const r8 = ((rb[13]! << 0) | (rb[14]! << 8)) & LIMB_MASK;
  const r9 = ((rb[14]! >>> 5) | (rb[15]! << 3)) & LIMB_MASK;
  rb.fill(0);

  const s1 = r1 * 5;
  const s2 = r2 * 5;
  const s3 = r3 * 5;
  const s4 = r4 * 5;
  const s5 = r5 * 5;
  const s6 = r6 * 5;
  const s7 = r7 * 5;
  const s8 = r8 * 5;
  const s9 = r9 * 5;

  let h0 = 0,
    h1 = 0,
    h2 = 0,
    h3 = 0,
    h4 = 0,
    h5 = 0,
    h6 = 0,
    h7 = 0,
    h8 = 0,
    h9 = 0;

  // All RFC 8439 AEAD MAC inputs are exact 16-byte blocks (ad padded to 16,
  // ciphertext padded to 16, then 16-byte LE lengths), so every block has
  // hibit = 1 << 128 (bit 11 of limb 9: 9*13 + 11 = 128).
  const feedBlock16 = (b: Uint8Array, o: number) => {
    h0 += (b[o]! | (b[o + 1]! << 8)) & LIMB_MASK;
    h1 += ((b[o + 1]! >>> 5) | (b[o + 2]! << 3) | (b[o + 3]! << 11)) & LIMB_MASK;
    h2 += ((b[o + 3]! >>> 2) | (b[o + 4]! << 6)) & LIMB_MASK;
    h3 += ((b[o + 4]! >>> 7) | (b[o + 5]! << 1) | (b[o + 6]! << 9)) & LIMB_MASK;
    h4 += ((b[o + 6]! >>> 4) | (b[o + 7]! << 4) | (b[o + 8]! << 12)) & LIMB_MASK;
    h5 += ((b[o + 8]! >>> 1) | (b[o + 9]! << 7)) & LIMB_MASK;
    h6 += ((b[o + 9]! >>> 6) | (b[o + 10]! << 2) | (b[o + 11]! << 10)) & LIMB_MASK;
    h7 += ((b[o + 11]! >>> 3) | (b[o + 12]! << 5)) & LIMB_MASK;
    h8 += (b[o + 13]! | (b[o + 14]! << 8)) & LIMB_MASK;
    h9 += (((b[o + 14]! >>> 5) | (b[o + 15]! << 3)) & LIMB_MASK) + 2048; // + 2^11 = 2^(128 - 9*13)

    const d0 = h0 * r0 + h1 * s9 + h2 * s8 + h3 * s7 + h4 * s6 + h5 * s5 + h6 * s4 + h7 * s3 + h8 * s2 + h9 * s1;
    const d1 = h0 * r1 + h1 * r0 + h2 * s9 + h3 * s8 + h4 * s7 + h5 * s6 + h6 * s5 + h7 * s4 + h8 * s3 + h9 * s2;
    const d2 = h0 * r2 + h1 * r1 + h2 * r0 + h3 * s9 + h4 * s8 + h5 * s7 + h6 * s6 + h7 * s5 + h8 * s4 + h9 * s3;
    const d3 = h0 * r3 + h1 * r2 + h2 * r1 + h3 * r0 + h4 * s9 + h5 * s8 + h6 * s7 + h7 * s6 + h8 * s5 + h9 * s4;
    const d4 = h0 * r4 + h1 * r3 + h2 * r2 + h3 * r1 + h4 * r0 + h5 * s9 + h6 * s8 + h7 * s7 + h8 * s6 + h9 * s5;
    const d5 = h0 * r5 + h1 * r4 + h2 * r3 + h3 * r2 + h4 * r1 + h5 * r0 + h6 * s9 + h7 * s8 + h8 * s7 + h9 * s6;
    const d6 = h0 * r6 + h1 * r5 + h2 * r4 + h3 * r3 + h4 * r2 + h5 * r1 + h6 * r0 + h7 * s9 + h8 * s8 + h9 * s7;
    const d7 = h0 * r7 + h1 * r6 + h2 * r5 + h3 * r4 + h4 * r3 + h5 * r2 + h6 * r1 + h7 * r0 + h8 * s9 + h9 * s8;
    const d8 = h0 * r8 + h1 * r7 + h2 * r6 + h3 * r5 + h4 * r4 + h5 * r3 + h6 * r2 + h7 * r1 + h8 * r0 + h9 * s9;
    const d9 = h0 * r9 + h1 * r8 + h2 * r7 + h3 * r6 + h4 * r5 + h5 * r4 + h6 * r3 + h7 * r2 + h8 * r1 + h9 * r0;

    let c = Math.floor(d0 / LIMB_BASE);
    h0 = d0 - c * LIMB_BASE;
    const t1 = d1 + c;
    c = Math.floor(t1 / LIMB_BASE);
    h1 = t1 - c * LIMB_BASE;
    const t2 = d2 + c;
    c = Math.floor(t2 / LIMB_BASE);
    h2 = t2 - c * LIMB_BASE;
    const t3 = d3 + c;
    c = Math.floor(t3 / LIMB_BASE);
    h3 = t3 - c * LIMB_BASE;
    const t4 = d4 + c;
    c = Math.floor(t4 / LIMB_BASE);
    h4 = t4 - c * LIMB_BASE;
    const t5 = d5 + c;
    c = Math.floor(t5 / LIMB_BASE);
    h5 = t5 - c * LIMB_BASE;
    const t6 = d6 + c;
    c = Math.floor(t6 / LIMB_BASE);
    h6 = t6 - c * LIMB_BASE;
    const t7 = d7 + c;
    c = Math.floor(t7 / LIMB_BASE);
    h7 = t7 - c * LIMB_BASE;
    const t8 = d8 + c;
    c = Math.floor(t8 / LIMB_BASE);
    h8 = t8 - c * LIMB_BASE;
    const t9 = d9 + c;
    c = Math.floor(t9 / LIMB_BASE);
    h9 = t9 - c * LIMB_BASE;

    h0 += c * 5;
    c = h0 >>> LIMB_BITS;
    h0 &= LIMB_MASK;
    h1 += c;
  };

  const padBlock = new Uint8Array(16);
  const feedPadded = (data: Uint8Array) => {
    const full = data.byteLength & ~15;
    for (let o = 0; o < full; o += 16) feedBlock16(data, o);
    const rem = data.byteLength - full;
    if (rem > 0) {
      padBlock.fill(0);
      padBlock.set(data.subarray(full), 0);
      feedBlock16(padBlock, 0);
    }
  };

  feedPadded(ad);
  feedPadded(ciphertext);

  // 16-byte lengths block: u64le(ad.byteLength) || u64le(ciphertext.byteLength)
  padBlock.fill(0);
  const adLen = ad.byteLength;
  const ctLen = ciphertext.byteLength;
  writeU32LE(padBlock, 0, adLen >>> 0);
  writeU32LE(padBlock, 4, Math.floor(adLen / 0x100000000) >>> 0);
  writeU32LE(padBlock, 8, ctLen >>> 0);
  writeU32LE(padBlock, 12, Math.floor(ctLen / 0x100000000) >>> 0);
  feedBlock16(padBlock, 0);

  // Full carry propagation
  let c = h1 >>> LIMB_BITS;
  h1 &= LIMB_MASK;
  h2 += c;
  c = h2 >>> LIMB_BITS;
  h2 &= LIMB_MASK;
  h3 += c;
  c = h3 >>> LIMB_BITS;
  h3 &= LIMB_MASK;
  h4 += c;
  c = h4 >>> LIMB_BITS;
  h4 &= LIMB_MASK;
  h5 += c;
  c = h5 >>> LIMB_BITS;
  h5 &= LIMB_MASK;
  h6 += c;
  c = h6 >>> LIMB_BITS;
  h6 &= LIMB_MASK;
  h7 += c;
  c = h7 >>> LIMB_BITS;
  h7 &= LIMB_MASK;
  h8 += c;
  c = h8 >>> LIMB_BITS;
  h8 &= LIMB_MASK;
  h9 += c;
  c = h9 >>> LIMB_BITS;
  h9 &= LIMB_MASK;
  h0 += c * 5;
  c = h0 >>> LIMB_BITS;
  h0 &= LIMB_MASK;
  h1 += c;

  // Constant-time compute g = h + 5 - 2^130; select g iff h >= 2^130 - 5
  let g0 = h0 + 5;
  c = g0 >>> LIMB_BITS;
  g0 &= LIMB_MASK;
  let g1 = h1 + c;
  c = g1 >>> LIMB_BITS;
  g1 &= LIMB_MASK;
  let g2 = h2 + c;
  c = g2 >>> LIMB_BITS;
  g2 &= LIMB_MASK;
  let g3 = h3 + c;
  c = g3 >>> LIMB_BITS;
  g3 &= LIMB_MASK;
  let g4 = h4 + c;
  c = g4 >>> LIMB_BITS;
  g4 &= LIMB_MASK;
  let g5 = h5 + c;
  c = g5 >>> LIMB_BITS;
  g5 &= LIMB_MASK;
  let g6 = h6 + c;
  c = g6 >>> LIMB_BITS;
  g6 &= LIMB_MASK;
  let g7 = h7 + c;
  c = g7 >>> LIMB_BITS;
  g7 &= LIMB_MASK;
  let g8 = h8 + c;
  c = g8 >>> LIMB_BITS;
  g8 &= LIMB_MASK;
  const g9 = h9 + c - LIMB_BASE;

  // If g9 < 0 (borrow), keep h; if g9 >= 0, select g.
  const mask = (g9 >>> 31) - 1; // 0xffffffff if g9 >= 0, 0 if g9 < 0
  const nmask = ~mask;
  h0 = (h0 & nmask) | (g0 & mask);
  h1 = (h1 & nmask) | (g1 & mask);
  h2 = (h2 & nmask) | (g2 & mask);
  h3 = (h3 & nmask) | (g3 & mask);
  h4 = (h4 & nmask) | (g4 & mask);
  h5 = (h5 & nmask) | (g5 & mask);
  h6 = (h6 & nmask) | (g6 & mask);
  h7 = (h7 & nmask) | (g7 & mask);
  h8 = (h8 & nmask) | (g8 & mask);
  h9 = (h9 & nmask) | (g9 & LIMB_MASK & mask);

  // Pack lower 128 bits of h into four 32-bit little-endian words:
  const w0 = (h0 | (h1 << 13) | (h2 << 26)) >>> 0;
  const w1 = ((h2 >>> 6) | (h3 << 7) | (h4 << 20)) >>> 0;
  const w2 = ((h4 >>> 12) | (h5 << 1) | (h6 << 14) | (h7 << 27)) >>> 0;
  const w3 = ((h7 >>> 5) | (h8 << 8) | (h9 << 21)) >>> 0;

  // Add s (bytes 16..31 of otk) modulo 2^128
  let sum = w0 + readU32LE(otk, 16);
  const o0 = sum >>> 0;
  sum = Math.floor(sum / 0x100000000) + w1 + readU32LE(otk, 20);
  const o1 = sum >>> 0;
  sum = Math.floor(sum / 0x100000000) + w2 + readU32LE(otk, 24);
  const o2 = sum >>> 0;
  sum = Math.floor(sum / 0x100000000) + w3 + readU32LE(otk, 28);
  const o3 = sum >>> 0;

  const tag = new Uint8Array(AEAD_TAG_LEN);
  writeU32LE(tag, 0, o0);
  writeU32LE(tag, 4, o1);
  writeU32LE(tag, 8, o2);
  writeU32LE(tag, 12, o3);
  return tag;
}

/** Pure TypeScript RFC 8439 ChaCha20-Poly1305 AEAD encryption (returns ciphertext || 16-byte tag). */
export function chacha20Poly1305EncryptPure(key: Uint8Array, nonce: Uint8Array, ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
  if (key.byteLength !== AEAD_KEY_LEN) throw new CryptoError('invalid_key', 'ChaCha20-Poly1305 key must be 32 bytes');
  if (nonce.byteLength !== AEAD_NONCE_LEN) throw new CryptoError('invalid_nonce', 'ChaCha20-Poly1305 nonce must be 12 bytes');
  const otk = new Uint8Array(64);
  try {
    chacha20Block(key, 0, nonce, otk);
    const out = new Uint8Array(plaintext.byteLength + AEAD_TAG_LEN);
    const ct = out.subarray(0, plaintext.byteLength);
    if (plaintext.byteLength > 0) chacha20Xor(key, 1, nonce, plaintext, ct);
    const tag = poly1305AeadTag(otk, ad, ct);
    out.set(tag, plaintext.byteLength);
    return out;
  } finally {
    otk.fill(0);
  }
}

/** Pure TypeScript RFC 8439 ChaCha20-Poly1305 AEAD decryption (takes ciphertext || 16-byte tag). */
export function chacha20Poly1305DecryptPure(key: Uint8Array, nonce: Uint8Array, ad: Uint8Array, ciphertextWithTag: Uint8Array): Uint8Array {
  if (key.byteLength !== AEAD_KEY_LEN) throw new CryptoError('invalid_key', 'ChaCha20-Poly1305 key must be 32 bytes');
  if (nonce.byteLength !== AEAD_NONCE_LEN) throw new CryptoError('invalid_nonce', 'ChaCha20-Poly1305 nonce must be 12 bytes');
  if (ciphertextWithTag.byteLength < AEAD_TAG_LEN) {
    throw new CryptoError('decrypt_failed', 'ciphertext shorter than AEAD tag');
  }
  const ctLen = ciphertextWithTag.byteLength - AEAD_TAG_LEN;
  const ct = ciphertextWithTag.subarray(0, ctLen);
  const tag = ciphertextWithTag.subarray(ctLen);
  const otk = new Uint8Array(64);
  try {
    chacha20Block(key, 0, nonce, otk);
    const expected = poly1305AeadTag(otk, ad, ct);
    if (!constantTimeEqual(expected, tag)) {
      throw new CryptoError('decrypt_failed', 'ChaCha20-Poly1305 authentication failed');
    }
    const plaintext = new Uint8Array(ctLen);
    if (ctLen > 0) chacha20Xor(key, 1, nonce, ct, plaintext);
    return plaintext;
  } finally {
    otk.fill(0);
  }
}
