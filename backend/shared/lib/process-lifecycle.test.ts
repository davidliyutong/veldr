import { describe, expect, test } from 'bun:test';
import {
  awaitProcessExit,
  beginLifecycleStop,
  createLifecycleState,
  ExitController,
  finishLifecycleStop,
  isLifecycleRunning,
  lifecycleExitReason,
  raceTimeout,
  stopLifecycleSync,
  type ManagedProcess,
} from './process-lifecycle.ts';

function makeProc(opts: { autoExit?: boolean; exitOnSignal?: boolean } = {}) {
  const signals: NodeJS.Signals[] = [];
  const stops: Array<{ grace: number; term: number; drain?: number }> = [];
  let gone = Boolean(opts.autoExit);
  let resolveExit!: () => void;
  const exited = gone ? Promise.resolve() : new Promise<void>((r) => (resolveExit = r));

  const finish = () => {
    if (gone) return;
    gone = true;
    resolveExit();
  };

  const proc: ManagedProcess = {
    exited,
    get gone() {
      return gone;
    },
    signal(sig) {
      signals.push(sig);
      if (opts.exitOnSignal !== false) finish();
    },
    async stop(timing) {
      stops.push(timing);
      finish();
    },
  };

  return { proc, signals, stops, finish };
}

describe('LifecycleState transitions', () => {
  test('running -> stopping -> stopped preserves first reason and rejects duplicate transitions', () => {
    const s0 = createLifecycleState();
    expect(isLifecycleRunning(s0)).toBe(true);
    expect(lifecycleExitReason(s0)).toBeUndefined();

    const p1 = Promise.resolve();
    const t1 = beginLifecycleStop(s0, 'timeout', p1);
    expect(t1.started).toBe(true);
    expect(t1.state).toEqual({ phase: 'stopping', reason: 'timeout', done: p1 });
    expect(isLifecycleRunning(t1.state)).toBe(false);
    expect(lifecycleExitReason(t1.state)).toBe('timeout');

    // Second stop attempt while stopping keeps original reason and promise.
    const t2 = beginLifecycleStop(t1.state, 'aborted', Promise.resolve());
    expect(t2.started).toBe(false);
    expect(t2.state).toBe(t1.state);

    // Sync stop while stopping is a no-op.
    const tSync = stopLifecycleSync(t1.state, 'stopped');
    expect(tSync.stopped).toBe(false);
    expect(tSync.state).toBe(t1.state);

    const s2 = finishLifecycleStop(t1.state);
    expect(s2).toEqual({ phase: 'stopped', reason: 'timeout' });
    expect(finishLifecycleStop(s2)).toBe(s2);
    expect(finishLifecycleStop(s0)).toBe(s0);

    // Once stopped, further transitions are no-ops.
    expect(beginLifecycleStop(s2, 'stopped', Promise.resolve())).toEqual({ state: s2, started: false });
    expect(stopLifecycleSync(s2, 'aborted')).toEqual({ state: s2, stopped: false });
  });

  test('stopLifecycleSync transitions running -> stopped once', () => {
    const s0 = createLifecycleState();
    const t1 = stopLifecycleSync(s0, 'aborted');
    expect(t1.stopped).toBe(true);
    expect(t1.state).toEqual({ phase: 'stopped', reason: 'aborted' });

    const t2 = stopLifecycleSync(t1.state, 'timeout');
    expect(t2.stopped).toBe(false);
    expect(t2.state).toBe(t1.state);
  });
});

