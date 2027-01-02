// A byte stream over a WebSocket channel, the same at both ends. A channel
// has neither end of input nor backpressure for its client, so text messages
// carry them: "+<n>" returns n bytes of the window, "." ends this direction.
import { Duplex } from 'node:stream';

const WINDOW = 1 << 20;
const MAX_CHUNK = 64 << 10;

export class ChannelStream extends Duplex {
  private credit = WINDOW;
  private waiting?: { chunk: Uint8Array; done: (e?: Error | null) => void };
  /** Bytes received and not yet returned to the peer's window. */
  private held = 0;
  private ended = false;

  private readonly channel: { send(data: string | Uint8Array): void; close(): void };

  constructor(channel: { send(data: string | Uint8Array): void; close(): void }) {
    super({ allowHalfOpen: true });
    this.channel = channel;
  }

  /** A message of the channel. */
  receive(data: string | Uint8Array): void {
    if (this.destroyed) return;
    if (typeof data !== 'string') {
      this.held += data.byteLength;
      if (this.ended || this.held > WINDOW) return void this.destroy(new Error('channel stream overflow'));
      if (this.push(data)) this.release();
      return;
    }
    if (data === '.') {
      this.ended = true;
      this.push(null);
      return;
    }
    const n = /^\+\d{1,7}$/.test(data) ? Number(data) : 0;
    if (!n || this.credit + n > WINDOW) return void this.destroy(new Error('invalid channel stream message'));
    this.credit += n;
    this.flush();
  }

  /** The channel closed: only a stream both sides finished survives it. */
  channelClosed(): void {
    if (!this.ended || !this.writableFinished) this.destroy(new Error('channel closed'));
  }

  private release(): void {
    if (!this.held || this.ended) return;
    const n = this.held;
    this.held = 0;
    this.channel.send(`+${n}`);
  }

  private flush(): void {
    const w = this.waiting;
    if (!w) return;
    while (w.chunk.byteLength && this.credit) {
      const part = w.chunk.subarray(0, Math.min(this.credit, MAX_CHUNK));
      w.chunk = w.chunk.subarray(part.byteLength);
      this.credit -= part.byteLength;
      this.channel.send(part);
    }
    if (w.chunk.byteLength) return;
    this.waiting = undefined;
    w.done();
  }

  override _read(): void {
    this.release();
  }

  override _write(chunk: Uint8Array, _encoding: BufferEncoding, done: (e?: Error | null) => void): void {
    this.waiting = { chunk, done };
    this.flush();
  }

  override _final(done: (e?: Error | null) => void): void {
    this.channel.send('.');
    done();
  }

  override _destroy(error: Error | null, done: (e?: Error | null) => void): void {
    const w = this.waiting;
    this.waiting = undefined;
    this.channel.close();
    w?.done(error ?? new Error('channel closed'));
    done(error);
  }
}
