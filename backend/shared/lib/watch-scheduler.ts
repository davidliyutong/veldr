// Authoritative watch lifecycle, stale-callback guard, debounce, and
// coalesced-throttle scheduling shared across hub and machine file/repo
// watchers. Node-compatible so both hub (Node/Electron) and machine (Bun)
// code share one implementation while each watch source keeps its own
// independent scheduler/timer instance.

export interface TimerHandle {
  unref?(): unknown;
}

/** Injectable clock and timer interface for deterministic unit tests. */
export interface WatchClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
  setInterval(fn: () => void, ms: number): TimerHandle;
  clearInterval(handle: TimerHandle): void;
}

/** Default clock backed by global timers (resolved dynamically so fake timers
 * in test suites intercept calls automatically). */
export const systemWatchClock: WatchClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

function unrefTimer(handle: TimerHandle): void {
  handle.unref?.();
}

function isPromiseLike(value: unknown): value is PromiseLike<void> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'then' in value &&
    typeof (value as PromiseLike<void>).then === 'function'
  );
}

// ---------------------------------------------------------------------------
// Watch lifecycle & stale-callback state machine
// ---------------------------------------------------------------------------

/** Mutually exclusive lifecycle phases of a watch owner. Changed only through
 * the explicit transition functions below. */
export type WatchLifecycleState =
  { readonly phase: 'active'; readonly generation: number } | { readonly phase: 'closed'; readonly generation: number };

export function createWatchLifecycle(generation = 1): WatchLifecycleState {
  return { phase: 'active', generation };
}

export function isWatchActive(state: WatchLifecycleState): state is { readonly phase: 'active'; readonly generation: number } {
  return state.phase === 'active';
}

/** Transitions `active` -> `closed` once, advancing generation so any
 * callback or async token captured while active becomes stale. */
export function closeWatchLifecycle(state: WatchLifecycleState): {
  readonly state: WatchLifecycleState;
  readonly closed: boolean;
} {
  if (state.phase === 'closed') return { state, closed: false };
  return { state: { phase: 'closed', generation: state.generation + 1 }, closed: true };
}

/** Returns true only while the lifecycle is active at the captured generation. */
export function isWatchTokenCurrent(state: WatchLifecycleState, token: number): boolean {
  return state.phase === 'active' && state.generation === token;
}

// ---------------------------------------------------------------------------
// Debounced settle task state machine (sliding window from last event)
// ---------------------------------------------------------------------------

/** Mutually exclusive phases of a sliding-window debounced trigger. */
export type DebouncedTaskState =
  { readonly phase: 'idle' } | { readonly phase: 'scheduled'; readonly dueAt: number } | { readonly phase: 'closed' };

export type DebouncedTriggerEffect =
  | { readonly state: DebouncedTaskState; readonly effect: 'none'; readonly cancelTimer: false }
  | { readonly state: DebouncedTaskState; readonly effect: 'run_now'; readonly cancelTimer: boolean }
  | { readonly state: DebouncedTaskState; readonly effect: 'schedule'; readonly delayMs: number; readonly cancelTimer: boolean };

export function createDebouncedTaskState(): DebouncedTaskState {
  return { phase: 'idle' };
}

/** Triggers a debounced task. When `delayMs <= 0`, requests immediate execution;
 * otherwise resets the settle deadline to `now + delayMs`. */
export function triggerDebouncedTask(state: DebouncedTaskState, now: number, delayMs: number): DebouncedTriggerEffect {
  if (state.phase === 'closed') return { state, effect: 'none', cancelTimer: false };
  const cancelTimer = state.phase === 'scheduled';
  if (delayMs <= 0) {
    return { state: { phase: 'idle' }, effect: 'run_now', cancelTimer };
  }
  return { state: { phase: 'scheduled', dueAt: now + delayMs }, effect: 'schedule', delayMs, cancelTimer };
}

/** Transitions `scheduled` -> `idle` when the debounce timer fires. */
export function fireDebouncedTask(state: DebouncedTaskState): { readonly state: DebouncedTaskState; readonly shouldRun: boolean } {
  if (state.phase !== 'scheduled') return { state, shouldRun: false };
  return { state: { phase: 'idle' }, shouldRun: true };
}