describe('ExitController', () => {
  test('clears registered timers and abort listeners synchronously on stopSync', () => {
    const ctrl = new ExitController();
    let timerFired = 0;
    let intervalFired = 0;
    let abortFired = 0;
    let cleanupRuns = 0;

    ctrl.setTimeout(() => timerFired++, 5, { unref: true });
    ctrl.setInterval(() => intervalFired++, 5, { unref: true });
    const ac = new AbortController();
    ctrl.watchAbort(ac.signal, () => abortFired++);

    expect(ctrl.stopSync('stopped', () => cleanupRuns++)).toBe(true);
    expect(ctrl.stopSync('timeout', () => cleanupRuns++)).toBe(false);
    expect(ctrl.running).toBe(false);
    expect(ctrl.reason).toBe('stopped');
    expect(cleanupRuns).toBe(1);

    // Aborting after stop must not fire listener.
    ac.abort();
    expect(abortFired).toBe(0);
    expect(timerFired).toBe(0);
    expect(intervalFired).toBe(0);
  });

  test('coalesces concurrent async stop calls onto one cleanup promise and transitions to stopped even on error', async () => {
    const ctrl = new ExitController();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let runs = 0;

    const p1 = ctrl.stop('timeout', async () => {
      runs++;
      await gate;
    });
    expect(ctrl.state.phase).toBe('stopping');
    expect(ctrl.reason).toBe('timeout');

    const p2 = ctrl.stop('aborted', async () => {
      runs++;
    });
    expect(p2).toBe(p1);
    release();
    await Promise.all([p1, p2]);

    expect(runs).toBe(1);
    expect(ctrl.state).toEqual({ phase: 'stopped', reason: 'timeout' });

    // Rejection in cleanup still settles into stopped.
    const errCtrl = new ExitController();
    await expect(
      errCtrl.stop('stopped', async () => {
        throw new Error('cleanup boom');
      }),
    ).rejects.toThrow('cleanup boom');
    expect(errCtrl.state).toEqual({ phase: 'stopped', reason: 'stopped' });
  });

  test('addDisposer runs immediately if already stopped', () => {
    const ctrl = new ExitController();
    ctrl.stopSync('exited');
    let disposed = 0;
    ctrl.addDisposer(() => disposed++);
    expect(disposed).toBe(1);
  });

  test('disposers run once across handles and stops, and throwing disposers never skip remaining disposers, cleanup, or stopped transition', async () => {
    // 1. Handle called after stopSync() does not re-run the disposer; throwing
    //    disposer still runs later disposers and cleanup, then rethrows first error.
    const syncCtrl = new ExitController();
    let syncDisposerRuns = 0;
    let syncSecondRuns = 0;
    let syncCleanupRuns = 0;
    const syncHandle = syncCtrl.addDisposer(() => syncDisposerRuns++);
    syncCtrl.addDisposer(() => {
      throw new Error('sync boom 1');
    });
    syncCtrl.addDisposer(() => syncSecondRuns++);

    expect(() =>
      syncCtrl.stopSync('stopped', () => {
        syncCleanupRuns++;
        throw new Error('sync cleanup boom');
      }),
    ).toThrow('sync boom 1');
    expect(syncCtrl.state).toEqual({ phase: 'stopped', reason: 'stopped' });
    expect(syncDisposerRuns).toBe(1);
    expect(syncSecondRuns).toBe(1);
    expect(syncCleanupRuns).toBe(1);

    // Calling handle after stopSync is a no-op.
    syncHandle();
    expect(syncDisposerRuns).toBe(1);
    expect(syncCtrl.stopSync('aborted')).toBe(false);

    // 2. Same contract for async stop(): handle after stop is a no-op,
    //    throwing disposer does not skip later disposers or cleanup, cleanup
    //    starts synchronously, stop() rejects with the first error and reaches
    //    `stopped`, and a subsequent stop() resolves immediately.
    const asyncCtrl = new ExitController();
    let asyncDisposerRuns = 0;
    let asyncSecondRuns = 0;
    let asyncCleanupStarted = 0;
    let asyncCleanupFinished = 0;
    let releaseCleanup!: () => void;
    const cleanupGate = new Promise<void>((r) => (releaseCleanup = r));

    const asyncHandle = asyncCtrl.addDisposer(() => asyncDisposerRuns++);
    asyncCtrl.addDisposer(() => {
      throw new Error('async boom 1');
    });
    asyncCtrl.addDisposer(() => asyncSecondRuns++);

    const stopPromise = asyncCtrl.stop('timeout', async () => {
      asyncCleanupStarted++;
      await cleanupGate;
      asyncCleanupFinished++;
    });

    // Disposers and cleanup start synchronously before awaiting.
    expect(asyncCtrl.state.phase).toBe('stopping');
    expect(asyncDisposerRuns).toBe(1);
    expect(asyncSecondRuns).toBe(1);
    expect(asyncCleanupStarted).toBe(1);
    expect(asyncCleanupFinished).toBe(0);

    // Handle invoked during/after stop must not re-run.
    asyncHandle();
    expect(asyncDisposerRuns).toBe(1);

    releaseCleanup();
    await expect(stopPromise).rejects.toThrow('async boom 1');
    expect(asyncCleanupFinished).toBe(1);
    expect(asyncCtrl.state).toEqual({ phase: 'stopped', reason: 'timeout' });

    asyncHandle();
    expect(asyncDisposerRuns).toBe(1);

    // Subsequent stop() resolves immediately without running cleanup again.
    let secondCleanup = 0;
    await expect(
      asyncCtrl.stop('stopped', async () => {
        secondCleanup++;
      }),
    ).resolves.toBeUndefined();
    expect(secondCleanup).toBe(0);
  });
});

