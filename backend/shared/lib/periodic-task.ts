// Authoritative single-shot periodic task lifecycle shared across hub plugins
// and services. Node-compatible so both hub (Node/Electron) and Bun code share
// one implementation.

/** Maximum delay accepted by Node.js/Bun `setTimeout` (signed 32-bit int). */
export const MAX_TIMEOUT_MS = 2_147_483_647;

export interface PeriodicTimerHandle {
  unref?: () => void;
}

export interface PeriodicTaskTimers<TTimer = ReturnType<typeof setTimeout>> {
  setTimeout(fn: () => void, ms: number): TTimer;
  clearTimeout(timer: TTimer): void;
}

/** Mutually exclusive lifecycle phases of a single-shot periodic task. Changed
 * only through the explicit transition functions below. */
export type PeriodicTaskState<TTimer = ReturnType<typeof setTimeout>> =
  | { readonly phase: 'stopped' }
  | { readonly phase: 'idle' }
  | { readonly phase: 'scheduled'; readonly timer: TTimer; readonly delayMs: number }
  | { readonly phase: 'running'; readonly afterRun: 'reschedule' | 'stop' }
  | { readonly phase: 'disposed' };

export function createPeriodicTaskState<TTimer = ReturnType<typeof setTimeout>>(): PeriodicTaskState<TTimer> {
  return { phase: 'stopped' };
}

export function isPeriodicTaskArmed<TTimer>(
  state: PeriodicTaskState<TTimer>,
): state is { readonly phase: 'scheduled'; readonly timer: TTimer; readonly delayMs: number } {
  return state.phase === 'scheduled';
}

export function isPeriodicTaskEnabled<TTimer>(state: PeriodicTaskState<TTimer>): boolean {
  return state.phase === 'idle' || state.phase === 'scheduled' || (state.phase === 'running' && state.afterRun === 'reschedule');
}

/** Clamps a delay in milliseconds to `[0, MAX_TIMEOUT_MS]` for `setTimeout`.
 * Returns `undefined` when no timer should be armed (`null`, `undefined`, or
 * non-finite values). */
export function clampPeriodicDelay(delayMs: number | null | undefined): number | undefined {
  if (delayMs === null || delayMs === undefined || !Number.isFinite(delayMs)) return undefined;
  if (delayMs <= 0) return 0;
  return Math.min(delayMs, MAX_TIMEOUT_MS);
}

/** Activates a stopped task (`stopped` -> `idle`) or cancels a pending stop
 * while `running`. Already-active and `disposed` states are no-ops. */
export function startPeriodicTask<TTimer>(state: PeriodicTaskState<TTimer>): {
  readonly state: PeriodicTaskState<TTimer>;
  readonly shouldSchedule: boolean;
} {
  if (state.phase === 'stopped') return { state: { phase: 'idle' }, shouldSchedule: true };
  if (state.phase === 'running' && state.afterRun === 'stop') {
    return { state: { phase: 'running', afterRun: 'reschedule' }, shouldSchedule: false };
  }
  return { state, shouldSchedule: false };
}

/** Clears an armed timer (`scheduled` -> `idle`) and returns its handle for
 * cancellation. All other phases are no-ops. */
export function disarmPeriodicTask<TTimer>(state: PeriodicTaskState<TTimer>): {
  readonly state: PeriodicTaskState<TTimer>;
  readonly timer: TTimer | undefined;
} {
  if (state.phase !== 'scheduled') return { state, timer: undefined };
  return { state: { phase: 'idle' }, timer: state.timer };
}

/** Arms a single-shot timer from `idle` (`idle` -> `scheduled`). Refuses to
 * arm in any other phase so callers cannot overwrite a live timer or arm after
 * stop/dispose. */
export function armPeriodicTask<TTimer>(
  state: PeriodicTaskState<TTimer>,
  timer: TTimer,
  delayMs: number,
): { readonly state: PeriodicTaskState<TTimer>; readonly armed: boolean } {
  if (state.phase !== 'idle') return { state, armed: false };
  return { state: { phase: 'scheduled', timer, delayMs }, armed: true };
}

