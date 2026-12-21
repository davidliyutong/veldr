import { describe, expect, test } from 'bun:test';
import {
  beginCoalescedRun,
  cancelDebouncedTask,
  closeCoalescedTask,
  closeDebouncedTask,
  closeWatchLifecycle,
  CoalescedTask,
  computeCoalesceDelay,
  createCoalescedTaskState,
  createDebouncedTaskState,
  createWatchLifecycle,
  DebouncedTask,
  finishCoalescedRun,
  fireDebouncedTask,
  isWatchActive,
  isWatchTokenCurrent,
  triggerCoalescedTask,
  triggerDebouncedTask,
  WatchScope,
  type TimerHandle,
  type WatchClock,
} from './watch-scheduler.ts';

interface FakeTimerEntry {
  id: number;
  kind: 'timeout' | 'interval';
  dueAt: number;
  intervalMs: number;
  fn: () => void;
  unrefCount: number;
  cleared: boolean;
}

function createFakeClock(startMs = 0) {
  let current = startMs;
  let nextId = 1;
  const timers = new Map<number, FakeTimerEntry>();
  const handles = new Map<TimerHandle, FakeTimerEntry>();

  const makeEntry = (kind: 'timeout' | 'interval', fn: () => void, ms: number): TimerHandle => {
    const delay = Math.max(0, ms);
    const entry: FakeTimerEntry = {
      id: nextId++,
      kind,
      dueAt: current + delay,
      intervalMs: delay,
      fn,
      unrefCount: 0,
      cleared: false,
    };
    const handle: TimerHandle = {
      unref() {
        entry.unrefCount++;
        return handle;
      },
    };
    timers.set(entry.id, entry);
    handles.set(handle, entry);
    return handle;
  };

  const clearEntry = (handle: TimerHandle) => {
    const entry = handles.get(handle);
    if (!entry) return;
    entry.cleared = true;
    timers.delete(entry.id);
    handles.delete(handle);
  };

  const clock: WatchClock = {
    now: () => current,
    setTimeout: (fn, ms) => makeEntry('timeout', fn, ms),
    clearTimeout: clearEntry,
    setInterval: (fn, ms) => makeEntry('interval', fn, ms),
    clearInterval: clearEntry,
  };

  const advance = (ms: number) => {
    const target = current + ms;
    while (true) {
      let earliest: FakeTimerEntry | undefined;
      for (const entry of timers.values()) {
        if (
          entry.dueAt <= target &&
          (!earliest || entry.dueAt < earliest.dueAt || (entry.dueAt === earliest.dueAt && entry.id < earliest.id))
        ) {
          earliest = entry;
        }
      }
      if (!earliest) break;
      current = earliest.dueAt;
      if (earliest.kind === 'timeout') {
        timers.delete(earliest.id);
      } else {
        earliest.dueAt = current + Math.max(1, earliest.intervalMs);
      }
      if (!earliest.cleared) earliest.fn();
    }
    current = target;
  };

  return {
    clock,
    advance,
    now: () => current,
    pendingCount: () => timers.size,
    allEntries: () => [...timers.values()],
  };
}

describe('WatchLifecycleState transitions', () => {
  test('active -> closed advances generation once and invalidates prior tokens', () => {
    const s0 = createWatchLifecycle();
    expect(isWatchActive(s0)).toBe(true);
    expect(isWatchTokenCurrent(s0, s0.generation)).toBe(true);
    expect(isWatchTokenCurrent(s0, s0.generation + 1)).toBe(false);

    const t1 = closeWatchLifecycle(s0);
    expect(t1.closed).toBe(true);
    expect(t1.state).toEqual({ phase: 'closed', generation: s0.generation + 1 });
    expect(isWatchActive(t1.state)).toBe(false);
    expect(isWatchTokenCurrent(t1.state, s0.generation)).toBe(false);
    expect(isWatchTokenCurrent(t1.state, t1.state.generation)).toBe(false);

    const t2 = closeWatchLifecycle(t1.state);
    expect(t2.closed).toBe(false);
    expect(t2.state).toBe(t1.state);
  });
});

