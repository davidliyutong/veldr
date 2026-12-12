import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { Pending, retryDelay, sleep, waitForResult, waitMs } from './wait.ts';

describe('sleep', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  test('resolves true when elapsed', async () => {
    const ac = new AbortController();
    const p1 = sleep(500, ac.signal);
    const p2 = sleep(500);
    expect(jest.getTimerCount()).toBe(2);
    jest.advanceTimersByTime(500);
    expect(await p1).toBe(true);
    expect(await p2).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('resolves false immediately without scheduling a timer when already aborted', async () => {
    const ac = new AbortController();
    ac.abort(new Error('already'));
    const p = sleep(60_000, ac.signal);
    expect(jest.getTimerCount()).toBe(0);
    expect(await p).toBe(false);
  });

  test('resolves false and clears its timer when aborted mid-wait', async () => {
    const ac = new AbortController();
    const p = sleep(60_000, ac.signal);
    expect(jest.getTimerCount()).toBe(1);
    ac.abort();
    expect(jest.getTimerCount()).toBe(0);
    expect(await p).toBe(false);
  });

  test('supports unref option for both elapsed and aborted waits', async () => {
    const p1 = sleep(250, undefined, { unref: true });
    jest.advanceTimersByTime(250);
    expect(await p1).toBe(true);

    const ac = new AbortController();
    const p2 = sleep(60_000, ac.signal, { unref: true });
    expect(jest.getTimerCount()).toBe(1);
    ac.abort();
    expect(jest.getTimerCount()).toBe(0);
    expect(await p2).toBe(false);
  });
});

describe('waitMs', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  test('resolves when elapsed', async () => {
    const ac = new AbortController();
    const p1 = waitMs(500, ac.signal);
    const p2 = waitMs(500);
    expect(jest.getTimerCount()).toBe(2);
    jest.advanceTimersByTime(500);
    await expect(p1).resolves.toBeUndefined();
    await expect(p2).resolves.toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });

  test('rejects immediately with signal.reason without scheduling a timer when already aborted', async () => {
    const ac = new AbortController();
    const reason = new Error('pre-aborted');
    ac.abort(reason);
    const p = waitMs(60_000, ac.signal);
    expect(jest.getTimerCount()).toBe(0);
    await expect(p).rejects.toBe(reason);
  });

  test('rejects with signal.reason and clears its timer when aborted mid-wait', async () => {
    const ac = new AbortController();
    const reason = new Error('cancelled mid-wait');
    const p = waitMs(60_000, ac.signal);
    expect(jest.getTimerCount()).toBe(1);
    ac.abort(reason);
    expect(jest.getTimerCount()).toBe(0);
    await expect(p).rejects.toBe(reason);
  });

  test('supports unref option', async () => {
    const p1 = waitMs(250, undefined, { unref: true });
    jest.advanceTimersByTime(250);
    await expect(p1).resolves.toBeUndefined();

    const ac = new AbortController();
    const reason = new Error('unref abort');
    const p2 = waitMs(60_000, ac.signal, { unref: true });
    expect(jest.getTimerCount()).toBe(1);
    ac.abort(reason);
    expect(jest.getTimerCount()).toBe(0);
    await expect(p2).rejects.toBe(reason);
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
