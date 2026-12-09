import { SESSION_TOKEN_PREFIX, SLUG } from '../brand';
import type { SigningAlgorithm } from '../types';

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

/** PBKDF2 iterations: 100,000 is the maximum allowed by Cloudflare Workers WebCrypto. */
export const PBKDF2_ITERATIONS = 100_000;

/**
 * Copies a Uint8Array view into a plain ArrayBuffer-backed Uint8Array so
 * Web Crypto BufferSource typing is satisfied strictly across Bun and Workers.
 */
export function toBuffer(input: string | Uint8Array): Uint8Array<ArrayBuffer> {
  const src = typeof input === 'string' ? TEXT_ENCODER.encode(input) : input;
  const out = new Uint8Array(new ArrayBuffer(src.byteLength));
  out.set(src);
  return out;
}

export function utf8Encode(s: string): Uint8Array<ArrayBuffer> {
  return toBuffer(s);
}

export function utf8Decode(bytes: Uint8Array): string {
  return TEXT_DECODER.decode(bytes);
}

export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(length));
  crypto.getRandomValues(buf);
  return buf;
}

export function hexEncode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function base64Encode(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64Decode(str: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(str) || str.length % 4 !== 0) {
    throw new Error('invalid_base64');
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
    throw new Error('invalid_base64url');
  }
  const padLen = (4 - (str.length % 4)) % 4;
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
  return base64Decode(padded);
}

const B62_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** Uniform random string using rejection sampling (no modulo bias). */
export function randomString(length: number, alphabet = B62_ALPHABET): string {
  const limit = 256 - (256 % alphabet.length);
  let out = '';
  while (out.length < length) {
    for (const b of randomBytes(length * 2)) {
      if (b < limit) out += alphabet[b % alphabet.length]!;
      if (out.length === length) break;
    }
  }
  return out;
}

export function randomToken(byteLength = 32): string {
  return base64UrlEncode(randomBytes(byteLength));
}

/** Opaque session token handed to clients; only its SHA-256 is stored in D1. */
export function randomSessionToken(): string {
  return `${SESSION_TOKEN_PREFIX}${randomString(36)}`;
}

export function randomId(prefix?: string): string {
  const token = base64UrlEncode(randomBytes(16));
  return prefix ? `${prefix}_${token}` : token;
}

// Unambiguous consonants for codes humans type (no vowels -> no accidental words).
const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';

/**
 * Generates an unambiguous 8-character device verification code formatted XXXX-XXXX.
 */
