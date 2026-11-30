// L0 byte-stream framing helper for stream-oriented transports (stdio, socket, ssh).
//
// Wire format: [u32be length][message bytes (length bytes)]
import { MIN_MAX_MESSAGE, type Lane, type Transport, type TransportKind } from './transport';

export const LENGTH_PREFIX_BYTES = 4;

export class FramingError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'FramingError';
    this.code = code;
  }
}

/** Encodes a single message with its 4-byte big-endian length prefix. */
export function encodeLengthPrefixed(msg: Uint8Array, maxMessage?: number): Uint8Array {
  if (maxMessage !== undefined && msg.byteLength > maxMessage) {
    throw new FramingError('message_too_large', `transport message ${msg.byteLength} exceeds maxMessage ${maxMessage}`);
  }
  if (msg.byteLength > 0xffffffff) {
    throw new FramingError('message_too_large', `transport message ${msg.byteLength} exceeds u32 length`);
  }
  const out = Buffer.allocUnsafe(LENGTH_PREFIX_BYTES + msg.byteLength);
  out.writeUInt32BE(msg.byteLength >>> 0, 0);
  if (msg.byteLength > 0) out.set(msg, LENGTH_PREFIX_BYTES);
  return out;
}

/** Accumulates incoming byte-stream chunks and extracts u32be length-prefixed
 * messages without quadratic concatenation on small reads. */
export class ByteStreamFramer {
  readonly maxMessage: number;
  private readonly chunks: Buffer[] = [];
  private buffered = 0;

  constructor(maxMessage: number) {
    if (!Number.isInteger(maxMessage) || maxMessage < MIN_MAX_MESSAGE) {
      throw new RangeError(`maxMessage must be an integer >= ${MIN_MAX_MESSAGE}, got ${maxMessage}`);
    }
    this.maxMessage = maxMessage;
  }

  get pendingBytes(): number {
    return this.buffered;
  }

  /** Pushes a raw byte chunk and invokes onMessage for every complete message.
   * Throws FramingError if a message length exceeds maxMessage. */
  push(chunk: Uint8Array, onMessage: (msg: Uint8Array) => void): void {
    if (chunk.byteLength === 0) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.chunks.push(buf);
    this.buffered += buf.length;
    while (this.buffered >= LENGTH_PREFIX_BYTES) {
      const len = this.peekLength();
      if (len > this.maxMessage) {
        throw new FramingError('frame_too_large', `transport frame length ${len} exceeds maxMessage ${this.maxMessage}`);
      }
      if (this.buffered < LENGTH_PREFIX_BYTES + len) return;
      this.consume(LENGTH_PREFIX_BYTES);
      const payload = this.consume(len);
      onMessage(new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength));
    }
  }

  private peekLength(): number {
    const first = this.chunks[0]!;
    if (first.length >= LENGTH_PREFIX_BYTES) return first.readUInt32BE(0);
    const hdr = Buffer.allocUnsafe(LENGTH_PREFIX_BYTES);
    let copied = 0;
    for (const c of this.chunks) {
      const take = Math.min(c.length, LENGTH_PREFIX_BYTES - copied);
      c.copy(hdr, copied, 0, take);
      copied += take;
      if (copied === LENGTH_PREFIX_BYTES) break;
    }
    return hdr.readUInt32BE(0);
  }

  private consume(n: number): Buffer {
    if (n === 0) return Buffer.alloc(0);
    const first = this.chunks[0]!;
    if (first.length === n) {
      this.chunks.shift();
      this.buffered -= n;
      return first;
    }
    if (first.length > n) {
      const slice = first.subarray(0, n);
      this.chunks[0] = first.subarray(n);
      this.buffered -= n;
      return slice;
    }
    const out = Buffer.allocUnsafe(n);
    let copied = 0;
    while (copied < n) {
      const c = this.chunks[0]!;
      const take = Math.min(c.length, n - copied);
      c.copy(out, copied, 0, take);
      copied += take;
      if (take === c.length) this.chunks.shift();
      else this.chunks[0] = c.subarray(take);
    }
    this.buffered -= n;
    return out;
  }
}

// Each end is judged by its own direction only: a spawned child's stdin is a
// Socket whose (unused) readable side has already ended (Node 24 / Electron 45),
// and a child's stdout likewise for its writable side.
export function readableClosed(s: NodeJS.ReadableStream): boolean {
  const st = s as { destroyed?: boolean; readableEnded?: boolean };
  return Boolean(st.destroyed || st.readableEnded);
}

export function writableClosed(s: NodeJS.WritableStream): boolean {
  const st = s as { destroyed?: boolean; writableEnded?: boolean };
  return Boolean(st.destroyed || st.writableEnded);
}

export interface ByteStreamTransportOptions {
  kind: TransportKind;
  maxMessage?: number;
  /** Optional bytes already read from readable before framing starts. */
  initialBytes?: Uint8Array;
  /** Called during close() to release underlying process/socket resources. */
  onDestroy?: (reason: string) => void;
  /** End/destroy writable on close(). Default: false for stdio, true for sockets. */
  endWritableOnClose?: boolean;
}