/** Transitions `scheduled` -> `running` only when the firing timer matches the
 * currently armed handle, discarding stale callbacks. */
export function beginPeriodicRun<TTimer>(
  state: PeriodicTaskState<TTimer>,
  timer: TTimer,
): { readonly state: PeriodicTaskState<TTimer>; readonly started: boolean } {
  if (state.phase !== 'scheduled' || state.timer !== timer) return { state, started: false };
  return { state: { phase: 'running', afterRun: 'reschedule' }, started: true };
}

/** Completes an active run: returns to `idle` (signaling a reschedule) unless
 * `stop()` was requested during the run (`stopped`) or the task was already
 * `disposed`. */
export function finishPeriodicRun<TTimer>(state: PeriodicTaskState<TTimer>): {
  readonly state: PeriodicTaskState<TTimer>;
  readonly shouldSchedule: boolean;
} {
  if (state.phase !== 'running') return { state, shouldSchedule: false };
  if (state.afterRun === 'stop') return { state: { phase: 'stopped' }, shouldSchedule: false };
  return { state: { phase: 'idle' }, shouldSchedule: true };
}

/** Stops the task, returning any armed timer handle to cancel. If a run is in
 * progress, marks it to stop once finished instead of rescheduling. */
export function stopPeriodicTask<TTimer>(state: PeriodicTaskState<TTimer>): {
  readonly state: PeriodicTaskState<TTimer>;
  readonly timer: TTimer | undefined;
} {
  if (state.phase === 'stopped' || state.phase === 'disposed') return { state, timer: undefined };
  if (state.phase === 'scheduled') return { state: { phase: 'stopped' }, timer: state.timer };
  if (state.phase === 'idle') return { state: { phase: 'stopped' }, timer: undefined };
  return {
    state: state.afterRun === 'stop' ? state : { phase: 'running', afterRun: 'stop' },
    timer: undefined,
  };
}

/** Permanently disposes the task, returning any armed timer handle to cancel.
 * Once `disposed`, subsequent starts, reschedules, and run completions are
 * no-ops. */
export function disposePeriodicTask<TTimer>(state: PeriodicTaskState<TTimer>): {
  readonly state: PeriodicTaskState<TTimer>;
  readonly timer: TTimer | undefined;
} {
  if (state.phase === 'disposed') return { state, timer: undefined };
  if (state.phase === 'scheduled') return { state: { phase: 'disposed' }, timer: state.timer };
  return { state: { phase: 'disposed' }, timer: undefined };
}

function unrefTimer(timer: unknown): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof (timer as PeriodicTimerHandle).unref === 'function') {
    (timer as PeriodicTimerHandle).unref!();
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<void> {
  return (
    value !== null && (typeof value === 'object' || typeof value === 'function') && typeof (value as PromiseLike<void>).then === 'function'
  );
}

const defaultTimers: PeriodicTaskTimers<ReturnType<typeof setTimeout>> = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (timer) => clearTimeout(timer),
};

export interface PeriodicTaskOptions<TTimer = ReturnType<typeof setTimeout>> {
  /** Computes the next delay in milliseconds, or `undefined`/`null` when no
   * timer should be armed. Non-finite values leave the task idle. */
  nextDelay: () => number | null | undefined;
  /** Runs one task pass. May be synchronous or async; overlapping runs are
   * prevented and rescheduling happens only after completion. */
  run: () => void | Promise<void>;
  /** Called if `run` throws synchronously or rejects asynchronously (or if
   * post-run `nextDelay` throws), before transitioning out of `running`. */
  onError?: (error: unknown) => void;
  /** Whether to start active immediately (default: `false`). */
  enabled?: boolean;
  /** Whether to call `.unref()` on armed timers (default: `true`). */
  unref?: boolean;
  /** Injectable timer primitives for deterministic tests. */
  timers?: PeriodicTaskTimers<TTimer>;
}

/** Coordinates single-shot timer arming, non-overlapping execution, enable/stop
 * toggling, and permanent disposal for a PeriodicTaskState owner. */