/** Cancels a pending debounce timer without closing the task. */
export function cancelDebouncedTask(state: DebouncedTaskState): { readonly state: DebouncedTaskState; readonly cancelTimer: boolean } {
  if (state.phase !== 'scheduled') return { state, cancelTimer: false };
  return { state: { phase: 'idle' }, cancelTimer: true };
}

/** Closes the debounced task permanently. */
export function closeDebouncedTask(state: DebouncedTaskState): {
  readonly state: DebouncedTaskState;
  readonly closed: boolean;
  readonly cancelTimer: boolean;
} {
  if (state.phase === 'closed') return { state, closed: false, cancelTimer: false };
  return { state: { phase: 'closed' }, closed: true, cancelTimer: state.phase === 'scheduled' };
}

// ---------------------------------------------------------------------------
// Coalesced + throttled task state machine (fixed burst window + async gate)
// ---------------------------------------------------------------------------

export interface CoalesceTiming {
  readonly coalesceMs: number;
  readonly throttleMs: number;
}

/** Mutually exclusive phases of a coalesced, throttled task that serializes
 * async runs and remembers triggers arriving mid-run. */
export type CoalescedTaskState =
  | { readonly phase: 'idle'; readonly lastRunAt: number | undefined }
  | { readonly phase: 'scheduled'; readonly lastRunAt: number | undefined; readonly dueAt: number }
  | { readonly phase: 'running'; readonly lastRunAt: number }
  | { readonly phase: 'running_pending'; readonly lastRunAt: number }
  | { readonly phase: 'closed' };

export type CoalescedScheduleEffect =
  | { readonly state: CoalescedTaskState; readonly effect: 'none' }
  | { readonly state: CoalescedTaskState; readonly effect: 'schedule'; readonly delayMs: number };

export function computeCoalesceDelay(lastRunAt: number | undefined, now: number, timing: CoalesceTiming): number {
  const coalesce = Math.max(0, timing.coalesceMs);
  if (lastRunAt === undefined) return coalesce;
  const throttle = Math.max(0, timing.throttleMs);
  return Math.max(0, coalesce, lastRunAt + throttle - now);
}

export function createCoalescedTaskState(): CoalescedTaskState {
  return { phase: 'idle', lastRunAt: undefined };
}

/** Records an incoming event: schedules from `idle`, coalesces in `scheduled`,
 * marks `running_pending` in `running`, and ignores when `closed`. */
export function triggerCoalescedTask(state: CoalescedTaskState, now: number, timing: CoalesceTiming): CoalescedScheduleEffect {
  switch (state.phase) {
    case 'closed':
    case 'scheduled':
    case 'running_pending':
      return { state, effect: 'none' };
    case 'running':
      return { state: { phase: 'running_pending', lastRunAt: state.lastRunAt }, effect: 'none' };
    case 'idle': {
      const delayMs = computeCoalesceDelay(state.lastRunAt, now, timing);
      return {
        state: { phase: 'scheduled', lastRunAt: state.lastRunAt, dueAt: now + delayMs },
        effect: 'schedule',
        delayMs,
      };
    }
  }
}

/** Transitions `idle` or `scheduled` -> `running`, recording `lastRunAt = now`. */
export function beginCoalescedRun(
  state: CoalescedTaskState,
  now: number,
): { readonly state: CoalescedTaskState; readonly started: boolean; readonly cancelTimer: boolean } {
  if (state.phase === 'idle') {
    return { state: { phase: 'running', lastRunAt: now }, started: true, cancelTimer: false };
  }
  if (state.phase === 'scheduled') {
    return { state: { phase: 'running', lastRunAt: now }, started: true, cancelTimer: true };
  }
  return { state, started: false, cancelTimer: false };
}

/** Completes an active run: returns to `idle`, or schedules a follow-up run
 * when events arrived while running (`running_pending`). */
export function finishCoalescedRun(state: CoalescedTaskState, now: number, timing: CoalesceTiming): CoalescedScheduleEffect {
  if (state.phase === 'running') {
    return { state: { phase: 'idle', lastRunAt: state.lastRunAt }, effect: 'none' };
  }
  if (state.phase === 'running_pending') {
    const delayMs = computeCoalesceDelay(state.lastRunAt, now, timing);
    return {
      state: { phase: 'scheduled', lastRunAt: state.lastRunAt, dueAt: now + delayMs },
      effect: 'schedule',
      delayMs,
    };
  }
  return { state, effect: 'none' };
}

