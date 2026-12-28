// Pull-style reading of a Node stream, for protocols that read a header
// (a JSON line, a length, a body) and then hand the rest of the stream on
// untouched. What was read past the header stays in the Reader and comes
// first from the stream release() returns.
import { PassThrough, type Readable, type Writable } from 'node:stream';

export class EOFError extends Error {
  readonly unexpected;

  constructor(unexpected = false) {
    super(unexpected ? 'unexpected EOF' : 'EOF');
    this.unexpected = unexpected;
  }
}

const EMPTY_BUF = Buffer.alloc(0);

export class Reader {
  private ended = false;
  private failed?: Error;
  private pending: Buffer[] = [];
  /** Byte offset into `pending[0]`; always 0 when `pending` is empty. */
  private headOff = 0;
  private waiters: Array<() => void> = [];
  private readonly wake = () => {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  };
  private readonly onEnd = () => {
    this.ended = true;
    this.wake();
  };
  private readonly onError = (e: Error) => {
    this.failed = e;
    this.wake();
  };

  readonly stream: Readable;

  private deferred: boolean;
  constructor(stream: Readable, deferReadable = false) {
    this.deferred = deferReadable;
    this.stream = stream;
    // A 'readable' listener puts the stream in paused mode by itself; an
    // explicit pause() first would keep Bun's process.stdin from reading.
    if (!deferReadable) stream.on('readable', this.wake);
    stream.on('end', this.onEnd).on('close', this.onEnd).on('error', this.onError);
  }

  /** Whether the underlying stream already emitted `'end'` or `'close'`. */
  get isEnded(): boolean {
    return this.ended;
  }

  /** Any `'error'` observed on the underlying stream before release. */
  get lastError(): Error | undefined {
    return this.failed;
  }

  private drainPending(): Buffer[] {
    if (this.pending.length === 0) return [];
    const out = this.pending;
    if (this.headOff > 0) {
      out[0] = out[0]!.subarray(this.headOff);
    }
    this.pending = [];
    this.headOff = 0;
    return out;
  }

  /** Stops reading and returns the rest of the stream for other code: the
   * stream itself when nothing was read ahead, else a stream of what was
   * read ahead followed by the stream's own data. ('data' listeners and
   * pipes see nothing while the Reader's 'readable' listener is attached.) */
  release(): Readable {
    this.stream.off('readable', this.wake).off('end', this.onEnd).off('close', this.onEnd).off('error', this.onError);
    const chunks = this.drainPending();
    if (chunks.length === 0) return this.stream;
    const out = new PassThrough();
    for (const b of chunks) out.write(b);
    if (this.ended || this.stream.readableEnded) out.end();
    else {
      this.stream.pipe(out);
      this.stream.once('error', (e) => out.destroy(e));
    }
    return out;
  }

  /** Detaches from the underlying stream without creating a PassThrough pipe,
   * returning any bytes already read ahead in exact order. */
  releaseRaw(): Buffer {
    this.stream.off('readable', this.wake).off('end', this.onEnd).off('close', this.onEnd).off('error', this.onError);
    const chunks = this.drainPending();
    if (chunks.length === 0) return EMPTY_BUF;
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
  }

  /** Gives bytes back: the next read starts with them. */
  unread(b: Buffer): void {
    if (!b.length) return;
    if (this.pending.length > 0 && this.headOff > 0) {
      this.pending[0] = this.pending[0]!.subarray(this.headOff);
      this.headOff = 0;
    }
    this.pending.unshift(b);
  }

  private waitMore(): Promise<void> {
    return new Promise((r) => {
      this.waiters.push(r);
      if (this.deferred) {
        this.deferred = false;
        this.stream.on('readable', this.wake);
      }
    });
  }

  private takeHead(max: number): Buffer | null {
    if (this.pending.length === 0) return null;
    const head = this.pending[0]!;
    const start = this.headOff;
    const avail = head.length - start;
    if (avail <= max) {
      this.pending.shift();
      this.headOff = 0;
      return start === 0 ? head : head.subarray(start);
    }
    this.headOff = start + max;
    return head.subarray(start, this.headOff);
  }

  /** The next bytes the stream has, at most max; null at its end. */
  async chunk(max = Infinity): Promise<Buffer | null> {
    if (max <= 0) return EMPTY_BUF;
    for (;;) {
      const fromPending = this.takeHead(max);
      if (fromPending !== null) return fromPending;
      const b: Buffer | null = this.stream.read();
      if (b !== null) {
        if (b.length === 0) continue;
        if (b.length > max) {
          this.pending.push(b);
          this.headOff = max;
          return b.subarray(0, max);
        }
        return b;
      }
      if (this.failed) throw this.failed;
      if (this.ended || this.stream.readableEnded || this.stream.destroyed) return null;
      await this.waitMore();
    }
  }

