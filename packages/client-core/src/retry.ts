/** How long a connection must stay open before retries return to the initial delay. */
export const RETRY_RESET_MS = 30_000;

/** Spreads retries across pages that lost the same connection. */
export const retryDelay = (ms: number): number => Math.round(ms * (0.8 + Math.random() * 0.4));

/** A cancelled wait releases its timer immediately. The caller decides
 * whether cancellation ends a background loop or rejects a user action. */
export function waitForDelay(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const abort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export type Attempt<S> = {
  socket: S;
  current(): boolean;
  opened(): boolean;
  dropped(): boolean;
};

type Phase<S> =
  | { kind: 'idle' | 'stopped' }
  | { kind: 'opening' }
  | { kind: 'connecting'; attempt: Attempt<S> }
  | { kind: 'open'; attempt: Attempt<S>; since: number }
  | { kind: 'waiting'; timer: ReturnType<typeof setTimeout>; at: number };

/** Events belong to an attempt, even if a transport reuses the socket object.
 * Invalidate it before closing the transport or notifying subscribers. */
export class SocketCycle<S extends { close(): void }> {
  private phase: Phase<S> = { kind: 'idle' };
  private delay: number;

  private readonly open: () => S;
  private readonly bind: (attempt: Attempt<S>) => void;
  private readonly minimum: number;
  private readonly maximum: number;

  constructor(open: () => S, bind: (attempt: Attempt<S>) => void, minimum: number, maximum = minimum) {
    this.open = open;
    this.bind = bind;
    this.minimum = minimum;
    this.maximum = maximum;
    this.delay = minimum;
  }

  get stopped() {
    return this.phase.kind === 'stopped';
  }
  get active() {
    return this.phase.kind === 'open' ? this.phase.attempt : undefined;
  }
  get nextAttempt() {
    return this.phase.kind === 'waiting' ? this.phase.at : undefined;
  }

  start() {
    if (this.phase.kind !== 'idle') return;
    const opening = { kind: 'opening' as const };
    this.phase = opening;
    let socket: S;
    try {
      socket = this.open();
    } catch {
      if (this.phase === opening) this.wait();
      return;
    }
    if (this.phase !== opening) {
      socket.close();
      return;
    }
    const attempt: Attempt<S> = {
      socket,
      current: () => 'attempt' in this.phase && this.phase.attempt === attempt,
      opened: () => {
        if (this.phase.kind !== 'connecting' || this.phase.attempt !== attempt) return false;
        this.phase = { kind: 'open', attempt, since: performance.now() };
        return true;
      },
      dropped: () => {
        if (!attempt.current()) return false;
        if (this.phase.kind === 'open' && performance.now() - this.phase.since >= RETRY_RESET_MS) this.delay = this.minimum;
        this.wait();
        return true;
      },
    };
    this.phase = { kind: 'connecting', attempt };
    try {
      this.bind(attempt);
    } catch (error) {
      if (attempt.current()) this.close('idle');
      throw error;
    }
  }

  private wait() {
    const ms = this.maximum === this.minimum ? this.minimum : retryDelay(this.delay);
    this.delay = Math.min(this.maximum, this.delay * 2);
    const waiting = {
      kind: 'waiting' as const,
      at: Date.now() + ms,
      timer: setTimeout(() => {
        if (this.phase !== waiting) return;
        this.phase = { kind: 'idle' };
        this.start();
      }, ms),
    };
    this.phase = waiting;
  }

  retryNow() {
    if (this.phase.kind !== 'waiting') return;
    clearTimeout(this.phase.timer);
    this.phase = { kind: 'idle' };
    this.delay = this.minimum;
    this.start();
  }

  close(next: 'idle' | 'stopped' = 'stopped') {
    const phase = this.phase;
    this.phase = { kind: next };
    this.delay = this.minimum;
    if (phase.kind === 'waiting') clearTimeout(phase.timer);
    if ('attempt' in phase) phase.attempt.socket.close();
  }
}
