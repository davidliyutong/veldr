// The vault's hub side: the store (store.ts) behind the pages' routes
// (hub.ts) and the requests of the MCP servers on machines (op vault).
//
// One gate stands before everything that reads a value or lets one be read,
// for every caller, the hub host's own programs included: a machine's MCP
// server gets a value only for a variable that lists it, with the user's
// approval, or for an app the user exempted there; the pages' approvals,
// reveals and changes need a vault session, which a page gets only with the
// passphrase or an authenticator's proof, so a program that calls the
// hub's API cannot approve its own request or read a value. A lock forgets
// the key; the passphrase, or an authenticator that keeps it wrapped,
// unlocks again. docs/features/30-variable-vault.md has the design.
import { performance } from 'node:perf_hooks';
import { dirname, basename, join } from 'node:path';
import { Fail } from '#kernel/fail.ts';
import type { FeatureContext } from '#kernel/feature.ts';
import type { Client, Ctx } from '#kernel/http/env.ts';
import type { AgentStream } from '#kernel/machines/transport/session.ts';
import { defaultRedactor } from '#shared/lib/redact.ts';
import { formatRFC3339 } from '#shared/lib/times.ts';
import type { Header, VaultProcess, VaultRequest, VaultResponse, VaultRun } from '#shared/proto/agentproto/index.ts';
import { hubDBBeside, type Access } from './accesslog.ts';
import { WorkerAccessLog } from './accesslog-worker.ts';
import { isCode, Mutex, Subject, VaultError } from './crypto.ts';
import { desktopOf, type Desktop } from './desktop.ts';
import { Gate, since, type Nonce, type Purpose, type Stamp } from './gate.ts';
import { AccessRecorder, forgetMachine, workspaceEnv } from './ops/access.ts';
import {
  addDesktop,
  auditRemoved,
  auditRemovedSince,
  checkProof,
  checkProofWith,
  desktopCan,
  desktopEntries,
  desktopVerifier,
  dropAuthenticator,
  guardState,
  markUsed,
  nonceSessionKey,
  nonceSessionMatches,
  originOf,
  removeEntry,
  unlockState,
  unlockWith,
} from './ops/proof.ts';
import { PendingRequests } from './ops/requests.ts';
import { sshSecrets, type SSHSecrets } from './ops/ssh.ts';
import {
  LOCK_CHECK_EVERY,
  ProofError,
  route,
  SESSION_HEADER,
  shorter,
  type Fresh,
  type Pending,
  type PendingRequest,
  type ProofBody,
  type UnlockBody,
  type UnlockResult,
  type VaultHost,
  type VaultOptions,
  type WorkspaceEnvResult,
} from './ops/types.ts';
import { MODE_PASSPHRASE, OpenError, Store, type Authenticator, type StoreVerifier, type Window } from './store.ts';
import type { UnlockEntry } from './unlock.ts';

export {
  Answer,
  assertionOf,
  clip,
  For,
  MAX_NAMES,
  ProofError,
  proofError,
  SESSION_HEADER,
  shorter,
  type Fresh,
  type PendingRequest,
  type ProofBody,
  type UnlockBody,
  type UnlockResult,
  type VaultOptions,
  type WorkspaceEnvResult,
} from './ops/types.ts';

export class Vault {
  readonly ctx: FeatureContext;
  readonly o: VaultOptions;
  readonly desktop: Desktop | undefined;
  readonly gate: Gate;
  /** Installing or dropping the key is one step with its sessions: an
   * unlock and the session it opens, a lock and the end of every session. */
  readonly keyMu = new Mutex();
  readonly #host: VaultHost;
  readonly #requests: PendingRequests;
  readonly #access: AccessRecorder;
  #store: Store | undefined;
  #alog: WorkerAccessLog | undefined;
  /** The auto-lock: the last use, the timer while unlocked, and the most
   * this unlock lasts without use (undefined: the setting's). */
  #lastUse: Stamp | null = null;
  #lockTimer: ReturnType<typeof setTimeout> | null = null;
  #lockCap: number | undefined;
  #fileWork = false;
  #stopped = false;
  #disposeVerifyKey?: () => void;
  readonly #secretDisposers = new Set<() => void>();

