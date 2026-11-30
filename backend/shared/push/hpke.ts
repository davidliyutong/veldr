// RFC 9180 HPKE (Base mode: 0x00) using pure Web Crypto (crypto.subtle).
//
// Suite:
//   - KEM:  DHKEM(X25519, HKDF-SHA256)  (kem_id  = 0x0020)
//   - KDF:  HKDF-SHA256                 (kdf_id  = 0x0001)
//   - AEAD: AES-256-GCM                 (aead_id = 0x0002, default)
//           AES-128-GCM                 (aead_id = 0x0001, supported for interop/vectors)
//
// Zero Node-only or Bun-only imports: runs identically in Node (Electron Hub),
// Bun (headless Hub), Browser main thread, and Service Workers, and supports
// non-extractable Web Crypto `CryptoKey`s stored in IndexedDB.

import { SLUG } from '../lib/brand.ts';

export const HPKE_MODE_BASE = 0x00;
export const KEM_DHKEM_X25519_HKDF_SHA256 = 0x0020;
export const KDF_HKDF_SHA256 = 0x0001;
export const AEAD_AES_128_GCM = 0x0001;
export const AEAD_AES_256_GCM = 0x0002;

export type HpkeAeadId = typeof AEAD_AES_128_GCM | typeof AEAD_AES_256_GCM;

export const DEFAULT_HPKE_AEAD_ID: HpkeAeadId = AEAD_AES_256_GCM;

export const X25519_KEY_LEN = 32;
export const HPKE_NSECRET = 32;
export const HPKE_NH = 32;
export const HPKE_NN = 12;
export const HPKE_NT = 16;

/** Binary envelope version prefix for packed Web Push HPKE ciphertexts. */
export const PUSH_ENVELOPE_VERSION = 0x01;
/** Maximum base64url ciphertext length accepted by cloud push relay (cloud/src/core/push.ts). */
export const MAX_PUSH_CIPHERTEXT_CHARS = 3800;

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

/** Domain-separated HPKE `info` string for product E2E push encryption. */
export const PUSH_HPKE_INFO: Uint8Array = TEXT_ENCODER.encode(`${SLUG}-push-hpke-v1`);

const HPKE_V1_LABEL = TEXT_ENCODER.encode('HPKE-v1');
const SUITE_ID_KEM = concatBytes(TEXT_ENCODER.encode('KEM'), i2osp(KEM_DHKEM_X25519_HKDF_SHA256, 2));

// ASN.1 DER PKCS#8 prefix for a raw 32-byte X25519 private key (RFC 8410).
const X25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
]);

// RFC 7748 X25519 base point u = 9 (little-endian).
const X25519_BASEPOINT = new Uint8Array(X25519_KEY_LEN);
X25519_BASEPOINT[0] = 9;

export type HpkeErrorCode =
  'invalid_key' | 'invalid_dh' | 'invalid_ciphertext' | 'unsupported_suite' | 'decrypt_failed' | 'payload_too_large';

export class HpkeError extends Error {
  readonly code: HpkeErrorCode;

  constructor(code: HpkeErrorCode, message: string) {
    super(message);
    this.name = 'HpkeError';
    this.code = code;
  }
}

interface WebCryptoKeyPair {
  readonly privateKey: CryptoKey;
  readonly publicKey: CryptoKey;
}

export interface HpkeGeneratedKeyPair {
  readonly privateKey: CryptoKey;
  readonly publicKey: CryptoKey;
  readonly publicKeyRaw: Uint8Array;
  readonly publicKeyB64Url: string;
}

export interface HpkeDerivedRawKeyPair {
  readonly secretKey: Uint8Array;
  readonly publicKey: Uint8Array;
}

export interface HpkeRecipientKey {
  /** Recipient X25519 private key: non-extractable CryptoKey (browser/SW) or raw 32-byte Uint8Array. */
  readonly privateKey: CryptoKey | Uint8Array;
  /** Recipient raw 32-byte X25519 public key (or base64url string). */
  readonly publicKey: Uint8Array | string;
}

