// The desktop process and its hub hand the stdio endpoints to net-hublink.
// Explicit streams are used by in-process harnesses.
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
  type NativeTransportProcess,
  type NativeStdioInbound,
  type NativeStdioL1Mux,
  type NativeStdioOutbound,
  type NativeStdioStreamInfo,
} from '../../shared/native/index';
import { network } from '../../shared/host/network';
import { MAX_MESSAGE, type Port } from '../../shared/proto/hublink/bridgewire';
import { MAX_WIRE_FRAME, type CancelCodeValue, type StreamKind } from '../../shared/proto/hublink/frame';
import { classifyHttpStreamKind } from '../../shared/proto/hublink/lanes';
import { Multiplexer, type MuxStats, type MuxStream, type OpenStreamOptions, type StreamSendOptions } from '../../shared/proto/hublink/mux';
import { NativeStreamEvents, acceptNativeStream, NativeHublinkMuxAdapter } from '../../shared/proto/hublink/nativeSession';
import { stdioTransport } from '../../shared/proto/hublink/stdio';
import { HublinkStreamPort } from '../../shared/proto/hublink/streamport';
import type { LaneClass } from '../../shared/proto/hublink/transport';
import type { FromHub, FromSupervisor, ToHub, ToSupervisor } from './control';

/** Hard cap on a single logical message over the desktop stdio bridge.
 * Channel messages above maxMessage (default MAX_MESSAGE = 64 MiB) are rejected
 * on their own channel before writing onto the shared stream, so an oversized
 * message never tears down sibling channels or requests. */
export const MAX_MUX_FRAME = 128 << 20;

export interface MuxOptions {
  onDisconnect?: (reason?: string) => void;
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
  private readonly applyOutbound: (out: NativeStdioOutbound) => void;
  private readonly scheduleStreamDrain: (streamId: number) => void;
  /** @internal */
  readonly events = new NativeStreamEvents(this);
  private attached = false;

  constructor(
    info: NativeStdioStreamInfo,
    native: NativeStdioL1Mux,
    applyOutbound: (out: NativeStdioOutbound) => void,
    scheduleStreamDrain: (streamId: number) => void,
  ) {
    this.id = info.id;
    this.kind = info.kind as StreamKind;
    this.sendLane = info.sendLane as LaneClass;
    this.recvLane = info.recvLane as LaneClass;
    this.openPayload = info.openPayload;
    this.native = native;
    this.applyOutbound = applyOutbound;
    this.scheduleStreamDrain = scheduleStreamDrain;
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
    this.applyOutbound(res.outbound);
    return res.ok;
  }

  end(): void {
    this.applyOutbound(this.native.streamEnd(this.id));
  }

  cancel(code?: CancelCodeValue, reason?: string): void {
    this.applyOutbound(this.native.streamCancel(this.id, code, reason));
    this.scheduleStreamDrain(this.id);
  }

  onMessage(fn: (msg: Uint8Array, aux: number) => void): void {
    this.events.onMessage(fn);
    if (!this.attached) {
      this.attached = true;
      this.native.streamAttach(this.id);
      this.scheduleStreamDrain(this.id);
    }
  }

  pause(bypass?: (msg: Uint8Array, aux: number) => boolean): void {
    this.native.streamPause(this.id, Boolean(bypass));
  }

  resume(): void {
    this.native.streamResume(this.id);
    this.scheduleStreamDrain(this.id);
  }

  onEnd(fn: () => void): void {
    this.events.onEnd(fn);
  }

  onCancel(fn: (code: CancelCodeValue, reason: string) => void): void {
    this.events.onCancel(fn);
  }
}

