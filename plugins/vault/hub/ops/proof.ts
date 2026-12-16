// Proof verification, desktop/WebAuthn authenticator enrollment, guard/unlock
// UI projections, and biometric/enclave/PRF unlock operations.
import { Fail } from '../../../../backend/kernel/fail.ts';
import type { Ctx } from '../../../../backend/kernel/http/env.ts';
import { formatRFC3339 } from '../../../../backend/shared/lib/times.ts';
import { b64url, isCode, unb64, unb64url, VaultError } from '../crypto.ts';
import { desktopOf, proofMessage, relayAD, type Desktop } from '../desktop.ts';
import type { Nonce, Purpose } from '../gate.ts';
import { KIND_DESKTOP, KIND_WEBAUTHN, type Authenticator, type Guard, type Store, type StoreVerifier, type Window } from '../store.ts';
import {
  enclaveKEK,
  helloKEK,
  helloKeyName,
  isDesktop,
  prfKEK,
  UNLOCK_ENCLAVE,
  UNLOCK_HELLO,
  UNLOCK_PRF,
  validInstall,
  type UnlockEntry,
} from '../unlock.ts';
import {
  assertionCount,
  CounterError,
  For,
  proofError,
  type ProofBody,
  type UnlockBody,
  type UnlockResult,
  type VaultHost,
} from './types.ts';

/** The origin of the page when the hub vouches for it, and the host
 * name its credentials are for; "" for any other. */
export function originOf(c: Ctx): { origin: string; rpId: string } {
  try {
    const u = new URL(c.var.trustedOrigin);
    if (c.var.trustedOrigin && u.hostname) return { origin: c.var.trustedOrigin, rpId: u.hostname.toLowerCase() };
  } catch {
    // none
  }
  return { origin: '', rpId: '' };
}

/** Returns the desktop proof/relay verifier for request c:
 * - built-in desktop windows (`client === 'desktop'`) use the launch stdio verify key;
 * - authenticated paired desktop hublink sessions (`deviceId` + `verifyKey`,
 *   `deviceClass === 'desktop'`) use their Noise handshake-derived per-session
 *   verify key (PLAN.md §6.8);
 * - browsers and unauthenticated callers receive none. */
export function desktopVerifier(host: VaultHost, c: Ctx): Desktop | undefined {
  if (c.var.client === 'desktop') return host.desktop;
  if (c.env.deviceId && c.env.verifyKey && c.var.deviceClass === 'desktop') {
    return desktopOf(c.env.verifyKey);
  }
  return undefined;
}

/** Session scope key for binding issued proof nonces to the issuing desktop
 * launch or remote hublink session. */
export function nonceSessionKey(c: Ctx): string | undefined {
  if (c.var.client === 'desktop') return 'desktop';
  if (c.env.deviceId && c.env.verifyKey && c.var.deviceClass === 'desktop') return c.env.verifyKey;
  return undefined;
}

/** Whether request c belongs to the same desktop launch or remote hublink
 * session that issued nonce n. Fails closed for browser-issued nonces
 * (where n.sessionKey is undefined). */
export function nonceSessionMatches(c: Ctx, n: Nonce): boolean {
  const key = nonceSessionKey(c);
  return !!key && n.sessionKey === key;
}

/** The desktop shell's word is taken from the built-in desktop client or an
 * authenticated paired desktop hublink session with a session verify key. */
export function desktopCan(host: VaultHost, c: Ctx): boolean {
  return !!desktopVerifier(host, c);
}

/** Checks pb as a proof for want and returns the kind of authenticator
 * that made it; ProofError when it does not hold. A proof marks its
 * authenticator used. */
export function checkProof(host: VaultHost, c: Ctx, s: Store, pb: ProofBody, want: Purpose): Promise<string> {
  return checkProofCore(
    host,
    c,
    pb,
    want,
    () => s.guard(),
    (id, count) => markUsed(host, s, id, count),
  );
}

export function checkProofWith(host: VaultHost, c: Ctx, sv: StoreVerifier, pb: ProofBody, want: Purpose): Promise<string> {
  return checkProofCore(
    host,
    c,
    pb,
    want,
    () => sv.guard(),
    (id, count) =>
      sv.recordProof(id, host.now(), count).catch((e) => {
        throw isCode(e, 'not_found') ? proofError() : e;
      }),
  );
}

