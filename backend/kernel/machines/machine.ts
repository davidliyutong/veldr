// One machine: keeps a session with its agent while it is enabled, dialing
// again with backoff when it fails, and serves the streams the agent opens
// towards the hub. It moves to another session of the machine, staying
// ready, when its node drains (another took over) or when the dial reached
// it through an older build and this one is in place (Dialed.upgraded).
import { Op, readLine, writeLine, type Header, type Reply } from '#shared/proto/agentproto/index.ts';
import { Reader } from '#shared/lib/streamio.ts';
import { retryDelay, Wake } from '#shared/lib/wait.ts';
import type { Logger } from '#shared/lib/log.ts';
import { classifySystemError } from '#shared/lib/syserr.ts';
import type { DiagnosticHub } from '../diagnostics/ring.ts';
import { offline } from '../fail.ts';
import { AuthRequiredError, SSHTimeoutError } from './transport/ssh.ts';
import { DeployCode, deployCode } from './transport/errors.ts';
import { closeStream, type AgentStream, type Session } from './transport/session.ts';
import {
  Unusable,
  createMachineState,
  transitionMachineConnection,
  validTarget,
  withMachineDeploy,
  withMachineReconnect,
  withMachineTransport,
  type Deploy,
  type HCState,
  type MachineConnectionState,
  type MachineErrorRecovery,
  type MachineReconnect,
  type Spec,
  type State,
  type UnusableCode,
} from './spec.ts';

/** A session with a machine's agent, as a dial made it. */
export interface Dialed {
  session: Session;
  /** "os/arch", "" when the dial does not know it. */
  platform: string;
  /** Resolves when the dial reached the machine through an older build and
   * this build is in place behind it: the machine dials again to move to
   * it. */
  upgraded?: Promise<void>;
}

/** Connects to the agent of a spec; progress reports what it is doing
 * (State.deploy). */
export type Dialer = (spec: Spec, signal: AbortSignal, progress: (d: Deploy) => void) => Promise<Dialed>;

/** Serves a stream the agent opened towards the hub, after its header. */
export type StreamHandler = (m: Machine, conn: AgentStream, h: Header) => void;

export interface Timing {
  /** The first wait after a failed dial; it doubles up to backoffMaxMs. */
  backoffMinMs: number;
  backoffMaxMs: number;
  /** The wait after ssh asked for the user (an interactive login ends it). */
  authRetryMs: number;
  /** The wait after a session ended. */
  sessionRetryMs: number;
  helloTimeoutMs: number;
  /** How long a session the machine moved from (its node was taken over)
   * stays open, so that what used it opens its streams on the new one. */
  drainGraceMs: number;
  /** How long an agent may take to send the header of a stream it opened. */
  headerTimeoutMs: number;
  /** How long a previously ready SSH machine (or one resumed after OS sleep)
   * auto-retries quickly on SSHTimeoutError (e.g. while a remote host reboots
   * or a VPN tunnel re-handshakes) before falling back to slow periodic
   * retries. */
  rebootRetryMs: number;
  /** Initial and maximum interval for slow periodic retries on SSHTimeoutError
   * once outside the fast recovery window. */
  timeoutRetryMinMs: number;
  timeoutRetryMaxMs: number;
  /** How long a post-resume liveness probe waits before tearing down a
   * half-open SSH session so it reconnects immediately. */
  resumeProbeTimeoutMs: number;
}

export const DEFAULT_TIMING: Timing = {
  backoffMinMs: 1000,
  backoffMaxMs: 120_000,
  authRetryMs: 30_000,
  sessionRetryMs: 1000,
  helloTimeoutMs: 30_000,
  drainGraceMs: 2000,
  headerTimeoutMs: 15_000,
  rebootRetryMs: 180_000,
  timeoutRetryMinMs: 15_000,
  timeoutRetryMaxMs: 120_000,
  resumeProbeTimeoutMs: 5_000,
};

const STABLE_SESSION_MS = 30_000;

/** How often the bytes of an upload are published at most (a new step is
 * published at once). */
export const DEPLOY_PUBLISH_MS = 250;