export interface HpkeSealBaseInput {
  readonly recipientPublicKey: Uint8Array | string;
  readonly plaintext: Uint8Array;
  readonly info?: Uint8Array;
  readonly aad?: Uint8Array;
  readonly aeadId?: HpkeAeadId;
  /** Deterministic 32-byte ephemeral IKM for RFC 9180 test vectors only (never set in production). */
  readonly ephemeralIkm?: Uint8Array;
}

export interface HpkeSealBaseOutput {
  readonly enc: Uint8Array;
  readonly ciphertext: Uint8Array;
}

export interface HpkeOpenBaseInput {
  readonly recipient: HpkeRecipientKey;
  readonly enc: Uint8Array;
  readonly ciphertext: Uint8Array;
  readonly info?: Uint8Array;
  readonly aad?: Uint8Array;
  readonly aeadId?: HpkeAeadId;
}

export interface UnpackedHpkeEnvelope {
  readonly version: number;
  readonly aeadId: HpkeAeadId;
  readonly enc: Uint8Array;
  readonly ciphertext: Uint8Array;
}

/** Copies bytes into a plain ArrayBuffer-backed Uint8Array for strict Web Crypto BufferSource compatibility. */
export function toBuffer(input: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(input.byteLength));
  out.set(input);
  return out;
}

export function utf8Encode(text: string): Uint8Array<ArrayBuffer> {
  return toBuffer(TEXT_ENCODER.encode(text));
}

export function utf8Decode(bytes: Uint8Array): string {
  return TEXT_DECODER.decode(bytes);
}

export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export function i2osp(value: number, width: number): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`I2OSP value must be a non-negative integer, got ${value}`);
  }
  const out = new Uint8Array(new ArrayBuffer(width));
  let v = value;
  for (let i = width - 1; i >= 0; i--) {
    out[i] = v & 0xff;
    v = Math.floor(v / 256);
  }
  if (v !== 0) {
    throw new RangeError(`I2OSP value ${value} does not fit in ${width} bytes`);
  }
  return out;
}

export function hexEncode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function hexDecode(hex: string): Uint8Array<ArrayBuffer> {
  const clean = hex.trim();
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new HpkeError('invalid_ciphertext', 'Invalid hexadecimal encoding');
  }
  const out = new Uint8Array(new ArrayBuffer(clean.length / 2));
  for (let i = 0; i < out.byteLength; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function base64Encode(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64Decode(str: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(str) || str.length % 4 !== 0) {
    throw new HpkeError('invalid_ciphertext', 'Invalid base64 string');
  }
  const binary = atob(str);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  return base64Encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlDecode(str: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(str)) {
    throw new HpkeError('invalid_ciphertext', 'Invalid base64url string');
  }
  const pad = (4 - (str.length % 4)) % 4;
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(pad);
  return base64Decode(padded);
}

function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new HpkeError('unsupported_suite', 'Web Crypto SubtleCrypto is unavailable in this runtime');
  }
  return subtle;
}

function aeadKeyLength(aeadId: HpkeAeadId): number {
  if (aeadId === AEAD_AES_128_GCM) return 16;
  if (aeadId === AEAD_AES_256_GCM) return 32;
  throw new HpkeError('unsupported_suite', `Unsupported HPKE AEAD identifier: ${String(aeadId)}`);
}

function suiteIdHpke(aeadId: HpkeAeadId): Uint8Array<ArrayBuffer> {
  return concatBytes(TEXT_ENCODER.encode('HPKE'), i2osp(KEM_DHKEM_X25519_HKDF_SHA256, 2), i2osp(KDF_HKDF_SHA256, 2), i2osp(aeadId, 2));
}

function parseRawPublicKey(input: Uint8Array | string): Uint8Array<ArrayBuffer> {
  const raw = typeof input === 'string' ? base64UrlDecode(input.trim()) : toBuffer(input);
  if (raw.byteLength !== X25519_KEY_LEN) {
    throw new HpkeError('invalid_key', `X25519 public key must be ${X25519_KEY_LEN} bytes, got ${raw.byteLength}`);
  }
  return raw;
}

