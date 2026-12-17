// Hublink owns stream flow control. The plugin that dials the target
// owns the connection, including cancellation on disable.
import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';
import { DuplexEndTracker } from '#shared/proto/hublink/duplex.ts';
import { CancelCode } from '#shared/proto/hublink/frame.ts';
import type { MuxStream } from '#shared/proto/hublink/mux.ts';
import type { Audit } from '../audit.ts';
import type { FeatureContext } from '../feature.ts';
import type { PairedDevice } from '../devices/index.ts';
import { failOf } from '../fail.ts';
import type { Machine } from '../machines/machine.ts';
import type { Machines } from '../machines/manager.ts';

export const FORWARD_CAPABILITY = 'forward.stream';
const MAX_CHUNK_BYTES = 32 * 1024;

export interface ForwardTargetStream {
  readonly readable: Readable;
  readonly writable: Writable;
  close(): void;
}

/** Dials a TCP port on machine `m`'s loopback via the machine's Node agent. */
export type ForwardDialer = (machine: Machine, port: number, signal: AbortSignal) => Promise<ForwardTargetStream>;

const forwardOpenSchema = z.object({
  t: z.literal('forward').optional(),
  m: z.string().min(1).max(128),
  port: z.number().int().min(1).max(65535),
});

export interface ForwardOpenParams {
  readonly m: string;
  readonly port: number;
}

export function parseForwardOpen(payload: Uint8Array): ForwardOpenParams | null {
  if (payload.byteLength === 0 || payload.byteLength > 4096) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('utf8'));
  } catch {
    return null;
  }
  const r = forwardOpenSchema.safeParse(raw);
  return r.success ? { m: r.data.m, port: r.data.port } : null;
}

export interface ForwardProvider extends Pick<FeatureContext, 'enabled' | 'onEnabledChange'> {
  readonly owner: string;
  readonly dial: ForwardDialer;
}

export interface ServeForwardDeps {
  readonly device: PairedDevice;
  readonly audit: Audit;
  readonly machines: Machines;
  readonly provider?: ForwardProvider;
  readonly sessionSignal: AbortSignal;
}

/** Handles one inbound `forward` stream on an authenticated hublink session. */
export async function serveForwardStream(stream: MuxStream, deps: ServeForwardDeps): Promise<void> {
  if (stream.sendLane !== 'bulk' || stream.recvLane !== 'bulk') {
    stream.cancel(CancelCode.PROTOCOL_ERROR, 'forward stream must use bulk lane');
    return;
  }

  const target = parseForwardOpen(stream.openPayload);
  if (!target) {
    stream.cancel(CancelCode.PROTOCOL_ERROR, 'invalid forward open payload');
    return;
  }

  const who = { user: deps.device.user };
  const { provider } = deps;
  if (!provider || !provider.enabled()) {
    stream.cancel(CancelCode.REFUSED, provider ? 'plugin_disabled' : 'forward_unavailable');
    return;
  }

  const machine = deps.machines.get(target.m);
  if (!machine) {
    stream.cancel(CancelCode.REFUSED, 'unknown_machine');
    return;
  }

  // Pause inbound stream data until the target loopback connection opens.
  stream.pause();
  const abort = new AbortController();
  let stopWatching: (() => void) | undefined;
  let remoteConn: ForwardTargetStream | undefined;
  const done = new Promise<void>((resolve) => abort.signal.addEventListener('abort', () => resolve(), { once: true }));

  const tracker = new DuplexEndTracker((outcome) => {
    stopWatching?.();
    deps.sessionSignal.removeEventListener('abort', onSessionAbort);
    abort.abort();
    try {
      remoteConn?.close();
    } catch {
      // ignore close errors
    }
    if (outcome.kind === 'cancelled' && outcome.cancelStream && !stream.closed) {
      stream.cancel(outcome.code, outcome.reason);
    }
  });

  const onSessionAbort = () => tracker.cancel({ cancelStream: true, code: CancelCode.CANCELLED, reason: 'session closed' });
  if (deps.sessionSignal.aborted) {
    onSessionAbort();
    return;
  }
  deps.sessionSignal.addEventListener('abort', onSessionAbort, { once: true });

  stopWatching = provider.onEnabledChange((enabled) => {
    if (!enabled) tracker.cancel({ cancelStream: true, code: CancelCode.REFUSED, reason: 'plugin_disabled' });
  });
  stream.onCancel(() => tracker.cancel({ cancelStream: false, reason: 'stream cancelled' }));

  try {
    remoteConn = await provider.dial(machine, target.port, abort.signal);
    if (tracker.finished) {
      remoteConn.close();
      return;
    }
  } catch (err) {
    if (tracker.finished) return;
    const f = failOf(err);
    deps.audit.log(who, provider.owner + '.forward', {
      machine: target.m,
      port: target.port,
      device: deps.device.id,
      via: 'hublink',
      status: f.status,
      error: f.code,
    });
    tracker.cancel({ cancelStream: true, code: CancelCode.REFUSED, reason: f.code });
    return;
  }

  if (stream.closed) {
    tracker.cancel({ cancelStream: true, code: CancelCode.CANCELLED, reason: 'aborted' });
    return;
  }

  deps.audit.log(who, provider.owner + '.forward', {
    machine: target.m,
    port: target.port,
    device: deps.device.id,
    via: 'hublink',
    status: 200,
  });

  const conn = remoteConn;

  // Hublink stream -> machine loopback socket
  stream.onMessage((chunk) => {
    if (tracker.finished || chunk.byteLength === 0) return;
    try {
      const ok = conn.writable.write(chunk);
      if (!ok) {
        stream.pause();
        conn.writable.once('drain', () => {
          if (!tracker.finished) stream.resume();
        });
      }
    } catch {
      tracker.cancel({ cancelStream: true, code: CancelCode.CANCELLED, reason: 'write failed' });
    }
  });

  stream.onEnd(() => {
    tracker.endRemote(() => {
      try {
        conn.writable.end();
      } catch {
        // ignore
      }
    });
  });

  conn.writable.on('error', () => tracker.cancel({ cancelStream: true, code: CancelCode.CANCELLED, reason: 'target write error' }));

  // Machine loopback socket -> hublink stream (chunked for flow control)
  const pumpOutbound = async () => {
    try {
      const iterable = typeof conn.readable.iterator === 'function' ? conn.readable.iterator({ destroyOnReturn: false }) : conn.readable;
      for await (const raw of iterable) {
        if (tracker.finished) break;
        const buf = raw instanceof Uint8Array ? raw : Buffer.from(String(raw));
        for (let off = 0; off < buf.byteLength; off += MAX_CHUNK_BYTES) {
          if (tracker.finished) break;
          const slice = buf.subarray(off, Math.min(off + MAX_CHUNK_BYTES, buf.byteLength));
          await stream.send(slice);
        }
      }
      tracker.endLocal(() => stream.end());
    } catch {
      tracker.cancel({ cancelStream: true, code: CancelCode.CANCELLED, reason: 'target read error' });
    }
  };

  stream.resume();
  void pumpOutbound();
  await done;
}
