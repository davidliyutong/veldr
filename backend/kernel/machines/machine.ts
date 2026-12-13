// One machine: keeps a session with its agent while it is enabled, dialing
// again with backoff when it fails, and serves the streams the agent opens
// towards the hub. It moves to another session of the machine, staying
// ready, when its node drains (another took over) or when the dial reached
// it through an older build and this one is in place (Dialed.upgraded).
import { Op, readLine, writeLine, type Header, type Reply } from '#shared/proto/agentproto/index.ts';
import { Reader } from '#shared/lib/streamio.ts';
import { retryDelay } from '#shared/lib/wait.ts';
import type { Logger } from '#shared/lib/log.ts';
import { classifySystemError } from '#shared/lib/syserr.ts';
import type { DiagnosticHub } from '../diagnostics/ring.ts';
import { offline } from '../fail.ts';
import { AuthRequiredError, SSHTimeoutError } from './transport/ssh.ts';
import { DeployCode, deployCode } from './transport/errors.ts';
import { closeStream, type AgentStream, type Session } from './transport/session.ts';
import { Unusable, validTarget, type Deploy, type HCState, type Spec, type State, type Status } from './spec.ts';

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

/** A wait that wake() or an abort ends early. */
class Wait {
  private wakeUp: (() => void) | null = null;
  private woken = false;

  /** Ends the current wait, or the next one if none runs. */
  wake(): void {
    if (this.wakeUp) this.wakeUp();
    else this.woken = true;
  }

  /** Drops any wake queued before the next attempt began. */
  clear(): void {
    this.woken = false;
  }

