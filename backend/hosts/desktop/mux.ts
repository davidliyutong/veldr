// Multiplexes the desktop bridge's control messages (ToHub, FromHub) and
// bridged stream ports over a pair of byte streams (the spawned Stage 1 Bun
// hub executable's stdin and stdout), backed by Rust `net-hublink` L1-only
// (`NativeStdioL1Mux`, Stage 2B-2) with automatic pure-TS `Multiplexer` fallback
// when `native.node` is not staged.
//
// Mapping onto hublink L1:
//   - Session control messages (`start`, `stop`, `ready`, `failed`, `rpc*`):
//     hublink SESSION_MSG frames (streamId = 0, control lane).
//   - Request and channel streams:
//     one hublink MuxStream per Port, classified by `classifyHttpStreamKind`
//     (`upload`/`download` ride the `bulk` lane with `singlePipeBulkBurst = 1`
//     so control requests and `/ws`/`/api/v1/term` events are never starved),
//     adapted via `HublinkStreamPort` (`shared/proto/hublink/streamport.ts`).
import {
  getLoadedNativeAddonSync,
  type NativeAddon,
  type NativeStdioBatch,
  type NativeStdioL1Mux,
  type NativeStdioStreamInfo,
} from '../../shared/native/index';
import { MAX_MESSAGE, type Port } from '../../shared/proto/hublink/bridgewire';
import { CancelCode, MAX_WIRE_FRAME, type CancelCodeValue, type StreamKind } from '../../shared/proto/hublink/frame';
import { classifyHttpStreamKind } from '../../shared/proto/hublink/lanes';
import { Multiplexer, type MuxStats, type MuxStream, type OpenStreamOptions, type StreamSendOptions } from '../../shared/proto/hublink/mux';
import { stdioTransport } from '../../shared/proto/hublink/stdio';
import { HublinkStreamPort } from '../../shared/proto/hublink/streamport';
import type { LaneClass } from '../../shared/proto/hublink/transport';
import type { FromHub, ToHub } from './control';

/** Hard cap on a single logical message over the desktop stdio bridge.
 * Channel messages above maxMessage (default MAX_MESSAGE = 64 MiB) are rejected
 * on their own channel before writing onto the shared stream, so an oversized
 * message never tears down sibling channels or requests. */
export const MAX_MUX_FRAME = 128 << 20;

export interface MuxOptions {
  onDisconnect?: () => void;
  maxMessage?: number;
  maxFrame?: number;
}

const EMPTY_U8 = new Uint8Array(0);

interface StdioMuxHandle {
  readonly closed: boolean;
  sendSessionMessage(data: Uint8Array): void;
  openStream(opts: OpenStreamOptions): MuxStream;
  stats(): MuxStats;
  close(reason?: string): void;
}

class NativeStdioStream implements MuxStream {
  readonly id: number;
  readonly kind: StreamKind;
  readonly sendLane: LaneClass;
  readonly recvLane: LaneClass;
  readonly openPayload: Uint8Array;

  private readonly native: NativeStdioL1Mux;
  private readonly applyBatch: (b: NativeStdioBatch) => void;
  private msgHandler?: (msg: Uint8Array, aux: number) => void;
  private readonly endListeners: Array<() => void> = [];
  private readonly cancelListeners: Array<(code: CancelCodeValue, reason: string) => void> = [];
  private attached = false;
  private ended = false;
  private cancelled?: { code: CancelCodeValue; reason: string };

  constructor(info: NativeStdioStreamInfo, native: NativeStdioL1Mux, applyBatch: (b: NativeStdioBatch) => void) {
    this.id = info.id;
    this.kind = info.kind as StreamKind;
    this.sendLane = info.sendLane as LaneClass;
    this.recvLane = info.recvLane as LaneClass;
    this.openPayload = info.openPayload;
    this.native = native;
    this.applyBatch = applyBatch;
  }

  get closed(): boolean {
    return this.native.streamIsClosed(this.id);
  }

  get recvBufferedBytes(): number {
    return this.native.streamRecvBufferedBytes(this.id);
  }

  send(msg: Uint8Array, opts?: StreamSendOptions): Promise<void> {
    if (this.trySend(msg, opts)) return Promise.resolve();
    return Promise.reject(new Error('stdio stream send failed'));
  }