type StdioWork =
  | { readonly kind: 'outbound'; readonly out: NativeStdioOutbound }
  | { readonly kind: 'inbound'; readonly inp: NativeStdioInbound }
  | { readonly kind: 'drainStream'; readonly streamId: number };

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
  let inboundPaused = false;
  let closed = false;

  const syncInboundPause = (shouldPause: boolean): void => {
    if (closed) return;
    if (shouldPause && !inboundPaused) {
      inboundPaused = true;
      readable.pause();
    } else if (!shouldPause && inboundPaused) {
      inboundPaused = false;
      readable.resume();
    }
  };

  const onDrain = () => {
    drainAttached = false;
    if (closed || native.isClosed) return;
    writableOpen = true;
    applyOutbound(native.setWritable(true));
  };

  const pendingWork: StdioWork[] = [];
  let needOutboundFlush = false;
  let applying = false;

  const drainStream = (streamId: number): void => {
    for (;;) {
      const st = streams.get(streamId);
      if (!st) break;
      const ev = native.streamTryRecv(streamId);
      if (!ev) {
        if (native.streamIsRetired(streamId)) streams.delete(streamId);
        break;
      }
      if (ev.kind === 'cancelled' || (ev.kind === 'end' && native.streamIsRetired(streamId))) {
        streams.delete(streamId);
      }
      st.events.deliver(ev);
    }
  };

  const processOutbound = (out: NativeStdioOutbound): void => {
    if (out.outboundWire && out.outboundWire.byteLength > 0 && !closed) {
      let backpressured = false;
      try {
        if (!writable.write(out.outboundWire)) backpressured = true;
      } catch (err) {
        closeWith(err instanceof Error ? err.message : String(err));
        return;
      }
      if (!closed && backpressured && writableOpen) {
        writableOpen = false;
        const pausedOut = native.setWritable(false);
        if (!drainAttached) {
          drainAttached = true;
          writable.once('drain', onDrain);
        }
        pendingWork.push({ kind: 'outbound', out: pausedOut });
      }
    }

    if (out.yieldBulk && writableOpen && !bulkYieldScheduled && !closed && !native.isClosed) {
      bulkYieldScheduled = true;
      setImmediate(() => {
        bulkYieldScheduled = false;
        if (!closed && writableOpen && !native.isClosed) {
          applyOutbound(native.flushOutbound());
        }
      });
    }

    for (const retiredId of out.retiredStreamIds) {
      streams.delete(retiredId);
    }

    if (out.closedReason !== undefined) {
      closed = true;
    }
  };

  const processInbound = (inp: NativeStdioInbound): void => {
    for (const msg of inp.sessionMessages) {
      try {
        handlers.onSessionMessage?.(msg);
      } catch {
        // One rejected message must not drop the rest of the batch.
      }
    }

    for (const info of inp.newStreams) {
      const st = new NativeStdioStream(info, native, applyOutbound, scheduleStreamDrain);
      streams.set(info.id, st);
      acceptNativeStream(st, handlers.onStream);
    }

    for (const streamId of inp.readableStreamIds) {
      drainStream(streamId);
    }

    if (inp.closedReason !== undefined) {
      closed = true;
    }

    if (!closed && !native.isClosed) {
      // Defer flushOutbound until ALL pre-extracted outbound items in pendingWork
      // (including any added by re-entrant callbacks or queued drainStreams) have
      // written to `writable`, so later Rust frames can never overtake earlier ones.
      needOutboundFlush = true;
    }
  };

  const runWork = (item: StdioWork): void => {
    pendingWork.push(item);
    if (applying) return;
    applying = true;
    try {
      while (pendingWork.length > 0 || needOutboundFlush) {
        if (pendingWork.length > 0) {
          const next = pendingWork.shift()!;
          if (next.kind === 'outbound') {
            processOutbound(next.out);
          } else if (next.kind === 'inbound') {
            processInbound(next.inp);
          } else {
            drainStream(next.streamId);
            if (!closed && !native.isClosed) {
              needOutboundFlush = true;
            }
          }
        } else {
          needOutboundFlush = false;
          if (!closed && !native.isClosed) {
            processOutbound(native.flushOutbound());
            syncInboundPause(native.shouldPauseInbound);
          }
        }
      }
    } finally {
      if (closed && streams.size > 0) {
        for (const id of [...streams.keys()]) {
          drainStream(id);
        }
        streams.clear();
      }
      applying = false;
      if (closed) {
        notifyDisconnect();
      }
    }
  };

  const applyOutbound = (out: NativeStdioOutbound): void => {
    runWork({ kind: 'outbound', out });
  };

  const applyInbound = (inp: NativeStdioInbound): void => {
    runWork({ kind: 'inbound', inp });
  };

  const scheduleStreamDrain = (streamId: number): void => {
    runWork({ kind: 'drainStream', streamId });
  };

  const closeWith = (reason: string) => {
    if (closed) return;
    closed = true;
    applyOutbound(native.onTransportClosed(reason));
  };

  readable.on('data', (chunk: Buffer | Uint8Array | string) => {
    if (closed || native.isClosed) return;
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    applyInbound(native.pushWire(bytes));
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
      applyOutbound(native.sendSessionMessage(data));
    },
    openStream(opts: OpenStreamOptions): MuxStream {
      const res = native.openStream(opts.kind ?? 'request', opts.payload ?? EMPTY_U8, opts.fin);
      const st = new NativeStdioStream(res.stream, native, applyOutbound, scheduleStreamDrain);
      streams.set(res.stream.id, st);
      applyOutbound(res.outbound);
      return st;
    },
    stats(): MuxStats {
      return native.stats();
    },
    close(reason = 'closed'): void {
      if (closed) return;
      closed = true;
      applyOutbound(native.close(reason));
    },
  };
}