  /** Resolves 'woken', 'timeout' or 'aborted'. */
  until(ms: number, signal: AbortSignal): Promise<'woken' | 'timeout' | 'aborted'> {
    if (signal.aborted) return Promise.resolve('aborted');
    if (this.woken) {
      this.woken = false;
      return Promise.resolve('woken');
    }
    return new Promise((resolve) => {
      const done = (why: 'woken' | 'timeout' | 'aborted') => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.wakeUp = null;
        resolve(why);
      };
      const timer = ms === Infinity ? undefined : setTimeout(() => done('timeout'), ms);
      const onAbort = () => done('aborted');
      signal.addEventListener('abort', onAbort, { once: true });
      this.wakeUp = () => done('woken');
    });
  }
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class Machine {
  readonly id: string;
  readonly kind: Spec['kind'];
  /** An ssh machine's target as configured; "" for the local one. */
  readonly target: string;
  /** Why the machine is never dialed (Unusable); "" for the others. */
  readonly unusable: string;

  private st: State;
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
  private readonly retry = new Wait();
  private readonly enable = new Wait();
  private readonly deps: MachineDeps;
  private readonly timing: Timing;
  /** Active handoff notifier while serve() runs, used by upgradeSession(). */
  private handoff: ((next: { session: Session; drained: Promise<void> }) => void) | null = null;
  /** Superseded sessions waiting out drainGraceMs before closing. */
  private readonly draining = new Set<{ session: Session; timer: ReturnType<typeof setTimeout> }>();

  constructor(spec: Spec, deps: MachineDeps) {
    this.deps = deps;
    this.timing = { ...DEFAULT_TIMING, ...deps.timing };
    this.id = spec.id;
    this.kind = spec.kind;
    this.target = spec.target ?? '';
    this.enabled = spec.enabled;
    this.unusable =
      spec.kind === 'ssh' && !validTarget(this.target)
        ? Unusable.InvalidTarget
        : spec.kind === 'local' && !deps.localSupported
          ? Unusable.LocalUnsupported
          : '';
    this.st = { ...spec, status: spec.enabled ? 'connecting' : 'disabled', updated_at: Date.now() };
    if (this.unusable) Object.assign(this.st, { status: 'error', code: this.unusable });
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

  private update(fn: (st: State) => void): void {
    fn(this.st);
    this.st.updated_at = Date.now();
    this.deps.publish(this.state());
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
        if (!live || this.st.status !== 'connecting') return;
        const now = performance.now();
        const done = d.total !== undefined && d.sent === d.total;
        if (last?.step === d.step && !done && now - at < DEPLOY_PUBLISH_MS) return;
        last = d;
        at = now;
        this.update((st) => (st.deploy = { ...d }));
      },
      end: () => {
        live = false;
      },
    };
  }

  private setStatus(status: Status, err?: unknown, opts?: { retrying?: boolean }): void {
    this.update((st) => {
      st.status = status;
      if (err === undefined) delete st.error;
      else {
        st.error = errorText(err);
        this.lastError = st.error;
      }
      delete st.deploy;
      delete st.stopped;
      if (status !== 'ready') delete st.transport;
      if (opts?.retrying) st.retrying = true;
      else delete st.retrying;
      // Why the machine build could not be deployed, which the UI explains.
      const failure = err === undefined ? undefined : deployCode(err);
      if (failure) {
        st.failure = failure;
        this.lastFailure = failure;
      } else {
        delete st.failure;
      }
    });
    if (err !== undefined && this.deps.diagnostics) {
      const code = deployCode(err) ?? classifySystemError(err)?.code;
      const text = errorText(err);
      this.deps.diagnostics.record({
        source: 'machine',
        channel: `machine:${this.id}`,
        level: status === 'auth_required' ? 'warn' : 'error',
        machineId: this.id,
        ...(code ? { code } : {}),
        message: `machine ${this.label}: ${text}`,
      });
    }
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
    this.update((st) => {
      if (hc) st.hc = { ...hc };
      else delete st.hc;
    });
  }

  /** Ends a backoff wait or paused state at once (manual Retry or after an
   * interactive authentication); a connected or disabled machine is not affected. */
  wake(): void {
    if (this.connected || !this.enabled || this.unusable) return;
    this.paused = false;
    this.lastError = undefined;
    this.lastFailure = undefined;
    this.retry.wake();
  }

  /** Interrupts an in-flight dial or automatic retry wait, parking the machine
   * for manual Retry or Disable without disabling it. A connected or disabled
   * machine is not affected. */
  stop(): void {
    if (this.connected || !this.enabled || this.unusable) return;
    this.paused = true;
    this.resumeRecovery = false;
    this.attempt?.abort(new Error('stopped'));
    this.retry.wake();
  }

  /** Handles OS wake-from-sleep: probes an open SSH session immediately so a
   * half-open connection (e.g. a VPN tunnel re-handshaking after sleep) fails
   * fast and reconnects, or wakes a waiting retry into a fresh fast-recovery
   * window. Disabled, unusable or user-stopped machines are not affected.
   * Returns true when probed or woken, false when skipped. */
  resume(): boolean {
    if (!this.enabled || this.unusable || this.paused || this.kind !== 'ssh') return false;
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
    if (!old || old.closed || old === next || next.closed || this.st.status !== 'ready' || !this.handoff) {
      return false;
    }
    old.suppressLost();
    this.session = next;
    const nextDrained = this.accept(next);
    this.update((st) => {
      st.transport = this.kind === 'local' ? 'local' : next.transport;
    });
    this.deps.logger(`machine ${this.label}: upgraded transport to ${next.transport}`);
    this.scheduleDrain(old);
    this.handoff({ session: next, drained: nextDrained });
    return true;
  }

  private scheduleDrain(old: Session): void {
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
   * machine that is never dialed waits for signal only. */
  async run(signal: AbortSignal): Promise<void> {
    if (this.unusable) return;
    while (!signal.aborted) {
      if (!this.enabled) {
        await this.enable.until(Infinity, signal);
        continue;
      }
      const ac = new AbortController();
      const stop = () => ac.abort();
      signal.addEventListener('abort', stop, { once: true });
      this.stopRun = ac;
      try {
        await this.connect(ac.signal);
      } finally {
        signal.removeEventListener('abort', stop);
        this.stopRun = null;
      }
      // The session's last steps may have published a status since.
      if (!this.enabled) this.markDisabled();
    }
  }

  /** Shows the machine under a new label; whether it changed. (The
   * manager's: it checks and stores the label.) */
  setLabel(label: string): boolean {
    if (this.st.label === label) return false;
    this.update((st) => (st.label = label));
    return true;
  }

  /** Enables or disables the machine; whether that changed it. Disabling
   * ends its session (the agent exits and stops what it started, such as
   * code-server); programs keep running in its terminal core. (The
   * manager's: it stores the flag.) */
  setEnabled(on: boolean): boolean {
    if (this.enabled === on) return false;
    this.enabled = on;
    this.paused = false;
    this.resumeRecovery = false;
    this.lastError = undefined;
    this.lastFailure = undefined;
    if (this.unusable) {
      // Its flag is kept; it stays in error, and is never dialed.
      this.update((st) => (st.enabled = on));
      return true;
    }
    if (on) {
      this.update((st) => {
        st.enabled = true;
        st.status = 'connecting';
        delete st.error;
        delete st.failure;
        delete st.retrying;
        delete st.stopped;
        delete st.transport;
      });
      this.enable.wake();
      return true;
    }
    this.stopRun?.abort();
    this.markDisabled();
    return true;
  }

  private markDisabled(): void {
    this.update((st) => {
      st.enabled = false;
      st.status = 'disabled';
      delete st.error;
      delete st.failure;
      delete st.deploy;
      delete st.retrying;
      delete st.stopped;
      delete st.transport;
    });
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
    const parkStopped = async (): Promise<void> => {
      recoverUntil = undefined;
      this.resumeRecovery = false;
      this.update((st) => {
        st.status = 'error';
        st.stopped = true;
        delete st.retrying;
        delete st.deploy;
        delete st.transport;
        if (this.lastError) st.error = this.lastError;
        else delete st.error;
        if (this.lastFailure) st.failure = this.lastFailure;
        else delete st.failure;
      });
      this.deps.logger(`machine ${this.label}: connection stopped (waiting for retry)`);
      while (this.paused && !signal.aborted) {
        this.retry.clear();
        await this.retry.until(Infinity, signal);
      }
      backoff = t.backoffMinMs;
      timeoutBackoff = t.timeoutRetryMinMs;
    };
    const waitAfterTimeout = async (e: SSHTimeoutError): Promise<void> => {
      applyResumeWindow();
      const remaining = recoverUntil !== undefined ? recoverUntil - performance.now() : 0;
      if (remaining > 0) {
        const wait = Math.min(retryDelay(backoff), remaining);
        backoff = Math.min(backoff * 2, t.backoffMaxMs);
        this.setStatus('error', e, { retrying: true });
        this.deps.logger(`machine ${this.label}: ${errorText(e)} (retry in ${wait / 1000}s)`);
        const why = await this.retry.until(wait, signal);
        if (this.paused) {
          await parkStopped();
          return;
        }
        if (why === 'woken') {
          backoff = t.backoffMinMs;
          timeoutBackoff = t.timeoutRetryMinMs;
          applyResumeWindow();
        }
        return;
      }
      recoverUntil = undefined;
      const wait = retryDelay(timeoutBackoff);
      timeoutBackoff = Math.min(timeoutBackoff * 2, t.timeoutRetryMaxMs);
      this.setStatus('error', e, { retrying: true });
      this.deps.logger(`machine ${this.label}: ${errorText(e)} (slow retry in ${wait / 1000}s)`);
      const why = await this.retry.until(wait, signal);
      if (this.paused) {
        await parkStopped();
        return;
      }
      if (why === 'woken') {
        backoff = t.backoffMinMs;
        timeoutBackoff = t.timeoutRetryMinMs;
        applyResumeWindow();
      }
    };
    while (!signal.aborted) {
      if (this.paused) {
        await parkStopped();
        continue;
      }
      this.retry.clear();
      this.readyAt = undefined;
      this.setStatus('connecting');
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
          await waitAfterTimeout(e);
          continue;
        }
        // Remote disk full during deployment is non-transient: surface the
        // failure and park until the user retries rather than hammering the disk.
        if (deployCode(e) === DeployCode.NoSpace) {
          this.setStatus('error', e);
          this.paused = true;
          await parkStopped();
          continue;
        }
        let wait = backoff;
        if (e instanceof AuthRequiredError) {
          this.setStatus('auth_required', e);
          wait = t.authRetryMs;
        } else {
          this.setStatus('error', e, { retrying: true });
          backoff = Math.min(backoff * 2, t.backoffMaxMs);
        }
        wait = retryDelay(wait);
        this.deps.logger(`machine ${this.label}: ${errorText(e)} (retry in ${wait / 1000}s)`);
        const why = await this.retry.until(wait, signal);
        if (this.paused) {
          await parkStopped();
          continue;
        }
        if (why === 'woken') {
          backoff = t.backoffMinMs;
          timeoutBackoff = t.timeoutRetryMinMs;
          applyResumeWindow();
        }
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
        await waitAfterTimeout(err);
        continue;
      }
      this.setStatus('error', err ?? new Error('session ended'), { retrying: true });
      this.deps.logger(`machine ${this.label}: session ended: ${errorText(err)}`);
      const stable = wasReady && performance.now() - this.readyAt! >= STABLE_SESSION_MS;
      const delay = stable || resumed ? t.sessionRetryMs : Math.max(t.sessionRetryMs, backoff);
      backoff = stable || resumed ? t.backoffMinMs : Math.min(delay * 2, t.backoffMaxMs);
      const why = await this.retry.until(retryDelay(delay), signal);
      if (this.paused) {
        await parkStopped();
        continue;
      }
      if (why === 'woken') {
        backoff = t.backoffMinMs;
        timeoutBackoff = t.timeoutRetryMinMs;
        applyResumeWindow();
      }
    }
  }

  /** Serves the dialed session until it ends; when the node drains
   * (another took over), or the build the dial installed behind an older
   * one is in place (Dialed.upgraded), moves to the node that serves the
   * machine now: the dial then reaches this build's node, which takes over
   * from the older one. */
  private async serve(dialed: Dialed, signal: AbortSignal, helloSignal: AbortSignal, onReady: () => void): Promise<void> {
    const never = new Promise<void>(() => {});
    let sess = dialed.session;
    await this.hello(sess, dialed.platform, helloSignal);
    onReady();
    let drained = this.accept(sess);
    let upgraded = dialed.upgraded ?? never;

    type Handoff = { session: Session; drained: Promise<void> };
    const pendingHandoffs: Handoff[] = [];
    let wakeHandoff: ((h: Handoff) => void) | null = null;
    const nextHandoff = (): Promise<Handoff> => {
      const queued = pendingHandoffs.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise<Handoff>((r) => {
        wakeHandoff = r;
      });
    };
    this.handoff = (h) => {
      if (wakeHandoff) {
        const w = wakeHandoff;
        wakeHandoff = null;
        w(h);
      } else {
        pendingHandoffs.push(h);
      }
    };

    const aborted = new Promise<'aborted'>((r) =>
      signal.aborted ? r('aborted') : signal.addEventListener('abort', () => r('aborted'), { once: true }),
    );

    try {
      for (;;) {
        let handoff: Handoff | undefined;
        const why = await Promise.race([
          nextHandoff().then((h) => {
            handoff = h;
            return 'handoff' as const;
          }),
          sess.done().then(() => 'ended' as const),
          drained.then(() => 'drain' as const),
          upgraded.then(() => 'upgrade' as const),
          aborted,
        ]);
        wakeHandoff = null;
        if (why === 'aborted') throw signal.reason;
        if (why === 'handoff') {
          if (handoff && handoff.session === this.session) {
            sess = handoff.session;
            drained = handoff.drained;
          }
          continue;
        }
        if (why === 'ended') {
          if (this.session && this.session !== sess) continue;
          throw sess.err ?? new Error('session ended');
        }
        // Each is taken once: a failed move waits for the next session.
        if (why === 'drain') drained = never;
        else upgraded = never;
        const what = why === 'drain' ? 'its node drains' : 'its new build is in place';
        let next: Dialed;
        try {
          // The machine stays ready meanwhile: no progress to show.
          next = await this.deps.dial(this.spec(), signal, () => {});
        } catch (e) {
          this.deps.logger(`machine ${this.label}: ${what}; connecting again failed: ${errorText(e)}`);
          continue;
        }
        const prev = this.session ?? sess;
        try {
          await this.hello(next.session, next.platform, signal);
        } catch (e) {
          if (!signal.aborted && e instanceof SSHTimeoutError) void next.session.finish(e);
          else next.session.close();
          this.deps.logger(`machine ${this.label}: ${what}; the new node did not answer: ${errorText(e)}`);
          continue;
        }
        this.deps.logger(
          `machine ${this.label}: ${why === 'drain' ? 'moved to the node that took over' : 'moved to the node of its new build'}`,
        );
        if (prev !== next.session) {
          prev.suppressLost();
          this.scheduleDrain(prev);
        }
        if (sess !== prev && sess !== next.session) {
          sess.suppressLost();
          this.scheduleDrain(sess);
        }
        pendingHandoffs.length = 0;
        sess = next.session;
        drained = this.accept(sess);
        upgraded = next.upgraded ?? never;
      }
    } finally {
      this.handoff = null;
      wakeHandoff = null;
    }
  }

  /** Asks sess's agent for its host and makes it the machine's session:
   * the machine is ready. */
  private async hello(sess: Session, platform: string, signal: AbortSignal): Promise<void> {
    let rep: Reply;
    try {
      rep = await sess.request({ op: Op.Hello }, { signal, timeoutMs: this.timing.helloTimeoutMs });
    } catch (e) {
      const msg = `hello: ${errorText(e)}`;
      if (this.kind === 'ssh' && errorText(e).includes('no reply in time')) throw new SSHTimeoutError(msg);
      throw new Error(msg);
    }
    this.session = sess;
    this.readyAt = performance.now();
    this.retry.clear();
    this.resumeRecovery = false;
    this.lastError = undefined;
    this.lastFailure = undefined;
    this.ssh = rep.ssh ?? '';
    this.update((st) => {
      if (rep.info) st.info = rep.info;
      else delete st.info;
      st.platform = platform || (rep.info ? `${rep.info.os}/${rep.info.arch}` : '');
      if (!st.platform) delete st.platform;
      st.transport = this.kind === 'local' ? 'local' : sess.transport;
      st.status = 'ready';
      delete st.error;
      delete st.failure;
      delete st.deploy;
      delete st.retrying;
      delete st.stopped;
    });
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
