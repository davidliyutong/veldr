import { describe, expect, test } from 'bun:test';
import {
  armPeriodicTask,
  beginPeriodicRun,
  clampPeriodicDelay,
  createPeriodicTaskState,
  disarmPeriodicTask,
  disposePeriodicTask,
  finishPeriodicRun,
  isPeriodicTaskArmed,
  isPeriodicTaskEnabled,
  MAX_TIMEOUT_MS,
  PeriodicTask,
  startPeriodicTask,
  stopPeriodicTask,
  type PeriodicTaskTimers,
  type PeriodicTimerHandle,
} from './periodic-task.ts';

interface FakeTimer extends PeriodicTimerHandle {
  readonly id: number;
  readonly delayMs: number;
  readonly fn: () => void;
  cleared: boolean;
  unreffed: boolean;
}

function makeFakeTimers() {
  let nextId = 1;
  const active = new Map<number, FakeTimer>();
  const all: FakeTimer[] = [];

  const timers: PeriodicTaskTimers<FakeTimer> = {
    setTimeout(fn, ms) {
      const handle: FakeTimer = {
        id: nextId++,
        delayMs: ms,
        fn,
        cleared: false,
        unreffed: false,
        unref() {
          handle.unreffed = true;
        },
      };
      active.set(handle.id, handle);
      all.push(handle);
      return handle;
    },
    clearTimeout(timer) {
      timer.cleared = true;
      active.delete(timer.id);
    },
  };

  const fireNext = (): FakeTimer => {
    const first = active.values().next().value;
    if (!first) throw new Error('no active timer to fire');
    active.delete(first.id);
    first.fn();
    return first;
  };

  return { timers, active, all, fireNext };
}