describe('DebouncedTaskState transitions', () => {
  test('resets deadline on burst, runs immediately on zero delay, cancels, and closes cleanly', () => {
    const s0 = createDebouncedTaskState();
    const t1 = triggerDebouncedTask(s0, 100, 50);
    expect(t1).toEqual({ state: { phase: 'scheduled', dueAt: 150 }, effect: 'schedule', delayMs: 50, cancelTimer: false });

    // Second trigger resets timer and requests cancelling previous handle.
    const t2 = triggerDebouncedTask(t1.state, 130, 50);
    expect(t2).toEqual({ state: { phase: 'scheduled', dueAt: 180 }, effect: 'schedule', delayMs: 50, cancelTimer: true });

    // Firing moves back to idle.
    const fired = fireDebouncedTask(t2.state);
    expect(fired).toEqual({ state: { phase: 'idle' }, shouldRun: true });
    expect(fireDebouncedTask(fired.state)).toEqual({ state: { phase: 'idle' }, shouldRun: false });

    // Zero delay triggers synchronous run and clears any armed timer.
    const z1 = triggerDebouncedTask(t2.state, 140, 0);
    expect(z1).toEqual({ state: { phase: 'idle' }, effect: 'run_now', cancelTimer: true });

    // Cancel clears scheduled state without closing.
    const c1 = cancelDebouncedTask(t1.state);
    expect(c1).toEqual({ state: { phase: 'idle' }, cancelTimer: true });
    expect(cancelDebouncedTask(c1.state)).toEqual({ state: { phase: 'idle' }, cancelTimer: false });

    // Close from scheduled cancels timer and rejects subsequent transitions.
    const closed = closeDebouncedTask(t1.state);
    expect(closed).toEqual({ state: { phase: 'closed' }, closed: true, cancelTimer: true });
    expect(closeDebouncedTask(closed.state)).toEqual({ state: { phase: 'closed' }, closed: false, cancelTimer: false });
    expect(triggerDebouncedTask(closed.state, 200, 50)).toEqual({ state: closed.state, effect: 'none', cancelTimer: false });
    expect(fireDebouncedTask(closed.state)).toEqual({ state: closed.state, shouldRun: false });
  });
});

describe('CoalescedTaskState transitions', () => {
  const timing = { coalesceMs: 75, throttleMs: 250 };

  test('computes coalesce vs throttle delay accurately before and after first run', () => {
    expect(computeCoalesceDelay(undefined, 0, timing)).toBe(75);
    expect(computeCoalesceDelay(1000, 1050, timing)).toBe(200);
    expect(computeCoalesceDelay(1000, 1200, timing)).toBe(75);
    expect(computeCoalesceDelay(1000, 1500, timing)).toBe(75);
  });

  test('walks idle -> scheduled -> running -> running_pending -> scheduled -> closed', () => {
    const s0 = createCoalescedTaskState();
    const tr1 = triggerCoalescedTask(s0, 0, timing);
    expect(tr1).toEqual({ state: { phase: 'scheduled', lastRunAt: undefined, dueAt: 75 }, effect: 'schedule', delayMs: 75 });

    // Burst trigger while scheduled is a no-op (coalesced).
    expect(triggerCoalescedTask(tr1.state, 20, timing)).toEqual({ state: tr1.state, effect: 'none' });

    // Begin run at t=75.
    const run = beginCoalescedRun(tr1.state, 75);
    expect(run).toEqual({ state: { phase: 'running', lastRunAt: 75 }, started: true, cancelTimer: true });
    expect(beginCoalescedRun(run.state, 80)).toEqual({ state: run.state, started: false, cancelTimer: false });

    // Event mid-run transitions running -> running_pending without starting a second run.
    const mid1 = triggerCoalescedTask(run.state, 90, timing);
    expect(mid1).toEqual({ state: { phase: 'running_pending', lastRunAt: 75 }, effect: 'none' });
    expect(triggerCoalescedTask(mid1.state, 100, timing)).toEqual({ state: mid1.state, effect: 'none' });

    // Finishing running_pending at t=125 schedules follow-up respecting throttle (75 + 250 - 125 = 200ms).
    const done = finishCoalescedRun(mid1.state, 125, timing);
    expect(done).toEqual({ state: { phase: 'scheduled', lastRunAt: 75, dueAt: 325 }, effect: 'schedule', delayMs: 200 });

    // Finishing plain running returns to idle.
    const cleanDone = finishCoalescedRun(run.state, 125, timing);
    expect(cleanDone).toEqual({ state: { phase: 'idle', lastRunAt: 75 }, effect: 'none' });

    // Closing from scheduled requests timer cancellation and blocks further transitions.
    const cl = closeCoalescedTask(done.state);
    expect(cl).toEqual({ state: { phase: 'closed' }, closed: true, cancelTimer: true });
    expect(triggerCoalescedTask(cl.state, 400, timing)).toEqual({ state: cl.state, effect: 'none' });
    expect(beginCoalescedRun(cl.state, 400)).toEqual({ state: cl.state, started: false, cancelTimer: false });
    expect(finishCoalescedRun(cl.state, 400, timing)).toEqual({ state: cl.state, effect: 'none' });
  });
});

