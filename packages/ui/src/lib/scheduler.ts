import { followWindows, workbenchWindows } from '../window';
import { useEffect, useState } from 'react';

/** Default maximum backoff delay for startVisiblePolling after failures. */
export const DEFAULT_MAX_BACKOFF_MS = 60_000;

/** Whether the page is currently visible (returns true in non-DOM environments). */
export function isPageVisible(): boolean {
  const windows = workbenchWindows();
  return (
    !windows.length ||
    windows.some(({ document: d }) => !d?.hidden && (d?.visibilityState === undefined || d.visibilityState === 'visible'))
  );
}

// @state visible-scheduling | Window visibility and subscriber | Page hidden, listener removed or task stopped | Resume a visible owner without overlapping a pending poll | Stop timers and release the last document listener | Browser window
let stopVisibility: (() => void) | undefined;
const visListeners = new Set<(visible: boolean) => void>();

function handleVisibilityChange() {
  const vis = isPageVisible();
  for (const fn of [...visListeners]) if (visListeners.has(fn)) fn(vis);
}

/** Subscribes to page visibility transitions; attaches a single shared
 * document visibilitychange listener only while subscribers exist. */
export function onVisibilityChange(fn: (visible: boolean) => void): () => void {
  if (!visListeners.size)
    stopVisibility = followWindows((owner) => {
      owner.document?.addEventListener('visibilitychange', handleVisibilityChange);
      if (visListeners.size) handleVisibilityChange();
      return () => {
        owner.document?.removeEventListener('visibilitychange', handleVisibilityChange);
        if (visListeners.size) handleVisibilityChange();
      };
    });
  const listener = (visible: boolean) => fn(visible);
  visListeners.add(listener);
  return () => {
    visListeners.delete(listener);
    if (!visListeners.size) {
      stopVisibility?.();
      stopVisibility = undefined;
    }
  };
}

export interface VisiblePollingOptions {
  /** Maximum wait between polls after consecutive failures (default 60_000).
   * Pass a value <= ms (e.g. ms or 0) to disable exponential backoff. */
  maxBackoffMs?: number;
  /** Run poll immediately on start when the page is visible (default false). */
  immediate?: boolean;
  /** Trigger a fresh poll immediately when the page becomes visible again (default true). */
  runOnShow?: boolean;
}

type PollState = { kind: 'paused' | 'running' | 'stopped' } | { kind: 'waiting'; timer: ReturnType<typeof setTimeout> };

