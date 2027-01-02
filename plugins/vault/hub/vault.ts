import type { manifest } from '../manifest.gen.ts';
type Context = PluginContext<typeof manifest>;
// The vault's hub side: the store (store.ts) behind the pages' routes
// (index.ts) and the requests of the MCP servers on machines (op vault).
//
// Once unlocked (with the master passphrase or a registered biometric unlock
// entry), paired clients and machines can use the vault directly until it
// locks (manually or after vault.autoLock of inactivity). Every value release
// commits a durable access log record first (failing closed on log failure).
// docs/features/30-variable-vault.md has the design.
import { SerialQueue } from '../../../backend/plugin-api/async.ts';
import { VaultCode, type AutoLock } from '../shared/contract.ts';
import { performance } from 'node:perf_hooks';
import { dirname, basename, join } from 'node:path';
import { Fail } from '../../../backend/plugin-api/errors.ts';
import type { PluginContext } from '../../../backend/plugin-api/plugin.ts';
import type { Ctx } from '../../../backend/plugin-api/http.ts';
import type { AgentStream } from '../../../backend/plugin-api/machines.ts';
import { defaultRedactor } from '../../../backend/plugin-api/log.ts';
import { formatRFC3339 } from '../../../backend/plugin-api/async.ts';
import type { Header, VaultRun } from '../../../backend/plugin-api/agentproto.ts';
import { hubDBBeside, Result, type Access } from './accesslog.ts';
import { WorkerAccessLog } from './accesslog-worker.ts';
import { isCode, Subject, VaultError } from './crypto.ts';
import { desktopOf, type Desktop } from './desktop.ts';
import { Gate, since, type Nonce, type Purpose, type Stamp } from './gate.ts';
import { AccessRecorder, commitRelease, forgetMachine, workspaceEnv, type ReleaseOutcome } from './ops/access.ts';
import {
  addDesktop,
  auditRemoved,
  auditRemovedSince,
  desktopCan,
  desktopEntries,
  desktopVerifier,
  dropAuthenticator,
  guardState,
  nonceSessionKey,
  nonceSessionMatches,
  originOf,
  removeEntry,
  unlockState,
  unlockWith,
} from './ops/proof.ts';
import { serveAgentRequest } from './ops/requests.ts';
import { sshSecrets } from './ops/ssh.ts';
import type { SSHSecrets } from '../../machines/hub/contract.ts';
import {
  LOCK_CHECK_EVERY,
  ProofError,
  shorter,
  type UnlockBody,
  type UnlockResult,
  type VaultHost,
  type VaultOptions,
  type WorkspaceEnvResult,
} from './ops/types.ts';
import { MODE_PASSPHRASE, OpenError, Store, type Authenticator, type Window } from './store.ts';
import type { UnlockEntry } from './unlock.ts';

export {
  assertionOf,
  clip,
  For,
  MAX_NAMES,
  ProofError,
  proofError,
  shorter,
  type ProofBody,
  type UnlockBody,
  type UnlockResult,
  type VaultOptions,
  type WorkspaceEnvResult,
} from './ops/types.ts';