/** Wraps a pair of Node byte streams as a single-pipe hublink L0 Transport
 * using u32be length-prefixed framing. */
export function byteStreamTransport(
  readable: NodeJS.ReadableStream,
  writable: NodeJS.WritableStream,
  opts: ByteStreamTransportOptions,
): Transport {
  const maxMessage = opts.maxMessage ?? MIN_MAX_MESSAGE;
  if (!Number.isInteger(maxMessage) || maxMessage < MIN_MAX_MESSAGE) {
    throw new RangeError(`maxMessage must be an integer >= ${MIN_MAX_MESSAGE}, got ${maxMessage}`);
  }
  const framer = new ByteStreamFramer(maxMessage);
  const drainListeners = new Set<() => void>();
  const closeListeners = new Set<(reason: string) => void>();
  let messageHandler: ((msg: Uint8Array) => void) | undefined;
  const preHandlerQueue: Uint8Array[] = [];
  let preHandlerBytes = 0;
  let pausedForHandler = false;
  let needsDrain = false;
  let closed = false;
  let closeReason = '';

  const deliver = (msg: Uint8Array) => {
    if (closed) return;
    if (messageHandler) {
      messageHandler(msg);
      return;
    }
    preHandlerQueue.push(msg);
    preHandlerBytes += msg.byteLength;
    if (preHandlerBytes >= maxMessage && !pausedForHandler) {
      pausedForHandler = true;
      readable.pause();
    }
  };

  const finish = (reason: string) => {
    if (closed) return;
    closed = true;
    closeReason = reason;
    preHandlerQueue.length = 0;
    preHandlerBytes = 0;
    drainListeners.clear();
    readable.off('data', onData);
    readable.off('end', onEnd);
    readable.off('close', onReadClose);
    readable.off('error', onReadError);
    writable.off('drain', onWritableDrain);
    writable.off('close', onWriteClose);
    writable.off('error', onWriteError);
    if (opts.endWritableOnClose) {
      try {
        writable.end();
      } catch {
        // already ended or destroyed
      }
    }
    try {
      opts.onDestroy?.(reason);
    } catch {
      // best effort cleanup
    }
    const listeners = [...closeListeners];
    closeListeners.clear();
    for (const fn of listeners) fn(reason);
  };

  const onData = (chunk: Buffer | Uint8Array | string) => {
    if (closed) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
    try {
      framer.push(buf, deliver);
    } catch (e) {
      finish(e instanceof Error ? e.message : String(e));
    }
  };

  const onEnd = () => finish('eof');
  const onReadClose = () => finish('closed');
  const onReadError = (err: Error) => finish(err?.message || 'read error');
  const onWriteClose = () => finish('closed');
  const onWriteError = (err: Error) => finish(err?.message || 'write error');
  const onWritableDrain = () => {
    if (closed || !needsDrain) return;
    needsDrain = false;
    for (const fn of [...drainListeners]) {
      if (closed) break;
      fn();
    }
  };

  readable.on('data', onData);
  readable.on('end', onEnd);
  readable.on('close', onReadClose);
  readable.on('error', onReadError);
  writable.on('drain', onWritableDrain);
  writable.on('close', onWriteClose);
  writable.on('error', onWriteError);

  if (opts.initialBytes && opts.initialBytes.byteLength > 0) {
    onData(opts.initialBytes);
  }

  if (readableClosed(readable) || writableClosed(writable)) {
    closed = true;
    closeReason = 'stream closed';
  }

  const lane: Lane = {
    send(msg: Uint8Array): boolean {
      if (closed) return false;
      const framed = encodeLengthPrefixed(msg, maxMessage);
      try {
        const ok = writable.write(framed);
        if (!ok) needsDrain = true;
        return ok && !closed;
      } catch (e) {
        finish(e instanceof Error ? e.message : String(e));
        return false;
      }
    },
    onDrain(fn: () => void): void {
      if (closed) return;
      drainListeners.add(fn);
    },
    onMessage(fn: (msg: Uint8Array) => void): void {
      messageHandler = fn;
      if (closed) return;
      while (preHandlerQueue.length > 0 && !closed && messageHandler) {
        const next = preHandlerQueue.shift()!;
        preHandlerBytes -= next.byteLength;
        messageHandler(next);
      }
      if (pausedForHandler && !closed && preHandlerBytes < maxMessage) {
        pausedForHandler = false;
        readable.resume();
      }
    },
  };

  return {
    kind: opts.kind,
    maxMessage,
    lanes: { control: lane, events: lane, bulk: lane },
    close(reason = 'closed') {
      finish(reason);
    },
    onClose(fn: (reason: string) => void) {
      if (closed) {
        queueMicrotask(() => fn(closeReason));
        return;
      }
      closeListeners.add(fn);
    },
  };
}