describe('DebouncedTask', () => {
  test('resets settle timer on burst, unrefs when requested, cancels, and ignores triggers after close', () => {
    const fake = createFakeClock(100);
    let fires = 0;
    const task = new DebouncedTask(() => fires++, { delayMs: 50, unref: true, clock: fake.clock });

    task.trigger();
    expect(task.pending).toBe(true);
    expect(fake.allEntries()[0]?.unrefCount).toBe(1);

    fake.advance(40);
    expect(fires).toBe(0);
    task.trigger(); // pushes dueAt to 190
    fake.advance(40);
    expect(fires).toBe(0);
    fake.advance(10);
    expect(fires).toBe(1);
    expect(task.pending).toBe(false);

    // Cancel clears pending timer without closing.
    task.trigger();
    task.cancel();
    expect(task.pending).toBe(false);
    expect(fake.pendingCount()).toBe(0);
    fake.advance(100);
    expect(fires).toBe(1);

    // Close clears pending timer and discards later triggers.
    task.trigger();
    task.close();
    expect(fake.pendingCount()).toBe(0);
    task.trigger();
    fake.advance(100);
    expect(fires).toBe(1);
  });

  test('executes synchronously when delayMs is 0', () => {
    const fake = createFakeClock(0);
    let fires = 0;
    const task = new DebouncedTask(() => fires++, { delayMs: 0, clock: fake.clock });
    task.trigger();
    expect(fires).toBe(1);
    expect(fake.pendingCount()).toBe(0);
    task.close();
    task.trigger();
    expect(fires).toBe(1);
  });
});

describe('CoalescedTask', () => {
  test('coalesces bursts, enforces throttle from run start, and serializes async runs with running_pending', async () => {
    const fake = createFakeClock(1000);
    const runs: Array<{ at: number; immediate: boolean }> = [];
    let release!: () => void;
    let gate: Promise<void> | undefined;

    const task = new CoalescedTask(
      async (ctx) => {
        runs.push({ at: fake.now(), immediate: ctx.immediate });
        if (gate) await gate;
      },
      { coalesceMs: 75, throttleMs: 250, clock: fake.clock },
    );

    // Initial immediate run sets lastRunAt = 1000.
    await task.runNow();
    expect(runs).toEqual([{ at: 1000, immediate: true }]);

    // Burst at t=1050..1080 coalesces into one run throttled until t=1250.
    fake.advance(50);
    task.trigger();
    fake.advance(30);
    task.trigger();
    expect(task.state).toEqual({ phase: 'scheduled', lastRunAt: 1000, dueAt: 1250 });

    // Gate the next run so we can fire events mid-run.
    gate = new Promise<void>((r) => (release = r));
    fake.advance(170); // t=1250
    expect(runs).toEqual([
      { at: 1000, immediate: true },
      { at: 1250, immediate: false },
    ]);
    expect(task.state).toEqual({ phase: 'running', lastRunAt: 1250 });

    // Events arriving mid-run transition to running_pending without starting a concurrent run.
    fake.advance(40); // t=1290
    task.trigger();
    task.trigger();
    expect(task.state).toEqual({ phase: 'running_pending', lastRunAt: 1250 });
    expect(runs).toHaveLength(2);

    // Releasing the gated run schedules the follow-up at 1250 + 250 = 1500.
    gate = undefined;
    release();
    await Promise.resolve();
    await Promise.resolve();
    expect(task.state).toEqual({ phase: 'scheduled', lastRunAt: 1250, dueAt: 1500 });

    fake.advance(210); // t=1500
    await Promise.resolve();
    expect(runs).toEqual([
      { at: 1000, immediate: true },
      { at: 1250, immediate: false },
      { at: 1500, immediate: false },
    ]);
    expect(task.state).toEqual({ phase: 'idle', lastRunAt: 1500 });
  });

  test('runNow cancels a scheduled timer and closing mid-run suppresses follow-up runs', async () => {
    const fake = createFakeClock(0);
    let release!: () => void;
    const statesSeen: boolean[] = [];
    const task = new CoalescedTask(
      async (ctx) => {
        statesSeen.push(ctx.isCurrent());
        await new Promise<void>((r) => (release = r));
        statesSeen.push(ctx.isCurrent());
      },
      { coalesceMs: 100, throttleMs: 200, clock: fake.clock },
    );

    task.trigger();
    expect(fake.pendingCount()).toBe(1);
    const p = task.runNow();
    expect(fake.pendingCount()).toBe(0);
    expect(task.state.phase).toBe('running');

    // Trigger mid-run, then close before completion.
    task.trigger();
    expect(task.state.phase).toBe('running_pending');
    task.close();
    expect(task.state.phase).toBe('closed');

    release();
    await p;
    expect(statesSeen).toEqual([true, false]);
    expect(fake.pendingCount()).toBe(0);
  });

  test('reports errors and still transitions cleanly out of running', async () => {
    const fake = createFakeClock(0);
    const errors: unknown[] = [];
    const task = new CoalescedTask(
      async () => {
        throw new Error('boom');
      },
      { coalesceMs: 10, throttleMs: 10, clock: fake.clock, onError: (e) => errors.push(e) },
    );

    await expect(task.runNow()).rejects.toThrow('boom');
    expect(task.state.phase).toBe('idle');

    task.trigger();
    fake.advance(10);
    await Promise.resolve();
    await Promise.resolve();
    expect(errors).toHaveLength(1);
    expect(task.state.phase).toBe('idle');
  });
});