async function checkProofCore(
  host: VaultHost,
  c: Ctx,
  pb: ProofBody,
  want: Purpose,
  readGuard: () => Promise<Guard>,
  onUsed: (id: string, count?: number) => Promise<void>,
): Promise<string> {
  const n = host.gate.take(pb.nonce, want, false);
  if (!n) throw proofError();
  const g = await readGuard();
  if (pb.mac) {
    const mac = /^[0-9a-fA-F]*$/.test(pb.mac) && pb.mac.length % 2 === 0 ? Buffer.from(pb.mac, 'hex') : null;
    const verifier = desktopVerifier(host, c);
    if (!mac || !verifier || !nonceSessionMatches(c, n) || !verifier.proof(proofMessage(pb.nonce, want), mac)) throw proofError();
    const a = g.authenticators?.findLast((x) => x.kind === KIND_DESKTOP);
    if (!a) throw proofError();
    await onUsed(a.id);
    return KIND_DESKTOP;
  }
  const { origin, rpId } = originOf(c);
  const cred = unb64url(pb.credential);
  if (!origin || !cred.length) throw proofError();
  // The credential of this very page: the same origin, not only the host.
  const a = g.authenticators?.find(
    (x) => x.kind === KIND_WEBAUTHN && x.origin === origin && x.rpId === rpId && unb64(x.credential).equals(cred),
  );
  if (!a) throw proofError();
  await onUsed(a.id, await assertionCount(a, pb, n.challenge));
  return KIND_WEBAUTHN;
}

export async function markUsed(host: VaultHost, s: Store, id: string, count?: number): Promise<void> {
  await s.recordProof(id, host.now(), count).catch((e) => {
    throw isCode(e, 'not_found') ? proofError() : e;
  });
}

/** What guards the vault as this page sees it; null while locked.
 * Without a session only what offering biometrics needs: the kinds of
 * authenticator this page can prove with, never ids, labels, origins,
 * the rule or the exempt apps. */
export async function guardState(host: VaultHost, c: Ctx, s: Store, full: boolean): Promise<Record<string, unknown> | null> {
  let g: Guard;
  try {
    g = await s.guard();
  } catch {
    return null;
  }
  const { origin } = originOf(c);
  const desktop = desktopCan(host, c);
  const list = g.authenticators ?? [];
  if (!full) {
    const ways: Array<Record<string, string>> = [];
    for (const a of list)
      if (a.kind === KIND_DESKTOP && desktop && !ways.some((w) => w.kind === a.kind)) ways.push({ kind: a.kind });
      else if (a.kind === KIND_WEBAUTHN && origin && a.origin === origin && !ways.some((w) => w.kind === a.kind))
        ways.push({ kind: a.kind, origin });
    return { authenticators: ways, desktop, webauthn: !!origin };
  }
  const wraps = new Set(s.unlockEntries().map((e) => e.authenticator));
  return {
    full: true,
    authenticators: list.map((a) => ({
      id: a.id,
      kind: a.kind,
      label: a.label,
      ...(a.origin ? { origin: a.origin } : {}),
      ...(a.rpId ? { rpId: a.rpId } : {}),
      created: a.created,
      ...(a.lastUsed ? { lastUsed: a.lastUsed } : {}),
      unlock: wraps.has(a.id),
    })),
    verifyEachAllow: !!g.verifyEachAllow,
    exempt: g.exempt ?? [],
    desktop,
    webauthn: !!origin,
  };
}

/** How this page may unlock without the passphrase, and until when by
 * the hint in the clear: no ids, labels or times. */
export function unlockState(host: VaultHost, c: Ctx, s: Store): { ways: string[]; due: string } {
  const { origin, rpId } = originOf(c);
  const ways: string[] = [];
  for (const e of s.unlockEntries()) {
    const ok = isDesktop(e) ? desktopCan(host, c) : e.kind === UNLOCK_PRF && !!origin && e.prf?.origin === origin && e.prf.rpId === rpId;
    if (ok && !ways.includes(e.kind)) ways.push(e.kind);
  }
  const due = s.passphraseDue();
  return { ways, due: due ? formatRFC3339(due) : '' };
}

export function auditRemoved(host: VaultHost, c: Ctx, id: string, kind: string, reason: string): void {
  host.audit(c, 'vault.unlock_removed', { id, kind, reason });
}

/** Audits, with reason, every entry of before s no longer has. */
export function auditRemovedSince(host: VaultHost, c: Ctx, s: Store, before: UnlockEntry[], reason: string): void {
  const after = new Set(s.unlockEntries().map((e) => e.id));
  for (const e of before) if (!after.has(e.id)) auditRemoved(host, c, e.id, e.kind, reason);
}

