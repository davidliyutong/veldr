// Multiplexes the desktop bridge's control messages (ToHub, FromHub) and
// bridged stream ports over a pair of byte streams (the spawned Stage 1 Bun
// hub executable's stdin and stdout), backed by hublink L0 (`stdio`), L1
// (`Multiplexer` without Noise), and the shared `HublinkStreamPort`.
//
// Mapping onto hublink L1:
//   - Session control messages (`start`, `stop`, `ready`, `failed`, `rpc*`):
//     hublink SESSION_MSG frames (streamId = 0, control lane).
//   - Request and channel streams:
//     one hublink MuxStream per Port, classified by `classifyHttpStreamKind`
//     (`upload`/`download` ride the `bulk` lane with `singlePipeBulkBurst = 1`
//     so control requests and `/ws`/`/api/v1/term` events are never starved),
//     adapted via `HublinkStreamPort` (`shared/proto/hublink/streamport.ts`).
import { MAX_MESSAGE, type Port } from '../../shared/proto/hublink/bridgewire';
import { MAX_WIRE_FRAME, type StreamKind } from '../../shared/proto/hublink/frame';
import { classifyHttpStreamKind } from '../../shared/proto/hublink/lanes';
import { Multiplexer, type MuxStream } from '../../shared/proto/hublink/mux';
import { stdioTransport } from '../../shared/proto/hublink/stdio';
import { HublinkStreamPort } from '../../shared/proto/hublink/streamport';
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