function makeMux(
  role: 'initiator' | 'responder',
  readable: NodeJS.ReadableStream | NativeTransportProcess | 'stdio',
  writable: NodeJS.WritableStream | undefined,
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
  const notifyDisconnect = (reason?: string) => {
    if (disconnectNotified) return;
    disconnectNotified = true;
    opts.onDisconnect?.(reason);
  };

  if (readable === 'stdio' && network) {
    return { mux: network.desktop(ceiling, { ...handlers, onClose: notifyDisconnect }), maxMessage, maxFrame };
  }
  const addon = getLoadedNativeAddonSync();
  if (readable === 'stdio' || 'desktop' in readable) {
    if (!addon) throw Error('native desktop transport required');
    const config = {
      maxFrameBytes: MAX_WIRE_FRAME,
      maxMessageBytes: ceiling,
      initialStreamWindow: 4 << 20,
      bulkStreamWindow: 8 << 20,
      singlePipeBulkBurst: 1,
      maxStreamRecvBytes: ceiling,
      maxSessionReassemblyBytes: ceiling,
      maxSessionRecvBytes: ceiling * 2,
    };
    const session = readable === 'stdio' ? addon.desktopStdio(config) : readable.desktop(config);
    const mux = new NativeHublinkMuxAdapter(session, { ...handlers, onClose: notifyDisconnect });
    return { mux, maxMessage, maxFrame };
  }
  if (!writable) throw Error('missing output stream');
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

function supervises(m: ToHub): m is ToSupervisor {
  return m.t === 'workspace' || m.t === 'restartWorkspace' || m.t === 'stop';
}

function supervisorEvent(m: FromHub): m is FromSupervisor {
  return m.t === 'workspace' || m.t === 'workspacePaused' || m.t === 'workspaceBusy';
}

/** Main process side of the hublink stdio multiplex to the spawned hub binary. */
export function muxParent(
  readable: NodeJS.ReadableStream | NativeTransportProcess,
  writable: NodeJS.WritableStream | undefined,
  opts: MuxOptions = {},
) {
  // Only the desktop owns its startup settings. The supervisor can ask
  // for them again over private stdio after a workspace generation ends.
  let startup: Extract<ToHub, { t: 'start' }> | undefined;
  const listeners: Array<(m: FromHub) => void> = [];
  const { mux, maxMessage, maxFrame } = makeMux('initiator', readable, writable, opts, {
    onSessionMessage(payload) {
      try {
        const control = payload[0] === 0;
        const data = control ? payload.subarray(1) : payload;
        const m = JSON.parse(Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')) as
          FromHub | { t: 'requestStartup' };
        if (m?.t === 'requestStartup') {
          if (control && startup) mux.sendSessionMessage(Buffer.from(JSON.stringify(startup)));
          return;
        }
        if (m && typeof m === 'object' && typeof m.t === 'string' && control === supervisorEvent(m)) {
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
      const supervisor = supervises(m);
      const body = Buffer.from((supervisor ? '\0' : '') + JSON.stringify(m), 'utf8');
      if (body.byteLength > maxFrame) throw new Error(`control frame too large: ${body.byteLength}`);
      if (!withPort) {
        if (m.t === 'start') startup = structuredClone(m);
        if (m.t === 'stop') startup = undefined;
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
  readable: NodeJS.ReadableStream | 'stdio',
  writable: NodeJS.WritableStream | undefined,
  onDisconnect?: (reason?: string) => void,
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
          // In-process transports have no native supervisor.
          if (payload[0] === 0) payload = payload.subarray(1);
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
        mux.sendSessionMessage(Buffer.from((supervisorEvent(m) ? '\0' : '') + JSON.stringify(m), 'utf8'));
      } catch {
        // parent pipe gone
      }
    },
    stats() {
      return mux.stats();
    },
  };
}
