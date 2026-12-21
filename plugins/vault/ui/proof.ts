import { isDomException } from '@workspace/client-core/window';
import { commandWindow } from '@workspace/ui/window';
// The vault's biometric/WebAuthn authenticators from the page's side (the
// hub's model is in plugins/vault/hub): a locked vault has forgotten its key,
// so an authenticator unlocks it using an unlock entry that keeps the master
// key wrapped under what the authenticator alone produces (the desktop app's
// Secure Enclave or Windows Hello key, sealed in a relay for the hub; or a
// WebAuthn credential's PRF output), within vault.passphraseDays of the
// passphrase.
import { APP_NAME } from '@workspace/client-core/brand';
import { host, type VaultVerifyUser } from '@host/desktop';
import {
  addAuthenticator,
  unlockVaultWithEntry,
  vaultApi,
  VaultError,
  type ProofChallenge,
  type VaultGuard,
  type VaultUnlock,
  type WebAuthnProof,
} from './api';

// ---- base64url without padding, as the hub's byte strings ----

export function b64urlEncode(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** A WebAuthn byte string (a PRF output) as bytes. */
function bytesOf(b: BufferSource): Uint8Array {
  return b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
}

export function b64urlDecode(s: string): Uint8Array<ArrayBuffer> {
  const std = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(std + '='.repeat((4 - (std.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---- what this page can do ----

export type WebAuthnState = 'ready' | 'untrusted' | 'unavailable';

/** Whether the browser can make WebAuthn assertions on this page. */
function browserCan(): boolean {
  return commandWindow().isSecureContext && typeof PublicKeyCredential !== 'undefined' && !!navigator.credentials;
}

/** What this page can do with WebAuthn credentials:
 * - 'unavailable': the page or the connection has no WebAuthn;
 * - 'untrusted': the hub does not vouch for this origin, so a credential
 *   is neither added nor taken here;
 * - 'ready': credentials can be added and used from this origin. */
export function webauthnState(guard?: VaultGuard | null): WebAuthnState {
  if (!browserCan()) return 'unavailable';
  return guard?.webauthn ? 'ready' : 'untrusted';
}

/** The desktop app's prompt, when this page runs in the app. Read at the
 * call, not at load, which is also what lets a test supply one. */
export function verifyUser(): VaultVerifyUser | undefined {
  return host().vault.verifyUser;
}

/** How this page can unlock a locked vault without the passphrase. */
export interface UnlockWays {
  /** The desktop app's key: 'enclave' (Touch ID) or 'hello'; null: none. */
  desktop: 'enclave' | 'hello' | null;
  /** A WebAuthn credential of this origin, by its PRF. */
  prf: boolean;
}

/** The ways of the list's unlock this page can use: the desktop app's
 * where the app can keep an unlock key (canUnlock), a credential's PRF
 * where the browser has WebAuthn. Nothing once the hint says the
 * passphrase is due. */
export function unlockWays(u: VaultUnlock | undefined, canUnlock: boolean, now = Date.now()): UnlockWays {
  const none = { desktop: null, prf: false };
  if (!u?.ways?.length || (u.due && Date.parse(u.due) <= now)) return none;
  const desktop = canUnlock && verifyUser() ? (u.ways.find((w) => w === 'enclave' || w === 'hello') ?? null) : null;
  return { desktop: desktop as UnlockWays['desktop'], prf: u.ways.includes('prf') && browserCan() };
}

// ---- WebAuthn assertion helper ----

const cancelled = (e: unknown) => isDomException(e, 'NotAllowedError', 'AbortError');

const failed = () => new VaultError('proof_failed');

function assertionProof(nonce: string, cred: Credential | null): WebAuthnProof {
  const pk = cred as PublicKeyCredential | null;
  const r = pk?.response as AuthenticatorAssertionResponse | undefined;
  if (!pk || !r?.signature) throw failed();
  return {
    nonce,
    credential: b64urlEncode(pk.rawId),
    clientDataJSON: b64urlEncode(r.clientDataJSON),
    authenticatorData: b64urlEncode(r.authenticatorData),
    signature: b64urlEncode(r.signature),
  };
}

/** An assertion of the nonce by one of the credentials, with the PRF
 * output of the one that answered when salts (by credential id) are
 * given; null when the user cancelled. */
async function webauthnAssert(
  ch: ProofChallenge,
  ids: string[],
  prf: Record<string, string>,
): Promise<{ proof: WebAuthnProof; output?: string } | null> {
  try {
    const cred = await navigator.credentials.get({
      publicKey: {
        challenge: b64urlDecode(ch.nonce),
        rpId: ch.rpId,
        allowCredentials: ids.map((id) => ({ type: 'public-key' as const, id: b64urlDecode(id) })),
        userVerification: 'required',
        timeout: ch.ttl * 1000,
        extensions: {
          prf: { evalByCredential: Object.fromEntries(Object.entries(prf).map(([id, salt]) => [id, { first: b64urlDecode(salt) }])) },
        },
      },
    });
    const proof = assertionProof(ch.nonce, cred);
    const first = (cred as PublicKeyCredential).getClientExtensionResults?.().prf?.results?.first;
    const bytes = first ? bytesOf(first) : undefined;
    const output = bytes ? b64urlEncode(bytes) : undefined;
    bytes?.fill(0);
    return { proof, output };
  } catch (e) {
    if (cancelled(e)) return null;
    throw e instanceof VaultError ? e : failed();
  }
}

// ---- unlocking a locked vault ----

/** Unlocks the locked vault with the desktop app's unlock key: the app
 * prompts, and answers the entry it used and the relay sealed for the
 * hub, which the page passes on. False when the user did not confirm;
 * unlock_stale when this install has no unlock entry (the app says so
 * without a prompt), which only the passphrase and a new enrollment mend. */
export async function unlockWithDesktop(): Promise<boolean> {
  const ch = await vaultApi.proof({ for: 'session' });
  let r;
  try {
    r = await verifyUser()?.unlock(ch.nonce);
  } catch {
    throw failed();
  }
  if (r === 'none') throw new VaultError('unlock_stale');
  if (!r) return false;
  await unlockVaultWithEntry({ nonce: ch.nonce, id: r.id, relay: r.relay });
  return true;
}

/** Unlocks the locked vault with a WebAuthn credential of this origin: its
 * PRF of the entry's salt unwraps the key, and its assertion of the nonce
 * comes with it. False when the user cancelled. */
export async function unlockWithPrf(): Promise<boolean> {
  const ch = await vaultApi.proof({ for: 'session' });
  const salts = ch.prf ?? {};
  const ids = Object.keys(salts);
  if (!ids.length) throw new VaultError('unlock_stale');
  const got = await webauthnAssert(ch, ids, salts);
  if (!got) return false;
  // The browser or the authenticator gave no PRF: nothing to unwrap with.
  if (!got.output) throw failed();
  const p = got.proof;
  const assertion = {
    credential: p.credential,
    clientDataJSON: p.clientDataJSON,
    authenticatorData: p.authenticatorData,
    signature: p.signature,
  };
  await unlockVaultWithEntry({ nonce: ch.nonce, prf: { credential: p.credential, output: got.output }, assertion });
  return true;
}

// ---- adding an authenticator ----

/** Adds a WebAuthn credential for this host: the browser creates it for the
 * hub's nonce with the PRF extension, then the new credential signs the
 * same nonce, which shows the hub that the key it stores is the
 * authenticator's, and evaluates its PRF of the hub's salt, under which
 * the hub wraps the vault's key. A credential without PRF cannot unlock
 * the vault and is not added (prf_required). False when the user
 * cancelled. */
export async function registerWebAuthn(label: string, passphrase: string): Promise<boolean> {
  const ch = await vaultApi.proof({ for: 'register' });
  const challenge = b64urlDecode(ch.nonce);
  const noPrf = () => new VaultError('prf_required');
  try {
    const created = (await navigator.credentials.create({
      publicKey: {
        challenge,
        rp: { id: location.hostname, name: APP_NAME },
        user: { id: crypto.getRandomValues(new Uint8Array(16)), name: label, displayName: label },
        pubKeyCredParams: [-7, -8, -257].map((alg) => ({ type: 'public-key' as const, alg })),
        authenticatorSelection: { userVerification: 'required', residentKey: 'discouraged' },
        attestation: 'none',
        excludeCredentials: ch.credentials.map((id) => ({ type: 'public-key' as const, id: b64urlDecode(id) })),
        timeout: ch.ttl * 1000,
        extensions: { prf: {} },
      },
    })) as PublicKeyCredential | null;
    const r = created?.response as AuthenticatorAttestationResponse | undefined;
    const key = r?.getPublicKey?.();
    if (!created || !r || !key) throw failed();
    // The authenticator said it has no PRF: no second prompt for nothing.
    if (created.getClientExtensionResults?.().prf?.enabled === false || !ch.prfSalt) throw noPrf();
    const id = b64urlEncode(created.rawId);
    const got = await webauthnAssert({ ...ch, credentials: [id] }, [id], { [id]: ch.prfSalt });
    if (!got) return false;
    if (!got.output) throw noPrf();
    await addAuthenticator({
      kind: 'webauthn',
      label,
      passphrase,
      nonce: ch.nonce,
      clientDataJSON: b64urlEncode(r.clientDataJSON),
      authenticatorData: b64urlEncode(r.getAuthenticatorData()),
      publicKey: b64urlEncode(key),
      alg: r.getPublicKeyAlgorithm(),
      assertion: got.proof,
      prf: got.output,
    });
    return true;
  } catch (e) {
    if (cancelled(e)) return false;
    throw e instanceof VaultError ? e : failed();
  }
}

/** Turns the desktop app's biometric unlock on: the user answers the system
 * prompt once for the hub's nonce, and the app makes this install's unlock
 * key, which it hands the hub sealed (the relay). False when the user did
 * not confirm or the key could not be made. */
export async function registerDesktop(label: string, passphrase: string): Promise<boolean> {
  const ch = await vaultApi.proof({ for: 'register' });
  let r;
  try {
    r = await verifyUser()?.enroll(ch.nonce);
  } catch {
    throw failed();
  }
  if (!r) return false;
  await addAuthenticator({ kind: 'desktop', label, passphrase, nonce: ch.nonce, mac: r.mac, relay: r.relay });
  return true;
}