export class Vault {
  readonly ctx: Context;
  readonly o: VaultOptions;
  readonly desktop: Desktop | undefined;
  readonly gate: Gate;
  /** Serializes installing or dropping the master key with unlock/enroll steps. */
  readonly keyMu = new SerialQueue();
  readonly #host: VaultHost;
  readonly #access: AccessRecorder;
  #store: Store | undefined;
  #alog: WorkerAccessLog | undefined;
  /** Unlock state and monotonic generation counter; changed only in unlocked() and lockStore(). */
  #unlock: { readonly locked: true; readonly generation: number } | { readonly locked: false; readonly generation: number } = {
    locked: true,
    generation: 0,
  };
  /** The auto-lock: the last use, the timer while unlocked, and the most
   * this unlock lasts without use (undefined: the setting's). */
  #lastUse: Stamp | null = null;
  #lockTimer: ReturnType<typeof setTimeout> | null = null;
  #lockCap: number | undefined;
  #fileWork = false;
  #stopped = false;
  #disposeVerifyKey?: () => void;
  readonly #secretDisposers = new Set<() => void>();

  constructor(ctx: Context, o: VaultOptions) {
    this.ctx = ctx;
    this.o = o;
    this.desktop = desktopOf(o.verifyKey ?? '');
    const start = performance.now();
    const mono = o.mono ?? (() => performance.now() - start);
    this.gate = new Gate(() => ({ wall: this.now().getTime(), mono: mono() }));
    this.#host = {
      ctx,
      o,
      desktop: this.desktop,
      gate: this.gate,
      keyMu: this.keyMu,
      stopped: () => this.#stopped,
      now: () => this.now(),
      open: () => this.open(),
      accessLog: () => this.accessLog(),
      passphraseDays: () => this.passphraseDays(),
      runLimits: () => this.runLimits(),
      changed: () => this.changed(),
      audit: (c, event, fields) => this.audit(c, event, fields),
      touch: () => this.touch(),
      refuseProof: (c, e, p) => this.refuseProof(c, e, p),
      unlockGeneration: () => this.unlockGeneration(),
      record: (c, event, rec) => this.record(c, event, rec),
      registerSecret: (value, tag) => {
        if (this.#stopped) return;
        this.#secretDisposers.add(defaultRedactor.register(value, tag));
      },
    };
    this.#access = new AccessRecorder(this.#host);
  }

  start() {
    if (this.o.verifyKey) this.#disposeVerifyKey = defaultRedactor.register(this.o.verifyKey, 'vault:verifyKey');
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

  /** The active unlock generation, or null while locked. */
  unlockGeneration(): number | null {
    return this.ctx.signal.aborted || this.#unlock.locked ? null : this.#unlock.generation;
  }

  /** Standard 409 vault_locked failure for routes. */
  lockedFail(): Fail {
    return new Fail(Result.VaultLocked, 409, 'the vault is locked');
  }

  /** Throws 409 no_passphrase or 409 vault_locked when the store is not unlocked. */
  requireUnlocked(s: Store): void {
    const st = s.status();
    if (st.mode !== MODE_PASSPHRASE) throw new Fail('no_passphrase', 409, 'the vault has no passphrase yet');
    if (st.locked || this.#unlock.locked) throw this.lockedFail();
  }

  accessLog(): WorkerAccessLog {
    this.#alog ??= new WorkerAccessLog({
      db: hubDBBeside(this.path()),
      logger: this.ctx.logger,
      pool: this.ctx.host.stateWorkerPool,
      openWorker: this.ctx.host.worker,
      ...this.o.accessLog,
    });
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
    if (!this.ctx.signal.aborted) this.ctx.broadcast({ type: 'changed' });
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

  // ---- brute-force backoff and proof refusal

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

  /** Checks a passphrase a request brought (for authenticator enrollment),
   * which refreshes the biometric window and is slowed down as every check. */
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

  /** A proof that does not hold (a store's error as it is). */
  refuseProof(c: Ctx, e: unknown, p: Purpose): never {
    this.audit(c, 'vault.proved', { ok: false, for: p.for });
    if (!(e instanceof ProofError)) throw e;
    throw new Fail(VaultCode.Proof, 401, "the proof does not hold; the vault's passphrase works");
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

  guardState(c: Ctx, s: Store): Promise<Record<string, unknown> | null> {
    return guardState(this.#host, c, s);
  }

  unlockState(c: Ctx, s: Store): { ways: string[]; due: string } {
    return unlockState(this.#host, c, s);
  }

  // ---- unlocking and automatic lock

  /** What follows an unlock of a locked vault, with the key's lock held:
   * advances the unlock generation, sets the auto-lock's cap (sealed: the
   * time sealed with the window, 0 for the passphrase) and ends the nonces
   * issued while locked. */
  unlocked(sealedMs: number): void {
    this.#unlock = { locked: false, generation: this.#unlock.generation + 1 };
    this.#lockCap = shorter(this.autoLockSetting(), sealedMs);
    this.gate.dropLockedNonces();
    if (!this.ctx.signal.aborted) {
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

  /** Locks the vault, with the key's lock held: advances the generation so
   * in-flight releases stop immediately, then drops the key, every nonce,
   * released secrets and the unlock's cap. */
  async lockStore(s: Store): Promise<void> {
    this.#unlock = { locked: true, generation: this.#unlock.generation + 1 };
    await s.lock();
    this.gate.clearNonces();
    this.#clearReleasedSecrets();
    this.#lockCap = undefined;
  }

  // ---- the automatic lock: a use is an unlock, a page's mutating or release
  // action, or a value released to a machine; lists and refusals are not.

  touch(): void {
    this.#lastUse = this.gate.at();
    if (!this.#lockTimer) this.#armAutoLock(0);
  }

  #armAutoLock(wait: number): void {
    const every = this.o.lockCheckMs ?? LOCK_CHECK_EVERY;
    if (wait <= 0 || wait > every) wait = every;
    if (this.#lockTimer || this.#stopped) return;
    this.#lockTimer = setTimeout(() => {
      if (!this.ctx.signal.aborted) void this.ctx.run(() => this.#autoLock()).catch((e) => this.ctx.logger(e.message));
    }, wait);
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
  autoLockState(s: Store): AutoLock {
    const after = this.autoLockAfter();
    const st = s.status();
    const out: AutoLock = { after: after / 1000, setting: this.autoLockSetting() / 1000 };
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
    return serveAgentRequest(this.#host, machine, conn, h);
  }

  // ---- the access log, audit and workspace env

  record(c: Ctx | null, event: string, rec: Omit<Access, 'id'>): Promise<boolean> {
    const write = () => this.#access.record(c, event, rec);
    return this.o.record ? this.o.record(c, event, rec, write) : write();
  }

  commitRelease(gen: number | null, c: Ctx | null, event: string, rec: Omit<Access, 'id'>): Promise<ReleaseOutcome> {
    return commitRelease(this.#host, gen, c, event, rec);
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

  // ---- a removed machine: clear its workspace links and saved ssh secrets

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
    if (this.#store) await this.lockStore(this.#store);
    this.#access.stop();
    await this.#alog?.close();
  }

  workspaceEnv(machine: string, workspace: string, source: 'terminal' | 'chat'): Promise<WorkspaceEnvResult> {
    return workspaceEnv(this.#host, machine, workspace, source);
  }
}
