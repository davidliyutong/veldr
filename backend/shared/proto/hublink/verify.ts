// Session-bound vault verify key derivation (PLAN.md §6.8).
//
// In remote mode, both desktop and remote Hub derive the session's vault
// verify key from the 32-byte Noise IK handshake hash `h` using HKDF-SHA256.
// The derived key is formatted as 64 lowercase hex characters — identical to
// built-in mode's random verify key — so it feeds directly into
// `backend/features/vault/desktop.ts` (`desktopOf`) and `desktop/src/relay.ts`.
import { hkdfSync } from 'node:crypto';
import { HASH_LEN } from './crypto';

export const SESSION_VERIFY_KEY_INFO = 'hublink-vault-verify-key v1';

/** Derives the 64-character lowercase hex vault verify key bound to a Noise IK
 * session from its 32-byte handshake hash `h`. */
export function deriveSessionVerifyKey(handshakeHash: Uint8Array): string {
  if (handshakeHash.byteLength !== HASH_LEN) {
    throw new RangeError(`handshakeHash must be ${HASH_LEN} bytes, got ${handshakeHash.byteLength}`);
  }
  const raw = Buffer.from(hkdfSync('sha256', handshakeHash, Buffer.alloc(0), SESSION_VERIFY_KEY_INFO, 32));
  try {
    return raw.toString('hex');
  } finally {
    raw.fill(0);
  }
}
