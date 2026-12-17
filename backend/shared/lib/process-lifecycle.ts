// Authoritative exit, abort, and timeout cleanup lifecycle shared across
// process runners, warm pools, and subagent observers. Node-compatible so
// both hub (Node/Electron) and machine (Bun) code share one implementation.

export type ExitReason = 'exited' | 'timeout' | 'aborted' | 'stopped';

/** Mutually exclusive lifecycle phases of a managed process, worker, pool, or
 * observer. Changed only through the explicit transition functions below. */
export type LifecycleState =
  | { readonly phase: 'running' }
  | { readonly phase: 'stopping'; readonly reason: ExitReason; readonly done: Promise<void> }
  | { readonly phase: 'stopped'; readonly reason: ExitReason };

export function createLifecycleState(): LifecycleState {
  return { phase: 'running' };
}

export function isLifecycleRunning(state: LifecycleState): state is { readonly phase: 'running' } {
  return state.phase === 'running';
}

export function lifecycleExitReason(state: LifecycleState): ExitReason | undefined {
  return state.phase === 'running' ? undefined : state.reason;
}

/** Transitions `running` -> `stopping` once. Repeated calls while `stopping` or
 * `stopped` are no-ops and preserve the original exit reason and promise. */
export function beginLifecycleStop(
  state: LifecycleState,
  reason: ExitReason,
  done: Promise<void>,
): { readonly state: LifecycleState; readonly started: boolean } {
  if (state.phase !== 'running') return { state, started: false };
  return { state: { phase: 'stopping', reason, done }, started: true };
}

/** Transitions `stopping` -> `stopped`, preserving the exit reason. */
export function finishLifecycleStop(state: LifecycleState): LifecycleState {
  if (state.phase !== 'stopping') return state;
  return { phase: 'stopped', reason: state.reason };
}

/** Transitions `running` -> `stopped` synchronously in one step. */
export function stopLifecycleSync(
  state: LifecycleState,
  reason: ExitReason,
): { readonly state: LifecycleState; readonly stopped: boolean } {
  if (state.phase !== 'running') return { state, stopped: false };
  return { state: { phase: 'stopped', reason }, stopped: true };
}

function unrefTimer(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
    timer.unref();
  }
}

/** Runs every step in order without stopping on errors, returning the first
 * failure wrapped in an object (so throwing `undefined` is distinct from none). */
function runAll(steps: ReadonlyArray<() => void>): { readonly error: unknown } | undefined {
  let failed: { readonly error: unknown } | undefined;
  for (const step of steps) {
    try {
      step();
    } catch (error) {
      failed ??= { error };
    }
  }
  return failed;
}

/** Coordinates timers, abort listeners, and idempotent once-only cleanup for a
 * single LifecycleState owner. Registered disposers run synchronously the
 * moment the lifecycle leaves `running`. */
export class ExitController {
  private _state: LifecycleState = createLifecycleState();
  private readonly disposers = new Set<() => void>();

  get state(): LifecycleState {
    return this._state;
  }

  get running(): boolean {
    return isLifecycleRunning(this._state);
  }

  get reason(): ExitReason | undefined {
    return lifecycleExitReason(this._state);
  }

  /** Registers a synchronous cleanup disposer run when leaving `running`.
   * If already stopping or stopped, runs `fn` immediately and returns a no-op. */
  addDisposer(fn: () => void): () => void {
    if (!isLifecycleRunning(this._state)) {
      fn();
      return () => {};
    }
    let disposed = false;
    const once = () => {
      if (disposed) return;
      disposed = true;
      this.disposers.delete(once);
      fn();
    };
    this.disposers.add(once);
    return once;
  }

  /** Schedules a timeout tied to this lifecycle; cleared automatically on exit
   * or when the returned cancel callback is invoked. */
  setTimeout(fn: () => void, ms: number, opts?: { unref?: boolean }): () => void {
    if (!isLifecycleRunning(this._state)) return () => {};
    let handle: ReturnType<typeof setTimeout> | undefined;
    const cancel = this.addDisposer(() => {
      if (handle !== undefined) {
        clearTimeout(handle);
        handle = undefined;
      }
    });
    handle = setTimeout(() => {
      handle = undefined;
      cancel();
      if (isLifecycleRunning(this._state)) fn();
    }, ms);
    if (opts?.unref) unrefTimer(handle);
    return cancel;
  }

  /** Schedules an interval tied to this lifecycle; cleared automatically on exit
   * or when the returned cancel callback is invoked. */
  setInterval(fn: () => void, ms: number, opts?: { unref?: boolean }): () => void {
    if (!isLifecycleRunning(this._state)) return () => {};
    let handle: ReturnType<typeof setInterval> | undefined;
    const cancel = this.addDisposer(() => {
      if (handle !== undefined) {
        clearInterval(handle);
        handle = undefined;
      }
    });
    handle = setInterval(() => {
      if (isLifecycleRunning(this._state)) fn();
    }, ms);
    if (opts?.unref) unrefTimer(handle);
    return cancel;
  }

  /** Watches an AbortSignal while running. Fires immediately if already
   * aborted; detaches automatically on exit or cancel. */
  watchAbort(signal: AbortSignal, onAbort: () => void): () => void {
    if (!isLifecycleRunning(this._state)) return () => {};
    if (signal.aborted) {
      onAbort();
      return () => {};
    }
    const listener = () => {
      cancel();
      if (isLifecycleRunning(this._state)) onAbort();
    };
    const cancel = this.addDisposer(() => {
      signal.removeEventListener('abort', listener);
    });
    signal.addEventListener('abort', listener, { once: true });
    return cancel;
  }