export function randomUserCode(): string {
  const chars = randomString(8, USER_CODE_ALPHABET);
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

export async function sha256Bytes(data: string | Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const digest = await crypto.subtle.digest('SHA-256', toBuffer(data));
  return new Uint8Array(digest);
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  return hexEncode(await sha256Bytes(data));
}

export async function sha256Base64Url(data: string | Uint8Array): Promise<string> {
  return base64UrlEncode(await sha256Bytes(data));
}

export async function pkceCodeChallenge(codeVerifier: string): Promise<string> {
  return sha256Base64Url(codeVerifier);
}

export async function hmacBytes(
  key: string | Uint8Array,
  data: string | Uint8Array,
  hash: 'SHA-1' | 'SHA-256' = 'SHA-256',
): Promise<Uint8Array<ArrayBuffer>> {
  const cryptoKey = await crypto.subtle.importKey('raw', toBuffer(key), { name: 'HMAC', hash }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, toBuffer(data));
  return new Uint8Array(sig);
}

export async function hmacHex(key: string | Uint8Array, data: string | Uint8Array, hash: 'SHA-1' | 'SHA-256' = 'SHA-256'): Promise<string> {
  return hexEncode(await hmacBytes(key, data, hash));
}

export async function hmacBase64(
  key: string | Uint8Array,
  data: string | Uint8Array,
  hash: 'SHA-1' | 'SHA-256' = 'SHA-256',
): Promise<string> {
  return base64Encode(await hmacBytes(key, data, hash));
}

export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

export function timingSafeEqualString(a: string, b: string): boolean {
  return timingSafeEqualBytes(TEXT_ENCODER.encode(a), TEXT_ENCODER.encode(b));
}

// ---- Passwords: PBKDF2-SHA256 (100,000 iterations — Cloudflare Workers WebCrypto limit) ----

async function derivePbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey('raw', toBuffer(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: toBuffer(salt), iterations }, key, 256);
  return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await derivePbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${base64Encode(salt)}$${base64Encode(hash)}`;
}

// Dummy hash evaluated when a username does not exist to equalize login timing.
const DUMMY_PASSWORD_HASH = 'pbkdf2$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  if (!stored) {
    await derivePbkdf2(password, new Uint8Array(16), PBKDF2_ITERATIONS);
    return false;
  }
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 1_000_000) return false;
  try {
    const salt = base64Decode(parts[2]!);
    const expected = base64Decode(parts[3]!);
    const actual = await derivePbkdf2(password, salt, iterations);
    return timingSafeEqualBytes(actual, expected);
  } catch {
    return false;
  }
}

export async function verifyDummyPassword(password: string): Promise<void> {
  await verifyPassword(password, DUMMY_PASSWORD_HASH);
}

// ---- Keys derived from APP_SECRET (domain-separated per purpose) ----

const derivedKeyCache = new Map<string, Promise<Uint8Array<ArrayBuffer>>>();

export function deriveAppKey(appSecret: string, purpose: 'enc' | 'jwt'): Promise<Uint8Array<ArrayBuffer>> {
  const cacheKey = `${purpose}:${appSecret}`;
  let existing = derivedKeyCache.get(cacheKey);
  if (!existing) {
    if (derivedKeyCache.size >= 64) derivedKeyCache.clear();
    existing = sha256Bytes(`${SLUG}:${purpose}:${appSecret}`);
    derivedKeyCache.set(cacheKey, existing);
  }
  return existing;
}

async function importAesKey(appSecret: string): Promise<CryptoKey> {
  const raw = await deriveAppKey(appSecret, 'enc');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/**
 * AES-256-GCM encryption at rest for sensitive secrets stored in D1
 * (TOTP secrets, OIDC client_secret). Format: `v1.<iv_b64>.<ct_b64>`.
 */
export async function encryptSecret(appSecret: string, plaintext: string): Promise<string> {
  const iv = randomBytes(12);
  const key = await importAesKey(appSecret);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, toBuffer(plaintext));
  return `v1.${base64Encode(iv)}.${base64Encode(new Uint8Array(ct))}`;
}

export async function decryptSecret(appSecret: string, ciphertext: string): Promise<string> {
  const parts = ciphertext.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') {
    throw new Error('unknown_ciphertext_version');
  }
  const key = await importAesKey(appSecret);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: base64Decode(parts[1]!) }, key, base64Decode(parts[2]!));
  return utf8Decode(new Uint8Array(pt));
}

// ---- Short-lived internal HS256 JWTs (e.g. OIDC state cookie) ----

export interface InternalJwtPayload {
  iat?: number;
  exp?: number;
  [key: string]: unknown;
}

export async function signHs256Jwt(
  appSecret: string,
  payload: Record<string, unknown>,
  ttlSeconds: number,
  nowMs = Date.now(),
): Promise<string> {
  const nowSec = Math.floor(nowMs / 1000);
  const headerB64 = base64UrlEncode(utf8Encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const bodyB64 = base64UrlEncode(
    utf8Encode(
      JSON.stringify({
        ...payload,
        iat: nowSec,
        exp: nowSec + ttlSeconds,
      }),
    ),
  );
  const signingInput = `${headerB64}.${bodyB64}`;
  const key = await deriveAppKey(appSecret, 'jwt');
  const sig = await hmacBytes(key, signingInput, 'SHA-256');
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

export async function verifyHs256Jwt<T extends InternalJwtPayload>(
  appSecret: string,
  token: string | undefined | null,
  nowMs = Date.now(),
): Promise<T | null> {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, bodyB64, sigB64] = parts as [string, string, string];
  try {
    const header = JSON.parse(utf8Decode(base64UrlDecode(headerB64))) as { alg?: string };
    if (header.alg !== 'HS256') return null;
    const key = await deriveAppKey(appSecret, 'jwt');
    const expectedSig = await hmacBytes(key, `${headerB64}.${bodyB64}`, 'SHA-256');
    const actualSig = base64UrlDecode(sigB64);
    if (!timingSafeEqualBytes(actualSig, expectedSig)) return null;
    const payload = JSON.parse(utf8Decode(base64UrlDecode(bodyB64))) as T;
    const nowSec = Math.floor(nowMs / 1000);
    if (typeof payload.exp !== 'number' || payload.exp <= nowSec) return null;
    return payload;
  } catch {
    return null;
  }
}

/**
 * Verifies a Proof-of-Possession signature using Web Crypto (Ed25519 or ECDSA P-256 ES256).
 *
 * Accepted public key encodings:
 * - Ed25519: base64url raw 32-byte key OR base64url SPKI DER key.
 * - ES256: base64url raw 65-byte uncompressed SEC1 point (0x04||X||Y), base64url SPKI DER,
 *   or JSON-encoded P-256 JWK.
 */
export async function verifyPopSignature(
  alg: SigningAlgorithm,
  pubkeyEncoded: string,
  message: Uint8Array,
  signatureB64Url: string,
): Promise<boolean> {
  try {
    const sig = base64UrlDecode(signatureB64Url);
    if (alg === 'Ed25519') {
      if (sig.byteLength !== 64) return false;
      const keyBytes = base64UrlDecode(pubkeyEncoded);
      const format = keyBytes.byteLength === 32 ? 'raw' : 'spki';
      const pubKey = await crypto.subtle.importKey(format, keyBytes, { name: 'Ed25519' }, false, ['verify']);
      return await crypto.subtle.verify('Ed25519', pubKey, sig, toBuffer(message));
    }

    if (alg === 'ES256') {
      if (sig.byteLength !== 64) return false;
      let pubKey: CryptoKey;
      if (pubkeyEncoded.startsWith('{')) {
        const jwk = JSON.parse(pubkeyEncoded) as JsonWebKey;
        if (jwk.kty !== 'EC' || jwk.crv !== 'P-256') return false;
        pubKey = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      } else {
        const keyBytes = base64UrlDecode(pubkeyEncoded);
        const format = keyBytes.byteLength === 65 && keyBytes[0] === 0x04 ? 'raw' : 'spki';
        pubKey = await crypto.subtle.importKey(format, keyBytes, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      }
      return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pubKey, sig, toBuffer(message));
    }

    return false;
  } catch {
    return false;
  }
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}
