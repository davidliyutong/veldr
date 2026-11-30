// Multiplexes the desktop bridge's control messages (ToHub, FromHub) and
// virtual Ports over a pair of byte streams (the spawned Stage 1 Bun hub
// executable's stdin and stdout), backed by hublink L0 (`stdio`) and L1
// (`Multiplexer`) without Noise (PLAN.md §6.2).
//
// Mapping onto hublink L1:
//   - Session control messages (`start`, `stop`, `ready`, `failed`):
//     hublink SESSION_MSG frames (streamId = 0, control lane).
//   - Virtual Ports (`request`, `channel`):
//     one hublink MuxStream per Port (`request`: control<->control;
//     `channel`: control->events), carrying the ToHub open envelope in the
//     OPEN payload and the VirtualPort subkind in DATA's aux field:
//       aux = 0 (JSON):  control object (ResponseHead, credit, end, error, abort, open, close, ack, oversize)
//       aux = 1 (TEXT):  UTF-8 string channel message
//       aux = 2 (BYTES): raw Uint8Array channel message
//       aux = 3 (CHUNK): raw Uint8Array HTTP body chunk ({ t: 'chunk', data })
import { MAX_WIRE_FRAME } from '../../shared/proto/hublink/frame';
import { Multiplexer, type MuxStream } from '../../shared/proto/hublink/mux';
import { stdioTransport } from '../../shared/proto/hublink/stdio';
import { MAX_MESSAGE, TOO_BIG, bytes, type ChannelControl, type Frame, type FromHub, type Port, type ToHub } from './bridge';

/** Hard cap on a single logical message over the desktop stdio bridge.
 * Channel messages above maxMessage (default MAX_MESSAGE = 64 MiB) are rejected
 * on their own channel before writing onto the shared stream, so an oversized
 * message never tears down sibling channels or requests. */
export const MAX_MUX_FRAME = 128 << 20;

const KIND_JSON = 0;
const KIND_TEXT = 1;
const KIND_BYTES = 2;
const KIND_CHUNK = 3;

const OVERSIZE_JSON = Buffer.from(JSON.stringify({ t: 'oversize' } satisfies ChannelControl), 'utf8');

export interface MuxOptions {
  onDisconnect?: () => void;
  maxMessage?: number;
  maxFrame?: number;
}

class VirtualPort implements Port {
  readonly id: number;
  private readonly role: 'parent' | 'child';
  private readonly stream: MuxStream;
  private readonly maxMessage: number;
  private readonly maxFrame: number;
  private onMessage?: (data: unknown) => void;
  private onClose?: () => void;
  private readonly pending: unknown[] = [];
  private localClosed = false;
  private remoteClosed = false;
  private closeDelivered = false;

  constructor(role: 'parent' | 'child', stream: MuxStream, maxMessage: number, maxFrame: number) {
    this.id = stream.id;
    this.role = role;
    this.stream = stream;
    this.maxMessage = maxMessage;
    this.maxFrame = maxFrame;

    stream.onMessage((payload, aux) => this.deliver(aux, payload));
    stream.onEnd(() => this.remoteClose());
    stream.onCancel(() => this.remoteClose());
  }

  post(msg: unknown): void {
    if (this.localClosed || this.remoteClosed) return;
    if (typeof msg === 'string') {
      if (msg.length > this.maxMessage) {
        this.rejectOversize();
        return;
      }
      const buf = Buffer.from(msg, 'utf8');
      if (buf.byteLength > this.maxMessage || buf.byteLength > this.maxFrame) {
        this.rejectOversize();
        return;
      }
      this.stream.trySend(buf, { aux: KIND_TEXT });
      return;
    }
    if (msg instanceof Uint8Array || msg instanceof ArrayBuffer || ArrayBuffer.isView(msg)) {
      const b = bytes(msg);
      if (b.byteLength > this.maxMessage || b.byteLength > this.maxFrame) {
        this.rejectOversize();
        return;
      }
      this.stream.trySend(b, { aux: KIND_BYTES });
      return;
    }
    if (typeof msg === 'object' && msg !== null && (msg as { t?: unknown }).t === 'chunk') {
      const b = bytes((msg as Frame & { t: 'chunk' }).data);
      if (b.byteLength > this.maxFrame) {
        this.close();
        return;
      }
      this.stream.trySend(b, { aux: KIND_CHUNK });
      return;
    }
    const json = Buffer.from(JSON.stringify(msg), 'utf8');
    if (json.byteLength > this.maxFrame) {
      this.close();
      return;
    }
    this.stream.trySend(json, { aux: KIND_JSON });
  }

