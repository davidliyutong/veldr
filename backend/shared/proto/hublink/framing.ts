// L0 byte-stream framing helper for stream-oriented transports (stdio, socket, ssh).
//
// Wire format: [u32be length][message bytes (length bytes)]
import { LENGTH_PREFIX_BYTES, LengthPrefixedFrames } from '../lengthPrefix';
import { DEFAULT_PENDING_BYTES, LaneReceiver, MIN_MAX_MESSAGE, type Lane, type Transport, type TransportKind } from './transport';

export { LENGTH_PREFIX_BYTES };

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

export class ByteStreamFramer extends LengthPrefixedFrames<Uint8Array> {
  readonly maxMessage: number;

  constructor(maxMessage: number) {
    super();
    if (!Number.isInteger(maxMessage) || maxMessage < MIN_MAX_MESSAGE) {
      throw new RangeError(`maxMessage must be an integer >= ${MIN_MAX_MESSAGE}, got ${maxMessage}`);
    }
    this.maxMessage = maxMessage;
  }

  protected checkLength(size: number): void {
    if (size > this.maxMessage) {
      throw new FramingError('frame_too_large', `transport frame length ${size} exceeds maxMessage ${this.maxMessage}`);
    }
  }

  protected decode(body: Buffer): Uint8Array {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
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

/** Raw byte-stream handles transferred out of a `byteStreamTransport` into
 * Rust `NativeHublinkByteStreamBridge` before JS framing begins. */
export interface DetachedByteStream {
  readonly kind: TransportKind;
  readonly maxMessage: number;
  readonly readable: NodeJS.ReadableStream;
  readonly writable: NodeJS.WritableStream;
  readonly initialBytes: Uint8Array;
  close(reason?: string): void;
  onClose(fn: (reason: string) => void): void;
}

const DETACH_RAW_BYTE_STREAM = Symbol('hublink.detachRawByteStream');

type DetachableTransport = Transport & {
  [DETACH_RAW_BYTE_STREAM]?: () => DetachedByteStream | null;
};

/** Detaches raw Node byte streams (plus any already-buffered unread bytes, such
 * as post-`DIAL_RELAY_MAGIC` preamble bytes) from a `byteStreamTransport` before
 * any JS message handler attaches, returning `null` if unavailable. */
export function detachRawByteStream(transport: Transport): DetachedByteStream | null {
  const fn = (transport as DetachableTransport)[DETACH_RAW_BYTE_STREAM];
  return typeof fn === 'function' ? fn() : null;
}

/** Wraps a pair of Node byte streams as a single-pipe hublink L0 Transport
 * using u32be length-prefixed framing. */
export function byteStreamTransport(
  readable: NodeJS.ReadableStream,
  writable: NodeJS.WritableStream,
  { kind, maxMessage = MIN_MAX_MESSAGE, initialBytes, onDestroy, endWritableOnClose }: ByteStreamTransportOptions,
): Transport {
  let framer: ByteStreamFramer | undefined = new ByteStreamFramer(maxMessage);
  const drainListeners = new Set<() => void>();
  const closeListeners = new Set<(reason: string) => void>();
  let messageHandler: ((msg: Uint8Array) => void) | undefined;
  const chunks = new LaneReceiver(() => finish('pre_handler_overflow'), Math.max(DEFAULT_PENDING_BYTES, maxMessage + LENGTH_PREFIX_BYTES));
  let needsDrain = false;
  let closed = false;
  let detached = false;
  let closeReason = '';

  const detachStreamListeners = () => {
    readable.off('data', onData);
    readable.off('end', onEnd);
    readable.off('close', onReadClose);
    readable.off('error', onReadError);
    writable.off('drain', onWritableDrain);
    writable.off('close', onWriteClose);
    writable.off('error', onWriteError);
  };

  const finish = (reason: string) => {
    if (closed) return;
    closed = true;
    closeReason = reason;
    framer = undefined;
    messageHandler = undefined;
    chunks.close();
    drainListeners.clear();
    detachStreamListeners();
    if (endWritableOnClose && !writableClosed(writable)) {
      try {
        writable.end();
      } catch {
        // already ended or destroyed
      }
    }
    try {
      onDestroy?.(reason);
    } catch {
      // best effort cleanup
    }
    const listeners = [...closeListeners];
    closeListeners.clear();
    for (const fn of listeners) fn(reason);
  };

  const decode = (chunk: Uint8Array) => {
    try {
      framer?.push(chunk, (msg) => messageHandler?.(msg));
    } catch (e) {
      finish(e instanceof Error ? e.message : String(e));
    }
  };
  const onData = (chunk: Uint8Array | string) => {
    // Keep the first read intact until a receiver exists. Listening for EOF
    // still matters to callers waiting only for a refused connection to close.
    if (!messageHandler) readable.pause();
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  };

  const onEnd = () => finish('eof');
  const onReadClose = () => finish('closed');
  const onReadError = (err: Error) => finish(err?.message || 'read error');
  const onWriteClose = () => finish('closed');
  const onWriteError = (err: Error) => finish(err?.message || 'write error');
  const onWritableDrain = () => {
    if (!framer || !needsDrain) return;
    needsDrain = false;
    for (const fn of [...drainListeners]) {
      if (!framer) break;
      fn();
    }
  };

  if (readableClosed(readable) || writableClosed(writable)) {
    finish('stream closed');
  } else {
    readable.on('end', onEnd);
    readable.on('close', onReadClose);
    readable.on('error', onReadError);
    writable.on('drain', onWritableDrain);
    writable.on('close', onWriteClose);
    writable.on('error', onWriteError);
    if (initialBytes?.byteLength) onData(initialBytes);
    initialBytes = undefined;
    if (framer) readable.on('data', onData);
  }

  const detach = (): DetachedByteStream | null => {
    if (closed || detached || !framer || messageHandler) return null;
    detached = true;
    framer = undefined;
    drainListeners.clear();
    detachStreamListeners();
    const rawParts: Uint8Array[] = [];
    chunks.onMessage((chunk) => rawParts.push(chunk));
    chunks.close();
    const buffered = rawParts.length === 0 ? new Uint8Array(0) : rawParts.length === 1 ? rawParts[0]! : Buffer.concat(rawParts);
    return {
      kind,
      maxMessage,
      readable,
      writable,
      initialBytes: buffered,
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
  };

  const lane: Lane = {
    send(msg: Uint8Array): boolean {
      if (!framer || detached) return false;
      const framed = encodeLengthPrefixed(msg, maxMessage);
      try {
        const ok = writable.write(framed);
        if (!ok) needsDrain = true;
        return ok && !!framer;
      } catch (e) {
        finish(e instanceof Error ? e.message : String(e));
        return false;
      }
    },
    onDrain(fn: () => void): void {
      if (framer && !detached) drainListeners.add(fn);
    },
    onMessage(fn: (msg: Uint8Array) => void): void {
      if (!framer || detached) return;
      const first = !messageHandler;
      messageHandler = fn;
      if (!first) return;
      chunks.onMessage(decode);
      if (framer && readable.isPaused()) readable.resume();
    },
  };

  return {
    kind,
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
    [DETACH_RAW_BYTE_STREAM]: detach,
  } as DetachableTransport;
}