  private takeDisposers(): Array<() => void> {
    if (this.disposers.size === 0) return [];
    const fns = [...this.disposers];
    this.disposers.clear();
    return fns;
  }

  /** Transitions `running` -> `stopped` synchronously, clears all disposers,
   * and invokes `cleanup` once. Returns true only on the winning transition. */
  stopSync(reason: ExitReason, cleanup?: () => void): boolean {
    const res = stopLifecycleSync(this._state, reason);
    if (!res.stopped) return false;
    this._state = res.state;
    const failed = runAll([...this.takeDisposers(), ...(cleanup ? [cleanup] : [])]);
    if (failed) throw failed.error;
    return true;
  }

  /** Transitions `running` -> `stopping` -> `stopped`. Disposers run
   * synchronously before `cleanup`; concurrent calls coalesce onto the same
   * promise and keep the first exit reason. */
  stop(reason: ExitReason, cleanup?: () => void | Promise<void>): Promise<void> {
    if (this._state.phase === 'stopping') return this._state.done;
    if (this._state.phase === 'stopped') return Promise.resolve();
    let resolveDone!: () => void;
    let rejectDone!: (err: unknown) => void;
    const done = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    const res = beginLifecycleStop(this._state, reason, done);
    this._state = res.state;
    void (async () => {
      let failed = runAll(this.takeDisposers());
      try {
        await cleanup?.();
      } catch (error) {
        failed ??= { error };
      }
      this._state = finishLifecycleStop(this._state);
      if (failed) rejectDone(failed.error);
      else resolveDone();
    })();
    return done;
  }
}

/** Awaits `promise`, returning true if it settles before `ms` elapses or false
 * on timeout. Always clears its timer once `promise` settles. */
export async function raceTimeout(promise: Promise<unknown>, ms: number, opts?: { unref?: boolean }): Promise<boolean> {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    handle = setTimeout(
      () => {
        handle = undefined;
        resolve(false);
      },
      Math.max(ms, 0),
    );
    if (opts?.unref) unrefTimer(handle);
  });
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      timeout,
    ]);
  } finally {
    if (handle !== undefined) clearTimeout(handle);
  }
}

/** Minimal managed process contract shared by chat's AgentProcess and AI's
 * SubscriptionProcess. */
export interface ManagedProcess {
  readonly exited: Promise<void>;
  readonly gone: boolean;
  /** Sends a signal to the process; implementations must not throw. */
  signal(sig: NodeJS.Signals): void;
  stop(timing: { grace: number; term: number; drain?: number }): Promise<void>;
}

export interface ProcessExitOptions {
  /** Abort signal that terminates the process. */
  signal?: AbortSignal;
  /** Maximum ms to wait for natural exit before signaling the process. */
  timeoutMs?: number;
  /** Signal sent immediately on timeout or abort (default: 'SIGKILL'). */
  interruptSignal?: NodeJS.Signals;
  /** Extra ms to wait for `proc.exited` after timeout/abort before cleanup (default: 200). */
  exitGraceMs?: number;
  /** Timing passed to `proc.stop()` during cleanup. */
  stopTiming: { grace: number; term: number; drain?: number };
  /** Optional post-exit drain step run only on natural exit, before `beforeStop` and `proc.stop()`. */
  afterExit?: () => Promise<void>;
  /** Optional synchronous cleanup run right before `proc.stop()` (e.g. cancel stdout reader). */
  beforeStop?: () => void;
}

export type ProcessExitOutcome = 'exited' | 'timeout' | 'aborted';

/** Waits for `proc` to exit naturally, time out, or abort, then runs cleanup
 * and `proc.stop(stopTiming)` once. Uses ExitController so exit, timeout, and
 * abort transitions are mutually exclusive and never leak timers or listeners. */
export async function awaitProcessExit(proc: ManagedProcess, opts: ProcessExitOptions): Promise<ProcessExitOutcome> {
  const lifecycle = new ExitController();
  const interruptSig = opts.interruptSignal ?? 'SIGKILL';
  const exitGraceMs = opts.exitGraceMs ?? 200;

  let settleWait!: () => void;
  const waited = new Promise<void>((resolve) => {
    settleWait = resolve;
  });

  const interrupt = (reason: 'timeout' | 'aborted') => {
    if (lifecycle.stopSync(reason)) {
      settleWait();
      proc.signal(interruptSig);
    }
  };

  void proc.exited.then(
    () => {
      if (lifecycle.stopSync('exited')) settleWait();
    },
    () => {
      if (lifecycle.stopSync('exited')) settleWait();
    },
  );

  if (opts.signal) {
    lifecycle.watchAbort(opts.signal, () => interrupt('aborted'));
  }
  if (opts.timeoutMs !== undefined && lifecycle.running) {
    lifecycle.setTimeout(() => interrupt('timeout'), opts.timeoutMs, { unref: true });
  }

  try {
    await waited;
    if (lifecycle.reason !== 'exited' && !proc.gone) {
      await raceTimeout(proc.exited, exitGraceMs, { unref: true });
    }
    if (lifecycle.reason === 'exited' && opts.afterExit) {
      await opts.afterExit();
    }
  } finally {
    lifecycle.stopSync('stopped');
    try {
      opts.beforeStop?.();
    } finally {
      await proc.stop(opts.stopTiming).catch(() => {});
    }
  }

  if (lifecycle.reason === 'timeout') return 'timeout';
  if (lifecycle.reason === 'aborted' || opts.signal?.aborted) return 'aborted';
  return 'exited';
}
