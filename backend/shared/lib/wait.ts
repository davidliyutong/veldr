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
    if (opts?.unref) timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Waits ms milliseconds, rejecting with signal.reason if signal aborts.
 * Always clears its timer on abort. */
export function waitMs(ms: number, signal?: AbortSignal, opts?: SleepOptions): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (opts?.unref) timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
