// Authenticated encryption at rest for saved database connection credentials
// (PLAN.md §11.2, SECURITY.md): AES-256-GCM with per-entry HKDF-SHA256 key
// derivation from the Hub's private key file (`databases-key`, 0600) and
// additional authenticated data binding each ciphertext to its connection's
// metadata (id, engine, host, port, database, username) so credentials cannot
// be swapped or redirected to another host.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { write as writeUserFile } from '#shared/host/userfile.ts';
import { SLUG } from '#shared/lib/brand.ts';
import { Fail } from '#kernel/fail.ts';
import type { DbCredentials, RemoteEngine } from './types.ts';

export const HUB_KEY_BYTES = 32;
const SALT_BYTES = 16;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

const HKDF_INFO = `${SLUG}:databases:credentials:v1`;

/** Ciphertext envelope written to databases-credentials.json (never plaintext). */
export interface SealedCredential {
  v: 1;
  salt: string;
  nonce: string;
  ciphertext: string;
}

/** Non-secret connection fields cryptographically bound to the ciphertext. */
export interface CredentialAad {
  id: string;
  engine: RemoteEngine;
  host: string;
  port: number;
  database: string;
  username: string;
}

/** Deterministic AAD encoding bound to connection identity and endpoint. */
export function canonicalAad(aad: CredentialAad): Buffer {
  return Buffer.from(
    JSON.stringify({
      database: aad.database,
      engine: aad.engine,
      host: aad.host,
      id: aad.id,
      port: aad.port,
      username: aad.username,
    }),
    'utf8',
  );
}

function deriveEntryKey(masterKey: Uint8Array, salt: Uint8Array): Buffer {
  if (masterKey.length !== HUB_KEY_BYTES) {
    throw new Fail('credential_key_invalid', 500, 'invalid hub credential key length');
  }
  return Buffer.from(hkdfSync('sha256', masterKey, salt, HKDF_INFO, 32));
}

/** Seals credentials under masterKey with per-entry salt, random 96-bit nonce
 * and AAD bound to the connection metadata. */
export function sealCredentials(masterKey: Uint8Array, creds: DbCredentials, aad: CredentialAad): SealedCredential {
  const salt = randomBytes(SALT_BYTES);
  const nonce = randomBytes(NONCE_BYTES);
  const key = deriveEntryKey(masterKey, salt);
  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(canonicalAad(aad));
    const plain = Buffer.from(JSON.stringify(creds), 'utf8');
    try {
      const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
      const tag = cipher.getAuthTag();
      return {
        v: 1,
        salt: salt.toString('base64'),
        nonce: nonce.toString('base64'),
        ciphertext: Buffer.concat([enc, tag]).toString('base64'),
      };
    } finally {
      plain.fill(0);
    }
  } finally {
    key.fill(0);
  }
}

/** Decrypts and authenticates a sealed credential envelope against aad. */
export function openCredentials(masterKey: Uint8Array, sealed: SealedCredential, aad: CredentialAad): DbCredentials {
  if (!sealed || sealed.v !== 1) {
    throw new Fail('credential_corrupt', 500, 'unsupported sealed credential version');
  }
  const salt = Buffer.from(sealed.salt, 'base64');
  const nonce = Buffer.from(sealed.nonce, 'base64');
  const combined = Buffer.from(sealed.ciphertext, 'base64');
  if (salt.length !== SALT_BYTES || nonce.length !== NONCE_BYTES || combined.length < TAG_BYTES) {
    throw new Fail('credential_corrupt', 500, 'malformed sealed credential');
  }
  const enc = combined.subarray(0, combined.length - TAG_BYTES);
  const tag = combined.subarray(combined.length - TAG_BYTES);
  const key = deriveEntryKey(masterKey, salt);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(canonicalAad(aad));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(enc), decipher.final()]);
    try {
      const parsed = JSON.parse(plain.toString('utf8')) as DbCredentials;
      if (!parsed || typeof parsed !== 'object') {
        throw new Error('not an object');
      }
      return parsed;
    } finally {
      plain.fill(0);
    }
  } catch (e) {
    if (e instanceof Fail) throw e;
    throw new Fail('credential_corrupt', 500, 'stored database credentials could not be decrypted');
  } finally {
    key.fill(0);
  }
}

/** Loads the 32-byte Hub credential key at keyPath (refusing symlinks and
 * tightening POSIX permissions to 0600), or creates one atomically on first
 * use. When keyPath is empty (in-memory tests), generates an ephemeral key. */
export function loadOrCreateHubKey(keyPath: string): Buffer {
  if (!keyPath) return randomBytes(HUB_KEY_BYTES);
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(keyPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  if (st) {
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new Fail('credential_key_unsafe', 500, 'database key file must be a regular file');
    }
    if (process.platform !== 'win32') {
      if (st.uid !== process.getuid!()) {
        throw new Fail('credential_key_unsafe', 500, 'database key file is not owned by the current user');
      }
      if ((st.mode & 0o077) !== 0) fs.chmodSync(keyPath, 0o600);
    }
    const raw = fs.readFileSync(keyPath, 'utf8').trim();
    if (!/^[0-9a-f]{64}$/i.test(raw)) {
      throw new Fail('credential_key_invalid', 500, 'database key file is corrupt');
    }
    return Buffer.from(raw, 'hex');
  }
  const fresh = randomBytes(HUB_KEY_BYTES);
  writeUserFile(keyPath, fresh.toString('hex') + '\n');
  return fresh;
}
