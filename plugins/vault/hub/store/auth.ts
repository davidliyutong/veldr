// Guard, passphrase, rekey and unlock-entry operations on the variable vault
// store.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { formatRFC3339 } from '../../../../backend/plugin-api/async.ts';
import {
  b64,
  derive,
  ecdhEphemeral,
  kekKey,
  open,
  seal,
  Subject,
  unwrap,
  validPoint,
  VaultError,
  wrap,
  type KDF,
  type Key,
  type Sealed,
} from '../crypto.ts';
import {
  checkHash,
  clash,
  enclaveKEK,
  entryAD,
  helloKEK,
  helloKeyName,
  isDesktop,
  MAX_AUTH_ID,
  MAX_DESKTOP_UNLOCKS,
  MAX_SIGNATURE,
  prfKEK,
  UNLOCK_ENCLAVE,
  UNLOCK_HELLO,
  UNLOCK_PRF,
  VALID_UNLOCK_ID,
  validInstall,
  validPRF,
  validText,
  type UnlockEntry,
} from '../unlock.ts';
import { canonicalPolicy, openWindow, sealGuard, sealPolicy, sealWindow } from './file.ts';
import {
  adOf,
  CHECK_AD,
  CHECK_TEXT,
  err,
  FILE_VERSION,
  KDF_BOUNDS,
  MAX_AUTHENTICATORS,
  MODE_PASSPHRASE,
  openEntry,
  ownerOf,
  runes,
  sshAdOf,
  type Authenticator,
  type Entry,
  type Guard,
  type SSHEntry,
  type StoreInternal,
  type Window,
} from './types.ts';

/** Registered authenticators; vault_locked while locked. */
export function guardOp(ctx: StoreInternal): Promise<Guard> {
  return ctx.run(() => ctx.guardWith(ctx.need()));
}

/** Updates registered authenticators and drops unlock entries of removed ones. */
export async function updateGuardOp(ctx: StoreInternal, fn: (g: Guard) => void): Promise<void> {
  return ctx.run(async () => {
    const k = ctx.need();
    await ctx.guardWith(k);
    await ctx.applyForgotten(k);
    const g = await ctx.guardWith(k);
    fn(g);
    if ((g.authenticators?.length ?? 0) > MAX_AUTHENTICATORS)
      throw new VaultError('invalid', `invalid: at most ${MAX_AUTHENTICATORS} authenticators`);
    const guard = await sealGuard(k, g);
    ctx.commit({ guard, unlock: ctx.getState().unlock.filter((e) => ownerOf(g, e) >= 0) });
  });
}

/** Notes authenticator id's use at at, with the counter it signed. */
export function recordProofOp(ctx: StoreInternal, id: string, at: Date, count?: number): Promise<void> {
  return ctx.run(async () => {
    const k = ctx.need();
    await recordProofWith(ctx, k, await ctx.guardWith(k), id, at, count);
  });
}

export async function recordProofWith(ctx: StoreInternal, k: Key, g: Guard, id: string, at: Date, count?: number): Promise<void> {
  const a = g.authenticators?.find((x) => x.id === id);
  if (!a) throw err.notFound();
  a.lastUsed = formatRFC3339(at);
  if (count !== undefined) a.signCount = count || undefined;
  ctx.commit({ guard: await sealGuard(k, g) });
}

/** Takes the key of the passphrase (an unlocked vault only checks it),
 * and starts the window w of unlocks without it. */
export function unlockOp(ctx: StoreInternal, passphrase: string, w: Window): Promise<void> {
  return ctx.run(async () => {
    const k = await checkedKey(ctx, passphrase);
    const live = ctx.getKey() ?? k;
    if (!ctx.getKey()) ctx.setKey(k);
    await passphraseChecked(ctx, live, w);
    await ctx.applyForgotten(live).catch(() => {});
  });
}

/** Checks a passphrase; with w, of an unlocked vault, it also starts the
 * window w. */
export function verifyOp(ctx: StoreInternal, passphrase: string, w?: Window): Promise<void> {
  return ctx.run(async () => {
    await checkedKey(ctx, passphrase);
    const key = ctx.getKey();
    if (w && key) await passphraseChecked(ctx, key, w);
  });
}