export interface MachineDeps {
  dial: Dialer;
  logger: Logger;
  /** Each new state. */
  publish: (st: State) => void;
  /** The handler of the agent's streams. */
  streams: () => StreamHandler | undefined;
  /** Whether the local machine has an agent here (not on Windows). */
  localSupported: boolean;
  timing?: Partial<Timing>;
  /** Optional bounded diagnostic ring buffer for structured dial & core error history. */
  diagnostics?: DiagnosticHub;
}

/** The session a machine serves; drained resolves when its node drains. */
interface Served {
  session: Session;
  drained: Promise<void>;
}

type RunPhase = 'idle' | 'running' | 'closed';

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class Machine {
  readonly id: string;
  readonly kind: Spec['kind'];
  /** An ssh machine's target as configured; "" for the local one. */
  readonly target: string;
  /** Why the machine is never dialed (Unusable); "" for the others. */
  readonly unusable: UnusableCode | '';

  private st: State;
  private runPhase: RunPhase = 'idle';
  private session: Session | null = null;
  private readyAt?: number;
  /** What the agent said of its ssh session in its last hello (not part of
   * State, which the pages see). */
  private ssh = '';
  private enabled: boolean;
  /** Ends the connection loop of an enabled machine. */
  private stopRun: AbortController | null = null;
  /** Ends the current dial / hello attempt when the user interrupts retries. */
  private attempt: AbortController | null = null;
  /** True after stop() until wake() or setEnabled(): parked for Retry/Disable. */
  private paused = false;
  /** Set by resume() (OS wake-from-sleep) to open a fresh fast-recovery window
   * on the next retry or timeout. */
  private resumeRecovery = false;
  /** Last error/failure seen in the current retry sequence, kept if stopped mid-dial. */
  private lastError?: string;
  private lastFailure?: string;
  private readonly retry = new Wake();
  private readonly enable = new Wake();
  private readonly deps: MachineDeps;
  private readonly timing: Timing;
  /** Active handoff notifier while serve() runs, used by upgradeSession(). */
  private handoff: ((next: Served) => void) | null = null;
  /** Asks serve() for a new session while the machine stays ready
   * (reconnect()); null while it cannot take one. */
  private renew: (() => void) | null = null;
  /** Superseded sessions waiting out drainGraceMs before closing. */
  private readonly draining = new Set<{ session: Session; timer: ReturnType<typeof setTimeout> }>();

  constructor(spec: Spec, deps: MachineDeps) {
    this.deps = deps;
    this.timing = { ...DEFAULT_TIMING, ...deps.timing };
    this.id = spec.id;
    this.kind = spec.kind;
    this.target = spec.target ?? '';
    this.enabled = spec.enabled;
    const unusable: UnusableCode | undefined =
      spec.kind === 'ssh' && !validTarget(this.target)
        ? Unusable.InvalidTarget
        : spec.kind === 'local' && !deps.localSupported
          ? Unusable.LocalUnsupported
          : undefined;
    this.unusable = unusable ?? '';
    this.st = createMachineState(spec, { unusable });
  }

  get label(): string {
    return this.st.label;
  }

  get local(): boolean {
    return this.kind === 'local';
  }

  /** The SSH_CONNECTION of the ssh session the agent runs in, as it last
   * reported it ("" when it did not). */
  get sshConnection(): string {
    return this.ssh;
  }

  /** The record of the machine as it is now. */
  spec(): Spec {
    return {
      id: this.id,
      label: this.st.label,
      kind: this.kind,
      ...(this.target ? { target: this.target } : {}),
      enabled: this.st.enabled,
    };
  }

  state(): State {
    return structuredClone(this.st);
  }

  get ready(): boolean {
    return this.st.status === 'ready';
  }

  /** Whether the machine has an agent session now. */
  get connected(): boolean {
    return this.session !== null;
  }

  private commit(next: State): void {
    this.st = next;
    this.deps.publish(this.state());
  }

  private transition(
    next: MachineConnectionState,
    opts?: Parameters<typeof transitionMachineConnection<NonNullable<State['info']>>>[2],
  ): void {
    this.commit(transitionMachineConnection(this.st, next, opts));
  }

  private recordDiagnosticError(level: 'warn' | 'error', err: unknown): void {
    if (!this.deps.diagnostics) return;
    const code = deployCode(err) ?? classifySystemError(err)?.code;
    const text = errorText(err);
    this.deps.diagnostics.record({
      source: 'machine',
      channel: `machine:${this.id}`,
      level,
      machineId: this.id,
      ...(code ? { code } : {}),
      message: `machine ${this.label}: ${text}`,
    });
  }

  /** Publishes what a dial is doing while the machine connects: a new step
   * at once, the bytes of the same step at most every DEPLOY_PUBLISH_MS;
   * nothing once the dial ended. */
  private deployProgress(): { report: (d: Deploy) => void; end: () => void } {
    let live = true;
    let last: Deploy | undefined;
    let at = 0;
    return {
      report: (d) => {
        if (!live || this.runPhase === 'closed' || this.st.status !== 'connecting') return;
        const now = performance.now();
        const done = d.total !== undefined && d.sent === d.total;
        if (last?.step === d.step && !done && now - at < DEPLOY_PUBLISH_MS) return;
        last = d;
        at = now;
        const next = withMachineDeploy(this.st, d);
        if (next) this.commit(next);
      },
      end: () => {
        live = false;
      },
    };
  }

  private publishError(err: unknown, recovery: MachineErrorRecovery): void {
    const text = errorText(err);
    const failure = deployCode(err);
    this.lastError = text;
    if (failure) this.lastFailure = failure;
    else this.lastFailure = undefined;
    this.transition({
      status: 'error',
      recovery,
      error: text,
      ...(failure ? { failure } : {}),
    });
    this.recordDiagnosticError('error', err);
  }

  private publishAuthRequired(err: unknown): void {
    const text = errorText(err);
    this.lastError = text;
    this.lastFailure = undefined;
    this.transition({ status: 'auth_required', error: text });
    this.recordDiagnosticError('warn', err);
  }

  /** Publishes the state of the hub's connection to the machine's
   * terminal core; undefined when the hub has none. */
  setHC(hc: HCState | undefined): void {
    if (JSON.stringify(hc) === JSON.stringify(this.st.hc)) return;
    if (hc?.state === 'error' && hc.code && hc.code !== 'no_core' && this.deps.diagnostics) {
      this.deps.diagnostics.record({
        source: 'machine',
        channel: `machine:${this.id}`,
        level: 'error',
        machineId: this.id,
        code: hc.code,
        message: `machine ${this.label}: terminal service error (${hc.code})`,
        ...(hc.error?.detail ? { detail: hc.error.detail } : {}),
      });
    }
    const next = { ...this.st, updated_at: Date.now() };
    if (hc) next.hc = { ...hc };
    else delete next.hc;
    this.commit(next);
  }

  /** Ends a backoff wait or paused state at once (manual Retry or after an
   * interactive authentication); a connected, disabled or shut-down machine is
   * not affected. */
  wake(): void {
    if (this.runPhase === 'closed' || this.connected || !this.enabled || this.unusable) return;
    this.paused = false;
    this.lastError = undefined;
    this.lastFailure = undefined;
    this.retry.wake();
  }

  /** Interrupts an in-flight dial or automatic retry wait, parking the machine
   * for manual Retry or Disable without disabling it. A connected, disabled or
   * shut-down machine is not affected. */
  stop(): void {
    if (this.runPhase === 'closed' || this.connected || !this.enabled || this.unusable) return;
    this.paused = true;
    this.resumeRecovery = false;
    this.attempt?.abort(new Error('stopped'));
    this.retry.wake();
  }

  /** Dials a new session for a ready machine (manual Reconnect), so that
   * what a connection reads when it starts (its transport) applies: it
   * stays ready on the current one meanwhile and moves to the new one as
   * when its node drains; a failed dial keeps the current one. State.reconnect
   * says how it goes. False when it is not ready or a reconnect is under
   * way. */
  reconnect(): boolean {
    const renew = this.renew;
    if (this.runPhase === 'closed' || !renew || this.st.status !== 'ready') return false;
    this.renew = null;
    const st = withMachineReconnect(this.st, 'running');
    if (st) this.commit(st);
    renew();
    return true;
  }

  /** Handles OS wake-from-sleep: probes an open SSH session immediately so a
   * half-open connection (e.g. a VPN tunnel re-handshaking after sleep) fails
   * fast and reconnects, or wakes a waiting retry into a fresh fast-recovery
   * window. Disabled, unusable, shut-down or user-stopped machines are not
   * affected. Returns true when probed or woken, false when skipped. */
  resume(): boolean {
    if (this.runPhase === 'closed' || !this.enabled || this.unusable || this.paused || this.kind !== 'ssh') return false;
    const sess = this.session;
    if (sess && !sess.closed) {
      this.resumeRecovery = true;
      void sess.probeLiveness(this.timing.resumeProbeTimeoutMs).then((alive) => {
        if (alive && this.session === sess) this.resumeRecovery = false;
      });
      return true;
    }
    this.resumeRecovery = true;
    this.retry.wake();
    return true;
  }

  /** The live agent session; fails offline without one. */
  live(): Session {
    if (!this.session) throw offline();
    return this.session;
  }

  /** Opens a stream with the agent (Session.open). */
  open(h: Header, opts?: Parameters<Session['open']>[1]): ReturnType<Session['open']> {
    return this.live().open(h, opts);
  }

  /** Opens a stream, returns the reply and closes the stream. */
  request(h: Header, opts?: Parameters<Session['request']>[1]): Promise<Reply> {
    return this.live().request(h, opts);
  }

  /** Performs a hitless live session handoff (e.g. Yamux -> QUIC) while staying
   * ready: replaces the active session, starts serving agent-opened streams on
   * next, publishes the new transport, and drains/closes the superseded session
   * after drainGraceMs without firing its lost callback. Returns false if the
   * machine is not ready or next is already closed. */
  upgradeSession(next: Session): boolean {
    const old = this.session;
    if (this.runPhase === 'closed' || !old || old.closed || old === next || next.closed || this.st.status !== 'ready' || !this.handoff) {
      return false;
    }
    const updated = withMachineTransport(this.st, this.kind === 'local' ? 'local' : next.transport);
    if (!updated) return false;
    old.suppressLost();
    this.session = next;
    const nextDrained = this.accept(next);
    this.commit(updated);
    this.deps.logger(`machine ${this.label}: upgraded transport to ${next.transport}`);
    this.scheduleDrain(old);
    this.handoff({ session: next, drained: nextDrained });
    return true;
  }

  private scheduleDrain(old: Session): void {
    old.markDraining();
    const entry = {
      session: old,
      timer: setTimeout(() => {
        this.draining.delete(entry);
        old.close();
      }, this.timing.drainGraceMs),
    };
    entry.timer.unref?.();
    this.draining.add(entry);
    void old.done().then(() => {
      clearTimeout(entry.timer);
      this.draining.delete(entry);
    });
  }

  private closeDraining(): void {
    for (const entry of [...this.draining]) {
      clearTimeout(entry.timer);
      this.draining.delete(entry);
      entry.session.close();
    }
  }

  /** Keeps the machine connected while it is enabled, until signal ends. A
   * machine that is never dialed waits for signal only. Once signal aborts,
   * any pending dial, retry timer, or session is cancelled permanently. */
  async run(signal: AbortSignal): Promise<void> {
    if (this.unusable) {
      if (signal.aborted) this.runPhase = 'closed';
      return;
    }
    if (this.runPhase === 'closed' || signal.aborted) {
      this.runPhase = 'closed';
      return;
    }
    this.runPhase = 'running';
    const onShutdown = () => {
      this.runPhase = 'closed';
      this.stopRun?.abort(signal.reason);
      this.attempt?.abort(signal.reason);
      this.closeDraining();
    };
    signal.addEventListener('abort', onShutdown, { once: true });
    try {
      while (!signal.aborted) {
        if (!this.enabled) {
          await this.enable.until(Infinity, signal);
          continue;
        }
        const ac = new AbortController();
        const stop = () => ac.abort(signal.reason);
        signal.addEventListener('abort', stop, { once: true });
        this.stopRun = ac;
        try {
          await this.connect(ac.signal);
        } finally {
          signal.removeEventListener('abort', stop);
          if (this.stopRun === ac) this.stopRun = null;
        }
        // The session's last steps may have published a status since.
        if (!signal.aborted && !this.enabled) this.markDisabled();
      }
    } finally {
      signal.removeEventListener('abort', onShutdown);
      this.runPhase = 'closed';
      this.stopRun?.abort(signal.reason);
      this.stopRun = null;
      this.attempt?.abort(signal.reason);
      this.attempt = null;
      this.handoff = null;
      if (this.session) {
        this.session.close();
        this.session = null;
      }
      this.closeDraining();
    }
  }

  /** Shows the machine under a new label; whether it changed. (The
   * manager's: it checks and stores the label.) */
  setLabel(label: string): boolean {
    if (this.st.label === label) return false;
    this.commit({ ...this.st, label, updated_at: Date.now() });
    return true;
  }

  /** Enables or disables the machine; whether that changed it. Disabling
   * ends its session (the agent exits and stops what it started, such as
   * code-server); programs keep running in its terminal core. (The
   * manager's: it stores the flag.) */
  setEnabled(on: boolean): boolean {
    if (this.runPhase === 'closed' || this.enabled === on) return false;
    this.enabled = on;
    this.paused = false;
    this.resumeRecovery = false;
    this.lastError = undefined;
    this.lastFailure = undefined;
    if (this.unusable) {
      // Its flag is kept; it stays in error, and is never dialed.
      this.commit({ ...this.st, enabled: on, updated_at: Date.now() });
      return true;
    }
    if (on) {
      this.transition({ status: 'connecting' }, { enabled: true });
      this.enable.wake();
      return true;
    }
    this.stopRun?.abort(new Error('disabled'));
    this.attempt?.abort(new Error('disabled'));
    this.markDisabled();
    return true;
  }

  private markDisabled(): void {
    if (this.st.status === 'disabled' && !this.st.enabled) return;
    this.transition({ status: 'disabled' }, { enabled: false });
  }

  /** Keeps the machine connected until signal ends. */
  private async connect(signal: AbortSignal): Promise<void> {
    const t = this.timing;
    let backoff = t.backoffMinMs;
    let timeoutBackoff = t.timeoutRetryMinMs;
    let recoverUntil: number | undefined;
    const applyResumeWindow = () => {
      if (!this.resumeRecovery) return;
      this.resumeRecovery = false;
      recoverUntil = performance.now() + t.rebootRetryMs;
      backoff = t.backoffMinMs;
      timeoutBackoff = t.timeoutRetryMinMs;
    };
    const parkStopped = async (directErr?: unknown): Promise<void> => {
      if (signal.aborted) return;
      recoverUntil = undefined;
      this.resumeRecovery = false;
      if (directErr !== undefined) {
        this.publishError(directErr, 'stopped');
      } else {
        this.transition({
          status: 'error',
          recovery: 'stopped',
          ...(this.lastError ? { error: this.lastError } : {}),
          ...(this.lastFailure ? { failure: this.lastFailure } : {}),
        });
      }
      this.deps.logger(`machine ${this.label}: connection stopped (waiting for retry)`);
      while (this.paused && !signal.aborted) {
        this.retry.clear();
        await this.retry.until(Infinity, signal);
      }
      backoff = t.backoffMinMs;
      timeoutBackoff = t.timeoutRetryMinMs;
    };
    const waitRetry = async (waitMs: number): Promise<boolean> => {
      const why = await this.retry.until(waitMs, signal, { unref: true });
      if (why === 'aborted' || signal.aborted) return false;
      if (this.paused) {
        await parkStopped();
        return !signal.aborted;
      }
      if (why === 'woken') {
        backoff = t.backoffMinMs;
        timeoutBackoff = t.timeoutRetryMinMs;
        applyResumeWindow();
      }
      return true;
    };
    const waitAfterTimeout = async (e: SSHTimeoutError): Promise<boolean> => {
      applyResumeWindow();
      const remaining = recoverUntil !== undefined ? recoverUntil - performance.now() : 0;
      if (remaining > 0) {
        const wait = Math.min(retryDelay(backoff), remaining);
        backoff = Math.min(backoff * 2, t.backoffMaxMs);
        this.publishError(e, 'retrying');
        this.deps.logger(`machine ${this.label}: ${errorText(e)} (retry in ${wait / 1000}s)`);
        return waitRetry(wait);
      }
      recoverUntil = undefined;
      const wait = retryDelay(timeoutBackoff);
      timeoutBackoff = Math.min(timeoutBackoff * 2, t.timeoutRetryMaxMs);
      this.publishError(e, 'retrying');
      this.deps.logger(`machine ${this.label}: ${errorText(e)} (slow retry in ${wait / 1000}s)`);
      return waitRetry(wait);
    };
    while (!signal.aborted) {
      if (this.paused) {
        await parkStopped();
        continue;
      }
      this.retry.clear();
      this.readyAt = undefined;
      this.transition({ status: 'connecting' });
      const attempt = new AbortController();
      const abortAttempt = () => attempt.abort(signal.reason);
      signal.addEventListener('abort', abortAttempt, { once: true });
      this.attempt = attempt;
      const clearAttempt = () => {
        if (this.attempt === attempt) this.attempt = null;
        signal.removeEventListener('abort', abortAttempt);
      };
      let dialed: Dialed;
      const progress = this.deployProgress();
      try {
        dialed = await this.deps.dial(this.spec(), attempt.signal, progress.report);
      } catch (e) {
        progress.end();
        clearAttempt();
        if (signal.aborted) return;
        if (this.paused) {
          await parkStopped();
          continue;
        }
        if (e instanceof SSHTimeoutError) {
          if (!(await waitAfterTimeout(e))) return;
          continue;
        }
        // Remote disk full during deployment is non-transient: surface the
        // failure and park until the user retries rather than hammering the disk.
        if (deployCode(e) === DeployCode.NoSpace) {
          this.paused = true;
          await parkStopped(e);
          continue;
        }
        let wait = backoff;
        if (e instanceof AuthRequiredError) {
          this.publishAuthRequired(e);
          wait = t.authRetryMs;
        } else {
          this.publishError(e, 'retrying');
          backoff = Math.min(backoff * 2, t.backoffMaxMs);
        }
        wait = retryDelay(wait);
        this.deps.logger(`machine ${this.label}: ${errorText(e)} (retry in ${wait / 1000}s)`);
        if (!(await waitRetry(wait))) return;
        continue;
      }
      progress.end();
      if (signal.aborted || this.paused) {
        clearAttempt();
        // The dial ended after the machine was stopped: not ready.
        dialed.session.close();
        if (signal.aborted) return;
        await parkStopped();
        continue;
      }
      let err: unknown;
      try {
        await this.serve(dialed, signal, attempt.signal, clearAttempt);
      } catch (e) {
        err = e;
      } finally {
        clearAttempt();
      }
      const wasReady = this.readyAt !== undefined;
      if (this.session && this.session !== dialed.session) this.session.close();
      this.session = null;
      this.closeDraining();
      if (!signal.aborted && !this.paused && err instanceof SSHTimeoutError) void dialed.session.finish(err);
      else dialed.session.close();
      if (signal.aborted) return;
      if (this.paused) {
        await parkStopped();
        continue;
      }
      const resumed = this.resumeRecovery;
      if (wasReady) {
        this.resumeRecovery = false;
        recoverUntil = performance.now() + t.rebootRetryMs;
        timeoutBackoff = t.timeoutRetryMinMs;
      }
      if (err instanceof SSHTimeoutError && !wasReady) {
        if (!(await waitAfterTimeout(err))) return;
        continue;
      }
      this.publishError(err ?? new Error('session ended'), 'retrying');
      this.deps.logger(`machine ${this.label}: session ended: ${errorText(err)}`);
      const stable = wasReady && performance.now() - this.readyAt! >= STABLE_SESSION_MS;
      const delay = stable || resumed ? t.sessionRetryMs : Math.max(t.sessionRetryMs, backoff);
      backoff = stable || resumed ? t.backoffMinMs : Math.min(delay * 2, t.backoffMaxMs);
      if (!(await waitRetry(retryDelay(delay)))) return;
    }
  }

  /** Serves the dialed session until it ends; when the node drains
   * (another took over), or the build the dial installed behind an older
   * one is in place (Dialed.upgraded), moves to the node that serves the
   * machine now: the dial then reaches this build's node, which takes over
   * from the older one. */
  private async serve(dialed: Dialed, signal: AbortSignal, helloSignal: AbortSignal, onReady: () => void): Promise<void> {
    const never = new Promise<void>(() => {});
    let current = this.adopt(dialed, await this.hello(dialed.session, helloSignal), helloSignal);
    onReady();
    let upgraded = dialed.upgraded ?? never;
    // upgradeSession() replaces the session at any time, also while a move
    // below dials: current follows it at once.
    let moved = () => {};
    let onHandoff: (() => void) | null = null;
    this.handoff = (next) => {
      current = next;
      moved();
      onHandoff?.();
    };

    const aborted = new Promise<'aborted'>((r) =>
      signal.aborted ? r('aborted') : signal.addEventListener('abort', () => r('aborted'), { once: true }),
    );
    // A manual Reconnect (reconnect()), asked again once its move ends.
    const renewal = () =>
      new Promise<void>((r) => {
        this.renew = r;
      });
    let renewed = renewal();

    try {
      for (;;) {
        if (renewed === never) renewed = renewal();
        const { session: sess, drained } = current;
        const why = await Promise.race([
          new Promise<void>((r) => {
            moved = r;
          }).then(() => 'moved' as const),
          sess.done().then(() => 'ended' as const),
          drained.then(() => 'drain' as const),
          upgraded.then(() => 'upgrade' as const),
          renewed.then(() => 'reconnect' as const),
          aborted,
        ]);
        if (why === 'aborted') throw signal.reason;
        if (why === 'moved') continue;
        // What a session that was replaced meanwhile says no longer counts.
        if ((why === 'ended' || why === 'drain') && current.session !== sess) continue;
        if (why === 'ended') throw sess.err ?? new Error('session ended');
        // Each is taken once: a failed move waits for the next session
        // (a Reconnect, for the next request).
        if (why === 'drain') current.drained = never;
        else if (why === 'upgrade') upgraded = never;
        else renewed = never;
        const what = why === 'drain' ? 'its node drains' : why === 'upgrade' ? 'its new build is in place' : 'asked to reconnect';
        const failed = (reason: string) => {
          this.deps.logger(`machine ${this.label}: ${what}; ${reason}`);
          const st = why === 'reconnect' ? withMachineReconnect(this.st, 'failed') : undefined;
          if (st) this.commit(st);
        };
        const moveAc = new AbortController();
        const abortMove = () => moveAc.abort(signal.reason);
        signal.addEventListener('abort', abortMove, { once: true });
        let moveActive = true;
        let watched: Session | null = null;
        const watchCurrent = () => {
          if (!moveActive) return;
          const active = current.session;
          if (active === watched) return;
          watched = active;
          void active.done().then(() => {
            if (!moveActive || current.session !== active || signal.aborted) return;
            if (this.session === active) this.session = null;
            if (this.st.status === 'ready') this.transition({ status: 'connecting' });
            this.attempt = moveAc;
          });
        };
        onHandoff = watchCurrent;
        watchCurrent();
        let next: Dialed;
        let prev: Session;
        try {
          try {
            // The machine stays ready meanwhile: no progress to show.
            next = await this.deps.dial(this.spec(), moveAc.signal, () => {});
          } catch (e) {
            if (signal.aborted) throw signal.reason;
            if (this.paused) return;
            failed(`connecting again failed: ${errorText(e)}`);
            continue;
          }
          if (signal.aborted) {
            next.session.close();
            throw signal.reason;
          }
          if (this.paused) {
            next.session.close();
            return;
          }
          try {
            const rep = await this.hello(next.session, moveAc.signal);
            // The session it replaces now, not the one the move began on.
            prev = current.session;
            // A Reconnect asked during another move still follows it.
            current = this.adopt(next, rep, moveAc.signal, why !== 'reconnect' && this.st.reconnect === 'running' ? 'running' : undefined);
          } catch (e) {
            if (!signal.aborted && !this.paused && e instanceof SSHTimeoutError) void next.session.finish(e);
            else next.session.close();
            if (signal.aborted) throw signal.reason;
            if (this.paused) return;
            failed(`the new node did not answer: ${errorText(e)}`);
            continue;
          }
        } finally {
          moveActive = false;
          onHandoff = null;
          signal.removeEventListener('abort', abortMove);
          if (this.attempt === moveAc) this.attempt = null;
        }
        this.deps.logger(
          `machine ${this.label}: ${why === 'drain' ? 'moved to the node that took over' : why === 'upgrade' ? 'moved to the node of its new build' : 'reconnected'}`,
        );
        prev.suppressLost();
        if (!prev.closed) this.scheduleDrain(prev);
        upgraded = next.upgraded ?? never;
      }
    } finally {
      this.handoff = null;
      this.renew = null;
    }
  }

  /** Asks sess's agent for its host. */
  private async hello(sess: Session, signal: AbortSignal): Promise<Reply> {
    try {
      return await sess.request({ op: Op.Hello }, { signal, timeoutMs: this.timing.helloTimeoutMs });
    } catch (e) {
      const msg = `hello: ${errorText(e)}`;
      if (this.kind === 'ssh' && errorText(e).includes('no reply in time')) throw new SSHTimeoutError(msg);
      throw new Error(msg);
    }
  }

  /** Makes a session whose agent answered hello the machine's and serves
   * its streams: the machine is ready. Synchronous, so that neither an
   * abort nor another replacement of the session comes between. */
  private adopt({ session: sess, platform }: Dialed, rep: Reply, signal: AbortSignal, reconnect?: MachineReconnect): Served {
    if (signal.aborted) throw signal.reason;
    this.session = sess;
    this.readyAt = performance.now();
    this.retry.clear();
    this.resumeRecovery = false;
    this.lastError = undefined;
    this.lastFailure = undefined;
    this.ssh = rep.ssh ?? '';
    const nextPlatform = platform || (rep.info ? `${rep.info.os}/${rep.info.arch}` : '');
    this.transition(
      { status: 'ready', transport: this.kind === 'local' ? 'local' : sess.transport, reconnect },
      {
        platform: nextPlatform || null,
        info: rep.info ?? null,
      },
    );
    return { session: sess, drained: this.accept(sess) };
  }

  /** Serves the streams the agent opens towards the hub; resolves when the
   * node announces its drain (Op.NodeDrain). */
  private accept(sess: Session): Promise<void> {
    return new Promise((drained) => {
      const loop = async () => {
        for (;;) {
          let stream;
          try {
            stream = await sess.accept();
          } catch {
            return;
          }
          void this.serveStream({ stream, reader: new Reader(stream) }, drained);
        }
      };
      void loop();
    });
  }

  private async serveStream(conn: AgentStream, drained: () => void): Promise<void> {
    const timer = setTimeout(() => conn.stream.destroy(new Error('no header in time')), this.timing.headerTimeoutMs);
    let h: Header;
    try {
      h = await readLine<Header>(conn.reader);
    } catch {
      closeStream(conn.stream);
      return;
    } finally {
      clearTimeout(timer);
    }
    if (h.op === Op.NodeDrain) {
      await writeLine(conn.stream, { ok: true } satisfies Reply).catch(() => {});
      closeStream(conn.stream);
      drained();
      return;
    }
    const handler = this.deps.streams();
    if (!handler) {
      await writeLine(conn.stream, { ok: false, error: 'unsupported' } satisfies Reply).catch(() => {});
      closeStream(conn.stream);
      return;
    }
    handler(this, conn, h);
  }
}
