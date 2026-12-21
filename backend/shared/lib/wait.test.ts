import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { SerialQueue, Pending, retryDelay, sleep, waitForResult, waitMs, Wake } from './wait.ts';

describe('interruptible timers', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  test.each([false, true])('interruptible waits release their timers (unref=%s)', async (unref) => {
    const ac = new AbortController();
    const wake = new Wake();
    const waits = [
      sleep(500),
      sleep(500, ac.signal, { unref }),
      waitMs(500),
      waitMs(500, ac.signal, { unref }),
      wake.until(500, ac.signal, { unref }),
    ];
    expect(jest.getTimerCount()).toBe(5);
    jest.advanceTimersByTime(500);
    expect(await Promise.all(waits)).toEqual([true, true, undefined, undefined, 'timeout']);
    expect(jest.getTimerCount()).toBe(0);

    const reason = new Error('cancelled');
    for (const alreadyCancelled of [false, true]) {
      const result = sleep(60_000, ac.signal, { unref });
      const rejection = waitMs(60_000, ac.signal, { unref }).catch((e) => e);
      const stopped = wake.until(60_000, ac.signal, { unref });
      expect(jest.getTimerCount()).toBe(alreadyCancelled ? 0 : 3);
      ac.abort(reason);
      expect(jest.getTimerCount()).toBe(0);
      expect(await stopped).toBe('aborted');
      expect(await result).toBe(false);
      expect(await rejection).toBe(reason);
    }
  });
});

describe('waitForResult, Pending, retryDelay', () => {
  test('waitForResult rejects with signal.reason without cancelling the underlying promise', async () => {
    const ac = new AbortController();
    const reason = new Error('stop waiting');
    let finish!: (v: number) => void;
    const underlying = new Promise<number>((resolve) => {
      finish = resolve;
    });
    const p = waitForResult(underlying, ac.signal);
    ac.abort(reason);
    await expect(p).rejects.toBe(reason);
    finish(42);
    expect(await underlying).toBe(42);
  });

  test('Pending tracks calls until idle', async () => {
    const pending = new Pending();
    expect(pending.count).toBe(0);
    let finish!: (v: string) => void;
    const ac = new AbortController();
    const p = pending.run(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
      ac.signal,
    );
    expect(pending.count).toBe(1);
    finish('ok');
    expect(await p).toBe('ok');
    await pending.idle();
    expect(pending.count).toBe(0);
  });

  test('retryDelay stays within ±20% of ms', () => {
    for (let i = 0; i < 20; i++) {
      const d = retryDelay(1000);
      expect(d).toBeGreaterThanOrEqual(800);
      expect(d).toBeLessThanOrEqual(1200);
    }
  });
});

test('a cancelled middle waiter never releases the running operation or blocks the next one after failure', async () => {
  const queue = new SerialQueue();
  const active = Promise.withResolvers<void>();
  const aborted = new AbortController();
  const calls: string[] = [];
  const first = queue.run(() => {
    calls.push('first');
    return active.promise;
  });
  const middle = queue.run(() => calls.push('cancelled'), aborted.signal);
  const last = queue.run(() => calls.push('last'));
  aborted.abort(new Error('left'));
  await expect(middle).rejects.toThrow('left');
  expect(calls).toEqual(['first']);
  active.reject(new Error('failed'));
  await expect(first).rejects.toThrow('failed');
  await last;
  expect(calls).toEqual(['first', 'last']);
});