// A running poll owns the next scheduling decision, even across hide/show.
export function startVisiblePolling(ms: number, poll: () => unknown, opts: VisiblePollingOptions = {}): () => void {
  const base = Math.max(1, ms);
  const max = Math.max(base, opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
  let wait = base;
  let phase: PollState = { kind: 'paused' };
  function transition(next: PollState) {
    if (phase.kind === 'waiting') clearTimeout(phase.timer);
    phase = next;
  }
  function schedule() {
    transition(isPageVisible() ? { kind: 'waiting', timer: setTimeout(run, wait) } : { kind: 'paused' });
  }
  function finish(ok: boolean) {
    if (phase.kind !== 'running') return;
    wait = ok ? base : Math.min(wait * 2, max);
    schedule();
  }
  function run() {
    if (!isPageVisible()) return transition({ kind: 'paused' });
    transition({ kind: 'running' });
    try {
      const result = poll();
      if (typeof (result as PromiseLike<unknown> | undefined)?.then === 'function')
        Promise.resolve(result).then(
          () => finish(true),
          () => finish(false),
        );
      else finish(true);
    } catch {
      finish(false);
    }
  }
  const unsubscribe = onVisibilityChange((visible) => {
    if (!visible && phase.kind === 'waiting') transition({ kind: 'paused' });
    else if (visible && phase.kind === 'paused') {
      if (opts.runOnShow === false) schedule();
      else run();
    }
  });
  if (opts.immediate) run();
  else schedule();
  return () => {
    transition({ kind: 'stopped' });
    unsubscribe();
  };
}

export interface KeepAliveOptions {
  /** Run tick immediately on start (default false). */
  immediate?: boolean;
  /** External abort signal that stops this keep-alive loop. */
  signal?: AbortSignal;
  /** Trigger an immediate wake sync when page visibility returns from hidden
   * to visible (default true), without overlapping an in-flight tick. */
  runOnWake?: boolean;
}

type KeepAliveState = { kind: 'idle' | 'running' | 'stopped' } | { kind: 'waiting'; timer: ReturnType<typeof setTimeout> };

/** Keeps a live-window resource lease alive regardless of page visibility.
 * Never pauses when hidden, never overlaps async ticks, and optionally runs
 * a wake sync on hidden -> visible transitions (e.g. after OS sleep). */
export function startKeepAlive(ms: number, tick: () => unknown, opts: KeepAliveOptions = {}): () => void {
  const interval = Math.max(1, ms);
  if (opts.signal?.aborted) return () => {};
  let phase: KeepAliveState = { kind: 'idle' };
  let wasHidden = !isPageVisible();

  function transition(next: KeepAliveState) {
    if (phase.kind === 'waiting') clearTimeout(phase.timer);
    phase = next;
  }
  function schedule() {
    if (phase.kind === 'stopped') return;
    transition({ kind: 'waiting', timer: setTimeout(run, interval) });
  }
  function finish() {
    if (phase.kind !== 'running') return;
    schedule();
  }
  function run() {
    if (phase.kind === 'stopped' || phase.kind === 'running') return;
    transition({ kind: 'running' });
    try {
      const result = tick();
      if (typeof (result as PromiseLike<unknown> | undefined)?.then === 'function') Promise.resolve(result).then(finish, finish);
      else finish();
    } catch {
      finish();
    }
  }

  const unsubscribe =
    opts.runOnWake === false
      ? undefined
      : onVisibilityChange((visible) => {
          if (!visible) {
            wasHidden = true;
            return;
          }
          if (!wasHidden) return;
          wasHidden = false;
          if (phase.kind === 'waiting') run();
        });

  const stop = () => {
    if (phase.kind === 'stopped') return;
    transition({ kind: 'stopped' });
    unsubscribe?.();
    opts.signal?.removeEventListener('abort', stop);
  };
  opts.signal?.addEventListener('abort', stop, { once: true });

  if (opts.immediate) run();
  else schedule();
  return stop;
}

export interface PeriodicTaskOptions {
  /** External abort signal that stops this periodic task. */
  signal?: AbortSignal;
  /** Pause timer wakeups while hidden while preserving the absolute nextDueAt
   * deadline so hiding never resets or starves the countdown (default true).
   * Pass false to keep firing on schedule even while hidden. */
  pauseWhenHidden?: boolean;
  /** Run immediately on start when permitted (default false). */
  immediate?: boolean;
}

type PeriodicState = { kind: 'paused' | 'running' | 'stopped' } | { kind: 'waiting'; timer: ReturnType<typeof setTimeout> };

/** Schedules a periodic background task against an absolute deadline (nextDueAt).
 * Hiding the page never resets the countdown; when returning to visible, a task
 * whose deadline has passed fires immediately without overlapping prior runs. */
export function startPeriodicTask(ms: number, runTask: () => unknown, opts: PeriodicTaskOptions = {}): () => void {
  const interval = Math.max(1, ms);
  if (opts.signal?.aborted) return () => {};
  const pauseWhenHidden = opts.pauseWhenHidden !== false;
  let nextDueAt = opts.immediate ? Date.now() : Date.now() + interval;
  let phase: PeriodicState = { kind: 'paused' };

  function transition(next: PeriodicState) {
    if (phase.kind === 'waiting') clearTimeout(phase.timer);
    phase = next;
  }
  function arm() {
    if (phase.kind === 'stopped') return;
    if (pauseWhenHidden && !isPageVisible()) {
      transition({ kind: 'paused' });
      return;
    }
    const remaining = nextDueAt - Date.now();
    if (remaining <= 0) {
      execute();
      return;
    }
    transition({ kind: 'waiting', timer: setTimeout(execute, remaining) });
  }
  function finish() {
    if (phase.kind !== 'running') return;
    nextDueAt = Date.now() + interval;
    arm();
  }
  function execute() {
    if (phase.kind === 'stopped' || phase.kind === 'running') return;
    if (pauseWhenHidden && !isPageVisible()) {
      transition({ kind: 'paused' });
      return;
    }
    transition({ kind: 'running' });
    try {
      const result = runTask();
      if (typeof (result as PromiseLike<unknown> | undefined)?.then === 'function') Promise.resolve(result).then(finish, finish);
      else finish();
    } catch {
      finish();
    }
  }

  const unsubscribe = onVisibilityChange((visible) => {
    if (phase.kind === 'stopped') return;
    if (!visible) {
      if (pauseWhenHidden && phase.kind === 'waiting') transition({ kind: 'paused' });
      return;
    }
    if (phase.kind === 'paused') arm();
    else if (phase.kind === 'waiting' && Date.now() >= nextDueAt) execute();
  });

  const stop = () => {
    if (phase.kind === 'stopped') return;
    transition({ kind: 'stopped' });
    unsubscribe();
    opts.signal?.removeEventListener('abort', stop);
  };
  opts.signal?.addEventListener('abort', stop, { once: true });

  arm();
  return stop;
}

interface SharedClock {
  listeners: Set<(time: number) => void>;
  stop(): void;
}

const clocks = new Map<number, SharedClock>();

function sharedClock(step: number): SharedClock {
  const listeners = new Set<(time: number) => void>();
  let timer: ReturnType<typeof setInterval> | undefined;
  const pause = () => {
    clearInterval(timer);
    timer = undefined;
  };
  const tick = () => {
    if (!isPageVisible()) return pause();
    const now = Date.now();
    for (const fn of [...listeners]) if (listeners.has(fn)) fn(now);
  };
  const resume = () => {
    timer ??= setInterval(tick, step);
  };
  const unsubscribe = onVisibilityChange((visible) => {
    if (!visible) return pause();
    resume();
    tick();
  });
  if (isPageVisible()) resume();
  return {
    listeners,
    stop() {
      pause();
      unsubscribe();
    },
  };
}

function useSharedClock(active: boolean, stepMs: number): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const step = Math.max(1, Math.floor(stepMs));
    const clock = clocks.get(step) ?? sharedClock(step);
    clocks.set(step, clock);
    clock.listeners.add(setNow);
    setNow(Date.now());
    return () => {
      clock.listeners.delete(setNow);
      if (!clock.listeners.size) {
        clocks.delete(step);
        clock.stop();
      }
    };
  }, [active, stepMs]);
  return now;
}

/** Shared 1s clock (Unix ms) ref-counted across all active subscribers and
 * paused automatically whenever the page is hidden or no subscriber is active. */
export function useSecondTick(active: boolean): number {
  return useSharedClock(active, 1000);
}

/** Shared relative-time clock (Unix ms, default 30s step) ref-counted across
 * all active subscribers and paused whenever the page is hidden or unused. */
export function useMinuteClock(active: boolean, stepMs = 30_000): number {
  return useSharedClock(active, stepMs);
}