describe('WatchScope', () => {
  test('isolates independent schedulers on one scope and disposes all watchers once on close', () => {
    const fake = createFakeClock(0);
    const scope = new WatchScope(fake.clock);
    const log: string[] = [];

    const meta = scope.coalesce(() => void log.push(`meta@${fake.now()}`), { coalesceMs: 100, throttleMs: 250 });
    const worktree = scope.coalesce(() => void log.push(`wt@${fake.now()}`), { coalesceMs: 250, throttleMs: 500 });

    meta.trigger();
    worktree.trigger();
    expect(fake.pendingCount()).toBe(2);

    fake.advance(100);
    expect(log).toEqual(['meta@100']);
    expect(fake.pendingCount()).toBe(1);

    fake.advance(150);
    expect(log).toEqual(['meta@100', 'wt@250']);

    // Closing cancels timers for both tasks and runs disposers once.
    let disposed = 0;
    const off = scope.addDisposer(() => disposed++);
    meta.trigger();
    worktree.trigger();
    expect(scope.close()).toBe(true);
    expect(scope.close()).toBe(false);
    expect(fake.pendingCount()).toBe(0);
    expect(disposed).toBe(1);
    off?.();
    expect(disposed).toBe(1);

    // Late disposer registered after close is invoked immediately.
    let lateDisposed = 0;
    expect(scope.addDisposer(() => lateDisposed++)).toBeUndefined();
    expect(lateDisposed).toBe(1);
  });

  test('guards stale callbacks, manages replaceable slots, and cascades child scopes cleanly', () => {
    const fake = createFakeClock(0);
    const parent = new WatchScope(fake.clock);
    const tok = parent.token();
    const events: string[] = [];

    const guarded = parent.guard((ev: string) => events.push(ev));
    guarded('before');
    expect(parent.isCurrent(tok)).toBe(true);

    // Replaceable slot disposes old watcher on replace, clear, and close.
    const slot = parent.createSlot();
    const closedSlots: string[] = [];
    expect(slot.occupied).toBe(false);
    expect(slot.replace(() => closedSlots.push('first'))).toBe(true);
    expect(slot.occupied).toBe(true);
    expect(slot.replace(() => closedSlots.push('second'))).toBe(true);
    expect(closedSlots).toEqual(['first']);

    // Child scope closes independently without affecting parent or siblings.
    const childA = parent.child();
    const childB = parent.child();
    const childLog: string[] = [];
    childA.setInterval(() => childLog.push('A'), 10);
    childB.setInterval(() => childLog.push('B'), 10);

    fake.advance(10);
    expect(childLog).toEqual(['A', 'B']);
    childA.close();
    fake.advance(10);
    expect(childLog).toEqual(['A', 'B', 'B']);

    // Closing parent closes remaining childB, slot, and invalidates guarded callbacks.
    parent.close();
    expect(parent.isCurrent(tok)).toBe(false);
    expect(slot.occupied).toBe(false);
    expect(closedSlots).toEqual(['first', 'second']);
    expect(fake.pendingCount()).toBe(0);

    guarded('after');
    expect(events).toEqual(['before']);

    // Late slot replace on closed scope immediately disposes the watcher.
    expect(slot.replace(() => closedSlots.push('late'))).toBe(false);
    expect(closedSlots).toEqual(['first', 'second', 'late']);
  });

  test('watchAbort handles live and pre-aborted signals and throwing disposers never skip siblings', () => {
    const fake = createFakeClock(0);
    const ac1 = new AbortController();
    const s1 = new WatchScope(fake.clock);
    let aborted1 = 0;
    s1.watchAbort(ac1.signal, () => {
      aborted1++;
      s1.close();
    });
    ac1.abort();
    expect(aborted1).toBe(1);
    expect(s1.active).toBe(false);

    const ac2 = new AbortController();
    ac2.abort();
    const s2 = new WatchScope(fake.clock);
    let aborted2 = 0;
    s2.watchAbort(ac2.signal, () => aborted2++);
    expect(aborted2).toBe(1);

    const s3 = new WatchScope(fake.clock);
    let ranSecond = 0;
    s3.addDisposer(() => {
      throw new Error('first boom');
    });
    s3.addDisposer(() => {
      ranSecond++;
    });
    expect(() => s3.close()).toThrow('first boom');
    expect(ranSecond).toBe(1);
    expect(s3.active).toBe(false);
  });
});