async function importX25519PrivateKey(sk: CryptoKey | Uint8Array): Promise<CryptoKey> {
  if (sk instanceof Uint8Array) {
    if (sk.byteLength !== X25519_KEY_LEN) {
      throw new HpkeError('invalid_key', `X25519 private key must be ${X25519_KEY_LEN} bytes, got ${sk.byteLength}`);
    }
    const pkcs8 = concatBytes(X25519_PKCS8_PREFIX, sk);
    try {
      return await getSubtle().importKey('pkcs8', pkcs8, { name: 'X25519' }, false, ['deriveBits']);
    } finally {
      pkcs8.fill(0);
    }
  }
  return sk;
}

async function importX25519PublicKey(pk: Uint8Array): Promise<CryptoKey> {
  if (pk.byteLength !== X25519_KEY_LEN) {
    throw new HpkeError('invalid_key', `X25519 public key must be ${X25519_KEY_LEN} bytes, got ${pk.byteLength}`);
  }
  try {
    return await getSubtle().importKey('raw', toBuffer(pk), { name: 'X25519' }, false, []);
  } catch (err) {
    throw new HpkeError('invalid_key', `Invalid X25519 public key: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function isAllZero(bytes: Uint8Array): boolean {
  let acc = 0;
  for (let i = 0; i < bytes.byteLength; i++) acc |= bytes[i]!;
  return acc === 0;
}

async function x25519DeriveSharedSecret(privateKey: CryptoKey, peerPublicKeyRaw: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const peerPub = await importX25519PublicKey(peerPublicKeyRaw);
  let bits: ArrayBuffer;
  try {
    bits = await getSubtle().deriveBits({ name: 'X25519', public: peerPub }, privateKey, X25519_KEY_LEN * 8);
  } catch (err) {
    throw new HpkeError('invalid_dh', `X25519 DH failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const shared = new Uint8Array(bits);
  if (shared.byteLength !== X25519_KEY_LEN || isAllZero(shared)) {
    shared.fill(0);
    throw new HpkeError('invalid_dh', 'X25519 DH produced low-order all-zero shared secret');
  }
  return shared;
}

/** Derives the raw 32-byte X25519 public key from a raw 32-byte private key using pure Web Crypto. */
export async function x25519PublicFromPrivate(secretKey: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const privKey = await importX25519PrivateKey(secretKey);
  return x25519DeriveSharedSecret(privKey, X25519_BASEPOINT);
}

// ---- RFC 5869 HKDF-SHA256 via SubtleCrypto HMAC (handles empty salt cleanly) ----

async function hmacSha256(keyBytes: Uint8Array, data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const effectiveKey = keyBytes.byteLength > 0 ? toBuffer(keyBytes) : new Uint8Array(new ArrayBuffer(HPKE_NH));
  const key = await getSubtle().importKey('raw', effectiveKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await getSubtle().sign('HMAC', key, toBuffer(data));
  return new Uint8Array(sig);
}

async function hkdfExtract(salt: Uint8Array, ikm: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return hmacSha256(salt, ikm);
}

async function hkdfExpand(prk: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array<ArrayBuffer>> {
  if (length <= 0 || length > 255 * HPKE_NH) {
    throw new RangeError(`HKDF-Expand length ${length} out of bounds`);
  }
  const blocks = Math.ceil(length / HPKE_NH);
  const okm = new Uint8Array(new ArrayBuffer(blocks * HPKE_NH));
  let prev: Uint8Array = new Uint8Array(0);
  for (let i = 1; i <= blocks; i++) {
    const input = concatBytes(prev, info, Uint8Array.of(i));
    prev = await hmacSha256(prk, input);
    okm.set(prev, (i - 1) * HPKE_NH);
  }
  return toBuffer(okm.subarray(0, length));
}

// ---- RFC 9180 §4 LabeledExtract & LabeledExpand ----

async function labeledExtract(salt: Uint8Array, label: string, ikm: Uint8Array, suiteId: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const labeledIkm = concatBytes(HPKE_V1_LABEL, suiteId, TEXT_ENCODER.encode(label), ikm);
  return hkdfExtract(salt, labeledIkm);
}

async function labeledExpand(
  prk: Uint8Array,
  label: string,
  info: Uint8Array,
  length: number,
  suiteId: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const labeledInfo = concatBytes(i2osp(length, 2), HPKE_V1_LABEL, suiteId, TEXT_ENCODER.encode(label), info);
  return hkdfExpand(prk, labeledInfo, length);
}

// ---- RFC 9180 §7.1 DHKEM(X25519, HKDF-SHA256) ----

async function extractAndExpand(dh: Uint8Array, kemContext: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const eaePrk = await labeledExtract(new Uint8Array(0), 'eae_prk', dh, SUITE_ID_KEM);
  try {
    return await labeledExpand(eaePrk, 'shared_secret', kemContext, HPKE_NSECRET, SUITE_ID_KEM);
  } finally {
    eaePrk.fill(0);
  }
}

/**
 * Generates a fresh X25519 HPKE keypair for a mobile device.
 * Defaults to `extractable: false` so the private CryptoKey can be stored directly
 * in IndexedDB without ever exposing raw private key material to JavaScript.
 */
export async function generateHpkeKeyPair(opts?: { extractable?: boolean }): Promise<HpkeGeneratedKeyPair> {
  const extractable = opts?.extractable ?? false;
  const kp = (await getSubtle().generateKey({ name: 'X25519' }, extractable, ['deriveBits'])) as unknown as WebCryptoKeyPair;
  const publicKeyRaw = new Uint8Array(await getSubtle().exportKey('raw', kp.publicKey));
  return {
    privateKey: kp.privateKey,
    publicKey: kp.publicKey,
    publicKeyRaw,
    publicKeyB64Url: base64UrlEncode(publicKeyRaw),
  };
}

/**
 * RFC 9180 §7.1.3 deterministic `DeriveKeyPair(ikm)` for DHKEM(X25519, HKDF-SHA256).
 * Used for deterministic RFC 9180 test vectors.
 */
export async function deriveHpkeKeyPair(ikm: Uint8Array): Promise<HpkeDerivedRawKeyPair> {
  if (ikm.byteLength < X25519_KEY_LEN) {
    throw new HpkeError('invalid_key', `DeriveKeyPair IKM must be at least ${X25519_KEY_LEN} bytes`);
  }
  const dkpPrk = await labeledExtract(new Uint8Array(0), 'dkp_prk', ikm, SUITE_ID_KEM);
  try {
    const secretKey = await labeledExpand(dkpPrk, 'sk', new Uint8Array(0), X25519_KEY_LEN, SUITE_ID_KEM);
    const publicKey = await x25519PublicFromPrivate(secretKey);
    return { secretKey, publicKey };
  } finally {
    dkpPrk.fill(0);
  }
}

// ---- RFC 9180 §5.1 KeySchedule (Mode Base = 0x00) ----

interface HpkeKeyScheduleResult {
  readonly key: Uint8Array<ArrayBuffer>;
  readonly baseNonce: Uint8Array<ArrayBuffer>;
  readonly exporterSecret: Uint8Array<ArrayBuffer>;
}

async function keyScheduleBase(sharedSecret: Uint8Array, info: Uint8Array, aeadId: HpkeAeadId): Promise<HpkeKeyScheduleResult> {
  const nk = aeadKeyLength(aeadId);
  const suiteId = suiteIdHpke(aeadId);
  const empty = new Uint8Array(0);

  const pskIdHash = await labeledExtract(empty, 'psk_id_hash', empty, suiteId);
  const infoHash = await labeledExtract(empty, 'info_hash', info, suiteId);
  const keyScheduleContext = concatBytes(Uint8Array.of(HPKE_MODE_BASE), pskIdHash, infoHash);

  const secret = await labeledExtract(sharedSecret, 'secret', empty, suiteId);
  try {
    const key = await labeledExpand(secret, 'key', keyScheduleContext, nk, suiteId);
    const baseNonce = await labeledExpand(secret, 'base_nonce', keyScheduleContext, HPKE_NN, suiteId);
    const exporterSecret = await labeledExpand(secret, 'exp', keyScheduleContext, HPKE_NH, suiteId);
    return { key, baseNonce, exporterSecret };
  } finally {
    secret.fill(0);
  }
}

/**
 * RFC 9180 §6.1 Single-Shot Encryption (`SealBase`).
 * Encrypts `plaintext` to `recipientPublicKey` with optional `info` and `aad`.
 */
export async function hpkeSealBase(input: HpkeSealBaseInput): Promise<HpkeSealBaseOutput> {
  const aeadId = input.aeadId ?? DEFAULT_HPKE_AEAD_ID;
  const pkR = parseRawPublicKey(input.recipientPublicKey);
  const info = input.info ?? new Uint8Array(0);
  const aad = input.aad ?? new Uint8Array(0);

  let skE: CryptoKey;
  let enc: Uint8Array<ArrayBuffer>;
  if (input.ephemeralIkm) {
    const derived = await deriveHpkeKeyPair(input.ephemeralIkm);
    try {
      skE = await importX25519PrivateKey(derived.secretKey);
      enc = toBuffer(derived.publicKey);
    } finally {
      derived.secretKey.fill(0);
    }
  } else {
    const eph = (await getSubtle().generateKey({ name: 'X25519' }, false, ['deriveBits'])) as unknown as WebCryptoKeyPair;
    skE = eph.privateKey;
    enc = new Uint8Array(await getSubtle().exportKey('raw', eph.publicKey));
  }

  const dh = await x25519DeriveSharedSecret(skE, pkR);
  let sharedSecret: Uint8Array<ArrayBuffer>;
  try {
    const kemContext = concatBytes(enc, pkR);
    sharedSecret = await extractAndExpand(dh, kemContext);
  } finally {
    dh.fill(0);
  }

  let schedule: HpkeKeyScheduleResult;
  try {
    schedule = await keyScheduleBase(sharedSecret, info, aeadId);
  } finally {
    sharedSecret.fill(0);
  }

  try {
    const aesKey = await getSubtle().importKey('raw', schedule.key, 'AES-GCM', false, ['encrypt']);
    const ctBuf = await getSubtle().encrypt(
      {
        name: 'AES-GCM',
        iv: schedule.baseNonce,
        additionalData: toBuffer(aad),
        tagLength: HPKE_NT * 8,
      },
      aesKey,
      toBuffer(input.plaintext),
    );
    return { enc, ciphertext: new Uint8Array(ctBuf) };
  } finally {
    schedule.key.fill(0);
    schedule.baseNonce.fill(0);
    schedule.exporterSecret.fill(0);
  }
}

/**
 * RFC 9180 §6.1 Single-Shot Decryption (`OpenBase`).
 * Accepts a non-extractable `CryptoKey` (from IndexedDB) or raw 32-byte private key.
 */
export async function hpkeOpenBase(input: HpkeOpenBaseInput): Promise<Uint8Array<ArrayBuffer>> {
  const aeadId = input.aeadId ?? DEFAULT_HPKE_AEAD_ID;
  const pkR = parseRawPublicKey(input.recipient.publicKey);
  if (input.enc.byteLength !== X25519_KEY_LEN) {
    throw new HpkeError('invalid_ciphertext', `HPKE enc must be ${X25519_KEY_LEN} bytes, got ${input.enc.byteLength}`);
  }
  if (input.ciphertext.byteLength < HPKE_NT) {
    throw new HpkeError('invalid_ciphertext', 'HPKE ciphertext shorter than authentication tag');
  }

  const info = input.info ?? new Uint8Array(0);
  const aad = input.aad ?? new Uint8Array(0);
  const skR = await importX25519PrivateKey(input.recipient.privateKey);

  const dh = await x25519DeriveSharedSecret(skR, input.enc);
  let sharedSecret: Uint8Array<ArrayBuffer>;
  try {
    const kemContext = concatBytes(input.enc, pkR);
    sharedSecret = await extractAndExpand(dh, kemContext);
  } finally {
    dh.fill(0);
  }

  let schedule: HpkeKeyScheduleResult;
  try {
    schedule = await keyScheduleBase(sharedSecret, info, aeadId);
  } finally {
    sharedSecret.fill(0);
  }

  try {
    const aesKey = await getSubtle().importKey('raw', schedule.key, 'AES-GCM', false, ['decrypt']);
    const ptBuf = await getSubtle().decrypt(
      {
        name: 'AES-GCM',
        iv: schedule.baseNonce,
        additionalData: toBuffer(aad),
        tagLength: HPKE_NT * 8,
      },
      aesKey,
      toBuffer(input.ciphertext),
    );
    return new Uint8Array(ptBuf);
  } catch {
    throw new HpkeError('decrypt_failed', 'HPKE AEAD authentication failed');
  } finally {
    schedule.key.fill(0);
    schedule.baseNonce.fill(0);
    schedule.exporterSecret.fill(0);
  }
}

// ---- Versioned Binary Push Envelope (`[v=1][aeadId][enc(32)][ct]`) ----

export function packHpkeEnvelope(enc: Uint8Array, ciphertext: Uint8Array, aeadId: HpkeAeadId = DEFAULT_HPKE_AEAD_ID): string {
  if (enc.byteLength !== X25519_KEY_LEN) {
    throw new HpkeError('invalid_ciphertext', `HPKE enc must be ${X25519_KEY_LEN} bytes`);
  }
  const packed = new Uint8Array(new ArrayBuffer(2 + enc.byteLength + ciphertext.byteLength));
  packed[0] = PUSH_ENVELOPE_VERSION;
  packed[1] = aeadId & 0xff;
  packed.set(enc, 2);
  packed.set(ciphertext, 2 + enc.byteLength);
  const encoded = base64UrlEncode(packed);
  if (encoded.length > MAX_PUSH_CIPHERTEXT_CHARS) {
    throw new HpkeError(
      'payload_too_large',
      `HPKE ciphertext envelope (${encoded.length} chars) exceeds Web Push limit (${MAX_PUSH_CIPHERTEXT_CHARS})`,
    );
  }
  return encoded;
}

export function unpackHpkeEnvelope(encoded: string): UnpackedHpkeEnvelope {
  if (!encoded || encoded.length > MAX_PUSH_CIPHERTEXT_CHARS) {
    throw new HpkeError('invalid_ciphertext', 'HPKE envelope missing or exceeds max size');
  }
  const raw = base64UrlDecode(encoded.trim());
  const minLen = 2 + X25519_KEY_LEN + HPKE_NT;
  if (raw.byteLength < minLen) {
    throw new HpkeError('invalid_ciphertext', `HPKE envelope truncated (${raw.byteLength} < ${minLen})`);
  }
  const version = raw[0]!;
  if (version !== PUSH_ENVELOPE_VERSION) {
    throw new HpkeError('unsupported_suite', `Unsupported HPKE envelope version: ${version}`);
  }
  const aeadByte = raw[1]!;
  if (aeadByte !== AEAD_AES_128_GCM && aeadByte !== AEAD_AES_256_GCM) {
    throw new HpkeError('unsupported_suite', `Unsupported HPKE envelope AEAD id: ${aeadByte}`);
  }
  return {
    version,
    aeadId: aeadByte,
    enc: toBuffer(raw.subarray(2, 2 + X25519_KEY_LEN)),
    ciphertext: toBuffer(raw.subarray(2 + X25519_KEY_LEN)),
  };
}