/** The desktop app's entries as its shell needs them to unlock. */
export function desktopEntries(s: Store): Array<Record<string, unknown>> {
  return s.unlockEntries().flatMap<Record<string, unknown>>((e) => {
    if (e.kind === UNLOCK_ENCLAVE && e.enclave)
      return [
        {
          id: e.id,
          kind: e.kind,
          install: e.enclave.install,
          enclave: { blob: b64url(unb64(e.enclave.blob)), ephPub: b64url(unb64(e.enclave.ephPub)) },
        },
      ];
    if (e.kind === UNLOCK_HELLO && e.hello)
      return [
        {
          id: e.id,
          kind: e.kind,
          install: e.hello.install,
          hello: { keyName: e.hello.keyName, challenge: b64url(unb64(e.hello.challenge)) },
        },
      ];
    return [];
  });
}

/** Unlocks with an authenticator's entry, with the key's lock held. err
 * is ProofError for what guesses nothing (a nonce, a client or a relay
 * that does not hold), the store's vault_proof for a key that does not
 * open or verify, unlock_stale for an entry gone, passphrase_due outside
 * the window. */
export async function unlockWith(host: VaultHost, c: Ctx, s: Store, ub: UnlockBody): Promise<UnlockResult> {
  const res: UnlockResult = {
    id: '',
    kind: ub.prf ? UNLOCK_PRF : '',
    reason: '',
    removed: '',
    window: { days: 0, autoLockMs: 0 },
    err: null,
  };
  const n = host.gate.take(ub.nonce, { for: For.Session }, true);
  if (!n || !s.status().locked) return { ...res, err: proofError() };
  const days = host.passphraseDays();
  const run = async (fn: () => Promise<Window>) => {
    try {
      res.window = await fn();
    } catch (e) {
      res.err = e;
    }
    return res;
  };
  if (ub.prf) {
    const { origin, rpId } = originOf(c);
    const cred = unb64url(ub.prf.credential);
    const output = unb64url(ub.prf.output);
    try {
      if (!origin || !cred.length || output.length !== 32 || !ub.assertion || !unb64url(ub.assertion.credential).equals(cred))
        return { ...res, err: proofError() };
      const e = s
        .unlockEntries()
        .find((x) => x.kind === UNLOCK_PRF && x.prf?.origin === origin && x.prf.rpId === rpId && unb64(x.prf.credential).equals(cred));
      if (!e) return { ...res, err: new VaultError('unlock_stale', 'the unlock entry or its authenticator is gone') };
      res.id = e.id;
      // Called once the output opened the wrap and the key its guard.
      const verify = async (a: Authenticator) => {
        try {
          return await assertionCount(a, ub.assertion!, n.challenge);
        } catch (x) {
          res.reason = x instanceof CounterError ? 'prf_counter' : 'prf_signature';
          throw x;
        }
      };
      return await run(() => s.unlockWith(e.id, prfKEK(output, unb64(e.prf!.salt)), days, verify));
    } finally {
      output.fill(0);
    }
  }
  const verifier = desktopVerifier(host, c);
  if (!verifier || !nonceSessionMatches(c, n)) return { ...res, err: proofError() };
  const e = s.unlockEntries().find((x) => x.id === ub.id);
  if (!e) return { ...res, err: new VaultError('unlock_stale', 'the unlock entry or its authenticator is gone') };
  if (!isDesktop(e)) return { ...res, err: proofError() };
  res.id = e.id;
  res.kind = e.kind;
  const relay = unb64url(ub.relay);
  const plain = relay.length ? verifier.relay(relayAD(For.Session, ub.nonce, e.id), relay) : null;
  if (!plain) return { ...res, err: proofError() };
  let r: { z?: unknown; signature?: unknown; shellSecret?: unknown; invalidated?: unknown };
  try {
    r = JSON.parse(plain.toString('utf8'));
  } catch {
    return { ...res, err: proofError() };
  } finally {
    plain.fill(0);
  }
  if (r?.invalidated === true) {
    // The shell's word that the install's key can never open it again.
    await removeEntry(host, s, res, 'invalidated');
    return res;
  }
  const z = unb64url(r?.z);
  const sig = unb64url(r?.signature);
  const secret = unb64url(r?.shellSecret);
  let kek: Buffer;
  if (e.kind === UNLOCK_ENCLAVE && e.enclave && z.length === 32 && secret.length === 32)
    kek = enclaveKEK(z, secret, unb64(e.enclave.ephPub), unb64(e.enclave.sePub));
  else if (e.kind === UNLOCK_HELLO && e.hello && sig.length > 0 && sig.length <= 1024 && secret.length === 32)
    kek = helloKEK(sig, secret, unb64(e.hello.challenge));
  else return { ...res, err: proofError() };
  z.fill(0);
  sig.fill(0);
  secret.fill(0);
  // The relay is its proof: the store checks the rest.
  await run(() => s.unlockWith(e.id, kek, days));
  // The relay opened, so it is the shell's, made by its install's key just
  // now: a wrap that does not open with it never will, and it is no guess.
  if (res.err instanceof VaultError && res.err.why === 'wrap') await removeEntry(host, s, res, 'wrap');
  return res;
}

