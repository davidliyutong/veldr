import { expect, test } from 'bun:test';
import { CoalesceCache } from './cache.ts';

test('caches fresh entries, evicts LRU, expires after TTL, and never caches errors', async () => {
  let now = 1000;
  const cache = new CoalesceCache<string>({ ttlMs: 500, maxEntries: 2, now: () => now });
  let calls = 0;
  const sig = new AbortController().signal;

  expect(await cache.get('a', { signal: sig }, async () => `v${++calls}`)).toBe('v1');
  expect(await cache.get('a', { signal: sig }, async () => `v${++calls}`)).toBe('v1');
  expect(calls).toBe(1);

  // Touching 'a' refreshes LRU so 'b' is evicted when 'c' arrives.
  expect(await cache.get('b', { signal: sig }, async () => `v${++calls}`)).toBe('v2');
  expect(await cache.get('a', { signal: sig }, async () => `v${++calls}`)).toBe('v1');
  expect(await cache.get('c', { signal: sig }, async () => `v${++calls}`)).toBe('v3');
  expect(await cache.get('a', { signal: sig }, async () => `v${++calls}`)).toBe('v1');
  expect(await cache.get('b', { signal: sig }, async () => `v${++calls}`)).toBe('v4');
  expect(calls).toBe(4);

  // A refresh leaves the last fresh value available until the exact TTL
  // boundary. From there an ordinary reader must join the refresh.
  const pending = Promise.withResolvers<string>();
  const refresh = cache.get('b', { signal: sig, refresh: true }, () => pending.promise);
  now += 499;
  expect(await cache.get('b', { signal: sig }, async () => 'duplicate')).toBe('v4');
  now++;
  const expired = cache.get('b', { signal: sig }, async () => 'duplicate');
  pending.resolve('v5');
  expect(await Promise.all([refresh, expired])).toEqual(['v5', 'v5']);
  expect(await cache.get('b', { signal: sig }, async () => 'unexpected')).toBe('v5');

  // Errors are never cached.
  await expect(
    cache.get('err', { signal: sig }, async () => {
      calls++;
      throw new Error('boom');
    }),
  ).rejects.toThrow('boom');
  expect(await cache.get('err', { signal: sig }, async () => `ok${++calls}`)).toBe(`ok${calls}`);
});

