// Credit-based body flow control and chunking helpers for HTTP over bridged streams.
import { MAX_BODY_CHUNK, WINDOW, asBytes, compact } from './wire';

export class Credit {
  private n: number;
  private ended = false;
  private waiter?: () => void;

  constructor(n: number) {
    this.n = n;
  }

  give(n: number): void {
    if (!Number.isInteger(n) || n <= 0) return;
    this.n += n;
    this.wake();
  }

  end(): void {
    this.ended = true;
    this.wake();
  }

  async take(): Promise<boolean> {
    while (this.n <= 0 && !this.ended) await new Promise<void>((r) => (this.waiter = r));
    if (this.ended) return false;
    this.n--;
    return true;
  }

  private wake(): void {
    const w = this.waiter;
    this.waiter = undefined;
    w?.();
  }
}

export interface InboundOptions {
  /** Effective in-flight chunk window (default WINDOW = 8; BULK_WINDOW = 64 for bulk streams). */
  readonly window?: number;
  /** Minimum consumed chunks accumulated before sending a credit frame (default 1 for non-bulk, window / 4 for bulk). */
  readonly creditBatch?: number;
  /** Invoked when the ReadableStream queue hits highWaterMark (desiredSize <= 0) to apply L1 backpressure. */
  readonly onPause?: () => void;
  /** Invoked when pull/cancel/end/fail/discard releases backpressure. */
  readonly onResume?: () => void;
}

export class Inbound {
  readonly stream: ReadableStream<Uint8Array>;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private received = 0;
  private credited = 0;
  private done = false;
  private paused = false;
  private readonly onPause?: () => void;
  private readonly onResume?: () => void;

  constructor(credit: (n: number) => void, cancel: () => void, opts: InboundOptions = {}) {
    const win = Math.max(2, opts.window ?? WINDOW);
    const hwm = Math.max(1, Math.floor(win / 2));
    const batch = Math.max(1, opts.creditBatch ?? (win > WINDOW ? Math.floor(win / 4) : 1));
    this.onPause = opts.onPause;
    this.onResume = opts.onResume;
    this.stream = new ReadableStream<Uint8Array>(
      {
        start: (c) => {
          this.controller = c;
        },
        pull: () => {
          this.resumeIfPaused();
          const pending = this.received - this.credited;
          if (!this.done && pending >= batch) {
            this.credited = this.received;
            credit(pending);
          }
        },
        cancel: () => {
          this.done = true;
          this.resumeIfPaused();
          cancel();
        },
      },
      { highWaterMark: hwm },
    );
  }

  private resumeIfPaused(): void {
    if (!this.paused) return;
    this.paused = false;
    this.onResume?.();
  }

  push(data: unknown): void {
    if (this.done) return;
    this.received++;
    this.controller.enqueue(asBytes(data));
    if (!this.paused && (this.controller.desiredSize ?? 0) <= 0) {
      this.paused = true;
      this.onPause?.();
    }
  }

  end(): void {
    if (this.done) return;
    this.done = true;
    this.resumeIfPaused();
    this.controller.close();
  }

  fail(e: Error): void {
    if (this.done) return;
    this.done = true;
    this.resumeIfPaused();
    this.controller.error(e);
  }

  /** Releases an unconsumed inbound body (e.g. a handler rejected a POST
   * without reading req.body) so a paused underlying MuxStream resumes
   * delivering control/credit frames for the response. */
  discard(): void {
    if (this.done) {
      this.resumeIfPaused();
      return;
    }
    this.done = true;
    this.resumeIfPaused();
    try {
      this.controller.close();
    } catch {
      // stream already closed or errored
    }
  }
}

export async function pump(body: ReadableStream<Uint8Array>, credit: Credit, send: (chunk: Uint8Array) => void): Promise<boolean> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return true;
      if (value.byteLength === 0) continue;
      for (let off = 0; off < value.byteLength; off += MAX_BODY_CHUNK) {
        if (!(await credit.take())) {
          void reader.cancel().catch(() => {});
          return false;
        }
        const end = Math.min(off + MAX_BODY_CHUNK, value.byteLength);
        const slice = off === 0 && end === value.byteLength ? value : value.subarray(off, end);
        send(compact(slice));
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** Pull-based stream over a fixed byte buffer yielding <= MAX_BODY_CHUNK slices on demand. */
export function bytesStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let off = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (off >= bytes.byteLength) {
        c.close();
        return;
      }
      const end = Math.min(off + MAX_BODY_CHUNK, bytes.byteLength);
      c.enqueue(bytes.subarray(off, end));
      off = end;
      if (off >= bytes.byteLength) c.close();
    },
  });
}