export class PeriodicTask<TTimer = ReturnType<typeof setTimeout>> {
  private _state: PeriodicTaskState<TTimer> = createPeriodicTaskState();
  private readonly nextDelayFn: () => number | null | undefined;
  private readonly runFn: () => void | Promise<void>;
  private readonly onErrorFn?: (error: unknown) => void;
  private readonly shouldUnref: boolean;
  private readonly timers: PeriodicTaskTimers<TTimer>;

  constructor(opts: PeriodicTaskOptions<TTimer>) {
    this.nextDelayFn = opts.nextDelay;
    this.runFn = opts.run;
    this.onErrorFn = opts.onError;
    this.shouldUnref = opts.unref ?? true;
    this.timers = (opts.timers ?? defaultTimers) as PeriodicTaskTimers<TTimer>;
    if (opts.enabled) this.start();
  }

  get state(): PeriodicTaskState<TTimer> {
    return this._state;
  }

  get armed(): boolean {
    return isPeriodicTaskArmed(this._state);
  }

  get running(): boolean {
    return this._state.phase === 'running';
  }

  get enabled(): boolean {
    return isPeriodicTaskEnabled(this._state);
  }

  get disposed(): boolean {
    return this._state.phase === 'disposed';
  }

  /** Activates the task and arms its next timer if `nextDelay()` returns one. */
  start(): void {
    const res = startPeriodicTask(this._state);
    this._state = res.state;
    if (res.shouldSchedule) this.scheduleNow();
  }

  /** Cancels any armed timer and stops future scheduling until `start()`. */
  stop(): void {
    const res = stopPeriodicTask(this._state);
    this._state = res.state;
    if (res.timer !== undefined) this.timers.clearTimeout(res.timer);
  }

  /** Toggles between `start()` and `stop()`. */
  setEnabled(enabled: boolean): void {
    if (enabled) this.start();
    else this.stop();
  }

  /** Recomputes `nextDelay()` and re-arms the single-shot timer when active and
   * not currently running. While `running`, the completion path reschedules. */
  reschedule(): void {
    if (this._state.phase !== 'idle' && this._state.phase !== 'scheduled') return;
    const disarmed = disarmPeriodicTask(this._state);
    this._state = disarmed.state;
    if (disarmed.timer !== undefined) this.timers.clearTimeout(disarmed.timer);
    this.scheduleNow();
  }

  /** Permanently cancels any armed timer and prevents future runs or timers. */
  dispose(): void {
    const res = disposePeriodicTask(this._state);
    this._state = res.state;
    if (res.timer !== undefined) this.timers.clearTimeout(res.timer);
  }

  private scheduleNow(): void {
    if (this._state.phase !== 'idle') return;
    const delayMs = clampPeriodicDelay(this.nextDelayFn());
    if (delayMs === undefined || this._state.phase !== 'idle') return;
    let timer: TTimer | undefined;
    timer = this.timers.setTimeout(() => {
      if (timer !== undefined) this.fire(timer);
    }, delayMs);
    const res = armPeriodicTask(this._state, timer, delayMs);
    if (!res.armed) {
      this.timers.clearTimeout(timer);
      return;
    }
    this._state = res.state;
    if (this.shouldUnref) unrefTimer(timer);
  }

  private fire(timer: TTimer): void {
    const started = beginPeriodicRun(this._state, timer);
    if (!started.started) return;
    this._state = started.state;

    const finish = () => {
      const finished = finishPeriodicRun(this._state);
      this._state = finished.state;
      if (!finished.shouldSchedule) return;
      try {
        this.scheduleNow();
      } catch (error) {
        this.onErrorFn?.(error);
      }
    };

    let result: void | Promise<void>;
    try {
      result = this.runFn();
    } catch (error) {
      try {
        this.onErrorFn?.(error);
      } finally {
        finish();
      }
      return;
    }

    if (isPromiseLike(result)) {
      void result.then(
        () => {
          finish();
        },
        (error) => {
          try {
            this.onErrorFn?.(error);
          } finally {
            finish();
          }
        },
      );
      return;
    }

    finish();
  }
}
