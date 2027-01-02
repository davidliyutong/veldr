// @vitest-environment jsdom
//
// Visibility-aware scheduling scaffold (lib/scheduler.ts):
// - startVisiblePolling: zero timers while hidden, automatic resume on visible,
//   non-overlapping runs, and exponential backoff on error;
// - useSecondTick & useMinuteClock: single module-shared interval ref-counted
//   across subscribers, paused when hidden, torn down to 0 timers when unused.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@workspace/ui/testing/teardown';
import { trackWindow } from '@workspace/ui/window';
import { startKeepAlive, startPeriodicTask, startVisiblePolling, useMinuteClock, useSecondTick } from '@workspace/ui/scheduler';

function setVisibility(state: 'visible' | 'hidden', dispatch = true) {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  Object.defineProperty(document, 'hidden', { value: state === 'hidden', configurable: true });
  if (dispatch) document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  vi.useFakeTimers();
  setVisibility('visible', false);
});

afterEach(() => {
  setVisibility('visible', false);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('startVisiblePolling', () => {
  it('resumes shared work for a visible child and pauses on its disposal when the opener stays hidden', async () => {
    setVisibility('hidden');
    const frame = document.body.appendChild(document.createElement('iframe'));
    const child = frame.contentWindow!;
    Object.defineProperty(child.document, 'hidden', { value: false });
    Object.defineProperty(child.document, 'visibilityState', { value: 'visible' });
    const poll = vi.fn();
    const stop = startVisiblePolling(1000, poll);
    const dispose = trackWindow(child);
    try {
      expect(poll).toHaveBeenCalledTimes(1);
      dispose();
      await vi.advanceTimersByTimeAsync(3000);
      expect(poll).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      dispose();
      frame.remove();
    }
  });
  it('clears all timers when hidden (zero wakeups) and triggers a fresh poll on visibilitychange to visible', async () => {
    let calls = 0;
    const stop = startVisiblePolling(1000, () => {
      calls++;
    });

    expect(calls).toBe(0);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(1);

    // Hide the page: pending timeout is cleared immediately, zero timers remain.
    setVisibility('hidden');
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toBe(1);
    expect(vi.getTimerCount()).toBe(0);

    // Return to visible: triggers an immediate poll (runOnShow default true) and re-arms.
    setVisibility('visible');
    expect(calls).toBe(2);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(3);

    stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(3);
  });

  it('starts dormant with zero timers when mounted while hidden, and honors immediate & runOnShow options', async () => {
    setVisibility('hidden', false);
    let calls = 0;
    const stop = startVisiblePolling(
      2000,
      () => {
        calls++;
      },
      { immediate: true, runOnShow: true },
    );

    expect(calls).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls).toBe(0);

    // Showing the page runs immediately and arms the next tick.
    setVisibility('visible');
    expect(calls).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    // Spurious visibilitychange while already visible does not duplicate the poll.
    document.dispatchEvent(new Event('visibilitychange'));
    expect(calls).toBe(1);

    stop();
    expect(vi.getTimerCount()).toBe(0);

    // runOnShow: false re-arms without running immediately on show.
    setVisibility('hidden', false);
    let lazyCalls = 0;
    const stopLazy = startVisiblePolling(
      2000,
      () => {
        lazyCalls++;
      },
      { immediate: false, runOnShow: false },
    );
    expect(vi.getTimerCount()).toBe(0);
    setVisibility('visible');
    expect(lazyCalls).toBe(0);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(lazyCalls).toBe(1);
    stopLazy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('prevents overlapping async runs and applies exponential backoff capped at maxBackoffMs', async () => {
    let calls = 0;
    let fail = false;
    let release = () => {};
    const stop = startVisiblePolling(
      1000,
      () => {
        calls++;
        if (fail) return Promise.reject(new Error('boom'));
        return new Promise<void>((r) => (release = r));
      },
      { maxBackoffMs: 4000, immediate: true },
    );

    expect(calls).toBe(1);
    // While in-flight, advancing time or hiding/showing never starts a concurrent run.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(1);
    setVisibility('hidden');
    setVisibility('visible');
    expect(calls).toBe(1);

    // Resolve -> schedules next at base interval (1s).
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);

    // Fail -> 2s -> 4s -> 4s (capped).
    fail = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(3);
    await vi.advanceTimersByTimeAsync(3999);
    expect(calls).toBe(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(4);
    await vi.advanceTimersByTimeAsync(4000);
    expect(calls).toBe(5);

    // Succeed -> resets wait back to base 1s.
    fail = false;
    await vi.advanceTimersByTimeAsync(4000);
    expect(calls).toBe(6);
    release();
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(7);

    stop();
    release();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(7);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not re-arm if hidden while an async poll is in flight', async () => {
    let calls = 0;
    let release = () => {};
    const stop = startVisiblePolling(
      1000,
      () => {
        calls++;
        return new Promise<void>((r) => (release = r));
      },
      { immediate: true },
    );

    expect(calls).toBe(1);
    setVisibility('hidden');
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toBe(1);

    setVisibility('visible');
    expect(calls).toBe(2);
    stop();
    release();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('shared clocks', () => {
  const ui = withTestRoot();
  it.each([
    { name: 'seconds', step: 1000, useClock: useSecondTick },
    { name: 'relative time', step: 30000, useClock: useMinuteClock },
  ])('shares one $name timer until the last subscriber leaves', async ({ step, useClock }) => {
    const interval = vi.spyOn(globalThis, 'setInterval');
    function Clock({ active }: { active: boolean }) {
      return createElement('span', null, String(useClock(active)));
    }
    const render = (a: boolean, b: boolean) =>
      ui.renderAsync(createElement('div', null, createElement(Clock, { active: a }), createElement(Clock, { active: b })));
    const times = () => [...ui.host.querySelectorAll('span')].map((el) => Number(el.textContent));
    const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
    await render(false, false);
    expect(interval).not.toHaveBeenCalled();
    await render(true, true);
    expect(interval).toHaveBeenCalledTimes(1);
    const start = Date.now();
    await advance(step - 1);
    expect(times()).toEqual([start, start]);
    await advance(1);
    expect(times()).toEqual([start + step, start + step]);
    act(() => setVisibility('hidden'));
    expect(vi.getTimerCount()).toBe(0);
    await advance(4 * step);
    expect(times()).toEqual([start + step, start + step]);
    act(() => setVisibility('visible'));
    expect(times()).toEqual([Date.now(), Date.now()]);
    await render(false, true);
    expect(vi.getTimerCount()).toBe(1);
    await render(false, false);
    expect(vi.getTimerCount()).toBe(0);
    await render(true, true);
    ui.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('startKeepAlive', () => {
  it('continues ticking while hidden, syncs on wake (hidden -> visible), and never overlaps async ticks', async () => {
    let calls = 0;
    let release: (() => void) | undefined;
    const stop = startKeepAlive(1000, () => {
      calls++;
      if (calls === 4) {
        return new Promise<void>((r) => {
          release = r;
        });
      }
      return undefined;
    });

    expect(calls).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(1);

    // Hide page: timer stays armed and keeps firing while hidden.
    setVisibility('hidden');
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toBe(3);

    // Wake (hidden -> visible) triggers an immediate wake sync (runOnWake default true).
    setVisibility('visible');
    expect(calls).toBe(4);
    expect(release).toBeDefined();

    // While tick #4 is in-flight, timers and visibility flips never start a concurrent tick.
    await vi.advanceTimersByTimeAsync(5000);
    setVisibility('hidden');
    setVisibility('visible');
    expect(calls).toBe(4);

    // Completing tick #4 re-arms cleanly at 1000ms.
    release!();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(5);

    // Spurious visibilitychange while already visible does not fire an extra wake tick.
    document.dispatchEvent(new Event('visibilitychange'));
    expect(calls).toBe(5);

    stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toBe(5);
  });

  it('honors immediate, runOnWake: false, error resilience, and AbortSignal', async () => {
    const ac = new AbortController();
    let calls = 0;
    startKeepAlive(
      1000,
      () => {
        calls++;
        if (calls === 2) return Promise.reject(new Error('transient'));
        return undefined;
      },
      { immediate: true, runOnWake: false, signal: ac.signal },
    );

    expect(calls).toBe(1);
    setVisibility('hidden');
    setVisibility('visible');
    // runOnWake: false does not run extra tick on wake.
    expect(calls).toBe(1);

    // Rejected tick still re-arms next tick.
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(3);

    ac.abort();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toBe(3);

    // Pre-aborted signal does nothing.
    const late = vi.fn();
    startKeepAlive(1000, late, { immediate: true, signal: ac.signal });
    expect(late).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('startPeriodicTask', () => {
  it('preserves absolute nextDueAt across hide/show without resetting countdown and fires immediately when overdue', async () => {
    let calls = 0;
    const stop = startPeriodicTask(10_000, () => {
      calls++;
    });

    // Advance 6s, then hide for 2s (total 8s < 10s deadline).
    await vi.advanceTimersByTimeAsync(6000);
    setVisibility('hidden');
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toBe(0);

    // Show at t=8s: arms ONLY the remaining 2s (not a fresh 10s!).
    setVisibility('visible');
    expect(calls).toBe(0);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1999);
    expect(calls).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(1);

    // Next due at t=20s. Hide at t=15s and stay hidden until t=25s (overdue!).
    await vi.advanceTimersByTimeAsync(5000);
    setVisibility('hidden');
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(1);

    // Returning to visible while overdue fires immediately!
    setVisibility('visible');
    expect(calls).toBe(2);
    expect(vi.getTimerCount()).toBe(1);

    // Next run is 10s after the overdue completion (t=35s).
    await vi.advanceTimersByTimeAsync(9999);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(3);

    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('supports pauseWhenHidden: false, non-overlapping async execution, and AbortSignal cancellation', async () => {
    const ac = new AbortController();
    let calls = 0;
    let release: (() => void) | undefined;
    startPeriodicTask(
      2000,
      () => {
        calls++;
        if (calls === 2) {
          return new Promise<void>((r) => {
            release = r;
          });
        }
        return undefined;
      },
      { pauseWhenHidden: false, signal: ac.signal },
    );

    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toBe(1);

    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toBe(2);

    // While run #2 is in-flight, advancing time does not overlap.
    await vi.advanceTimersByTimeAsync(6000);
    expect(calls).toBe(2);

    release!();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toBe(3);

    ac.abort();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(3);
  });
});
