// Credit-based body flow control and chunking helpers for HTTP over hublink streams.
import { MAX_BODY_CHUNK, WINDOW, asBytes, compact } from './wire.ts';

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

export class Inbound {
  readonly stream: ReadableStream<Uint8Array>;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private received = 0;
  private credited = 0;
  private done = false;

  constructor(credit: (n: number) => void, cancel: () => void) {
    this.stream = new ReadableStream<Uint8Array>(
      {
        start: (c) => {
          this.controller = c;
        },
        pull: () => {
          if (this.received > this.credited && !this.done) {
            credit(this.received - this.credited);
            this.credited = this.received;
          }
        },
        cancel: () => {
          this.done = true;
          cancel();
        },
      },
      { highWaterMark: WINDOW / 2 },
    );
  }

  push(data: unknown): void {
    if (this.done) return;
    this.received++;
    this.controller.enqueue(asBytes(data));
  }

  end(): void {
    if (this.done) return;
    this.done = true;
    this.controller.close();
  }

  fail(e: Error): void {
    if (this.done) return;
    this.done = true;
    this.controller.error(e);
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