/** The key of passphrase when it opens the check. */
async function checkedKey(ctx: StoreInternal, passphrase: string, extractable = false): Promise<Key> {
  const f = ctx.getState();
  if (f.mode !== MODE_PASSPHRASE) throw err.noPassphrase();
  const k = await derive(passphrase, f.kdf!, extractable);
  await checkKey(ctx, k);
  return k;
}

async function checkKey(ctx: StoreInternal, k: Key): Promise<void> {
  const b = await open(k, ctx.getState().check, CHECK_AD).catch(() => null);
  const want = Buffer.from(CHECK_TEXT);
  if (!b || b.length !== want.length || !timingSafeEqual(b, want)) throw err.passphrase();
}

/** A new vault's first passphrase (at least 8 characters), which unlocks
 * it and starts the window w. */
export async function setPassphraseOp(ctx: StoreInternal, passphrase: string, w: Window): Promise<void> {
  if (runes(passphrase) < 8) throw err.weak();
  return ctx.run(async () => {
    if (ctx.getState().mode !== '') throw new VaultError('has_passphrase', 'the vault has a passphrase; change it with the current one');
    await rekey(ctx, null, passphrase, w);
  });
}

/** Replaces the passphrase after checking the current one: every value
 * is sealed again under the new key, which then unlocks the vault. */
export async function changePassphraseOp(ctx: StoreInternal, old: string, passphrase: string, w: Window): Promise<void> {
  if (runes(passphrase) < 8) throw err.weak();
  return ctx.run(async () => rekey(ctx, await checkedKey(ctx, old), passphrase, w));
}

/** Seals every value, the check and the window under the key of
 * passphrase with a new salt; only once all is written is it installed.
 * Legacy entries are re-sealed with the clean AD and drop legacy
 * machines/injectOnly fields. A new passphrase ends every authenticator and
 * unlock entry: whoever knew the old one may have added theirs. */
async function rekey(ctx: StoreInternal, cur: Key | null, passphrase: string, w: Window): Promise<void> {
  const f = ctx.getState();
  const kdf: KDF = { salt: b64(randomBytes(KDF_BOUNDS.salt)), ...ctx.getKdf() };
  const nk = await derive(passphrase, kdf);
  const entries: Entry[] = [];
  for (const e of f.entries) {
    if (!cur) throw new VaultError('corrupt', 'a value cannot be decrypted');
    const plain = await openEntry(cur, e);
    const { machines: _m, injectOnly: _io, ...clean } = e;
    entries.push({ ...clean, value: await seal(nk, plain, adOf(clean)) });
    plain.fill(0);
  }
  // Saved ssh sign-in secrets follow the key; one that does not open is
  // dropped (the machine asks again), as nothing depends on it.
  const ssh: SSHEntry[] = [];
  for (const e of f.ssh) {
    const plain = cur && (await open(cur, e.value, sshAdOf(e)).catch(() => null));
    if (!plain) continue;
    ssh.push({ ...e, value: await seal(nk, plain, sshAdOf(e)) });
    plain.fill(0);
  }
  if (f.guard) {
    if (!cur) throw new VaultError('corrupt', 'a value cannot be decrypted');
    await ctx.guardWith(cur);
  }
  let policy: Sealed | undefined;
  if (f.policy || canonicalPolicy(entries, f.presets, f.workspaceLinks)) {
    if (!cur) throw new VaultError('corrupt', 'a value cannot be decrypted');
    await ctx.verifyPolicy(cur);
    policy = await sealPolicy(nk, entries, f.presets, f.workspaceLinks);
  }
  const check = await seal(nk, Buffer.from(CHECK_TEXT), CHECK_AD);
  const win = await sealWindow(nk, w, ctx.now());
  ctx.commit({
    entries,
    ssh,
    version: FILE_VERSION,
    mode: MODE_PASSPHRASE,
    kdf,
    check,
    passphraseSet: formatRFC3339(ctx.now()),
    guard: undefined,
    policy,
    unlock: [],
    passphraseAt: win.at,
    passphraseHint: win.hint,
  });
  ctx.setKey(nk);
  await ctx.applyForgotten(nk).catch(() => {});
}