test('coalesces concurrent callers, isolates single-caller abort, and aborts upstream when all waiters abort', async () => {
  const cache = new CoalesceCache<string>({ ttlMs: 1000, maxEntries: 8 });
  let calls = 0;
  let lastSignal: AbortSignal | undefined;
  let release!: (v: string) => void;

  const fetch = (signal: AbortSignal) => {
    calls++;
    lastSignal = signal;
    return new Promise<string>((resolve, reject) => {
      release = resolve;
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  };

  // Two callers share one upstream call; aborting one does not cancel the other.
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const p1 = cache.get('k', { signal: ac1.signal }, fetch);
  const p2 = cache.get('k', { signal: ac2.signal }, fetch);
  expect(calls).toBe(1);

  ac1.abort(new Error('c1'));
  await expect(p1).rejects.toThrow('c1');
  expect(lastSignal!.aborted).toBe(false);

  release('done');
  expect(await p2).toBe('done');

  // On a cold key ordinary reads join even an explicit refresh. Its
  // initiator can leave without cancelling the other waiter.
  cache.invalidate('k');
  const ac3 = new AbortController();
  const ac4 = new AbortController();
  const p3 = cache.get('k', { signal: ac3.signal, refresh: true }, fetch);
  const p4 = cache.get('k', { signal: ac4.signal }, fetch);
  const e3 = p3.catch((e) => e);
  const e4 = p4.catch((e) => e);
  expect(calls).toBe(2);
  ac3.abort(new Error('c3'));
  expect(lastSignal!.aborted).toBe(false);
  ac4.abort(new Error('c4'));
  expect(lastSignal!.aborted).toBe(true);
  expect((await e3).message).toBe('c3');
  expect((await e4).message).toBe('c4');
  expect(await cache.get('k', { signal: new AbortController().signal }, async () => 'current')).toBe('current');
});

test('invalidatePrefix prevents an in-flight pre-write read from repopulating stale cache', async () => {
  const cache = new CoalesceCache<string>({ ttlMs: 5000, maxEntries: 8 });
  const sig = new AbortController().signal;
  let finishFirst!: (v: string) => void;
  const p1 = cache.get(
    'm1\0status',
    { signal: sig },
    () =>
      new Promise<string>((resolve) => {
        finishFirst = resolve;
      }),
  );
  // A write invalidates only this machine's entries while p1 is still running.
  cache.put('m1\0other', 'old');
  cache.put('m2\0other', 'kept');
  cache.invalidatePrefix('m1\0');
  expect(await cache.get('m1\0other', { signal: sig }, async () => 'reloaded')).toBe('reloaded');
  expect(await cache.get('m2\0other', { signal: sig }, async () => 'unexpected')).toBe('kept');
  // A new read starts fresh and populates the cache.
  expect(await cache.get('m1\0status', { signal: sig }, async () => 'fresh')).toBe('fresh');
  // The pre-write read resolves later but must not overwrite 'fresh'.
  finishFirst('stale');
  expect(await p1).toBe('stale');
  expect(await cache.get('m1\0status', { signal: sig }, async () => 'unexpected')).toBe('fresh');
});

test('refresh: true flights are tracked by invalidate/invalidatePrefix/clear and supersede older in-flight probes', async () => {
  const cache = new CoalesceCache<string>({ ttlMs: 5000, maxEntries: 8 });
  const sig = new AbortController().signal;

  // (a) invalidate / invalidatePrefix / clear mark and optionally abort refresh: true flights.
  for (const mode of ['invalidate', 'invalidatePrefix', 'clear'] as const) {
    let finish!: (v: string) => void;
    let seenSignal!: AbortSignal;
    const p = cache.get('m1\0k', { signal: sig, refresh: true }, (s) => {
      seenSignal = s;
      return new Promise<string>((resolve) => {
        finish = resolve;
      });
    });
    if (mode === 'invalidate') cache.invalidate('m1\0k', { abort: true });
    else if (mode === 'invalidatePrefix') cache.invalidatePrefix('m1\0', { abort: true });
    else cache.clear({ abort: true });
    expect(seenSignal.aborted).toBe(true);
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    finish('stale-refresh');
    // Stale refresh must not have repopulated the cache.
    expect(await cache.get('m1\0k', { signal: sig }, async () => `after-${mode}`)).toBe(`after-${mode}`);
  }

  // (b) Starting a refresh: true probe marks an older normal probe stale so the
  // older probe cannot overwrite the newer refresh value when it finishes later.
  cache.clear();
  let finishOld!: (v: string) => void;
  let finishNew!: (v: string) => void;
  const oldP = cache.get(
    'k',
    { signal: sig },
    () =>
      new Promise<string>((resolve) => {
        finishOld = resolve;
      }),
  );
  const newP = cache.get(
    'k',
    { signal: sig, refresh: true },
    () =>
      new Promise<string>((resolve) => {
        finishNew = resolve;
      }),
  );
  // A subsequent normal caller coalesces onto the fresh probe, not the stale one.
  let thirdCalls = 0;
  const thirdP = cache.get('k', { signal: sig }, async () => `unexpected-${++thirdCalls}`);
  expect(thirdCalls).toBe(0);

  finishNew('fresh-v2');
  expect(await newP).toBe('fresh-v2');
  expect(await thirdP).toBe('fresh-v2');

  // Older probe resolves last: its caller still gets its result, but cache keeps fresh-v2.
  finishOld('older-v1');
  expect(await oldP).toBe('older-v1');
  expect(await cache.get('k', { signal: sig }, async () => 'unexpected')).toBe('fresh-v2');
});

test('enforces maxBytes byte budget via LRU eviction and skips oversized single entries', async () => {
  let now = 1000;
  const cache = new CoalesceCache<string>({
    ttlMs: 5000,
    maxEntries: 100,
    maxBytes: 10,
    sizeOf: (v) => v.length,
    now: () => now,
  });
  const sig = new AbortController().signal;
  let calls = 0;

  // Fill to exact budget: a (4) + b (4) = 8 <= 10.
  expect(await cache.get('a', { signal: sig }, async () => (++calls, 'aaaa'))).toBe('aaaa');
  expect(await cache.get('b', { signal: sig }, async () => (++calls, 'bbbb'))).toBe('bbbb');
  expect([cache.size, cache.bytes]).toEqual([2, 8]);

  // Touch 'a' so 'b' becomes LRU.
  expect(await cache.get('a', { signal: sig }, async () => (++calls, 'nope'))).toBe('aaaa');
  expect(calls).toBe(2);

  // Adding 'c' (5) exceeds 10 -> evicts 'b' (4), leaving 'a' (4) + 'c' (5) = 9.
  expect(await cache.get('c', { signal: sig }, async () => (++calls, 'ccccc'))).toBe('ccccc');
  expect([cache.size, cache.bytes]).toEqual([2, 9]);
  expect(await cache.get('a', { signal: sig }, async () => (++calls, 'nope'))).toBe('aaaa');
  expect(calls).toBe(3);

  // Oversized single entry (> maxBytes) is returned without caching or evicting existing entries.
  expect(await cache.get('huge', { signal: sig }, async () => (++calls, 'x'.repeat(11)))).toBe('x'.repeat(11));
  expect([cache.size, cache.bytes]).toEqual([2, 9]);
  expect(await cache.get('a', { signal: sig }, async () => (++calls, 'nope'))).toBe('aaaa');
  expect(await cache.get('c', { signal: sig }, async () => (++calls, 'nope'))).toBe('ccccc');
  expect(calls).toBe(4);
  // Asking for 'huge' again misses cache and calls fetch again.
  expect(await cache.get('huge', { signal: sig }, async () => (++calls, 'y'.repeat(11)))).toBe('y'.repeat(11));
  expect(calls).toBe(5);

  // Replacing an existing key updates byte count accurately; overwriting with an oversized entry removes the old entry.
  cache.put('c', 'cc');
  expect([cache.size, cache.bytes]).toEqual([2, 6]);
  cache.put('c', 'z'.repeat(12));
  expect([cache.size, cache.bytes]).toEqual([1, 4]);
  expect(await cache.get('c', { signal: sig }, async () => (++calls, 'cc2'))).toBe('cc2');
  expect(calls).toBe(6);
  expect([cache.size, cache.bytes]).toEqual([2, 7]);
});

test('reclaims byte budget on TTL expiry, invalidate, invalidatePrefix, and clear', async () => {
  let now = 1000;
  const cache = new CoalesceCache<string>({
    ttlMs: 100,
    maxEntries: 10,
    maxBytes: 10,
    sizeOf: (v) => v.length,
    now: () => now,
  });
  const sig = new AbortController().signal;

  cache.put('p:1', '1234');
  cache.put('p:2', '5678');
  expect(cache.bytes).toBe(8);

  cache.invalidate('p:1');
  expect([cache.size, cache.bytes]).toEqual([1, 4]);

  cache.put('q:1', 'abcd');
  expect(cache.bytes).toBe(8);
  cache.invalidatePrefix('p:');
  expect([cache.size, cache.bytes]).toEqual([1, 4]);

  // TTL expiry reclaims bytes on miss.
  now += 200;
  expect(await cache.get('q:1', { signal: sig }, async () => 'xy')).toBe('xy');
  expect([cache.size, cache.bytes]).toEqual([1, 2]);

  cache.clear();
  expect([cache.size, cache.bytes]).toEqual([0, 0]);

  // Non-positive maxBytes disables caching; negative/NaN sizeOf clamps to 0.
  const zero = new CoalesceCache<string>({ ttlMs: 1000, maxEntries: 10, maxBytes: 0, sizeOf: (v) => v.length });
  zero.put('a', 'hi');
  expect([zero.size, zero.bytes]).toEqual([0, 0]);

  const weird = new CoalesceCache<string>({ ttlMs: 1000, maxEntries: 10, maxBytes: 10, sizeOf: () => Number.NaN });
  weird.put('a', 'hi');
  expect([weird.size, weird.bytes]).toEqual([1, 0]);
});

test('synchronous readers join the registered probe and an explicit write supersedes it', async () => {
  const cache = new CoalesceCache<string>({ ttlMs: 5000, maxEntries: 1 });
  const o = { signal: new AbortController().signal };
  let nested!: Promise<string>;
  const first = cache.get('k', o, async () => {
    nested = cache.get('k', o, async () => 'duplicate');
    cache.put('k', 'written');
    return 'old';
  });
  expect(await Promise.all([first, nested])).toEqual(['old', 'old']);
  expect(await cache.get('k', o, async () => 'miss')).toBe('written');
});

test('a teardown callback can start a replacement for another key in the same batch', async () => {
  const cache = new CoalesceCache<string>({ ttlMs: 5000, maxEntries: 2 });
  const o = { signal: new AbortController().signal };
  let replacement!: Promise<string>;
  const a = cache.get('m:a', o, async (signal) => {
    signal.addEventListener('abort', () => {
      replacement = cache.get('m:b', o, async () => 'new');
    });
    return 'a';
  });
  const b = cache.get('m:b', o, async () => 'b');
  cache.invalidate('m:b');
  cache.invalidatePrefix('m:', { abort: true });
  expect(await Promise.allSettled([a, b])).toMatchObject([{ status: 'rejected' }, { status: 'rejected' }]);
  expect(await replacement).toBe('new');
  expect(await cache.get('m:b', o, async () => 'miss')).toBe('new');
});

test('shared deadline releases all waiters before an uncooperative probe returns', async () => {
  const timer = new AbortController();
  const cache = new CoalesceCache<string>({ ttlMs: 5000, maxEntries: 1, deadline: () => timer.signal });
  const o = { signal: new AbortController().signal };
  let release!: (s: string) => void;
  const first = cache.get(
    'k',
    { ...o, timeoutMs: 500 },
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const second = cache.get('k', o, async () => 'duplicate');
  const reason = new Error('deadline');
  timer.abort(reason);
  expect(await Promise.allSettled([first, second])).toEqual([
    { status: 'rejected', reason },
    { status: 'rejected', reason },
  ]);
  expect(await cache.get('k', o, async () => 'new')).toBe('new');
  release('old');
  await Promise.resolve();
  expect(await cache.get('k', o, async () => 'miss')).toBe('new');
});

test('a failed size estimate leaves the key reusable and default accounting includes maps', async () => {
  const cache = new CoalesceCache<string>({
    ttlMs: 5000,
    maxEntries: 1,
    sizeOf(value) {
      if (value === 'bad') throw new Error('size');
      return value.length;
    },
  });
  const o = { signal: new AbortController().signal };
  await expect(cache.get('k', o, async () => 'bad')).rejects.toThrow('size');
  expect(await cache.get('k', o, async () => 'ok')).toBe('ok');
  const ports = new CoalesceCache<Map<number, string>>({ ttlMs: 5000, maxEntries: 1, maxBytes: 128 });
  ports.put('k', new Map([[80, 'x'.repeat(100)]]));
  expect(ports.size).toBe(0);
});