describe('PeriodicTaskState transitions', () => {
  test('clampPeriodicDelay handles empty, non-finite, negative, and oversized delays', () => {
    expect(clampPeriodicDelay(undefined)).toBeUndefined();
    expect(clampPeriodicDelay(null)).toBeUndefined();
    expect(clampPeriodicDelay(Number.NaN)).toBeUndefined();
    expect(clampPeriodicDelay(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(clampPeriodicDelay(Number.NEGATIVE_INFINITY)).toBeUndefined();
    expect(clampPeriodicDelay(-50)).toBe(0);
    expect(clampPeriodicDelay(0)).toBe(0);
    expect(clampPeriodicDelay(250)).toBe(250);
    expect(clampPeriodicDelay(MAX_TIMEOUT_MS + 10_000)).toBe(MAX_TIMEOUT_MS);
  });

  test('explicit transitions enforce mutually exclusive phases and reject stale/invalid transitions', () => {
    const s0 = createPeriodicTaskState<number>();
    expect(s0).toEqual({ phase: 'stopped' });
    expect(isPeriodicTaskArmed(s0)).toBe(false);
    expect(isPeriodicTaskEnabled(s0)).toBe(false);

    // Cannot arm while stopped.
    expect(armPeriodicTask(s0, 1, 100)).toEqual({ state: s0, armed: false });

    // stopped -> idle
    const started = startPeriodicTask(s0);
    expect(started).toEqual({ state: { phase: 'idle' }, shouldSchedule: true });
    expect(isPeriodicTaskEnabled(started.state)).toBe(true);
    expect(isPeriodicTaskArmed(started.state)).toBe(false);

    // Second start while idle is a no-op.
    expect(startPeriodicTask(started.state)).toEqual({ state: started.state, shouldSchedule: false });

    // idle -> scheduled
    const armed = armPeriodicTask(started.state, 10, 500);
    expect(armed).toEqual({ state: { phase: 'scheduled', timer: 10, delayMs: 500 }, armed: true });
    expect(isPeriodicTaskArmed(armed.state)).toBe(true);
    expect(isPeriodicTaskEnabled(armed.state)).toBe(true);

    // Cannot overwrite scheduled without disarming first.
    expect(armPeriodicTask(armed.state, 11, 200)).toEqual({ state: armed.state, armed: false });

    // Stale timer handle cannot begin run.
    expect(beginPeriodicRun(armed.state, 99)).toEqual({ state: armed.state, started: false });

    // Matching timer transitions scheduled -> running.
    const running = beginPeriodicRun(armed.state, 10);
    expect(running).toEqual({ state: { phase: 'running', afterRun: 'reschedule' }, started: true });
    expect(isPeriodicTaskArmed(running.state)).toBe(false);
    expect(isPeriodicTaskEnabled(running.state)).toBe(true);

    // stop while running sets afterRun: 'stop'; start flips it back.
    const stopping = stopPeriodicTask(running.state);
    expect(stopping).toEqual({ state: { phase: 'running', afterRun: 'stop' }, timer: undefined });
    expect(isPeriodicTaskEnabled(stopping.state)).toBe(false);

    const resumed = startPeriodicTask(stopping.state);
    expect(resumed).toEqual({ state: { phase: 'running', afterRun: 'reschedule' }, shouldSchedule: false });
    expect(isPeriodicTaskEnabled(resumed.state)).toBe(true);

    // finish from running(reschedule) -> idle; finish from running(stop) -> stopped.
    expect(finishPeriodicRun(resumed.state)).toEqual({ state: { phase: 'idle' }, shouldSchedule: true });
    expect(finishPeriodicRun(stopping.state)).toEqual({ state: { phase: 'stopped' }, shouldSchedule: false });

    // disarm returns handle from scheduled -> idle.
    expect(disarmPeriodicTask(armed.state)).toEqual({ state: { phase: 'idle' }, timer: 10 });
    expect(disarmPeriodicTask(started.state)).toEqual({ state: started.state, timer: undefined });

    // stop from scheduled returns handle and enters stopped.
    expect(stopPeriodicTask(armed.state)).toEqual({ state: { phase: 'stopped' }, timer: 10 });

    // dispose from scheduled returns handle and is permanently terminal.
    const disposed = disposePeriodicTask(armed.state);
    expect(disposed).toEqual({ state: { phase: 'disposed' }, timer: 10 });
    expect(isPeriodicTaskArmed(disposed.state)).toBe(false);
    expect(isPeriodicTaskEnabled(disposed.state)).toBe(false);
    expect(startPeriodicTask(disposed.state)).toEqual({ state: disposed.state, shouldSchedule: false });
    expect(stopPeriodicTask(disposed.state)).toEqual({ state: disposed.state, timer: undefined });
    expect(armPeriodicTask(disposed.state, 12, 100)).toEqual({ state: disposed.state, armed: false });
    expect(beginPeriodicRun(disposed.state, 12)).toEqual({ state: disposed.state, started: false });
    expect(finishPeriodicRun(disposed.state)).toEqual({ state: disposed.state, shouldSchedule: false });
    expect(disposePeriodicTask(disposed.state)).toEqual({ state: disposed.state, timer: undefined });
  });
});

describe('PeriodicTask', () => {
  test('stays inactive before start, clamps delays to MAX_TIMEOUT_MS, unrefs timers, and disarms when policy returns undefined', () => {
    const fake = makeFakeTimers();
    let delay: number | undefined = MAX_TIMEOUT_MS + 5_000;
    let nextDelayCalls = 0;
    let runs = 0;

    const task = new PeriodicTask({
      timers: fake.timers,
      nextDelay: () => {
        nextDelayCalls++;
        return delay;
      },
      run: () => {
        runs++;
        delay = runs === 1 ? 250 : undefined;
      },
    });

    // Inactive until start(): reschedule must not touch policy or arm timers.
    expect(task.state).toEqual({ phase: 'stopped' });
    expect(task.armed).toBe(false);
    expect(task.enabled).toBe(false);
    task.reschedule();
    expect(nextDelayCalls).toBe(0);
    expect(fake.active.size).toBe(0);

    // Start arms clamped single-shot timer and calls unref().
    task.start();
    expect(task.armed).toBe(true);
    expect(task.enabled).toBe(true);
    expect(fake.active.size).toBe(1);
    expect(fake.all[0]!.delayMs).toBe(MAX_TIMEOUT_MS);
    expect(fake.all[0]!.unreffed).toBe(true);

    // First fire runs synchronously and reschedules with the new dynamic delay.
    fake.fireNext();
    expect(runs).toBe(1);
    expect(task.armed).toBe(true);
    expect(fake.active.size).toBe(1);
    expect(fake.all[1]!.delayMs).toBe(250);

    // Second fire returns undefined from nextDelay -> transitions to idle without arming.
    fake.fireNext();
    expect(runs).toBe(2);
    expect(task.state).toEqual({ phase: 'idle' });
    expect(task.armed).toBe(false);
    expect(fake.active.size).toBe(0);

    // Later reschedule arms again once policy has work.
    delay = 40;
    task.reschedule();
    expect(task.armed).toBe(true);
    expect(fake.all[2]!.delayMs).toBe(40);
  });

  test('supports enabled: true, unref: false, and ignores re-entrant reschedule during sync run', () => {
    const fake = makeFakeTimers();
    let remaining = 2;
    let runs = 0;

    const task = new PeriodicTask({
      timers: fake.timers,
      enabled: true,
      unref: false,
      nextDelay: () => (remaining > 0 ? 100 : undefined),
      run: () => {
        runs++;
        remaining--;
        // Re-entrant reschedule during run must not arm a timer before run finishes.
        task.reschedule();
        expect(task.running).toBe(true);
        expect(task.armed).toBe(false);
        expect(fake.active.size).toBe(0);
      },
    });

    expect(task.armed).toBe(true);
    expect(fake.all[0]!.unreffed).toBe(false);

    fake.fireNext();
    expect(runs).toBe(1);
    expect(task.armed).toBe(true);
    expect(fake.active.size).toBe(1);

    fake.fireNext();
    expect(runs).toBe(2);
    expect(task.armed).toBe(false);
    expect(fake.active.size).toBe(0);
  });

  test('prevents overlapping async runs and reschedules once after completion', async () => {
    const fake = makeFakeTimers();
    let release!: () => void;
    let delay: number | undefined = 50;
    let runs = 0;

    const task = new PeriodicTask({
      timers: fake.timers,
      enabled: true,
      nextDelay: () => delay,
      run: async () => {
        runs++;
        await new Promise<void>((r) => (release = r));
      },
    });

    expect(fake.active.size).toBe(1);
    fake.fireNext();
    expect(runs).toBe(1);
    expect(task.running).toBe(true);
    expect(task.armed).toBe(false);
    expect(fake.active.size).toBe(0);

    // Reschedule calls while running must not arm an overlapping timer.
    delay = 15;
    task.reschedule();
    expect(task.running).toBe(true);
    expect(task.armed).toBe(false);
    expect(fake.active.size).toBe(0);

    release();
    await Promise.resolve();
    await Promise.resolve();

    expect(task.running).toBe(false);
    expect(task.armed).toBe(true);
    expect(fake.active.size).toBe(1);
    expect(fake.all[1]!.delayMs).toBe(15);
  });

  test('stop / setEnabled toggle cancels armed timers and prevents post-run rescheduling unless re-enabled', async () => {
    const fake = makeFakeTimers();
    let release!: () => void;
    let runs = 0;

    const task = new PeriodicTask({
      timers: fake.timers,
      enabled: true,
      nextDelay: () => 100,
      run: async () => {
        runs++;
        await new Promise<void>((r) => (release = r));
      },
    });

    const firstTimer = fake.all[0]!;
    task.setEnabled(false);
    expect(firstTimer.cleared).toBe(true);
    expect(task.state).toEqual({ phase: 'stopped' });
    expect(task.armed).toBe(false);
    expect(fake.active.size).toBe(0);

    // Stale callback from cleared timer is ignored even if invoked externally.
    firstTimer.fn();
    expect(runs).toBe(0);

    // Re-enable arms a fresh timer.
    task.setEnabled(true);
    expect(task.armed).toBe(true);
    expect(fake.active.size).toBe(1);

    // Fire run, then stop while in-flight -> must land in stopped, not scheduled.
    fake.fireNext();
    expect(task.running).toBe(true);
    task.stop();
    expect(task.enabled).toBe(false);
    release();
    await Promise.resolve();
    await Promise.resolve();
    expect(task.state).toEqual({ phase: 'stopped' });
    expect(task.armed).toBe(false);
    expect(fake.active.size).toBe(0);

    // Fire again, stop then re-start while in-flight -> reschedules once on completion.
    task.start();
    fake.fireNext();
    task.stop();
    task.start();
    expect(task.enabled).toBe(true);
    expect(fake.active.size).toBe(0);
    release();
    await Promise.resolve();
    await Promise.resolve();
    expect(task.armed).toBe(true);
    expect(fake.active.size).toBe(1);
  });

  test('dispose permanently cancels timers, blocks future starts/reschedules, and ignores late run completion', async () => {
    const fake = makeFakeTimers();
    let release!: () => void;
    let runs = 0;

    const task = new PeriodicTask({
      timers: fake.timers,
      enabled: true,
      nextDelay: () => 50,
      run: async () => {
        runs++;
        await new Promise<void>((r) => (release = r));
      },
    });

    fake.fireNext();
    expect(task.running).toBe(true);

    task.dispose();
    expect(task.disposed).toBe(true);
    expect(task.armed).toBe(false);
    expect(task.enabled).toBe(false);

    // start/setEnabled/reschedule after dispose are no-ops.
    task.start();
    task.setEnabled(true);
    task.reschedule();
    expect(task.disposed).toBe(true);
    expect(fake.active.size).toBe(0);

    // Settling the in-flight run after dispose does not reschedule.
    release();
    await Promise.resolve();
    await Promise.resolve();
    expect(task.disposed).toBe(true);
    expect(fake.active.size).toBe(0);
    expect(runs).toBe(1);

    // Disposing while scheduled clears the active timer.
    const t2 = new PeriodicTask({
      timers: fake.timers,
      enabled: true,
      nextDelay: () => 10,
      run: () => {},
    });
    const armed = fake.all.at(-1)!;
    t2.dispose();
    expect(armed.cleared).toBe(true);
    expect(fake.active.size).toBe(0);
  });

  test('handles sync throws, async rejections, post-run nextDelay errors, and re-entrant stop inside nextDelay', async () => {
    const fake = makeFakeTimers();
    const errors: unknown[] = [];
    let mode: 'sync-throw' | 'async-reject' | 'next-delay-throw' | 'ok' = 'sync-throw';
    let delay: number | undefined = 25;

    const task = new PeriodicTask({
      timers: fake.timers,
      enabled: true,
      nextDelay: () => {
        if (mode === 'next-delay-throw') {
          mode = 'ok';
          throw new Error('delay boom');
        }
        return delay;
      },
      run: () => {
        if (mode === 'sync-throw') {
          mode = 'async-reject';
          throw new Error('sync boom');
        }
        if (mode === 'async-reject') {
          mode = 'next-delay-throw';
          return Promise.reject(new Error('async boom'));
        }
      },
      onError: (err) => {
        errors.push(err);
      },
    });

    // 1. Sync throw invokes onError and still reschedules.
    fake.fireNext();
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe('sync boom');
    expect(task.armed).toBe(true);

    // 2. Async rejection invokes onError, then post-run nextDelay throw invokes onError and lands cleanly in idle.
    fake.fireNext();
    await Promise.resolve();
    await Promise.resolve();
    expect(errors).toHaveLength(3);
    expect((errors[1] as Error).message).toBe('async boom');
    expect((errors[2] as Error).message).toBe('delay boom');
    expect(task.state).toEqual({ phase: 'idle' });
    expect(task.armed).toBe(false);

    // 3. Re-entrant stop inside nextDelay refuses to arm a timer.
    const t2 = new PeriodicTask({
      timers: fake.timers,
      nextDelay: () => {
        t2.stop();
        return 100;
      },
      run: () => {},
    });
    t2.start();
    expect(t2.state).toEqual({ phase: 'stopped' });
    expect(t2.armed).toBe(false);
    expect(fake.active.size).toBe(0);
  });
});