  trySend(msg: Uint8Array, opts?: StreamSendOptions): boolean {
    const res = this.native.streamTrySend(this.id, msg, opts?.fin, opts?.aux);
    this.applyBatch(res.batch);
    return res.ok;
  }

  end(): void {
    this.applyBatch(this.native.streamEnd(this.id));
  }

  cancel(code?: CancelCodeValue, reason?: string): void {
    this.applyBatch(this.native.streamCancel(this.id, code, reason));
  }

  onMessage(fn: (msg: Uint8Array, aux: number) => void): void {
    this.msgHandler = fn;
    if (!this.attached) {
      this.attached = true;
      this.applyBatch(this.native.streamAttach(this.id));
    }
  }

  pause(bypass?: (msg: Uint8Array, aux: number) => boolean): void {
    this.native.streamPause(this.id, Boolean(bypass));
  }

  resume(): void {
    this.applyBatch(this.native.streamResume(this.id));
  }

  onEnd(fn: () => void): void {
    if (this.cancelled) return;
    if (this.ended) {
      fn();
      return;
    }
    this.endListeners.push(fn);
  }

  onCancel(fn: (code: CancelCodeValue, reason: string) => void): void {
    if (this.cancelled) {
      fn(this.cancelled.code, this.cancelled.reason);
      return;
    }
    if (this.ended) return;
    this.cancelListeners.push(fn);
  }

  /** @internal */
  deliverMessage(data: Uint8Array, aux: number): void {
    this.msgHandler?.(data, aux);
  }

  /** @internal */
  deliverEnd(): void {
    if (this.ended || this.cancelled) return;
    this.ended = true;
    for (const fn of this.endListeners.splice(0)) fn();
    this.cancelListeners.length = 0;
  }

  /** @internal */
  deliverCancel(code: CancelCodeValue, reason: string): void {
    if (this.ended || this.cancelled) return;
    this.cancelled = { code, reason };
    for (const fn of this.cancelListeners.splice(0)) fn(code, reason);
    this.endListeners.length = 0;
  }
}