/** Starts the window w; a write that fails leaves the previous one. */
async function passphraseChecked(ctx: StoreInternal, k: Key, w: Window): Promise<void> {
  try {
    const win = await sealWindow(k, w, ctx.now());
    ctx.commit({ passphraseAt: win.at, passphraseHint: win.hint });
  } catch {
    // the previous window stays
  }
}

/** Ends the window: the next unlock needs the passphrase. No key needed. */
export function forgetPassphraseOp(ctx: StoreInternal): Promise<void> {
  return ctx.run(() => {
    const f = ctx.getState();
    if (!f.passphraseAt && !f.passphraseHint) return;
    ctx.commit({ passphraseAt: undefined, passphraseHint: undefined });
  });
}

/** Adds the enclave entry of the desktop authenticator for install: an
 * ephemeral P-256 key's ECDH secret with sePub and the shell's secret make
 * the KEK, and the ephemeral private key is dropped. An entry of the same
 * install is replaced. The key wrapped is the passphrase's, which the
 * request that adds an authenticator carries: the vault's own key cannot
 * be exported. */
export async function addEnclaveOp(
  ctx: StoreInternal,
  authenticator: string,
  install: string,
  blob: Uint8Array,
  sePub: Uint8Array,
  shellSecret: Uint8Array,
  passphrase: string,
): Promise<UnlockEntry> {
  if (!validInstall(install) || blob.length < 1 || blob.length > 4 << 10 || !validPoint(sePub) || shellSecret.length !== 32)
    throw new VaultError('invalid', 'invalid: enclave unlock');
  const eph = await ecdhEphemeral(sePub);
  if (!eph) throw new VaultError('invalid', 'invalid: enclave key');
  const kek = enclaveKEK(eph.z, shellSecret, eph.ephPub, sePub);
  eph.z.fill(0);
  const enclave = { install, blob: b64(blob), sePub: b64(sePub), ephPub: b64(eph.ephPub) };
  return addUnlock(ctx, { authenticator, kind: UNLOCK_ENCLAVE, enclave }, kek, passphrase);
}

/** Adds the hello entry of the desktop authenticator for install, from
 * its Windows Hello key's signature of challenge. No signature is
 * verified with publicKey: it tells the key apart and is bound into the
 * wrap's additional data; the key signs deterministically, so only its
 * signature opens the entry again. */
export function addHelloOp(
  ctx: StoreInternal,
  authenticator: string,
  install: string,
  keyName: string,
  challenge: Uint8Array,
  publicKey: Uint8Array,
  signature: Uint8Array,
  shellSecret: Uint8Array,
  passphrase: string,
): Promise<UnlockEntry> {
  if (
    !validInstall(install) ||
    keyName !== helloKeyName(install) ||
    challenge.length !== 32 ||
    publicKey.length < 1 ||
    publicKey.length > 2 << 10 ||
    signature.length < 1 ||
    signature.length > MAX_SIGNATURE ||
    shellSecret.length !== 32
  )
    throw new VaultError('invalid', 'invalid: hello unlock');
  const hello = { install, keyName, challenge: b64(challenge), publicKey: b64(publicKey) };
  return addUnlock(ctx, { authenticator, kind: UNLOCK_HELLO, hello }, helloKEK(signature, shellSecret, challenge), passphrase);
}

/** Adds the prf entry of webauthn authenticator, from its PRF output for
 * salt. An entry of the same credential is replaced. */
export function addPRFOp(
  ctx: StoreInternal,
  authenticator: string,
  origin: string,
  rpId: string,
  credential: Uint8Array,
  salt: Uint8Array,
  output: Uint8Array,
  passphrase: string,
): Promise<UnlockEntry> {
  const prf = { origin, rpId, credential: b64(credential), salt: b64(salt) };
  if (!validPRF(prf) || output.length !== 32) throw new VaultError('invalid', 'invalid: prf unlock');
  return addUnlock(ctx, { authenticator, kind: UNLOCK_PRF, prf }, prfKEK(output, salt), passphrase);
}

/** Wraps the key under kekRaw (wiped) as e and writes it: e's
 * authenticator must be in the guard (not_found), an entry of the same
 * install or credential is replaced, the bounds are kept. */
