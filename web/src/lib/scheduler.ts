// Visibility-aware scheduling primitives for the web UI:
// - startVisiblePolling: non-overlapping polling with exponential backoff that
//   clears its timer completely whenever the page is hidden (zero wakeups in
//   hidden/minimized windows) and resumes cleanly on visibilitychange.
// - useSecondTick / useMinuteClock: module-shared ref-counted clocks that run
//   at most one interval per step across all subscribers and pause whenever
//   the page is hidden or subscriber count drops to zero.

import { useEffect, useState } from 'react';

/** Default maximum backoff delay for startVisiblePolling after failures. */
export const DEFAULT_MAX_BACKOFF_MS = 60_000;

/** Whether the page is currently visible (returns true in non-DOM environments). */
export function isPageVisible(): boolean {
  if (typeof document === 'undefined') return true;
  if (document.hidden) return false;
  return document.visibilityState === undefined || document.visibilityState === 'visible';
}

const visListeners = new Set<(visible: boolean) => void>();

function handleVisibilityChange() {
  const vis = isPageVisible();
  for (const fn of [...visListeners]) fn(vis);
}

/** Subscribes to page visibility transitions; attaches a single shared
 * document visibilitychange listener only while subscribers exist. */
export function onVisibilityChange(fn: (visible: boolean) => void): () => void {
  if (typeof document === 'undefined') return () => {};
  if (visListeners.size === 0) document.addEventListener('visibilitychange', handleVisibilityChange);
  visListeners.add(fn);
  return () => {
    visListeners.delete(fn);
    if (visListeners.size === 0) document.removeEventListener('visibilitychange', handleVisibilityChange);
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

/**
 * Runs `poll` every `ms` while the page is visible, one run at a time, with
 * exponential backoff on thrown/rejected errors. Whenever the page becomes
 * hidden, the pending timeout is cleared so zero timers fire while hidden;
 * returning to visible either triggers a fresh poll (when `runOnShow` is true)
 * or re-arms the timer. Returns the function that stops polling.
 */
export function startVisiblePolling(ms: number, poll: () => unknown, opts: VisiblePollingOptions = {}): () => void {
  const baseMs = Math.max(1, ms);
  const maxWait = opts.maxBackoffMs !== undefined ? Math.max(baseMs, opts.maxBackoffMs) : Math.max(baseMs, DEFAULT_MAX_BACKOFF_MS);
  const immediate = opts.immediate ?? false;
  const runOnShow = opts.runOnShow ?? true;

  let stopped = false;
  let inFlight = false;
  let paused = !isPageVisible();
  let wait = baseMs;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const schedule = (delay: number) => {
    clearTimer();
    if (stopped) return;
    if (!isPageVisible()) {
      paused = true;
      return;
    }
    paused = false;
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped) return;
      if (!isPageVisible()) {
        paused = true;
        return;
      }
      run();
    }, delay);
  };

  const finish = (ok: boolean) => {
    inFlight = false;
    wait = ok ? baseMs : Math.min(wait * 2, maxWait);
    if (stopped) return;
    if (isPageVisible()) schedule(wait);
    else paused = true;
  };

  const run = () => {
    if (stopped || inFlight) return;
    if (!isPageVisible()) {
      paused = true;
      clearTimer();
      return;
    }
    inFlight = true;
    clearTimer();
    let res: unknown;
    try {
      res = poll();
    } catch {
      finish(false);
      return;
    }
    if (res && typeof (res as PromiseLike<unknown>).then === 'function') {
      (res as PromiseLike<unknown>).then(
        () => finish(true),
        () => finish(false),
      );
    } else {
      finish(true);
    }
  };

  const unsubVis = onVisibilityChange((vis) => {
    if (stopped) return;
    if (!vis) {
      paused = true;
      clearTimer();
      return;
    }
    if (!paused) return;
    paused = false;
    if (inFlight) return;
    if (runOnShow) run();
    else schedule(wait);
  });

  if (isPageVisible()) {
    if (immediate) run();
    else schedule(baseMs);
  }

  return () => {
    if (stopped) return;
    stopped = true;
    clearTimer();
    unsubVis();
  };
}

interface SharedClock {
  stepMs: number;
  listeners: Set<() => void>;
  now: number;
  timer?: ReturnType<typeof setInterval>;
  unsubVis?: () => void;
}

const clocks = new Map<number, SharedClock>();

function stopClockTimer(clock: SharedClock) {
  if (clock.timer !== undefined) {
    clearInterval(clock.timer);
    clock.timer = undefined;
  }
}

function startClockTimer(clock: SharedClock) {
  if (clock.timer !== undefined || clock.listeners.size === 0 || !isPageVisible()) return;
  clock.timer = setInterval(() => {
    if (!isPageVisible()) {
      stopClockTimer(clock);
      return;
    }
    clock.now = Date.now();
    for (const fn of [...clock.listeners]) fn();
  }, clock.stepMs);
}

function subscribeClock(stepMs: number, listener: () => void): () => void {
  const step = Math.max(1, Math.floor(stepMs));
  let clock = clocks.get(step);
  if (!clock) {
    clock = { stepMs: step, listeners: new Set(), now: Date.now() };
    clocks.set(step, clock);
  }
  const c = clock;
  const wasEmpty = c.listeners.size === 0;
  c.listeners.add(listener);
  if (wasEmpty) {
    c.now = Date.now();
    c.unsubVis = onVisibilityChange((vis) => {
      if (!vis) {
        stopClockTimer(c);
      } else {
        c.now = Date.now();
        for (const fn of [...c.listeners]) fn();
        startClockTimer(c);
      }
    });
    startClockTimer(c);
  }
  return () => {
    c.listeners.delete(listener);
    if (c.listeners.size === 0) {
      stopClockTimer(c);
      c.unsubVis?.();
      c.unsubVis = undefined;
      if (clocks.get(step) === c) clocks.delete(step);
    }
  };
}

function useSharedClock(active: boolean, stepMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    return subscribeClock(stepMs, () => setNow(Date.now()));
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