  constructor(ctx: FeatureContext, o: VaultOptions) {
    this.ctx = ctx;
    this.o = o;
    this.desktop = desktopOf(o.verifyKey ?? '');
    if (o.verifyKey) this.#disposeVerifyKey = defaultRedactor.register(o.verifyKey, 'vault:verifyKey');
    const start = performance.now();
    const mono = o.mono ?? (() => performance.now() - start);
    this.gate = new Gate(() => ({ wall: this.now().getTime(), mono: mono() }));
    this.#host = {
      ctx,
      o,
      desktop: this.desktop,
      gate: this.gate,
      keyMu: this.keyMu,
      now: () => this.now(),
      open: () => this.open(),
      accessLog: () => this.accessLog(),
      approvalTimeout: () => this.approvalTimeout(),
      passphraseDays: () => this.passphraseDays(),
      runLimits: () => this.runLimits(),
      changed: () => this.changed(),
      audit: (c, event, fields) => this.audit(c, event, fields),
      touch: () => this.touch(),
      refuseProof: (c, e, p) => this.refuseProof(c, e, p),
      record: (c, event, rec) => this.record(c, event, rec),
      registerSecret: (value, tag) => {
        if (this.#stopped) return;
        this.#secretDisposers.add(defaultRedactor.register(value, tag));
      },
    };
    this.#requests = new PendingRequests(this.#host);
    this.#access = new AccessRecorder(this.#host);
  }

  now(): Date {
    return this.o.store?.now?.() ?? new Date();
  }

  // ---- the store and the settings

  /** The vault's file: the option, or vault.json beside the settings
   * file; "" when the hub keeps none. */
  path(): string {
    if (this.o.path) return this.o.path;
    const sp = this.ctx.settings.path;
    return sp ? join(dirname(sp), basename(sp).replace('settings', 'vault')) : '';
  }

  /** The store, opened at its first use; a file that does not open is 503
   * with its code and is tried again at the next use. */
  open(): Store {
    if (this.#store) return this.#store;
    const path = this.path();
    if (!path) throw new Fail('unavailable', 503, 'the vault has no file (the hub keeps no settings)');
    try {
      this.#store = Store.open(path, this.o.store);
    } catch (e) {
      const oe = e instanceof OpenError ? e : new OpenError('failed', String(e));
      this.ctx.logger(`vault: ${oe.message}`);
      throw new Fail(oe.code, 503, oe.message);
    }
    return this.#store;
  }

  accessLog(): WorkerAccessLog {
    this.#alog ??= new WorkerAccessLog({ db: hubDBBeside(this.path()), logger: this.ctx.logger, ...this.o.accessLog });
    return this.#alog;
  }

  /** A number setting, def without it, kept within lo and hi. */
  #setting(key: string, def: number, lo: number, hi: number): number {
    let v = def;
    try {
      const n = this.ctx.settings.number(key as never);
      if (typeof n === 'number' && Number.isFinite(n)) v = n;
    } catch {
      // not a setting of these settings
    }
    return Math.min(Math.max(v, lo), hi);
  }

  approvalTimeout(): number {
    return this.o.approvalTimeoutMs ?? this.#setting('vault.approvalTimeout', 60, 10, 600) * 1000;
  }

  sessionLimits(): { idle: number; most: number } {
    return {
      idle: this.#setting('vault.sessionIdle', 30, 1, 240) * 60_000,
      most: this.#setting('vault.sessionMax', 12, 1, 24) * 3600_000,
    };
  }

  /** vault.passphraseDays: the store takes at most the days it sealed with
   * the passphrase, so the setting shortens the window, never lengthens it. */
  passphraseDays(): number {
    return this.#setting('vault.passphraseDays', 14, 1, 90);
  }

