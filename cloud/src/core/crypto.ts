import type { SigningAlgorithm } from '../types';

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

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

export function randomToken(byteLength = 32): string {
  return base64UrlEncode(randomBytes(byteLength));
}

export function randomId(prefix?: string): string {
  const token = base64UrlEncode(randomBytes(16));
  return prefix ? `${prefix}_${token}` : token;
}

/**
 * Generates an unbiased numeric OTP code of the requested digit count.
 */
export function randomNumericCode(digits = 6): string {
  const max = 10 ** digits;
  const range = 0x100000000;
  const limit = range - (range % max);
  const buf = new Uint32Array(1);
  while (true) {
    crypto.getRandomValues(buf);
    const val = buf[0]!;
    if (val < limit) {
      return String(val % max).padStart(digits, '0');
    }
  }
}

const USER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/**
 * Generates an unambiguous 8-character device verification code formatted XXXX-XXXX.
 */
export function randomUserCode(): string {
  const alphaLen = USER_CODE_ALPHABET.length; // 32 (exact power of 2 -> unbiased with & 31)
  const raw = randomBytes(8);
  let chars = '';
  for (let i = 0; i < 8; i++) {
    chars += USER_CODE_ALPHABET[raw[i]! % alphaLen]!;
  }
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