async function addUnlock(
  ctx: StoreInternal,
  e: Omit<UnlockEntry, 'id' | 'created' | 'check' | 'wrapped'>,
  kekRaw: Buffer,
  passphrase: string,
): Promise<UnlockEntry> {
  try {
    if (!validText(e.authenticator, MAX_AUTH_ID)) throw new VaultError('invalid', 'invalid: authenticator');
    return await ctx.run(async () => {
      const k = ctx.need();
      const f = ctx.getState();
      const entry: UnlockEntry = {
        id: randomBytes(16).toString('base64url'),
        ...e,
        created: formatRFC3339(ctx.now()),
        check: checkHash(f.check),
        wrapped: null,
      };
      if (ownerOf(await ctx.guardWith(k), entry) < 0)
        throw new VaultError('not_found', `no such variable: authenticator ${JSON.stringify(e.authenticator)}`, {
          subject: Subject.Authenticator,
        });
      const exportable = await checkedKey(ctx, passphrase, true);
      entry.wrapped = await wrap(await kekKey(kekRaw), exportable, entryAD(entry, FILE_VERSION));
      const list = f.unlock.filter((o) => !clash(o, entry));
      if (list.filter((o) => isDesktop(o) === isDesktop(entry)).length >= (isDesktop(entry) ? MAX_DESKTOP_UNLOCKS : MAX_AUTHENTICATORS))
        throw new VaultError('invalid', 'invalid: too many unlock entries');
      ctx.commit({ unlock: [...list, entry] });
      return structuredClone(entry);
    });
  } finally {
    kekRaw.fill(0);
  }
}

/** Removes an unlock entry; no key needed. */
export function removeUnlockOp(ctx: StoreInternal, id: string): Promise<void> {
  return ctx.run(() => {
    const f = ctx.getState();
    if (!VALID_UNLOCK_ID.test(id) || !f.unlock.some((e) => e.id === id)) throw new VaultError('not_found', 'no such unlock entry');
    ctx.commit({ unlock: f.unlock.filter((e) => e.id !== id) });
  });
}

/** Unlocks with unlock entry id's KEK (wiped), in this order: the entry
 * is there (unlock_stale); the key unwraps (vault_proof, why "wrap") and
 * opens the check (vault_proof); the guard it opens holds the entry's
 * authenticator (else the entry goes: unlock_stale, why "orphan");
 * verify accepts the authenticator's proof (vault_proof); the passphrase
 * was checked less than min(days, the days sealed then) ago
 * (passphrase_due). Only then is the key installed and the use recorded.
 * It returns the window sealed with the passphrase. */
export async function unlockWithOp(
  ctx: StoreInternal,
  id: string,
  kekRaw: Buffer,
  days: number,
  verify?: (a: Authenticator) => Promise<number | undefined>,
): Promise<Window> {
  try {
    return await ctx.run(async () => {
      const f = ctx.getState();
      if (f.mode !== MODE_PASSPHRASE) throw err.noPassphrase();
      const e = f.unlock.find((x) => x.id === id);
      if (!VALID_UNLOCK_ID.test(id) || !e) throw err.stale();
      if (kekRaw.length !== 32 || !e.wrapped) throw err.proof();
      const cand = await unwrap(await kekKey(kekRaw), e.wrapped, entryAD(e, FILE_VERSION));
      if (!cand) throw err.proof('wrap');
      await checkKey(ctx, cand).catch(() => {
        throw err.proof();
      });
      const g = await ctx.guardWith(cand).catch(() => {
        throw err.proof();
      });
      const a = g.authenticators?.[ownerOf(g, e)];
      if (!a) {
        ctx.commit({ unlock: f.unlock.filter((x) => x.id !== id) });
        throw err.stale('orphan');
      }
      let count: number | undefined;
      if (verify)
        count = await verify(a).catch((x: unknown) => {
          throw err.proof(x instanceof Error ? x.message : '');
        });
      const w = await openWindow(cand, f.passphraseAt, days, ctx.now());
      await recordProofWith(ctx, cand, g, a.id, ctx.now(), count);
      const live = ctx.getKey() ?? cand;
      if (!ctx.getKey()) ctx.setKey(cand);
      await ctx.applyForgotten(live).catch(() => {});
      return w;
    });
  } finally {
    kekRaw.fill(0);
  }
}
