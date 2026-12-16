import { expect, it, vi } from 'vitest';
import { createPluginHost, createServiceRegistry } from '../../plugin-host/platform';
import { listReader, readOwner, readResources } from '../../lib/listReader';

function pending() {
  let resolve!: (value: string) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<string>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

it('joins synchronous subscribers and suppresses superseded failures before one trailing refresh', async () => {
  const first = pending();
  const commit = vi.fn();
  const failed = vi.fn();
  let joined: Promise<string | undefined> | undefined;
  const read = vi.fn(async (): Promise<string> => {
    if (!joined) {
      joined = reader.load();
      return first.promise;
    }
    return 'latest';
  });
  const reader = listReader(read, commit, failed);
  const started = reader.load();
  expect(joined).toBe(started);
  expect(reader.load(true)).toBe(started);
  expect(reader.load(true)).toBe(started);
  first.reject(new Error('stale'));
  expect(await started).toBe('latest');
  expect(failed).not.toHaveBeenCalled();
  expect(commit).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(2);
});

it('keeps a refresh requested synchronously while publishing an error', async () => {
  const before = readResources().lists;
  const read = vi.fn().mockRejectedValueOnce(new Error('first')).mockResolvedValueOnce('recovered');
  const commit = vi.fn();
  let next: Promise<string | undefined> | undefined;
  const reader = listReader<string>(read, commit, () => {
    next = reader.load(true);
    reader.load(true);
    expect(readResources().lists.queued).toBe(before.queued + 1);
  });
  const started = reader.load();
  await expect(started).resolves.toBe('recovered');
  expect(next).toBe(started);
  expect(commit).toHaveBeenCalledOnce();
  expect(readResources().lists).toMatchObject({
    pending: before.pending,
    queued: before.queued,
    failed: before.failed + 1,
    refreshed: before.refreshed + 1,
    fulfilled: before.fulfilled + 1,
    joined: before.joined + 1,
    lastFulfilledAgoMs: expect.any(Number),
  });
});

it('releases waiters on selective reset even when transport ignores abort and a key is reused', async () => {
  const old = pending();
  const fresh = pending();
  const other = pending();
  const commit = vi.fn();
  const failed = vi.fn();
  const reader = readOwner((source: typeof old) => source.promise, commit, failed);
  const before = readResources().keyed;
  const a = reader.load('a', old, 'join');
  reader.load('a', old, 'refresh');
  const b = reader.load('b', other, 'join');
  reader.reset((source) => source === old);
  expect(await a).toBeUndefined();
  expect(readResources().keyed).toMatchObject({
    pending: before.pending + 1,
    queued: before.queued,
    draining: before.draining + 1,
    reset: before.reset + 1,
  });
  const next = reader.load('a', fresh, 'join');
  old.resolve('retired');
  await old.promise;
  expect(reader.current('a')).toBe(fresh);
  other.resolve('independent');
  fresh.resolve('new');
  expect(await Promise.all([b, next])).toEqual(['independent', 'new']);
  expect(commit.mock.calls.map(([value]) => value)).toEqual(['independent', 'new']);
  expect(failed).not.toHaveBeenCalled();
  expect(reader.reset()).toBe(false);
  expect(readResources().keyed).toMatchObject({
    pending: before.pending,
    draining: before.draining,
    discarded: before.discarded + 1,
  });
});

it('publishes the replacement before an abort callback starts another read', async () => {
  const commit = vi.fn();
  const failed = vi.fn();
  const old = pending();
  const reader = readOwner(
    async (name: string, signal) => {
      if (name !== 'old') return name;
      signal.addEventListener('abort', () => void reader.load('slot', 'last', 'replace'));
      return old.promise;
    },
    commit,
    failed,
  );
  const first = reader.load('slot', 'old', 'replace');
  const second = reader.load('slot', 'middle', 'replace');
  old.reject(new Error('retired'));
  expect(await Promise.all([first, second])).toEqual([undefined, undefined]);
  expect(commit.mock.calls).toEqual([['last', 'last']]);
  expect(failed).not.toHaveBeenCalled();
});

it('retires pending reads and blocks new ones until the host activates a successor', async () => {
  const host = createPluginHost({ services: createServiceRegistry() });
  const old = pending();
  const current = pending();
  const read = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  const commit = vi.fn();
  const stopped = vi.fn();
  const reader = listReader<string>(read, commit, vi.fn());
  host.register({
    id: 'probe',
    activate(ctx) {
      reader.bind(ctx.signal, stopped);
    },
  });
  await host.activate('probe');
  const loading = reader.load();
  host.deactivate('probe');
  expect(await loading).toBeUndefined();
  expect(stopped).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0][0].aborted).toBe(true);
  expect(await reader.load(true)).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(1);
  await host.activate('probe');
  const next = reader.load();
  old.resolve('old');
  current.resolve('current');
  expect(await next).toBe('current');
  expect(commit.mock.calls.map(([value]) => value)).toEqual(['current']);
  host.unregister('probe');
  expect(stopped).toHaveBeenCalledTimes(2);
});
