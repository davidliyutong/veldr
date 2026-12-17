// Authoritative bounded FIFO async event queue shared by machine watch streams
// (files.watch, git.watchStream). Serializes delivery to a slow consumer while
// capping total in-flight + buffered events; exceeding the cap or encountering
// a write error transitions to closed once and notifies the owner so the stream
// can tear down cleanly without leaking unbounded promise chains.

/** Default maximum number of in-flight + queued events on a watch stream. */
export const MAX_WATCH_BACKLOG = 1024;

export type QueueCloseReason = 'closed' | 'overflow' | 'error';

/** Mutually exclusive lifecycle phases of a BoundedEventQueue. */
export type BoundedQueueState =
  { readonly phase: 'idle' } | { readonly phase: 'draining' } | { readonly phase: 'closed'; readonly reason: QueueCloseReason };

export interface BoundedEventQueueOptions<T> {
  /** Maximum total items allowed in-flight + queued before overflowing (>= 1). */
  readonly maxSize: number;
  /** Serialized async consumer invoked for each item in FIFO order. */
  readonly send: (item: T) => void | Promise<void>;
  /** Called once if an enqueue exceeds `maxSize` (after transitioning to closed). */
  readonly onOverflow?: () => void;
  /** Called once if `send` throws or rejects while open (after transitioning to closed). */
  readonly onError?: (error: unknown) => void;
}

/** Serialized, bounded FIFO async event queue with explicit overflow and error closure. */
export class BoundedEventQueue<T> {
  private _state: BoundedQueueState = { phase: 'idle' };
  private items: T[] = [];
  private head = 0;
  private inFlight = false;
  private drainPromise: Promise<void> | undefined;
  private readonly maxSize: number;
  private readonly sendFn: (item: T) => void | Promise<void>;
  private readonly onOverflow?: () => void;
  private readonly onError?: (error: unknown) => void;

  constructor(opts: BoundedEventQueueOptions<T>) {
    if (!Number.isInteger(opts.maxSize) || opts.maxSize < 1) {
      throw new RangeError(`BoundedEventQueue maxSize must be a positive integer, got ${opts.maxSize}`);
    }
    this.maxSize = opts.maxSize;
    this.sendFn = opts.send;
    this.onOverflow = opts.onOverflow;
    this.onError = opts.onError;
  }

  get state(): BoundedQueueState {
    return this._state;
  }

  get closed(): boolean {
    return this._state.phase === 'closed';
  }

  get closeReason(): QueueCloseReason | undefined {
    return this._state.phase === 'closed' ? this._state.reason : undefined;
  }

  /** Number of buffered items waiting to be sent. */
  get queued(): number {
    return this.items.length - this.head;
  }

  /** Total number of items currently in-flight plus buffered. */
  get pending(): number {
    return (this.inFlight ? 1 : 0) + this.queued;
  }

  /** Enqueues `item` for serialized delivery. Returns false if the queue is
   * already closed or if accepting `item` would exceed `maxSize` (triggering
   * closure and `onOverflow` once). */
  enqueue(item: T): boolean {
    if (this._state.phase === 'closed') return false;
    if (this.pending >= this.maxSize) {
      this._state = { phase: 'closed', reason: 'overflow' };
      this.clearBuffer();
      this.onOverflow?.();
      return false;
    }
    this.items.push(item);
    if (this._state.phase === 'idle') {
      this._state = { phase: 'draining' };
      this.drainPromise = this.drain();
    }
    return true;
  }

  /** Closes the queue permanently and drops any buffered items not yet sent.
   * Returns true only on the winning transition to closed. */
  close(): boolean {
    if (this._state.phase === 'closed') return false;
    this._state = { phase: 'closed', reason: 'closed' };
    this.clearBuffer();
    return true;
  }

  /** Resolves once the current drain loop (if any) finishes. */
  idle(): Promise<void> {
    return this.drainPromise ?? Promise.resolve();
  }

  private clearBuffer(): void {
    this.items = [];
    this.head = 0;
  }

  private shift(): T {
    const item = this.items[this.head++]!;
    if (this.head >= this.items.length) {
      this.items = [];
      this.head = 0;
    } else if (this.head >= 64 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return item;
  }

  private async drain(): Promise<void> {
    try {
      while (!this.closed && this.head < this.items.length) {
        const item = this.shift();
        this.inFlight = true;
        try {
          await this.sendFn(item);
        } catch (error) {
          this.inFlight = false;
          if (!this.closed) {
            this._state = { phase: 'closed', reason: 'error' };
            this.clearBuffer();
            this.onError?.(error);
          }
          return;
        }
        this.inFlight = false;
      }
      if (!this.closed) {
        this._state = { phase: 'idle' };
      }
    } finally {
      this.drainPromise = undefined;
    }
  }
}