export async function removeEntry(host: VaultHost, s: Store, res: UnlockResult, reason: string): Promise<void> {
  res.err = new VaultError('unlock_stale', 'the unlock entry or its authenticator is gone');
  try {
    await s.removeUnlock(res.id);
    res.removed = reason;
  } catch (e) {
    if (!isCode(e, 'not_found')) host.ctx.logger(`vault: removing unlock entry ${res.id}: ${(e as Error).message}`);
  }
}

/** Adds the desktop authenticator a, or its entry for another install to
 * the one there is: relay is the shell's, sealed for the registration's
 * nonce; the Hello key signs the nonce's challenge. Without a relay only
 * a desktop authenticator there already is kept (its label changed). */
export async function addDesktop(
  host: VaultHost,
  c: Ctx,
  s: Store,
  a: Authenticator,
  nonce: string,
  relay: string,
  n: Nonce,
  passphrase: string,
): Promise<void> {
  let reg: Record<string, unknown> = {};
  if (relay) {
    const raw = unb64url(relay);
    const verifier = desktopVerifier(host, c);
    const plain = verifier && nonceSessionMatches(c, n) && raw.length ? verifier.relay(relayAD(For.Register, nonce, ''), raw) : null;
    if (!plain) host.refuseProof(c, proofError(), n.purpose);
    try {
      reg = JSON.parse(plain.toString('utf8')) ?? {};
    } catch {
      reg = {};
    } finally {
      plain.fill(0);
    }
    const install = String(reg.install ?? '');
    if (
      !validInstall(install) ||
      (reg.kind !== UNLOCK_ENCLAVE && reg.kind !== UNLOCK_HELLO) ||
      (reg.kind === UNLOCK_HELLO && reg.keyName !== helloKeyName(install))
    )
      throw new Fail('invalid', 400, "the desktop app's unlock key is not one the hub takes");
  }
  let id = '';
  let made = false;
  const before = s.unlockEntries();
  await host.keyMu.run(async () => {
    try {
      await s.updateGuard((g) => {
        const d = g.authenticators?.find((x) => x.kind === KIND_DESKTOP);
        if (d) {
          id = d.id;
          if (a.label) d.label = a.label;
          return;
        }
        if (!relay) throw new Fail('bad_request', 400, "the desktop app's unlock key (relay) is needed");
        g.authenticators = [...(g.authenticators ?? []), a];
        id = a.id;
        made = true;
      });
      if (!relay) return;
      await host.o.addStep?.();
      const secret = unb64url(reg.shellSecret);
      if (reg.kind === UNLOCK_ENCLAVE)
        await s.addEnclave(id, String(reg.install), unb64url(reg.blob), unb64url(reg.sePub), secret, passphrase);
      else
        await s.addHello(
          id,
          String(reg.install),
          String(reg.keyName),
          n.register!,
          unb64url(reg.publicKey),
          unb64url(reg.signature),
          secret,
          passphrase,
        );
    } catch (e) {
      if (made) await dropAuthenticator(host, s, id);
      throw e;
    }
  });
  // The entry this install had, replaced by the new one.
  auditRemovedSince(host, c, s, before, 'stale');
  if (relay) Object.assign(c.var.audit, { unlock: reg.kind, install: reg.install });
  c.var.audit.authenticator = id;
}

/** Removes an authenticator just added whose entry could not be made. */
export async function dropAuthenticator(host: VaultHost, s: Store, id: string): Promise<void> {
  await s
    .updateGuard((g) => {
      g.authenticators = g.authenticators?.filter((x) => x.id !== id);
    })
    .catch((e) => host.ctx.logger(`vault: removing authenticator ${id}: ${(e as Error).message}`));
}