/** Closes the coalesced task permanently. */
export function closeCoalescedTask(state: CoalescedTaskState): {
  readonly state: CoalescedTaskState;
  readonly closed: boolean;
  readonly cancelTimer: boolean;
} {
  if (state.phase === 'closed') return { state, closed: false, cancelTimer: false };
  return { state: { phase: 'closed' }, closed: true, cancelTimer: state.phase === 'scheduled' };
}

// ---------------------------------------------------------------------------
// Imperative coordinators backed by the state machines above
// ---------------------------------------------------------------------------

/** Single-occupancy replaceable disposer bound to a WatchScope (e.g. a symlink
 * target watch, directory-inside watch, or recursive watcher). */
export interface WatchDisposerSlot {
  readonly occupied: boolean;
  /** Disposes any previous entry and registers `fn` with the owning scope.
   * If the scope is already closed, invokes `fn` immediately and returns false. */
  replace(fn: () => void): boolean;
  /** Disposes the current entry, if any. */
  clear(): void;
}

export interface DebouncedTaskOptions {
  readonly delayMs: number;
  readonly unref?: boolean;
  readonly clock?: WatchClock;
}

/** Sliding-window debounced runner backed by DebouncedTaskState. */
export class DebouncedTask {
  private _state: DebouncedTaskState = createDebouncedTaskState();
  private timer: TimerHandle | undefined;
  private readonly clock: WatchClock;
  private readonly delayMs: number;
  private readonly unref: boolean;
  private readonly onFire: () => void;

  constructor(onFire: () => void, opts: DebouncedTaskOptions) {
    this.onFire = onFire;
    this.delayMs = opts.delayMs;
    this.unref = opts.unref ?? false;
    this.clock = opts.clock ?? systemWatchClock;
  }

  get state(): DebouncedTaskState {
    return this._state;
  }

  get pending(): boolean {
    return this._state.phase === 'scheduled';
  }

  trigger(): void {
    const res = triggerDebouncedTask(this._state, this.clock.now(), this.delayMs);
    this._state = res.state;
    if (res.cancelTimer) this.clearTimer();
    if (res.effect === 'run_now') {
      this.onFire();
      return;
    }
    if (res.effect === 'schedule') {
      const handle = this.clock.setTimeout(() => {
        if (this.timer !== handle) return;
        this.timer = undefined;
        const fired = fireDebouncedTask(this._state);
        this._state = fired.state;
        if (fired.shouldRun) this.onFire();
      }, res.delayMs);
      if (this.unref) unrefTimer(handle);
      this.timer = handle;
    }
  }

  cancel(): void {
    const res = cancelDebouncedTask(this._state);
    this._state = res.state;
    if (res.cancelTimer) this.clearTimer();
  }

  close(): void {
    const res = closeDebouncedTask(this._state);
    this._state = res.state;
    if (res.cancelTimer) this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      this.clock.clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}

export interface CoalescedRunContext {
  /** True when invoked directly via `runNow()`; false when fired by a coalesced timer. */
  readonly immediate: boolean;
  /** False once the task or its owning scope has closed. */
  readonly isCurrent: () => boolean;
}

export interface CoalescedTaskOptions extends CoalesceTiming {
  readonly unref?: boolean;
  readonly clock?: WatchClock;
  readonly onError?: (error: unknown) => void;
}

/** Coalesced, throttled task runner backed by CoalescedTaskState. Each watch
 * source owns its own CoalescedTask so independent timers stay isolated. */
export class CoalescedTask {
  private _state: CoalescedTaskState = createCoalescedTaskState();
  private timer: TimerHandle | undefined;
  private inFlight: Promise<void> | undefined;
  private readonly clock: WatchClock;
  private readonly timing: CoalesceTiming;
  private readonly unref: boolean;
  private readonly onError: ((error: unknown) => void) | undefined;
  private readonly fn: (ctx: CoalescedRunContext) => void | Promise<void>;

  constructor(fn: (ctx: CoalescedRunContext) => void | Promise<void>, opts: CoalescedTaskOptions) {
    this.fn = fn;
    this.timing = { coalesceMs: opts.coalesceMs, throttleMs: opts.throttleMs };
    this.unref = opts.unref ?? false;
    this.clock = opts.clock ?? systemWatchClock;
    this.onError = opts.onError;
  }

  get state(): CoalescedTaskState {
    return this._state;
  }