describe('raceTimeout & awaitProcessExit', () => {
  test('raceTimeout distinguishes settled vs timed out', async () => {
    expect(await raceTimeout(Promise.resolve('ok'), 50, { unref: true })).toBe(true);
    expect(await raceTimeout(new Promise(() => {}), 5, { unref: true })).toBe(false);
  });

  test('awaitProcessExit handles natural exit, runs afterExit + beforeStop + stop, and sends no interrupt signal', async () => {
    const { proc, signals, stops } = makeProc({ autoExit: true });
    const order: string[] = [];
    const outcome = await awaitProcessExit(proc, {
      signal: new AbortController().signal,
      timeoutMs: 500,
      stopTiming: { grace: 0, term: 100, drain: 50 },
      afterExit: async () => {
        order.push('afterExit');
      },
      beforeStop: () => {
        order.push('beforeStop');
      },
    });
    expect(outcome).toBe('exited');
    expect(signals).toEqual([]);
    expect(stops).toEqual([{ grace: 0, term: 100, drain: 50 }]);
    expect(order).toEqual(['afterExit', 'beforeStop']);

    // When beforeStop throws, proc.stop is still called.
    const errProc = makeProc({ autoExit: true });
    await expect(
      awaitProcessExit(errProc.proc, {
        signal: new AbortController().signal,
        timeoutMs: 500,
        stopTiming: { grace: 0, term: 100, drain: 50 },
        beforeStop: () => {
          throw new Error('beforeStop boom');
        },
      }),
    ).rejects.toThrow('beforeStop boom');
    expect(errProc.stops).toEqual([{ grace: 0, term: 100, drain: 50 }]);
  });

  test('awaitProcessExit signals once on timeout, skips afterExit, and runs cleanup', async () => {
    const { proc, signals, stops } = makeProc({ autoExit: false, exitOnSignal: true });
    let afterExitCalled = false;
    let beforeStopCalled = false;
    const outcome = await awaitProcessExit(proc, {
      signal: new AbortController().signal,
      timeoutMs: 5,
      interruptSignal: 'SIGKILL',
      stopTiming: { grace: 0, term: 50 },
      afterExit: async () => {
        afterExitCalled = true;
      },
      beforeStop: () => {
        beforeStopCalled = true;
      },
    });
    expect(outcome).toBe('timeout');
    expect(signals).toEqual(['SIGKILL']);
    expect(afterExitCalled).toBe(false);
    expect(beforeStopCalled).toBe(true);
    expect(stops).toEqual([{ grace: 0, term: 50 }]);
  });

  test('awaitProcessExit signals once on abort (both live and pre-aborted) without leaking timeout', async () => {
    const ac1 = new AbortController();
    const p1 = makeProc({ autoExit: false, exitOnSignal: true });
    const wait1 = awaitProcessExit(p1.proc, {
      signal: ac1.signal,
      timeoutMs: 10_000,
      interruptSignal: 'SIGTERM',
      stopTiming: { grace: 0, term: 50 },
    });
    ac1.abort();
    expect(await wait1).toBe('aborted');
    expect(p1.signals).toEqual(['SIGTERM']);
    expect(p1.stops).toHaveLength(1);

    const ac2 = new AbortController();
    ac2.abort();
    const p2 = makeProc({ autoExit: false, exitOnSignal: true });
    expect(
      await awaitProcessExit(p2.proc, {
        signal: ac2.signal,
        timeoutMs: 10_000,
        interruptSignal: 'SIGKILL',
        stopTiming: { grace: 0, term: 50 },
      }),
    ).toBe('aborted');
    expect(p2.signals).toEqual(['SIGKILL']);
    expect(p2.stops).toHaveLength(1);
  });

  test('awaitProcessExit bounds exitGraceMs when signaled process ignores SIGKILL', async () => {
    const { proc, signals, stops } = makeProc({ autoExit: false, exitOnSignal: false });
    const outcome = await awaitProcessExit(proc, {
      timeoutMs: 5,
      exitGraceMs: 10,
      stopTiming: { grace: 0, term: 20 },
    });
    expect(outcome).toBe('timeout');
    expect(signals).toEqual(['SIGKILL']);
    expect(stops).toEqual([{ grace: 0, term: 20 }]);
  });
});
