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
