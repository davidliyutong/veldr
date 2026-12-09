// RFC 6238 TOTP (SHA-1, 6 digits, 30s period) compatible with standard authenticator apps.
import { randomBytes, timingSafeEqualString, toBuffer } from './crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]!;
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31]!;
  return out;
}

export function base32Decode(s: string): Uint8Array<ArrayBuffer> {
  const clean = s.toUpperCase().replace(/[^A-Z2-7]/g, '');
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const c of clean) {
    const idx = BASE32_ALPHABET.indexOf(c);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return toBuffer(new Uint8Array(out));
}

export function newTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export async function totpCode(secret: string, counter: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', base32Decode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const msg = new ArrayBuffer(8);
  const view = new DataView(msg);
  view.setUint32(0, Math.floor(counter / 2 ** 32));
  view.setUint32(4, counter >>> 0);
  const h = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
  const offset = h[h.length - 1]! & 0x0f;
  const codeInt = ((h[offset]! & 0x7f) << 24) | (h[offset + 1]! << 16) | (h[offset + 2]! << 8) | h[offset + 3]!;
  return String(codeInt % 1_000_000).padStart(6, '0');
}

/**
 * Verifies a 6-digit TOTP code accepting the current 30s window ±1 for clock drift.
 * Returns the matched 30-second time step, or `null` if invalid or if the matched
 * step is not strictly greater than `lastAcceptedStep` (replay protection).
 */
export async function verifyTotp(
  secret: string,
  code: string,
  atMs = Date.now(),
  lastAcceptedStep: number | null = null,
): Promise<number | null> {
  const cleaned = code.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(cleaned)) return null;
  const step = Math.floor(atMs / 30_000);
  let matchedStep: number | null = null;
  for (const delta of [0, -1, 1]) {
    const candidateStep = step + delta;
    if (timingSafeEqualString(await totpCode(secret, candidateStep), cleaned)) {
      if (matchedStep === null || candidateStep > matchedStep) {
        matchedStep = candidateStep;
      }
    }
  }
  if (matchedStep === null) return null;
  if (lastAcceptedStep !== null && matchedStep <= lastAcceptedStep) return null;
  return matchedStep;
}

export function otpauthUrl(secret: string, account: string, issuer: string): string {
  return `otpauth://totp/${encodeURIComponent(`${issuer}:${account}`)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}
