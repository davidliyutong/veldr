// Session, passphrase, lock, proof, authenticator, guard and exemption routes
// under /api/p/vault.
import { Answer, SESSION_HEADER, VaultCode, type ProofChallenge, type ProofPurpose } from '../../shared/contract.ts';
import { randomBytes } from 'node:crypto';
import { z } from '../../../../backend/shared/vendor/zod.ts';
import type { FeatureContext } from '../../../../backend/kernel/feature.ts';
import { Fail } from '../../../../backend/kernel/fail.ts';
import type { Ctx } from '../../../../backend/kernel/http/env.ts';
import { formatRFC3339 } from '../../../../backend/shared/lib/times.ts';
import { b64url, isCode, Subject, unb64, unb64url } from '../crypto.ts';
import { proofMessage } from '../desktop.ts';
import { PROOF_TTL, type Purpose } from '../gate.ts';
import {
  ALL_MACHINES,
  checkApp,
  KIND_DESKTOP,
  KIND_WEBAUTHN,
  MAX_EXEMPTIONS,
  MODE_PASSPHRASE,
  type Authenticator,
  type Store,
} from '../store.ts';
import { isDesktop, UNLOCK_PRF } from '../unlock.ts';
import {
  assertionOf,
  clip,
  For,
  ProofError,
  proofError,
  type ProofBody,
  type UnlockBody,
  type UnlockResult,
  type Vault,
  type VaultOptions,
} from '../vault.ts';
import { verifyAssertion, verifyRegistration } from '../webauthn.ts';
import { bad, body, notFound, opt, proof, str, type VaultGate } from './common.ts';