  get pending(): boolean {
    return this._state.phase === 'scheduled' || this._state.phase === 'running_pending';
  }

  trigger(): void {
    const res = triggerCoalescedTask(this._state, this.clock.now(), this.timing);
    this._state = res.state;
    if (res.effect === 'schedule') this.armTimer(res.delayMs);
  }

  /** Executes immediately (cancelling any queued timer). If already running,
   * marks a follow-up pending and resolves when the in-flight run settles. */
  runNow(): Promise<void> {
    if (this._state.phase === 'closed') return Promise.resolve();
    if (this._state.phase === 'running' || this._state.phase === 'running_pending') {
      this.trigger();
      return this.inFlight ?? Promise.resolve();
    }
    try {
      const result = this.startRun(true);
      return result ?? Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  }

  close(): void {
    const res = closeCoalescedTask(this._state);
    this._state = res.state;
    if (res.cancelTimer) this.clearTimer();
  }

  private armTimer(delayMs: number): void {
    this.clearTimer();
    const handle = this.clock.setTimeout(() => {
      if (this.timer !== handle) return;
      this.timer = undefined;
      try {
        const result = this.startRun(false);
        if (result) {
          void result.catch((error) => {
            this.onError?.(error);
          });
        }
      } catch (error) {
        this.onError?.(error);
      }
    }, delayMs);
    if (this.unref) unrefTimer(handle);
    this.timer = handle;
  }

  private startRun(immediate: boolean): Promise<void> | undefined {
    const started = beginCoalescedRun(this._state, this.clock.now());
    if (!started.started) return undefined;
    if (started.cancelTimer) this.clearTimer();
    this._state = started.state;

    const ctx: CoalescedRunContext = {
      immediate,
      isCurrent: () => this._state.phase !== 'closed',
    };

    let result: void | Promise<void>;
    try {
      result = this.fn(ctx);
    } catch (error) {
      this.completeRun();
      throw error;
    }

    if (isPromiseLike(result)) {
      const tracked = Promise.resolve(result).finally(() => {
        if (this.inFlight === tracked) this.inFlight = undefined;
        this.completeRun();
      });
      this.inFlight = tracked;
      return tracked;
    }

    this.completeRun();
    return undefined;
  }

  private completeRun(): void {
    const res = finishCoalescedRun(this._state, this.clock.now(), this.timing);
    this._state = res.state;
    if (res.effect === 'schedule') this.armTimer(res.delayMs);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      this.clock.clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}

/** Coordinates cancellation, stale-callback guarding, once-only watcher
 * disposal, and independent child/task schedulers for one watch owner. */
export class WatchScope {
  private _state: WatchLifecycleState = createWatchLifecycle();
  private readonly disposers = new Set<() => void>();
  readonly clock: WatchClock;

  constructor(clock: WatchClock = systemWatchClock) {
    this.clock = clock;
  }

  get state(): WatchLifecycleState {
    return this._state;
  }

  get active(): boolean {
    return isWatchActive(this._state);
  }

  /** Captures the current generation token for async staleness checks. */
  token(): number {
    return this._state.generation;
  }

  /** Returns true only while this scope is still active at `token`. */
  isCurrent(token: number): boolean {
    return isWatchTokenCurrent(this._state, token);
  }

  /** Wraps a callback so late invocations after `close()` are discarded. */
  guard<A extends unknown[]>(fn: (...args: A) => void): (...args: A) => void {
    const token = this._state.generation;
    return (...args: A) => {
      if (isWatchTokenCurrent(this._state, token)) fn(...args);
    };
  }

  /** Registers a once-only synchronous disposer run on `close()`. If already
   * closed, invokes `fn` immediately and returns `undefined`. */
  addDisposer(fn: () => void): (() => void) | undefined {
    if (!isWatchActive(this._state)) {
      fn();
      return undefined;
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

  /** Creates a replaceable single-occupancy disposer slot owned by this scope. */
  createSlot(): WatchDisposerSlot {
    let current: (() => void) | undefined;
    return {
      get occupied(): boolean {
        return current !== undefined;
      },
      replace: (fn: () => void): boolean => {
        if (current) {
          const prev = current;
          current = undefined;
          prev();
        }
        if (!isWatchActive(this._state)) {
          fn();
          return false;
        }
        let handle: (() => void) | undefined;
        handle = this.addDisposer(() => {
          if (current === handle) current = undefined;
          fn();
        });
        current = handle;
        return true;
      },
      clear: (): void => {
        if (!current) return;
        const prev = current;
        current = undefined;
        prev();
      },
    };
  }

  /** Creates a child WatchScope closed automatically when this scope closes.
   * Closing the child detaches it from the parent immediately. */
  child(): WatchScope {
    const sub = new WatchScope(this.clock);
    if (!isWatchActive(this._state)) {
      sub.close();
      return sub;
    }
    const closeChild = () => {
      sub.close();
    };
    this.disposers.add(closeChild);
    sub.addDisposer(() => {
      this.disposers.delete(closeChild);
    });
    return sub;
  }

  /** Schedules a timeout tied to this scope; cleared automatically on close. */
  setTimeout(fn: () => void, ms: number, opts?: { unref?: boolean }): () => void {
    if (!isWatchActive(this._state)) return () => {};
    let handle: TimerHandle | undefined;
    const cancel = this.addDisposer(() => {
      if (handle !== undefined) {
        this.clock.clearTimeout(handle);
        handle = undefined;
      }
    });
    if (!cancel) return () => {};
    const token = this._state.generation;
    handle = this.clock.setTimeout(() => {
      handle = undefined;
      cancel();
      if (isWatchTokenCurrent(this._state, token)) fn();
    }, ms);
    if (opts?.unref) unrefTimer(handle);
    return cancel;
  }

  /** Schedules an interval tied to this scope; cleared automatically on close. */
  setInterval(fn: () => void, ms: number, opts?: { unref?: boolean }): () => void {
    if (!isWatchActive(this._state)) return () => {};
    let handle: TimerHandle | undefined;
    const cancel = this.addDisposer(() => {
      if (handle !== undefined) {
        this.clock.clearInterval(handle);
        handle = undefined;
      }
    });
    if (!cancel) return () => {};
    const token = this._state.generation;
    handle = this.clock.setInterval(() => {
      if (isWatchTokenCurrent(this._state, token)) fn();
    }, ms);
    if (opts?.unref) unrefTimer(handle);
    return cancel;
  }

  /** Watches an AbortSignal while active. Invokes `onAbort` immediately if
   * already aborted; detaches automatically on close or cancel. */
  watchAbort(signal: AbortSignal, onAbort: () => void): () => void {
    if (!isWatchActive(this._state)) return () => {};
    if (signal.aborted) {
      onAbort();
      return () => {};
    }
    const token = this._state.generation;
    let cancel: (() => void) | undefined;
    const listener = () => {
      cancel?.();
      if (isWatchTokenCurrent(this._state, token)) onAbort();
    };
    cancel = this.addDisposer(() => {
      signal.removeEventListener('abort', listener);
    });
    if (!cancel) return () => {};
    signal.addEventListener('abort', listener, { once: true });
    return cancel;
  }

  /** Creates an independent DebouncedTask owned by this scope. */
  debounce(fn: () => void, opts: Omit<DebouncedTaskOptions, 'clock'>): DebouncedTask {
    const task = new DebouncedTask(this.guard(fn), { ...opts, clock: this.clock });
    this.addDisposer(() => task.close());
    return task;
  }

  /** Creates an independent CoalescedTask owned by this scope. */
  coalesce(fn: (ctx: CoalescedRunContext) => void | Promise<void>, opts: Omit<CoalescedTaskOptions, 'clock'>): CoalescedTask {
    const token = this._state.generation;
    const task = new CoalescedTask(
      (ctx) => {
        if (!isWatchTokenCurrent(this._state, token)) return;
        return fn({
          immediate: ctx.immediate,
          isCurrent: () => ctx.isCurrent() && isWatchTokenCurrent(this._state, token),
        });
      },
      { ...opts, clock: this.clock },
    );
    this.addDisposer(() => task.close());
    return task;
  }

  /** Transitions `active` -> `closed` once and runs every registered disposer.
   * Throwing disposers never skip remaining disposers; the first error is rethrown. */
  close(): boolean {
    const res = closeWatchLifecycle(this._state);
    if (!res.closed) return false;
    this._state = res.state;
    const fns = [...this.disposers];
    this.disposers.clear();
    let failed: { readonly error: unknown } | undefined;
    for (const fn of fns) {
      try {
        fn();
      } catch (error) {
        failed ??= { error };
      }
    }
    if (failed) throw failed.error;
    return true;
  }
}
