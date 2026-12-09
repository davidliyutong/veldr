// An ssh public key's fingerprint as OpenSSH shows it (`ssh-keygen -l`, a
// host key question): SHA256: and the unpadded base64 of the SHA-256 of
// the key's blob. The hub's known hosts and the nodes' own host keys are
// told by it; no ssh-keygen is needed.
import { createHash } from 'node:crypto';

/** A fingerprint as OpenSSH writes it. */
export const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;

/** A key blob's fingerprint (its base64 as a key line has it); undefined
 * for what is no key. */
export function blobFingerprint(base64: string): string | undefined {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return undefined;
  const raw = Buffer.from(base64, 'base64');
  if (raw.length < 16) return undefined;
  return `SHA256:${createHash('sha256').update(raw).digest('base64').replace(/=+$/, '')}`;
}

/** A public key line's fingerprint ("ssh-ed25519 AAAA… comment"). */
export const fingerprintOf = (line: string): string | undefined => {
  const blob = line.trim().split(/\s+/)[1];
  return blob ? blobFingerprint(blob) : undefined;
};
