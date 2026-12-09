// @vitest-environment jsdom
//
// Visibility-aware scheduling scaffold (lib/scheduler.ts):
// - startVisiblePolling: zero timers while hidden, automatic resume on visible,
//   non-overlapping runs, and exponential backoff on error;
// - useSecondTick & useMinuteClock: single module-shared interval ref-counted
//   across subscribers, paused when hidden, torn down to 0 timers when unused.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { startVisiblePolling, useMinuteClock, useSecondTick } from '../lib/scheduler';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

describe('useSecondTick & useMinuteClock', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('shares a single 1s interval across multiple useSecondTick subscribers, pauses while hidden, and tears down to 0 timers', async () => {
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    function ClockA({ active }: { active: boolean }) {
      const now = useSecondTick(active);
      return createElement('span', { className: 'a' }, String(now));
    }
    function ClockB({ active }: { active: boolean }) {
      const now = useSecondTick(active);
      return createElement('span', { className: 'b' }, String(now));
    }

    // Inactive subscribers create zero intervals.
    await act(async () => {
      root.render(createElement('div', null, createElement(ClockA, { active: false }), createElement(ClockB, { active: false })));
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(intervalSpy).not.toHaveBeenCalled();

    // Activating both subscribers creates only ONE shared 1s interval.
    await act(async () => {
      root.render(createElement('div', null, createElement(ClockA, { active: true }), createElement(ClockB, { active: true })));
    });
    expect(vi.getTimerCount()).toBe(1);
    expect(intervalSpy).toHaveBeenCalledTimes(1);

    const t0 = Number(host.querySelector('.a')!.textContent);
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(Number(host.querySelector('.a')!.textContent)).toBe(t0 + 1000);
    expect(Number(host.querySelector('.b')!.textContent)).toBe(t0 + 1000);

    // Hiding the page clears the interval -> 0 timers.
    await act(async () => {
      setVisibility('hidden');
    });
    expect(vi.getTimerCount()).toBe(0);
    const pausedAt = Number(host.querySelector('.a')!.textContent);
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(Number(host.querySelector('.a')!.textContent)).toBe(pausedAt);
    expect(vi.getTimerCount()).toBe(0);

    // Returning to visible updates immediately to current time and restarts the single interval.
    await act(async () => {
      setVisibility('visible');
    });
    expect(Number(host.querySelector('.a')!.textContent)).toBe(pausedAt + 10_000);
    expect(vi.getTimerCount()).toBe(1);

    // Removing one subscriber keeps the shared timer alive for the remaining subscriber.
    await act(async () => {
      root.render(createElement('div', null, createElement(ClockA, { active: false }), createElement(ClockB, { active: true })));
    });
    expect(vi.getTimerCount()).toBe(1);

    // Removing the last subscriber tears down to 0 timers.
    await act(async () => {
      root.render(createElement('div', null, createElement(ClockA, { active: false }), createElement(ClockB, { active: false })));
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shares a single ref-counted interval for useMinuteClock and pauses when hidden or unused', async () => {
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    function Rel({ active, step = 30_000 }: { active: boolean; step?: number }) {
      const now = useMinuteClock(active, step);
      return createElement('span', { className: 'rel' }, String(now));
    }

    await act(async () => {
      root.render(createElement('div', null, createElement(Rel, { active: true }), createElement(Rel, { active: true })));
    });
    expect(vi.getTimerCount()).toBe(1);
    expect(intervalSpy).toHaveBeenCalledTimes(1);

    const t0 = Number(host.querySelector('.rel')!.textContent);
    await act(async () => {
      vi.advanceTimersByTime(29_999);
    });
    expect(Number(host.querySelector('.rel')!.textContent)).toBe(t0);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(Number(host.querySelector('.rel')!.textContent)).toBe(t0 + 30_000);

    await act(async () => {
      setVisibility('hidden');
    });
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      vi.advanceTimersByTime(120_000);
    });
    expect(Number(host.querySelector('.rel')!.textContent)).toBe(t0 + 30_000);

    await act(async () => {
      setVisibility('visible');
    });
    expect(Number(host.querySelector('.rel')!.textContent)).toBe(t0 + 150_000);
    expect(vi.getTimerCount()).toBe(1);

    await act(async () => {
      root.unmount();
    });
    expect(vi.getTimerCount()).toBe(0);
    // Re-create root so afterEach unmount succeeds cleanly.
    root = createRoot(host);
  });
});
