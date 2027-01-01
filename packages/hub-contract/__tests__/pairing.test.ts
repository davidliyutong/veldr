import { describe, expect, test } from 'vitest';
import { formatPairingCode, normalizePairingCode, normalizeX25519Pubkey } from '../src/pairing.ts';

describe('normalizeX25519Pubkey', () => {
  const bytes = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const b64 = btoa(String.fromCharCode(...bytes));
  const b64Unpadded = b64.replace(/=+$/, '');
  const b64url = b64Unpadded.replace(/\+/g, '-').replace(/\//g, '_');

  test('accepts bytes, hex, standard base64, and base64url with JS whitespace / U+FEFF trimming', () => {
    expect(normalizeX25519Pubkey(bytes)).toBe(hex);
    expect(normalizeX25519Pubkey(hex)).toBe(hex);
    expect(normalizeX25519Pubkey(hex.toUpperCase())).toBe(hex);
    expect(normalizeX25519Pubkey(b64)).toBe(hex);
    expect(normalizeX25519Pubkey(b64Unpadded)).toBe(hex);
    expect(normalizeX25519Pubkey(b64url)).toBe(hex);
    expect(normalizeX25519Pubkey(`${b64url}=`)).toBe(hex);
    expect(normalizeX25519Pubkey(`\uFEFF  ${hex.toUpperCase()} \uFEFF`)).toBe(hex);
    expect(normalizeX25519Pubkey(`\uFEFF${b64}\uFEFF`)).toBe(hex);
  });

  test('rejects U+0085 NEL, mixed base64 alphabets, double padding, wrong lengths, and non-strings', () => {
    expect(normalizeX25519Pubkey(`\u0085${hex}`)).toBeNull();
    expect(normalizeX25519Pubkey(`${b64Unpadded}==`)).toBeNull();
    expect(normalizeX25519Pubkey(`${'A'.repeat(40)}+-A`)).toBeNull();
    expect(normalizeX25519Pubkey('short')).toBeNull();
    expect(normalizeX25519Pubkey(new Uint8Array(31))).toBeNull();
    expect(normalizeX25519Pubkey(new Uint8Array(33))).toBeNull();
    expect(normalizeX25519Pubkey(null)).toBeNull();
    expect(normalizeX25519Pubkey(123)).toBeNull();
  });

  test('rejects every non-canonical trailing bit on the 43rd base64(url) character', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const validLast = new Set('AEIMQUYcgkosw048');
    const prefix = 'A'.repeat(42);
    for (const ch of alphabet) {
      const expected = validLast.has(ch);
      expect(normalizeX25519Pubkey(`${prefix}${ch}`) !== null).toBe(expected);
      expect(normalizeX25519Pubkey(`${prefix}${ch}=`) !== null).toBe(expected);
    }
    expect(normalizeX25519Pubkey(`${prefix}-`)).toBeNull();
    expect(normalizeX25519Pubkey(`${prefix}_`)).toBeNull();
  });
});

describe('pairing code formatting', () => {
  test('normalizes and formats 10-char Crockford base32 codes', () => {
    expect(normalizePairingCode('ab3de-fghjk')).toBe('AB3DEFGHJK');
    expect(normalizePairingCode('o1il0-23456')).toBe('0111023456');
    expect(formatPairingCode('ab3de fghjk')).toBe('AB3DE-FGHJK');
    expect(normalizePairingCode('too-short')).toBe('');
  });
});