  private rejectOversize(): void {
    if (this.role === 'parent') {
      this.stream.trySend(OVERSIZE_JSON, { aux: KIND_JSON });
      return;
    }
    const closeCtrl = Buffer.from(
      JSON.stringify({ t: 'close', code: TOO_BIG, reason: 'message too big' } satisfies ChannelControl),
      'utf8',
    );
    this.stream.trySend(closeCtrl, { aux: KIND_JSON });
    this.close();
  }

  listen(message: (data: unknown) => void, closed: () => void): void {
    this.onMessage = message;
    this.onClose = closed;
    while (this.pending.length > 0 && !this.localClosed) {
      const item = this.pending.shift();
      message(item);
    }
    if ((this.remoteClosed || this.localClosed) && !this.closeDelivered) {
      this.closeDelivered = true;
      queueMicrotask(closed);
    }
  }

  private deliver(kind: number, payload: Uint8Array): void {
    if (this.localClosed || this.remoteClosed) return;
    let msg: unknown;
    switch (kind) {
      case KIND_TEXT:
        msg = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('utf8');
        break;
      case KIND_BYTES:
        msg = payload.slice();
        break;
      case KIND_CHUNK:
        msg = { t: 'chunk', data: payload.slice() } satisfies Frame;
        break;
      case KIND_JSON:
        try {
          msg = JSON.parse(Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('utf8'));
        } catch {
          return;
        }
        break;
      default:
        return;
    }
    if (this.onMessage) this.onMessage(msg);
    else this.pending.push(msg);
  }

  private remoteClose(): void {
    if (this.remoteClosed) return;
    this.remoteClosed = true;
    if (!this.localClosed) {
      this.localClosed = true;
      this.pending.length = 0;
      this.stream.end();
    }
    if (this.onClose && !this.closeDelivered) {
      this.closeDelivered = true;
      this.onClose();
    }
  }

  close(): void {
    if (this.localClosed) return;
    this.localClosed = true;
    this.pending.length = 0;
    this.stream.end();
    if (this.onClose && !this.closeDelivered) {
      this.closeDelivered = true;
      queueMicrotask(this.onClose);
    }
  }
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
  const transport = stdioTransport(readable, writable);
  let disconnectNotified = false;
  const notifyDisconnect = () => {
    if (disconnectNotified) return;
    disconnectNotified = true;
    opts.onDisconnect?.();
  };
  const mux = new Multiplexer(transport, {
    role,
    maxFrameBytes: MAX_WIRE_FRAME,
    maxMessageBytes: ceiling,
    initialStreamWindow: 4 * 1024 * 1024,
    maxStreamRecvBytes: ceiling,
    maxSessionReassemblyBytes: ceiling,
    maxSessionRecvBytes: ceiling * 2,
    onStream: handlers.onStream,
    onSessionMessage: handlers.onSessionMessage,
    onClose: notifyDisconnect,
  });
  return { mux, maxMessage, maxFrame };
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
      const kind = m.t === 'channel' ? 'channel' : 'request';
      const stream = mux.openStream({ kind, payload: body });
      return new VirtualPort('parent', stream, maxMessage, maxFrame);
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
        const port = new VirtualPort('child', stream, maxMessage, maxFrame);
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