export function authRoutes(ctx: FeatureContext, v: Vault, opts: VaultOptions, gate: VaultGate): void {
  const { api } = ctx;
  const { gatedPassphrase } = gate;
  const open = () => v.open();

  // A session: with the passphrase (which unlocks), an authenticator's
  // unlock of a locked vault, or a proof of an unlocked one.
  const unlockSchema = z.object({
    nonce: z.string().default(''),
    id: str,
    relay: str,
    prf: z.object({ credential: str, output: str }).nullish(),
    assertion: proof.nullish(),
  });
  api.post('/session', ctx.mutating('session'), async (c) => {
    const s = open();
    const b = await body(c, z.object({ passphrase: str, proof: proof.nullish(), unlock: unlockSchema.nullish() }), 64 << 10);
    if (s.status().mode !== MODE_PASSPHRASE) throw new Fail('no_passphrase', 409, 'the vault has no passphrase yet');
    if (b.unlock) return sessionByUnlock(c, s, b.unlock);
    if (b.proof) return sessionByProof(c, s, b.proof);
    v.slowDown(c);
    let err: unknown = null;
    const tok = await v.keyMu.run(async () => {
      const epoch = v.gate.epoch;
      await opts.keyStep?.();
      const wasLocked = s.status().locked;
      // The window seals this unlock's auto-lock: the setting's for a
      // locked vault, else the current unlock's.
      try {
        await s.unlock(b.passphrase ?? '', v.window(wasLocked ? v.autoLockSetting() : v.autoLockAfter()));
      } catch (e) {
        err = e;
      }
      v.tried(err);
      if (err) return '';
      if (wasLocked) v.unlocked(0);
      const t = v.newSession(epoch, false);
      // The sessions ended while the check ran: a lock came after it.
      if (!t) err = new Fail('vault_locked', 409, 'the vault is locked');
      return t;
    });
    v.audit(c, 'vault.unlocked', { ok: !err });
    if (err) throw err;
    v.touch();
    v.changed();
    return c.json({ session: tok, idle: v.sessionLimits().idle / 1000, status: s.status() });
  });

  async function sessionByProof(c: Ctx, s: Store, pb: ProofBody) {
    const want: Purpose = { for: For.Session };
    let kind = '';
    let err: unknown = null;
    const tok = await v.keyMu.run(async () => {
      const epoch = v.gate.epoch;
      try {
        if (s.status().locked) throw new Fail('vault_locked', 409, 'the vault is locked');
        kind = await v.checkProof(c, s, pb, want);
      } catch (e) {
        err = e;
        return '';
      }
      const t = v.newSession(epoch, true);
      if (!t) err = new Fail('vault_locked', 409, 'the vault is locked');
      return t;
    });
    if (err) v.refuseProof(c, err, want);
    v.audit(c, 'vault.proved', { ok: true, for: want.for, kind });
    v.touch();
    v.changed();
    return c.json({ session: tok, proof: true, idle: v.sessionLimits().idle / 1000, status: s.status() });
  }

  // An unlock by an authenticator, slowed down with the passphrase's
  // checks: a key that does not open or verify counts as a wrong
  // passphrase; what guesses nothing does not count.
  async function sessionByUnlock(c: Ctx, s: Store, ub: UnlockBody) {
    v.slowDown(c);
    const r = await v.keyMu.run(async () => {
      const epoch = v.gate.epoch;
      await opts.keyStep?.();
      const wasLocked = s.status().locked;
      const res = await v.unlockWith(c, s, ub).catch((err: unknown): UnlockResult => ({
        id: '',
        kind: '',
        reason: '',
        removed: '',
        window: { days: 0, autoLockMs: 0 },
        err,
      }));
      if (isCode(res.err, 'unlock_stale') && (res.err as { why?: string }).why === 'orphan' && !res.removed) res.removed = 'orphan';
      v.tried(res.err, VaultCode.Proof);
      let tok = '';
      if (!res.err) {
        if (wasLocked) v.unlocked(res.window.autoLockMs);
        tok = v.newSession(epoch, true);
        if (!tok) res.err = new Fail('vault_locked', 409, 'the vault is locked');
      }
      return { res, tok };
    });
    const { res, tok } = r;
    if (res.removed) v.auditRemoved(c, res.id, res.kind, res.removed);
    // The wrap opened: the authenticator's secret is right but its
    // assertion is not, so the secret left the authenticator.
    if (res.reason) v.audit(c, 'denied.vault_proof', { route: `${c.req.method} ${c.req.path}`, kind: res.kind, reason: res.reason });
    v.audit(c, 'vault.unlocked', { ok: !res.err, ...(res.kind ? { kind: res.kind } : {}) });
    if (res.err) {
      if (isCode(res.err, 'unlock_stale')) v.changed(); // an entry went
      if (res.err instanceof ProofError) throw new Fail(VaultCode.Proof, 401, "the unlock does not hold; the vault's passphrase works");
      throw res.err;
    }
    v.touch();
    v.changed();
    return c.json({ session: tok, proof: true, idle: v.sessionLimits().idle / 1000, status: s.status() });
  }

  api.delete('/session', ctx.mutating('session_end'), (c) => {
    const tok = c.req.header(SESSION_HEADER);
    if (tok) v.gate.end(tok);
    return c.json({ ok: true });
  });

  // A new vault's passphrase ({passphrase}), or a change ({old,
  // passphrase}); either opens a session. The first needs no session:
  // the vault has no values yet, and when it was set shows in the panel.
  api.post('/passphrase', ctx.mutating('passphrase'), async (c) => {
    const s = open();
    const b = await body(c, z.object({ old: z.string().nullish(), passphrase: z.string().default('') }), 64 << 10);
    const change = typeof b.old === 'string';
    if (change) v.slowDown(c);
    const before = s.unlockEntries();
    let err: unknown = null;
    const tok = await v.keyMu.run(async () => {
      const win = v.window(v.autoLockSetting());
      try {
        if (change) await s.changePassphrase(b.old!, b.passphrase, win);
        else await s.setPassphrase(b.passphrase, win);
      } catch (e) {
        err = e;
      }
      if (change) v.tried(err);
      if (err) return '';
      await opts.keyStep?.();
      const t = v.newSession(v.gate.endAll(), false);
      // A new key, set with the passphrase, unlocks as an unlock does.
      v.unlocked(0);
      return t;
    });
    v.audit(c, 'vault.passphrase_set', { ok: !err, change });
    if (err) throw err;
    // A new key ends every entry that wraps the old one.
    v.auditRemovedSince(c, s, before, 'stale');
    v.touch();
    v.changed();
    return c.json({ session: tok, idle: v.sessionLimits().idle / 1000, status: s.status() });
  });

  // Locks the vault (its key is forgotten, every session and nonce
  // ends); with {forget: true} also ends the passphrase's window, also
  // while locked.
  api.post('/lock', ctx.mutating('lock'), async (c) => {
    const s = open();
    const b = await body(c, z.object({ forget: z.boolean().nullish() }), 1 << 10, true);
    if (b.forget) c.var.audit.forget = true;
    let err: unknown = null;
    await v.keyMu.run(async () => {
      await v.lockStore(s);
      if (b.forget) await s.forgetPassphrase().catch((e) => (err = e));
    });
    v.changed();
    if (err) throw err;
    return c.json(s.status());
  });

  // A nonce for a proof: {for: session}, {for: answer, request, answer},
  // {for: reveal|change, request}, {for: register} (in a session the
  // passphrase opened). While locked only a session's, for an unlock.
  api.post('/proof', ctx.mutating('proof'), async (c) => {
    const s = open();
    const b = await body(c, z.object({ for: str, request: str, answer: str }), 4 << 10);
    let pu: ProofPurpose;
    switch (b.for) {
      case For.Session:
        pu = { for: For.Session };
        break;
      case For.Answer:
        if (b.answer !== Answer.Once && b.answer !== Answer.Always) throw bad('answer is once or always');
        if (!v.pendingRequest(b.request ?? '')) throw notFound('no such request (answered or expired)', Subject.Request);
        pu = { for: For.Answer, request: b.request!, answer: b.answer };
        break;
      case For.Register: {
        const { open: o, byProof } = v.sessionKind(c, true);
        if (!o || byProof) v.refusePassphraseSession(c, o);
        pu = { for: For.Register };
        break;
      }
      case For.Reveal:
      case For.Change:
        if (!s.get(b.request ?? '')) throw notFound('no such variable');
        pu = { for: b.for, request: b.request! };
        break;
      default:
        throw bad('for is session, answer, register, reveal or change');
    }
    const { origin, rpId } = v.originOf(c);
    // The vault's state and the nonce come together.
    const out: ProofChallenge = await v.keyMu.run(async () => {
      const st = s.status();
      const credentials: string[] = [];
      if (pu.for === For.Session && st.mode === MODE_PASSPHRASE && st.locked) {
        const prf: Record<string, string> = {};
        let desktop = false;
        for (const e of s.unlockEntries()) {
          if (e.kind === UNLOCK_PRF && origin && e.prf?.origin === origin && e.prf.rpId === rpId) {
            const id = b64url(unb64(e.prf.credential));
            credentials.push(id);
            prf[id] = b64url(unb64(e.prf.salt));
          } else if (isDesktop(e)) desktop = v.desktopCan(c);
        }
        const [nonce] = v.gate.issue(pu, true, v.nonceSessionKey(c));
        return { nonce, rpId, credentials, desktop, ttl: PROOF_TTL / 1000, prf };
      }
      const g = await s.guard();
      let desktop = false;
      for (const a of g.authenticators ?? []) {
        if (a.kind === KIND_WEBAUTHN && origin && a.origin === origin) credentials.push(b64url(unb64(a.credential)));
        else if (a.kind === KIND_DESKTOP) desktop = v.desktopCan(c);
      }
      const [nonce, n] = v.gate.issue(pu, false, v.nonceSessionKey(c));
      return {
        nonce,
        rpId,
        credentials,
        desktop,
        ttl: PROOF_TTL / 1000,
        ...(pu.for === For.Register ? { prfSalt: b64url(n.prfSalt!) } : {}),
      };
    });
    return c.json(out);
  });

  // What a nonce is for, for the desktop app's shell only: it shows that
  // in the system's prompt, whatever the page said.
  api.get('/proof/:nonce', async (c) => {
    const n = v.gate.peek(c.req.param('nonce'));
    if (!n || !v.desktopCan(c) || !v.nonceSessionMatches(c, n)) throw notFound('no such nonce');
    const pu = n.purpose;
    const out: Record<string, unknown> = { for: pu.for, answer: pu.answer ?? '' };
    if (pu.for === For.Reveal || pu.for === For.Change) out.name = pu.request;
    if (pu.for === For.Answer) {
      const req = v.pendingRequest(pu.request ?? '');
      if (!req) throw notFound('no such request (answered or expired)', Subject.Request);
      // The label is the user's name for the machine, which programs can
      // change; the target (an ssh machine's address) is beside it.
      const m = ctx.machines.get(req.m);
      out.request = { id: req.id, machine: m?.label ?? req.m, target: m?.target ?? '', tool: req.tool, names: req.names };
    }
    if (pu.for === For.Session && n.locked) out.unlock = v.desktopEntries(open());
    if (pu.for === For.Register) out.register = { challenge: b64url(n.register!) };
    return c.json(out);
  });

  // Adds an authenticator in a session the passphrase opened, with the
  // passphrase again and a register proof, and wraps the key for it.
  const addSchema = z.object({
    kind: z.string().default(''),
    label: z.string().default(''),
    passphrase: z.string().default(''),
    nonce: z.string().default(''),
    mac: z.string().default(''),
    relay: z.string().default(''),
    clientDataJSON: str,
    authenticatorData: str,
    publicKey: str,
    alg: z.number().int().nullish(),
    assertion: proof.nullish(),
    prf: z.string().default(''),
  });
  api.post('/authenticators', ctx.mutating('authenticator_add'), gatedPassphrase, async (c) => {
    const s = open();
    const b = await body(c, addSchema, 64 << 10);
    const label = b.label.trim();
    if ([...label].length > 64 || (b.kind !== KIND_WEBAUTHN && b.kind !== KIND_DESKTOP))
      throw bad('kind is webauthn or desktop, with a label of at most 64 characters');
    c.var.audit.kind = b.kind;
    let output: Buffer = Buffer.alloc(0);
    if (b.kind === KIND_WEBAUTHN) {
      if (!b.prf)
        throw new Fail('prf_required', 400, "the credential's PRF output is needed: a credential without PRF cannot unlock the vault");
      output = unb64url(b.prf);
      if (output.length !== 32) throw bad('prf is 32 bytes, base64url');
    }
    try {
      await v.passphraseChecked(c, s, b.passphrase);
      const want: Purpose = { for: For.Register };
      const n = v.gate.take(b.nonce, want, false);
      if (!n) v.refuseProof(c, proofError(), want);
      const a: Authenticator = { id: randomBytes(8).toString('hex'), kind: b.kind, label, created: formatRFC3339(v.now()) };
      if (b.kind === KIND_DESKTOP) {
        const mac = /^(?:[0-9a-fA-F]{2})*$/.test(b.mac) ? Buffer.from(b.mac, 'hex') : null;
        const verifier = v.desktopVerifier(c);
        if (!mac || !verifier || !v.nonceSessionMatches(c, n) || !verifier.proof(proofMessage(b.nonce, want), mac))
          v.refuseProof(c, proofError(), want);
        await v.addDesktop(c, s, a, b.nonce, b.relay, n, b.passphrase);
      } else {
        const { origin, rpId } = v.originOf(c);
        if (!origin)
          throw new Fail(
            'webauthn_origin',
            400,
            "a WebAuthn credential is added from the UI's own address by name: http://localhost on the hub's port, or the reverse proxy's",
          );
        const e = { challenge: n.challenge, origin, rpId };
        const spki = unb64url(b.publicKey);
        let count: number;
        let cred: Buffer;
        try {
          cred = verifyRegistration(unb64url(b.clientDataJSON), unb64url(b.authenticatorData), e);
          if (!b.assertion || !unb64url(b.assertion.credential).equals(cred)) throw new Error('assertion of another credential');
          count = await verifyAssertion(b.alg ?? 0, spki, assertionOf(b.assertion), e);
        } catch {
          return v.refuseProof(c, proofError(), want);
        }
        Object.assign(a, { origin, rpId, credential: cred.toString('base64'), alg: b.alg, publicKey: spki.toString('base64') });
        if (count) a.signCount = count;
        // The authenticator and its entry are one step for a lock.
        const before = s.unlockEntries();
        let err: unknown = null;
        await v.keyMu.run(async () => {
          try {
            // A credential once: added again, it replaces itself.
            await s.updateGuard((g) => {
              g.authenticators = [
                ...(g.authenticators ?? []).filter(
                  (o) => !(o.kind === a.kind && o.origin === a.origin && unb64(o.credential).equals(cred)),
                ),
                a,
              ];
            });
          } catch (x) {
            err = x;
            return;
          }
          try {
            await opts.addStep?.();
            await s.addPRF(a.id, origin, rpId, cred, n.prfSalt!, output, b.passphrase);
          } catch (x) {
            // Without its unlock entry it is not added.
            err = x;
            await v.dropAuthenticator(s, a.id);
          }
        });
        // The entry of the credential it replaced went with it.
        v.auditRemovedSince(c, s, before, 'orphan');
        if (err) throw err;
        c.var.audit.authenticator = a.id;
      }
    } finally {
      output.fill(0);
    }
    v.changed();
    return c.json({ guard: await v.guardState(c, s, true) });
  });

  // Removes an authenticator; its unlock entries go in the same write.
  api.delete('/authenticators/:id', ctx.mutating('authenticator_delete'), gatedPassphrase, async (c) => {
    const s = open();
    const id = c.req.param('id');
    let found = false;
    const before = s.unlockEntries();
    await s.updateGuard((g) => {
      found = !!g.authenticators?.some((a) => a.id === id);
      g.authenticators = g.authenticators?.filter((a) => a.id !== id);
    });
    if (!found) throw notFound('no such authenticator', Subject.Authenticator);
    v.auditRemovedSince(c, s, before, 'orphan');
    v.changed();
    return c.json({ guard: await v.guardState(c, s, true) });
  });

  // Sets the rule that every Allow needs a proof made for it. Ending it
  // takes the passphrase with the request: the page's session, which a
  // program driving the page has too, would end the rule that stands
  // against such a program.
  api.post('/guard', ctx.mutating('guard'), gatedPassphrase, async (c) => {
    const s = open();
    const b = await body(c, z.object({ verifyEachAllow: z.boolean().nullish(), passphrase: str }), 64 << 10);
    if (typeof b.verifyEachAllow !== 'boolean') throw bad('verifyEachAllow is true or false');
    c.var.audit.verifyEachAllow = b.verifyEachAllow;
    await s.updateGuard(
      (g) => {
        g.verifyEachAllow = b.verifyEachAllow!;
      },
      async (sv, strict) => {
        const { open: sessOpen, byProof } = v.sessionKind(c, false);
        if (!sessOpen || byProof) v.refusePassphraseSession(c, sessOpen);
        if (!b.verifyEachAllow && strict && !(await v.verifiedWith(c, sv, { passphrase: opt(b.passphrase) }, { for: '' })))
          throw new Fail('wrong_passphrase', 403, "the vault's passphrase is needed to end the rule");
      },
    );
    v.changed();
    return c.json({ guard: await v.guardState(c, s, true) });
  });

  // Exempts an app on machines: a lasting grant across every variable,
  // so it takes the passphrase again with the request.
  api.post('/exempt', ctx.mutating('exempt_add'), gatedPassphrase, async (c) => {
    const s = open();
    const b = await body(c, z.object({ app: z.string().default(''), machines: z.array(z.string()).nullish(), passphrase: str }), 16 << 10);
    const machines = b.machines ?? [];
    if (!machines.length || machines.length > MAX_EXEMPTIONS) throw bad('1 to 64 machines');
    const bad_ = checkApp(b.app);
    if (bad_) throw bad_;
    for (const m of machines)
      if (!m || m === ALL_MACHINES || !ctx.machines.get(m)) throw new Fail('unknown_machine', 400, `no machine ${clip(m, 64)}`);
    Object.assign(c.var.audit, { app: b.app, machines });
    await v.passphraseAgain(c, s, opt(b.passphrase));
    const now = formatRFC3339(v.now());
    await s.updateGuard((g) => {
      for (const m of machines)
        if (!g.exempt?.some((e) => e.machine === m && e.app === b.app))
          g.exempt = [...(g.exempt ?? []), { id: randomBytes(8).toString('hex'), machine: m, app: b.app, created: now }];
    });
    v.changed();
    return c.json({ guard: await v.guardState(c, s, true) });
  });

  api.delete('/exempt/:id', ctx.mutating('exempt_delete'), gatedPassphrase, async (c) => {
    const s = open();
    const id = c.req.param('id');
    let found = false;
    await s.updateGuard((g) => {
      const e = g.exempt?.find((x) => x.id === id);
      if (e) {
        found = true;
        Object.assign(c.var.audit, { app: e.app, machine: e.machine });
      }
      g.exempt = g.exempt?.filter((x) => x.id !== id);
    });
    if (!found) throw notFound('no such exemption', Subject.Exemption);
    v.changed();
    return c.json({ guard: await v.guardState(c, s, true) });
  });
}