  /** The window a passphrase checked now opens, with the auto-lock an
   * unlock by an authenticator within it may have at most. */
  window(autoLockMs: number): Window {
    return { days: this.passphraseDays(), autoLockMs };
  }

  autoLockSetting(): number {
    return this.o.autoLockMs ?? this.#setting('vault.autoLock', 60, 0, 1440) * 60_000;
  }

  /** How long the vault stays unlocked unused (0: never): the setting's
   * time, at most this unlock's cap. */
  autoLockAfter(): number {
    const after = this.autoLockSetting();
    return this.#lockCap === undefined ? after : shorter(after, this.#lockCap);
  }

  runLimits(): VaultRun {
    return {
      timeout: this.#setting('vault.runTimeout', 120, 5, 3600),
      max_timeout: this.#setting('vault.runMaxTimeout', 600, 5, 3600),
      max_output: this.#setting('vault.runOutput', 64, 4, 1024) * 1024,
    };
  }

  /** Tells the pages to load the vault again. */
  changed(): void {
    this.ctx.broadcast({ type: 'changed' });
  }

  /** Reconciles external disk edits to `vault.json` while locked and notifies
   * open pages so backup restores or external replacements reflect immediately. */
  async onExternalFileChange(): Promise<void> {
    if (this.#stopped) return;
    if (!this.#store) {
      this.changed();
      return;
    }
    try {
      if (await this.#store.reloadIfLocked()) this.changed();
    } catch {
      // File became unreadable on disk while locked: drop the cached Store so
      // open() reports the OpenError code, and notify pages.
      this.#store = undefined;
      this.changed();
    }
  }

  audit(c: Ctx | null, event: string, fields: Record<string, unknown>): void {
    this.ctx.audit.log(c ? c.var.who : null, event, fields);
  }

  // ---- sessions and the gate

  sessionKind(c: Ctx, use: boolean): { open: boolean; byProof: boolean } {
    const r = this.gate.session(c.req.header(SESSION_HEADER) ?? '', this.sessionLimits(), use);
    if (r.open && use) this.touch();
    return r;
  }

  newSession(epoch: number, byProof: boolean): string {
    return this.gate.open(epoch, this.sessionLimits(), byProof);
  }

  refuseSession(c: Ctx): never {
    this.audit(c, 'denied.vault_session', { route: route(c) });
    throw new Fail('vault_session', 401, "the vault's passphrase is needed (a vault session)");
  }

  /** A request that needs a session the passphrase opened. */
  refusePassphraseSession(c: Ctx, open: boolean): never {
    if (!open) this.refuseSession(c);
    this.audit(c, 'denied.vault_passphrase', { route: route(c) });
    throw new Fail('vault_passphrase', 401, "this needs a session opened with the vault's passphrase");
  }

  /** Reserves a passphrase check, or refuses with 429: wait after wrong
   * passphrases, busy while another check runs. Every reservation ends
   * with tried. */
  slowDown(c: Ctx): void {
    const r = this.gate.beginGuess(this.now().getTime());
    if (r.ok) return;
    c.header('Retry-After', String(Math.floor(r.wait / 1000) + 1));
    if (r.wait <= 0) throw new Fail('busy', 429, 'another passphrase is being checked; try again in a moment');
    throw new Fail('wait', 429, 'too many wrong passphrases; try again later');
  }

  tried(e: unknown, wrongCode = 'wrong_passphrase'): void {
    this.gate.tried(!e, isCode(e, wrongCode), this.now().getTime());
  }

  /** Checks a passphrase a request brought, which starts the window again
   * (of an unlocked vault), sealing this unlock's auto-lock with it;
   * slowed down as every check. */
  async passphraseChecked(c: Ctx, s: Store, passphrase: string): Promise<void> {
    this.slowDown(c);
    let e: unknown = null;
    try {
      await s.verify(passphrase, this.window(this.autoLockAfter()));
    } catch (x) {
      e = x;
    }
    this.tried(e);
    if (e) throw e;
  }

  async passphraseCheckedWith(c: Ctx, sv: StoreVerifier, passphrase: string): Promise<void> {
    this.slowDown(c);
    let e: unknown = null;
    try {
      await sv.verifyPassphrase(passphrase, this.window(this.autoLockAfter()));
    } catch (x) {
      e = x;
    }
    this.tried(e);
    if (e) throw e;
  }

  /** Whether every Allow is verified: the guard's rule, or a guard that
   * does not open (which cannot say the rule is off). */
  async strict(s: Store): Promise<boolean> {
    try {
      return !!(await s.guard()).verifyEachAllow;
    } catch (e) {
      return !isCode(e, 'vault_locked') && !isCode(e, 'no_passphrase');
    }
  }

  needFresh(c: Ctx): never {
    this.audit(c, 'denied.vault_proof', { route: route(c) });
    throw new Fail('vault_proof', 401, "every Allow is verified: an authenticator's proof or the vault's passphrase is needed");
  }

  /** A proof that does not hold (a store's error as it is). */
  refuseProof(c: Ctx, e: unknown, p: Purpose): never {
    this.audit(c, 'vault.proved', { ok: false, for: p.for });
    if (!(e instanceof ProofError)) throw e;
    throw new Fail('vault_proof', 401, "the proof does not hold; the vault's passphrase works");
  }

  /** What f brings for want: false when nothing; a refusal is thrown. */
  async verified(c: Ctx, s: Store, f: Fresh, want: Purpose): Promise<boolean> {
    if (f.proof) {
      let kind: string;
      try {
        kind = await this.checkProof(c, s, f.proof, want);
      } catch (e) {
        this.refuseProof(c, e, want);
      }
      this.audit(c, 'vault.proved', { ok: true, for: want.for, kind });
      this.touch();
      return true;
    }
    if (f.passphrase) {
      const st = s.status();
      if (st.mode !== MODE_PASSPHRASE || st.locked) throw new VaultError('vault_locked', 'the vault is locked');
      await this.passphraseChecked(c, s, f.passphrase);
      this.touch();
      return true;
    }
    return false;
  }

  /** Lock-held variant of verified() for atomic policy checks inside Store.#mu. */
  async verifiedWith(c: Ctx, sv: StoreVerifier, f: Fresh, want: Purpose): Promise<boolean> {
    if (f.proof) {
      let kind: string;
      try {
        kind = await this.checkProofWith(c, sv, f.proof, want);
      } catch (e) {
        this.refuseProof(c, e, want);
      }
      this.audit(c, 'vault.proved', { ok: true, for: want.for, kind });
      this.touch();
      return true;
    }
    if (f.passphrase) {
      const st = sv.status();
      if (st.mode !== MODE_PASSPHRASE || st.locked) throw new VaultError('vault_locked', 'the vault is locked');
      await this.passphraseCheckedWith(c, sv, f.passphrase);
      this.touch();
      return true;
    }
    return false;
  }

  /** The passphrase again with a request that lets more out than a session
   * decides alone: none is 403 passphrase_required. */
  async passphraseAgain(c: Ctx, s: Store, passphrase: string | null | undefined): Promise<void> {
    if (await this.verified(c, s, { passphrase }, { for: '' })) return;
    this.audit(c, 'denied.passphrase_required', { route: route(c) });
    throw new Fail('passphrase_required', 403, "this needs the vault's passphrase with the request");
  }

  // ---- proofs and authenticators

  originOf(c: Ctx): { origin: string; rpId: string } {
    return originOf(c);
  }

  desktopVerifier(c: Ctx): Desktop | undefined {
    return desktopVerifier(this.#host, c);
  }

  nonceSessionKey(c: Ctx): string | undefined {
    return nonceSessionKey(c);
  }

  nonceSessionMatches(c: Ctx, n: Nonce): boolean {
    return nonceSessionMatches(c, n);
  }

  desktopCan(c: Ctx): boolean {
    return desktopCan(this.#host, c);
  }

  checkProof(c: Ctx, s: Store, pb: ProofBody, want: Purpose): Promise<string> {
    return checkProof(this.#host, c, s, pb, want);
  }

  checkProofWith(c: Ctx, sv: StoreVerifier, pb: ProofBody, want: Purpose): Promise<string> {
    return checkProofWith(this.#host, c, sv, pb, want);
  }

  used(s: Store, id: string, count?: number): Promise<void> {
    return markUsed(this.#host, s, id, count);
  }

  guardState(c: Ctx, s: Store, full: boolean): Promise<Record<string, unknown> | null> {
    return guardState(this.#host, c, s, full);
  }

  unlockState(c: Ctx, s: Store): { ways: string[]; due: string } {
    return unlockState(this.#host, c, s);
  }

  // ---- unlocking and automatic lock

  /** What follows an unlock of a locked vault, with the key's lock held:
   * the auto-lock's cap (sealed: the time sealed with the window, 0 for the
   * passphrase) and the end of the nonces issued while locked. */
  unlocked(sealedMs: number): void {
    this.#lockCap = shorter(this.autoLockSetting(), sealedMs);
    this.gate.dropLockedNonces();
    if (this.ctx.enabledFor('desktop')) {
      for (const e of this.#store?.listSSH() ?? []) {
        const m = this.ctx.machines.get(e.machine);
        if (m?.state().status === 'auth_required') queueMicrotask(() => m.wake());
      }
    }
  }

  #clearReleasedSecrets(): void {
    for (const dispose of this.#secretDisposers) dispose();
    this.#secretDisposers.clear();
  }

  /** Locks the vault, with the key's lock held: the key, every session and
   * nonce, and the unlock's cap go. */
  async lockStore(s: Store): Promise<void> {
    await s.lock();
    this.gate.endAll();
    this.#clearReleasedSecrets();
    this.#lockCap = undefined;
  }

  // ---- the automatic lock: a use is an unlock, a page's action through
  // the gate, a value released to a machine; lists and refusals are not.

  touch(): void {
    this.#lastUse = this.gate.at();
    if (!this.#lockTimer) this.#armAutoLock(0);
  }

  #armAutoLock(wait: number): void {
    const every = this.o.lockCheckMs ?? LOCK_CHECK_EVERY;
    if (wait <= 0 || wait > every) wait = every;
    if (this.#lockTimer || this.#stopped) return;
    this.#lockTimer = setTimeout(() => void this.#autoLock(), wait);
  }

  #idle(): number {
    return this.#lastUse ? since(this.#lastUse, this.gate.at()) : Infinity;
  }

  async #autoLock(): Promise<void> {
    this.#lockTimer = null;
    const s = this.#store;
    if (!s || s.status().locked) return;
    const after = this.autoLockAfter();
    if (after <= 0 || this.#idle() < after) {
      this.#armAutoLock(after > 0 ? after - this.#idle() : 0);
      return;
    }
    // As a lock does: after a check that runs; a use meanwhile keeps it.
    const locked = await this.keyMu.run(async () => {
      if (this.#idle() < after || s.status().locked) return false;
      await this.lockStore(s);
      return true;
    });
    if (!locked) {
      if (!s.status().locked) this.#armAutoLock(after - this.#idle());
      return;
    }
    this.audit(null, 'vault.locked', { reason: 'idle', minutes: after / 60_000 });
    this.changed();
  }

  /** What the pages show of the auto-lock: its time and the setting's
   * (seconds; 0 never), and while unlocked when it will lock unused. */
  autoLockState(s: Store): Record<string, unknown> {
    const after = this.autoLockAfter();
    const st = s.status();
    const out: Record<string, unknown> = { after: after / 1000, setting: this.autoLockSetting() / 1000 };
    if (!st.locked && !st.setup && after > 0 && this.#lastUse) {
      const now = this.gate.at();
      out.lockAt = formatRFC3339(new Date(Math.floor((now.wall + after - since(this.#lastUse, now)) / 1000) * 1000));
    }
    return out;
  }

  // ---- unlock entries

  auditRemoved(c: Ctx, id: string, kind: string, reason: string): void {
    auditRemoved(this.#host, c, id, kind, reason);
  }

  auditRemovedSince(c: Ctx, s: Store, before: UnlockEntry[], reason: string): void {
    auditRemovedSince(this.#host, c, s, before, reason);
  }

  desktopEntries(s: Store): Array<Record<string, unknown>> {
    return desktopEntries(s);
  }

  unlockWith(c: Ctx, s: Store, ub: UnlockBody): Promise<UnlockResult> {
    return unlockWith(this.#host, c, s, ub);
  }

  removeEntry(s: Store, res: UnlockResult, reason: string): Promise<void> {
    return removeEntry(this.#host, s, res, reason);
  }

  addDesktop(c: Ctx, s: Store, a: Authenticator, nonce: string, relay: string, n: Nonce, passphrase: string): Promise<void> {
    return addDesktop(this.#host, c, s, a, nonce, relay, n, passphrase);
  }

  dropAuthenticator(s: Store, id: string): Promise<void> {
    return dropAuthenticator(this.#host, s, id);
  }

  // ---- the requests of machines

  serveAgent(machine: string, conn: AgentStream, h: Header): Promise<void> {
    return this.#requests.serveAgent(machine, conn, h);
  }

  handle(m: string, req: VaultRequest, process: VaultProcess[], gone: AbortSignal): Promise<VaultResponse> {
    return this.#requests.handle(m, req, process, gone);
  }

  ask(m: string, req: VaultRequest, names: string[], process: VaultProcess[], gone: AbortSignal): Promise<string> {
    return this.#requests.ask(m, req, names, process, gone);
  }

  resolve(p: Pending, answer: string): boolean {
    return this.#requests.resolve(p, answer);
  }

  answerRequest(id: string, answer: string): PendingRequest | undefined {
    return this.#requests.answerRequest(id, answer);
  }

  pendingRequest(id: string): PendingRequest | undefined {
    return this.#requests.pendingRequest(id);
  }

  pending(): PendingRequest[] {
    return this.#requests.pending();
  }

  // ---- the access log, audit and workspace env

  record(c: Ctx | null, event: string, rec: Omit<Access, 'id'>): Promise<boolean> {
    return this.#access.record(c, event, rec);
  }

  pageAccess(c: Ctx, tool: string, names: string[], result: string): Omit<Access, 'id'> {
    return this.#access.pageAccess(c, tool, names, result);
  }

  failLog(): never {
    return this.#access.failLog();
  }

  // ---- export and import: one file's key derivation at a time

  async fileWork<T>(c: Ctx, fn: () => Promise<T>): Promise<T> {
    if (this.#fileWork) {
      c.header('Retry-After', '1');
      throw new VaultError('busy', 'another file is being encrypted or read; try again in a moment', {
        subject: Subject.File,
        status: 429,
      });
    }
    this.#fileWork = true;
    try {
      return await fn();
    } finally {
      this.#fileWork = false;
    }
  }

  // ---- saved ssh sign-in secrets, for the machines feature (ops/ssh.ts)

  sshSecrets(): SSHSecrets {
    return sshSecrets(this.#host);
  }

  // ---- a removed machine: an id that comes back asks again

  forgetMachine(id: string): Promise<void> {
    return forgetMachine(this.#host, id);
  }

  /** Ends the timers (the hub stops). */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#disposeVerifyKey?.();
    this.#disposeVerifyKey = undefined;
    this.#clearReleasedSecrets();
    if (this.#lockTimer) clearTimeout(this.#lockTimer);
    this.#lockTimer = null;
    this.#access.stop();
    await this.#alog?.close();
  }

  workspaceEnv(machine: string, workspace: string, source: 'terminal' | 'chat', client: Client): Promise<WorkspaceEnvResult> {
    return workspaceEnv(this.#host, machine, workspace, source, client);
  }
}
