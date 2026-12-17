import { describe, expect, test } from 'bun:test';
import { BoundedEventQueue, MAX_WATCH_BACKLOG } from './bounded-event-queue.ts';

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('BoundedEventQueue', () => {
  test('delivers items strictly in FIFO order one at a time', async () => {
    const gates = [deferred(), deferred(), deferred()];
    const started: number[] = [];
    const finished: number[] = [];
    const q = new BoundedEventQueue<number>({
      maxSize: 4,
      send: async (n) => {
        started.push(n);
        await gates[n]!.promise;
        finished.push(n);
      },
    });

    expect(q.state).toEqual({ phase: 'idle' });
    expect(q.enqueue(0)).toBe(true);
    expect(q.enqueue(1)).toBe(true);
    expect(q.enqueue(2)).toBe(true);
    expect(q.state).toEqual({ phase: 'draining' });
    expect(q.pending).toBe(3);
    expect(q.queued).toBe(2);
    expect(started).toEqual([0]);

    gates[0]!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(finished).toEqual([0]);
    expect(started).toEqual([0, 1]);
    expect(q.pending).toBe(2);

    gates[1]!.resolve();
    gates[2]!.resolve();
    await q.idle();
    expect(started).toEqual([0, 1, 2]);
    expect(finished).toEqual([0, 1, 2]);
    expect(q.pending).toBe(0);
    expect(q.state).toEqual({ phase: 'idle' });
  });

  test('closes once on overflow, drops remaining buffered items, and invokes onOverflow once', async () => {
    const first = deferred();
    const sent: number[] = [];
    let overflows = 0;
    const q = new BoundedEventQueue<number>({
      maxSize: 2,
      send: async (n) => {
        sent.push(n);
        if (n === 1) await first.promise;
      },
      onOverflow: () => {
        overflows++;
        // Calling close() re-entrantly from onOverflow must be a safe no-op.
        expect(q.close()).toBe(false);
      },
    });

    expect(q.enqueue(1)).toBe(true); // in-flight (pending = 1)
    expect(q.enqueue(2)).toBe(true); // buffered (pending = 2)
    expect(q.pending).toBe(2);
    expect(q.enqueue(3)).toBe(false); // overflows (pending >= 2)
    expect(q.closed).toBe(true);
    expect(q.closeReason).toBe('overflow');
    expect(q.queued).toBe(0);
    expect(overflows).toBe(1);

    // Subsequent enqueues do not fire onOverflow again.
    expect(q.enqueue(4)).toBe(false);
    expect(overflows).toBe(1);

    first.resolve();
    await q.idle();
    // Buffered item 2 was dropped on overflow and never sent.
    expect(sent).toEqual([1]);
    expect(q.pending).toBe(0);
  });

  test('closes once on async or sync send error, drops queued items, and suppresses follow-up errors after close', async () => {
    const first = deferred();
    const sent: number[] = [];
    const errors: unknown[] = [];
    const q = new BoundedEventQueue<number>({
      maxSize: 4,
      send: async (n) => {
        sent.push(n);
        await first.promise;
      },
      onError: (e) => errors.push(e),
    });

    expect(q.enqueue(1)).toBe(true);
    expect(q.enqueue(2)).toBe(true);
    first.reject(new Error('broken pipe'));
    await q.idle();

    expect(q.closed).toBe(true);
    expect(q.closeReason).toBe('error');
    expect(sent).toEqual([1]);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe('broken pipe');
    expect(q.enqueue(3)).toBe(false);

    // Synchronous throw in send is caught and reported via onError.
    const syncErrors: unknown[] = [];
    const qSync = new BoundedEventQueue<number>({
      maxSize: 2,
      send: () => {
        throw new Error('sync boom');
      },
      onError: (e) => syncErrors.push(e),
    });
    expect(qSync.enqueue(1)).toBe(true);
    await qSync.idle();
    expect(qSync.closeReason).toBe('error');
    expect(syncErrors).toHaveLength(1);
  });

  test('explicit close drops queued items and suppresses errors from an in-flight write', async () => {
    const first = deferred();
    const sent: number[] = [];
    let errors = 0;
    let overflows = 0;
    const q = new BoundedEventQueue<number>({
      maxSize: 4,
      send: async (n) => {
        sent.push(n);
        await first.promise;
      },
      onError: () => errors++,
      onOverflow: () => overflows++,
    });

    expect(q.enqueue(1)).toBe(true);
    expect(q.enqueue(2)).toBe(true);
    expect(q.close()).toBe(true);
    expect(q.close()).toBe(false);
    expect(q.closeReason).toBe('closed');
    expect(q.queued).toBe(0);

    first.reject(new Error('stream destroyed'));
    await q.idle();
    expect(sent).toEqual([1]);
    expect(errors).toBe(0);
    expect(overflows).toBe(0);
  });

  test('rejects invalid maxSize and exports MAX_WATCH_BACKLOG', () => {
    expect(MAX_WATCH_BACKLOG).toBe(1024);
    expect(() => new BoundedEventQueue({ maxSize: 0, send: () => {} })).toThrow(RangeError);
    expect(() => new BoundedEventQueue({ maxSize: -1, send: () => {} })).toThrow(RangeError);
    expect(() => new BoundedEventQueue({ maxSize: 1.5, send: () => {} })).toThrow(RangeError);
  });

  test('compacts internal buffer cleanly across large batches', async () => {
    const received: number[] = [];
    const q = new BoundedEventQueue<number>({
      maxSize: 256,
      send: async (n) => {
        await Promise.resolve();
        received.push(n);
      },
    });
    for (let i = 0; i < 200; i++) {
      expect(q.enqueue(i)).toBe(true);
    }
    await q.idle();
    expect(received.length).toBe(200);
    expect(received[0]).toBe(0);
    expect(received[199]).toBe(199);
  });
});
