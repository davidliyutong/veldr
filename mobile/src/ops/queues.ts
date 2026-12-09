// Bounded queues for mobile control commands and terminal inputs (PLAN.md §8.4).
//
// Strictly caps both item count and total buffered byte size. Rejects or drops
// cleanly when full — never allows unbounded memory growth under slow links or
// backpressure.

export type QueueOverflowPolicy = 'reject' | 'drop_oldest';

export class BoundedQueueFullError extends Error {
  readonly code = 'queue_full' as const;
  readonly queueName: string;
  readonly size: number;
  readonly maxItems: number;
  readonly bytes: number;
  readonly maxBytes: number;

  constructor(queueName: string, stats: { size: number; maxItems: number; bytes: number; maxBytes: number }) {
    super(`Bounded queue "${queueName}" is full (${stats.size}/${stats.maxItems} items, ${stats.bytes}/${stats.maxBytes} bytes)`);
    this.name = 'BoundedQueueFullError';
    this.queueName = queueName;
    this.size = stats.size;
    this.maxItems = stats.maxItems;
    this.bytes = stats.bytes;
    this.maxBytes = stats.maxBytes;
  }
}

export interface BoundedQueueOptions {
  readonly name: string;
  readonly maxItems: number;
  readonly maxBytes: number;
  readonly overflowPolicy?: QueueOverflowPolicy;
}

export interface BoundedQueueStats {
  readonly name: string;
  readonly size: number;
  readonly bytes: number;
  readonly maxItems: number;
  readonly maxBytes: number;
  readonly rejectedCount: number;
  readonly droppedCount: number;
}

interface QueueEntry<T> {
  readonly item: T;
  readonly byteSize: number;
}

/** FIFO queue with hard caps on both item count and total byte size. */
export class BoundedQueue<T> {
  readonly name: string;
  readonly maxItems: number;
  readonly maxBytes: number;
  readonly overflowPolicy: QueueOverflowPolicy;

  private readonly entries: QueueEntry<T>[] = [];
  private totalBytes = 0;
  private rejectedCount = 0;
  private droppedCount = 0;

  constructor(opts: BoundedQueueOptions) {
    if (!Number.isInteger(opts.maxItems) || opts.maxItems < 1) {
      throw new RangeError(`maxItems must be >= 1, got ${opts.maxItems}`);
    }
    if (!Number.isInteger(opts.maxBytes) || opts.maxBytes < 1) {
      throw new RangeError(`maxBytes must be >= 1, got ${opts.maxBytes}`);
    }
    this.name = opts.name;
    this.maxItems = opts.maxItems;
    this.maxBytes = opts.maxBytes;
    this.overflowPolicy = opts.overflowPolicy ?? 'reject';
  }

  get size(): number {
    return this.entries.length;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  stats(): BoundedQueueStats {
    return {
      name: this.name,
      size: this.entries.length,
      bytes: this.totalBytes,
      maxItems: this.maxItems,
      maxBytes: this.maxBytes,
      rejectedCount: this.rejectedCount,
      droppedCount: this.droppedCount,
    };
  }

  /**
   * Attempts to enqueue `item` with size `byteSize`.
   * Under `'reject'` policy (default), throws `BoundedQueueFullError` when full.
   * Under `'drop_oldest'`, evicts oldest items to make room (still rejects if a single item > maxBytes).
   */
  enqueue(item: T, byteSize: number): { readonly accepted: true; readonly dropped: T[] } {
    const size = Math.max(0, Math.floor(byteSize));
    if (size > this.maxBytes) {
      this.rejectedCount++;
      throw new BoundedQueueFullError(this.name, {
        size: this.entries.length,
        maxItems: this.maxItems,
        bytes: this.totalBytes + size,
        maxBytes: this.maxBytes,
      });
    }

    const dropped: T[] = [];
    if (this.overflowPolicy === 'drop_oldest') {
      while (this.entries.length >= this.maxItems || this.totalBytes + size > this.maxBytes) {
        const evicted = this.entries.shift();
        if (!evicted) break;
        this.totalBytes -= evicted.byteSize;
        this.droppedCount++;
        dropped.push(evicted.item);
      }
    } else if (this.entries.length >= this.maxItems || this.totalBytes + size > this.maxBytes) {
      this.rejectedCount++;
      throw new BoundedQueueFullError(this.name, {
        size: this.entries.length,
        maxItems: this.maxItems,
        bytes: this.totalBytes,
        maxBytes: this.maxBytes,
      });
    }

    this.entries.push({ item, byteSize: size });
    this.totalBytes += size;
    return { accepted: true, dropped };
  }

  peek(): T | undefined {
    return this.entries[0]?.item;
  }

  dequeue(): T | undefined {
    const entry = this.entries.shift();
    if (!entry) return undefined;
    this.totalBytes -= entry.byteSize;
    return entry.item;
  }

  /** Removes item (an operation aborted while it waited); whether it was there. */
  remove(item: T): boolean {
    const i = this.entries.findIndex((e) => e.item === item);
    if (i < 0) return false;
    this.totalBytes -= this.entries[i].byteSize;
    this.entries.splice(i, 1);
    return true;
  }

  /** Empties the queue and returns all removed items in FIFO order. */
  drainAll(): T[] {
    const removed = this.entries.splice(0, this.entries.length).map((e) => e.item);
    this.totalBytes = 0;
    return removed;
  }
}