function makeNativeStdioMux(
  addon: NativeAddon,
  role: 'initiator' | 'responder',
  readable: NodeJS.ReadableStream,
  writable: NodeJS.WritableStream,
  ceiling: number,
  notifyDisconnect: () => void,
  handlers: {
    onStream?: (s: MuxStream) => void;
    onSessionMessage?: (msg: Uint8Array) => void;
  },
): StdioMuxHandle {
  const native = new addon.NativeStdioL1Mux({
    role,
    maxFrameBytes: MAX_WIRE_FRAME,
    maxMessageBytes: ceiling,
    initialStreamWindow: 4 * 1024 * 1024,
    bulkStreamWindow: 8 * 1024 * 1024,
    singlePipeBulkBurst: 1,
    maxStreamRecvBytes: ceiling,
    maxSessionReassemblyBytes: ceiling,
    maxSessionRecvBytes: ceiling * 2,
  });

  const streams = new Map<number, NativeStdioStream>();
  let writableOpen = true;
  let drainAttached = false;
  let bulkYieldScheduled = false;
  let closed = false;

  const onDrain = () => {
    drainAttached = false;
    if (closed || native.isClosed) return;
    writableOpen = true;
    applyBatch(native.setWritable(true));
  };

  const pendingBatches: NativeStdioBatch[] = [];
  let applyingBatch = false;

  const applyBatch = (initial: NativeStdioBatch): void => {
    pendingBatches.push(initial);
    if (applyingBatch) return;
    applyingBatch = true;
    try {
      while (pendingBatches.length > 0) {
        const batch = pendingBatches.shift()!;
        if (batch.outboundWire.length > 0 && !closed) {
          let backpressured = false;
          for (const wire of batch.outboundWire) {
            try {
              if (!writable.write(wire)) backpressured = true;
            } catch (err) {
              closeWith(err instanceof Error ? err.message : String(err));
              break;
            }
          }
          if (!closed && backpressured && writableOpen) {
            writableOpen = false;
            const pausedBatch = native.setWritable(false);
            if (!drainAttached) {
              drainAttached = true;
              writable.once('drain', onDrain);
            }
            pendingBatches.push(pausedBatch);
          }
        }

        if (batch.yieldBulk && writableOpen && !bulkYieldScheduled && !closed && !native.isClosed) {
          bulkYieldScheduled = true;
          setImmediate(() => {
            bulkYieldScheduled = false;
            if (!closed && writableOpen && !native.isClosed) {
              applyBatch(native.flushOutbound());
            }
          });
        }

        for (const msg of batch.sessionMessages) {
          handlers.onSessionMessage?.(msg);
        }

        for (const info of batch.newStreams) {
          const st = new NativeStdioStream(info, native, applyBatch);
          streams.set(info.id, st);
          if (handlers.onStream) handlers.onStream(st);
          else st.cancel(CancelCode.REFUSED, 'incoming streams not accepted');
        }

        for (const { streamId, event } of batch.streamEvents) {
          const st = streams.get(streamId);
          if (!st) continue;
          if (event.kind === 'message') {
            st.deliverMessage(event.data ?? EMPTY_U8, event.aux ?? 0);
          } else if (event.kind === 'end') {
            st.deliverEnd();
            if (st.closed) streams.delete(streamId);
          } else if (event.kind === 'cancelled') {
            st.deliverCancel((event.code ?? CancelCode.CANCELLED) as CancelCodeValue, event.reason ?? '');
            streams.delete(streamId);
          }
        }

        for (const retiredId of batch.retiredStreamIds) {
          streams.delete(retiredId);
        }

        if (batch.closedReason !== undefined) {
          closed = true;
          streams.clear();
          notifyDisconnect();
        }
      }
    } finally {
      applyingBatch = false;
    }
  };

  const closeWith = (reason: string) => {
    if (closed) return;
    closed = true;
    const batch = native.onTransportClosed(reason);
    applyBatch(batch);
    streams.clear();
    notifyDisconnect();
  };

  readable.on('data', (chunk: Buffer | Uint8Array | string) => {
    if (closed || native.isClosed) return;
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    applyBatch(native.pushWire(bytes));
  });
  readable.once('end', () => closeWith('readable ended'));
  readable.once('close', () => closeWith('readable closed'));
  readable.on('error', (err: Error) => closeWith(err.message));
  writable.once('close', () => closeWith('writable closed'));
  writable.on('error', (err: Error) => closeWith(err.message));

  return {
    get closed(): boolean {
      return closed || native.isClosed;
    },
    sendSessionMessage(data: Uint8Array): void {
      applyBatch(native.sendSessionMessage(data));
    },
    openStream(opts: OpenStreamOptions): MuxStream {
      const res = native.openStream(opts.kind ?? 'request', opts.payload ?? EMPTY_U8, opts.fin);
      const st = new NativeStdioStream(res.stream, native, applyBatch);
      streams.set(res.stream.id, st);
      applyBatch(res.batch);
      return st;
    },
    stats(): MuxStats {
      return native.stats();
    },
    close(reason = 'closed'): void {
      if (closed) return;
      closed = true;
      const batch = native.close(reason);
      applyBatch(batch);
      streams.clear();
      notifyDisconnect();
    },
  };
}

function makeMux(
  role: 'initiator' | 'responder',
  readable: NodeJS.ReadableStream,
  writable: NodeJS.WritableStream,
  opts: MuxOptions,
  handlers: {
    onStream?: (s: MuxStream) => void;
    onSessionMessage?: (msg: Uint8Array) => void;
  },
) {
  const maxMessage = opts.maxMessage ?? MAX_MESSAGE;
  const maxFrame = opts.maxFrame ?? MAX_MUX_FRAME;
  const ceiling = Math.max(maxMessage, MAX_MESSAGE);
  let disconnectNotified = false;
  const notifyDisconnect = () => {
    if (disconnectNotified) return;
    disconnectNotified = true;
    opts.onDisconnect?.();
  };

  const addon = getLoadedNativeAddonSync();
  if (addon) {
    const mux = makeNativeStdioMux(addon, role, readable, writable, ceiling, notifyDisconnect, handlers);
    return { mux, maxMessage, maxFrame };
  }

  const transport = stdioTransport(readable, writable);
  const mux = new Multiplexer(transport, {
    role,
    maxFrameBytes: MAX_WIRE_FRAME,
    maxMessageBytes: ceiling,
    initialStreamWindow: 4 * 1024 * 1024,
    bulkStreamWindow: 8 * 1024 * 1024,
    singlePipeBulkBurst: 1,
    maxStreamRecvBytes: ceiling,
    maxSessionReassemblyBytes: ceiling,
    maxSessionRecvBytes: ceiling * 2,
    onStream: handlers.onStream,
    onSessionMessage: handlers.onSessionMessage,
    onClose: notifyDisconnect,
  });
  return { mux, maxMessage, maxFrame };
}

