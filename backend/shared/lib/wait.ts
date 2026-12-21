/** Run at most limit calls at once, keeping input order. Each caller
 * decides which errors or cancellations become individual results. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(items.length, Math.max(1, limit)) }, worker));
  return results;
}

/** Waits for shared work without letting a caller cancel it for others. */
export function waitForResult<T>(result: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return result;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    result.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}

// A late result with a lifetime of its own (an HTTP response or a tunnel)
// must be retired even if its transport ignores the cancellation signal.
export async function waitForResource<T>(start: () => Promise<T>, signal: AbortSignal, discard: (value: T) => void): Promise<T> {
  signal.throwIfAborted();
  const pending = start();
  let value: T;
  try {
    value = await waitForResult(pending, signal);
  } catch (error) {
    if (signal.aborted) void pending.then(discard, () => {});
    throw error;
  }
  if (signal.aborted) {
    discard(value);
    signal.throwIfAborted();
  }
  return value;
}

// Each owner has its own FIFO. Cancellation can end a wait immediately,
// but must never let later work pass a still-running predecessor. Once
// admitted, the operation owns cancellation and cleanup until it settles.
export class SerialQueue {
  private tail = Promise.resolve();

  idle() {
    return this.tail;
  }

  run<T>(work: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
    const before = this.tail;
    const result = signal
      ? waitForResult(before, signal).then(() => {
          signal.throwIfAborted();
          return work();
        })
      : before.then(work);
    const done = result.then(
      () => {},
      () => {},
    );
    this.tail = signal ? before.then(() => done) : done;
    return result;
  }
}

/** The calls started that have not returned yet: a caller that stops
 * waiting for a call (a dead mount's) keeps the resources it bounds (a
 * walk's place, a reader's thread) until idle(). */
export class Pending {
  private n = 0;
  private readonly waiting: Array<() => void> = [];

  get count(): number {
    return this.n;
  }

  /** p, counted until it settles. */
  track<T>(p: Promise<T>): Promise<T> {
    this.n++;
    const done = () => {
      if (--this.n === 0) for (const w of this.waiting.splice(0)) w();
    };
    p.then(done, done);
    return p;
  }

  /** start's call, counted until it settles and waited for while signal
   * lasts (then its reason is thrown); none is started once signal ended. */
  run<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(signal.reason);
    let p: Promise<T>;
    try {
      p = start();
    } catch (e) {
      p = Promise.reject(e);
    }
    return waitForResult(this.track(p), signal);
  }

  /** Settles once no call is left. */
  idle(): Promise<void> {
    return this.n === 0 ? Promise.resolve() : new Promise((r) => this.waiting.push(r));
  }
}

/** Spreads retries from different connections over a window around ms. */
export const retryDelay = (ms: number): number => Math.round(ms * (0.8 + Math.random() * 0.4));

// Browsers return a numeric handle. Only server-side timers can be unref'd.
function unref(timer: number | { unref(): unknown } | undefined) {
  if (timer && typeof timer !== 'number') timer.unref?.();
}

type WakeReason = 'woken' | 'timeout' | 'aborted';

/** One connection loop waits at a time. Wakes between waits coalesce
 * into a single immediate retry, unless the caller clears it first. */
export class Wake {
  private pending?: 'woken' | (() => void);

  wake(): void {
    if (typeof this.pending === 'function') this.pending();
    else this.pending = 'woken';
  }

  clear(): void {
    if (this.pending === 'woken') this.pending = undefined;
  }

  until(ms: number, signal: AbortSignal, opts?: SleepOptions): Promise<WakeReason> {
    if (signal.aborted) return Promise.resolve('aborted');
    if (this.pending === 'woken') {
      this.clear();
      return Promise.resolve('woken');
    }
    return new Promise((resolve) => {
      const done = (why: WakeReason) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        this.pending = undefined;
        resolve(why);
      };
      const timer = ms === Infinity ? undefined : setTimeout(() => done('timeout'), ms);
      if (opts?.unref) unref(timer);
      const abort = () => done('aborted');
      signal.addEventListener('abort', abort, { once: true });
      this.pending = () => done('woken');
    });
  }
}

export interface SleepOptions {
  /** Do not keep the event loop alive while waiting. */
  unref?: boolean;
}

/** Waits ms milliseconds, or until signal aborts.
 * Resolves true if ms elapsed, false if signal aborted; always clears its timer on abort. */
export function sleep(ms: number, signal?: AbortSignal, opts?: SleepOptions): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    if (opts?.unref) unref(timer);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Waits ms milliseconds, rejecting with signal.reason if signal aborts.
 * Always clears its timer on abort. */
export async function waitMs(ms: number, signal?: AbortSignal, opts?: SleepOptions): Promise<void> {
  if (!(await sleep(ms, signal, opts))) throw signal!.reason;
}