  /** Reads a fixed-length header: null on clean EOF at byte 0, EOFError(true)
   * on partial EOF (1..len-1 bytes). Fast-paths zero-copy subarray when the
   * head buffer already holds at least len bytes. */
  async readHeader(len: number): Promise<Buffer | null> {
    if (len <= 0) return EMPTY_BUF;
    if (this.pending.length > 0) {
      const head = this.pending[0]!;
      const start = this.headOff;
      const avail = head.length - start;
      if (avail >= len) {
        if (avail === len) {
          this.pending.shift();
          this.headOff = 0;
          return start === 0 ? head : head.subarray(start);
        }
        this.headOff = start + len;
        return head.subarray(start, this.headOff);
      }
    }
    const first = await this.chunk(len);
    if (first === null) return null;
    if (first.length === len) return first;
    const parts: Buffer[] = [first];
    let got = first.length;
    while (got < len) {
      const b = await this.chunk(len - got);
      if (b === null) throw new EOFError(true);
      parts.push(b);
      got += b.length;
    }
    return Buffer.concat(parts, len);
  }

  /** Exactly n bytes; EOFError when the stream ends first. */
  async exactly(n: number): Promise<Buffer> {
    if (n <= 0) return EMPTY_BUF;
    const first = await this.chunk(n);
    if (first === null) throw new EOFError(true);
    if (first.length === n) return first;
    const parts: Buffer[] = [first];
    let got = first.length;
    while (got < n) {
      const b = await this.chunk(n - got);
      if (b === null) throw new EOFError(true);
      parts.push(b);
      got += b.length;
    }
    return Buffer.concat(parts, n);
  }

  /** One line without its newline, at most max bytes; at the end of the
   * stream, what is left if anything (EOFError when nothing is). */
  async line(max: number): Promise<string> {
    let first: Buffer | null = null;
    let parts: Buffer[] | null = null;
    let got = 0;
    for (;;) {
      if (this.pending.length === 0) {
        const pulled: Buffer | null = this.stream.read();
        if (pulled !== null) {
          if (pulled.length === 0) continue;
          this.pending.push(pulled);
          this.headOff = 0;
        } else {
          if (this.failed) throw this.failed;
          if (this.ended || this.stream.readableEnded || this.stream.destroyed) {
            if (got === 0) throw new EOFError();
            return parts ? Buffer.concat(parts, got).toString('utf8') : first!.toString('utf8');
          }
          await this.waitMore();
          continue;
        }
      }
      const head = this.pending[0]!;
      const start = this.headOff;
      const nl = head.indexOf(10, start);
      if (nl >= 0) {
        got += nl - start;
        if (nl + 1 < head.length) {
          this.headOff = nl + 1;
        } else {
          this.pending.shift();
          this.headOff = 0;
        }
        if (got > max) throw new Error('line too long');
        if (first === null) {
          return head.toString('utf8', start, nl);
        }
        const tail = head.subarray(start, nl);
        if (parts === null) {
          return Buffer.concat([first, tail], got).toString('utf8');
        }
        parts.push(tail);
        return Buffer.concat(parts, got).toString('utf8');
      }
      const seg = start === 0 ? head : head.subarray(start);
      this.pending.shift();
      this.headOff = 0;
      got += seg.length;
      if (got > max) throw new Error('line too long');
      if (first === null) {
        first = seg;
      } else {
        if (parts === null) parts = [first];
        parts.push(seg);
      }
    }
  }
}

/** Writes and waits while the stream is backed up. Fails at once on a
 * stream that is destroyed or ended (Node's write() there only calls back
 * with an error, emitting neither 'error' nor 'close' again), and when the
 * write itself fails. */
export async function write(w: Writable, b: Buffer | Uint8Array | string): Promise<void> {
  if (w.destroyed || w.writableEnded) throw new Error('stream closed');
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const done = (e?: Error | null) => {
      if (settled) return;
      settled = true;
      w.off('drain', onDrain).off('error', done).off('close', onClose);
      if (e) reject(e);
      else resolve();
    };
    const onDrain = () => done();
    const onClose = () => done(new Error('stream closed'));
    const ok = w.write(b, (e) => e && done(e));
    if (ok) return done();
    w.once('drain', onDrain).once('error', done).once('close', onClose);
  });
}

/** Writes v as one JSON line. */
export function writeLine(w: Writable, v: unknown): Promise<void> {
  return write(w, JSON.stringify(v) + '\n');
}

/** Ends a writable side and waits until it is flushed. */
export function end(w: Writable): Promise<void> {
  return new Promise((resolve, reject) => {
    if (w.writableFinished) return resolve();
    w.once('error', reject);
    w.end(() => resolve());
  });
}