function streamKindFor(m: ToHub): StreamKind {
  if (m.t === 'channel') return 'channel';
  if (m.t === 'request') {
    let pathname = m.head.url;
    try {
      pathname = new URL(m.head.url).pathname;
    } catch {
      // fall back to raw string
    }
    return classifyHttpStreamKind(m.head.method, pathname);
  }
  return 'request';
}

/** Low-level stdio L1 multiplexer (native Rust addon when loaded, TS fallback otherwise). */
export function createStdioMux(
  role: 'initiator' | 'responder',
  readable: NodeJS.ReadableStream,
  writable: NodeJS.WritableStream,
  opts: MuxOptions,
  handlers: {
    onStream?: (s: MuxStream) => void;
    onSessionMessage?: (msg: Uint8Array) => void;
  },
) {
  return makeMux(role, readable, writable, opts, handlers).mux;
}

/** Main process side of the hublink stdio multiplex to the spawned hub binary. */
export function muxParent(readable: NodeJS.ReadableStream, writable: NodeJS.WritableStream, opts: MuxOptions = {}) {
  const listeners: Array<(m: FromHub) => void> = [];
  const { mux, maxMessage, maxFrame } = makeMux('initiator', readable, writable, opts, {
    onSessionMessage(payload) {
      try {
        const m = JSON.parse(Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('utf8')) as FromHub;
        if (m && typeof m === 'object' && typeof m.t === 'string') {
          for (const fn of listeners) fn(m);
        }
      } catch {
        // ignore malformed control frame
      }
    },
  });

  return {
    get closed(): boolean {
      return mux.closed;
    },
    send(m: ToHub, withPort = false): Port | undefined {
      if (mux.closed) throw new Error('stdio mux closed');
      const body = Buffer.from(JSON.stringify(m), 'utf8');
      if (body.byteLength > maxFrame) throw new Error(`control frame too large: ${body.byteLength}`);
      if (!withPort) {
        mux.sendSessionMessage(body);
        return undefined;
      }
      const stream = mux.openStream({ kind: streamKindFor(m), payload: body });
      return new HublinkStreamPort('client', stream, maxMessage, maxFrame);
    },
    onMessage(fn: (m: FromHub) => void): void {
      listeners.push(fn);
    },
    stats() {
      return mux.stats();
    },
    close(): void {
      mux.close('closed');
    },
  };
}

/** Hub child process side of the hublink stdio multiplex (`<slug> desktop`),
 * implementing serve.ts's Parent<Port>. */
export function muxChild(
  readable: NodeJS.ReadableStream,
  writable: NodeJS.WritableStream,
  onDisconnect?: () => void,
  opts: Omit<MuxOptions, 'onDisconnect'> = {},
) {
  const listeners: Array<(e: { data: unknown; ports: readonly Port[] }) => void> = [];
  const { mux, maxMessage, maxFrame } = makeMux(
    'responder',
    readable,
    writable,
    { ...opts, onDisconnect },
    {
      onSessionMessage(payload) {
        try {
          const m = JSON.parse(Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('utf8')) as ToHub;
          if (!m || typeof m !== 'object' || typeof m.t !== 'string') return;
          for (const fn of listeners) fn({ data: m, ports: [] });
        } catch {
          // ignore malformed control frame
        }
      },
      onStream(stream) {
        let m: ToHub;
        try {
          m = JSON.parse(
            Buffer.from(stream.openPayload.buffer, stream.openPayload.byteOffset, stream.openPayload.byteLength).toString('utf8'),
          ) as ToHub;
        } catch {
          stream.cancel();
          return;
        }
        if (!m || typeof m !== 'object' || typeof m.t !== 'string') {
          stream.cancel();
          return;
        }
        const port = new HublinkStreamPort('server', stream, maxMessage, maxFrame);
        for (const fn of listeners) fn({ data: m, ports: [port] });
      },
    },
  );

  return {
    on(_event: 'message', fn: (e: { data: unknown; ports: readonly Port[] }) => void): unknown {
      listeners.push(fn);
      return undefined;
    },
    postMessage(m: FromHub): void {
      if (mux.closed) return;
      try {
        mux.sendSessionMessage(Buffer.from(JSON.stringify(m), 'utf8'));
      } catch {
        // parent pipe gone
      }
    },
    stats() {
      return mux.stats();
    },
  };
}
