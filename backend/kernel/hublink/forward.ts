// Hublink owns stream flow control. The plugin that dials the target
// owns the connection, including cancellation on disable.
import { ServiceStream } from '#shared/host/network.ts';
import type { ActivationId } from '../../../packages/hub-contract/src/plugins.ts';
import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';
import { getLoadedNativeAddonSync } from '#shared/native/index.ts';
import type { NativeSpliceHandoff } from '#shared/proto/mux.ts';
import { DuplexEndTracker } from '#shared/proto/hublink/duplex.ts';
import { CancelCode } from '#shared/proto/hublink/frame.ts';
import type { MuxStream } from '#shared/proto/hublink/mux.ts';
import type { Audit } from '../audit.ts';
import type { PairedDevice } from '../devices/index.ts';
import { failOf } from '../fail.ts';
import type { Machine } from '../machines/machine.ts';
import type { Machines } from '../machines/manager.ts';

export { FORWARD_CAPABILITY } from '#shared/proto/hublink/hello.ts';
const MAX_CHUNK_BYTES = 32 * 1024;

export interface ForwardTargetStream {
  readonly readable: Readable;
  readonly writable: Writable;
  close(): void;
  /** Optional zero-copy handoff to Rust `net-splice` when backed by an in-process
   * native QUIC or Yamux stream. */
  takeNativeSplice?(): Promise<NativeSpliceHandoff | null>;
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

export type ForwardProvider = { readonly owner: string } & (
  | { error: 'plugin_disabled' | 'plugin_unavailable' | 'plugin_failed' }
  | { binding?: ActivationId; run(serve: (dial: ForwardDialer, signal: AbortSignal) => Promise<void>): Promise<void> }
);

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

  const { provider } = deps;
  if (!provider || 'error' in provider) {
    stream.cancel(CancelCode.REFUSED, provider ? provider.error : 'forward_unavailable');
    return;
  }

  if (stream instanceof ServiceStream) {
    try {
      if (!provider.binding) throw Error('missing forward owner');
      await stream.grant(provider.binding, { kind: 'forward' });
    } catch {
      stream.cancel(CancelCode.REFUSED, 'forward_unavailable');
      return;
    }
  }
  await provider.run((dial, signal) => relay(stream, deps, target, provider.owner, dial, signal));
}

async function relay(
  stream: MuxStream,
  deps: ServeForwardDeps,
  target: ForwardOpenParams,
  owner: string,
  dial: ForwardDialer,
  signal: AbortSignal,
) {
  const who = { user: deps.device.user };
  const machine = deps.machines.get(target.m);
  if (!machine) {
    stream.cancel(CancelCode.REFUSED, 'unknown_machine');
    return;
  }

  // Pause inbound stream data until the target loopback connection opens.
  stream.pause();
  const abort = new AbortController();
  let remoteConn: ForwardTargetStream | undefined;
  const done = new Promise<void>((resolve) => abort.signal.addEventListener('abort', () => resolve(), { once: true }));

  const tracker = new DuplexEndTracker((outcome) => {
    signal.removeEventListener('abort', onRetire);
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

  const onRetire = () =>
    tracker.cancel({
      cancelStream: true,
      code: CancelCode.REFUSED,
      reason: signal.reason === 'off' ? 'plugin_disabled' : 'plugin_unavailable',
    });
  const onSessionAbort = () => tracker.cancel({ cancelStream: true, code: CancelCode.CANCELLED, reason: 'session closed' });
  if (deps.sessionSignal.aborted) {
    onSessionAbort();
    return;
  }
  deps.sessionSignal.addEventListener('abort', onSessionAbort, { once: true });

  if (signal.aborted) return void onRetire();
  signal.addEventListener('abort', onRetire, { once: true });
  stream.onCancel(() => tracker.cancel({ cancelStream: false, reason: 'stream cancelled' }));

  try {
    remoteConn = await dial(machine, target.port, abort.signal);
    if (tracker.finished) {
      remoteConn.close();
      return;
    }
  } catch (err) {
    if (tracker.finished) return;
    const f = failOf(err);
    deps.audit.log(who, owner + '.forward', {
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

  deps.audit.log(who, owner + '.forward', {
    machine: target.m,
    port: target.port,
    device: deps.device.id,
    via: 'hublink',
    status: 200,
  });

  const conn = remoteConn;

  if (stream.spliceMachine) {
    let channel: NativeSpliceHandoff | null | undefined;
    try {
      channel = await conn.takeNativeSplice?.();
      if (channel?.owner !== 'service' || channel.initialReadBytes?.length || tracker.finished || abort.signal.aborted)
        throw Error('invalid splice');
      await stream.spliceMachine(channel.handle, abort.signal);
    } catch {
      channel?.abort?.();
      tracker.cancel({ cancelStream: true, reason: 'splice_handoff_failed' });
    } finally {
      signal.removeEventListener('abort', onRetire);
      deps.sessionSignal.removeEventListener('abort', onSessionAbort);
      abort.abort();
    }
    return;
  }

  // Strictly scoped authorized raw byte splice (`net-splice`): runs ONLY after
  // hublink Noise IK auth, bulk-lane check, forward payload parse, provider
  // check, machine dial, and audit logging, and cancels immediately on session
  // close, revocation, or plugin disable. Falls back to TS relay for non-native
  // or mock streams.
  const addon = stream.takeNativeSpliceHandle && conn.takeNativeSplice ? getLoadedNativeAddonSync() : null;
  if (addon && stream.takeNativeSpliceHandle && conn.takeNativeSplice) {
    let targetHandoff: NativeSpliceHandoff | null;
    try {
      targetHandoff = await conn.takeNativeSplice();
    } catch {
      tracker.cancel({ cancelStream: true, code: CancelCode.CANCELLED, reason: 'splice_handoff_failed' });
      return;
    }
    if (targetHandoff?.owner === 'service') {
      targetHandoff.abort?.();
      tracker.cancel({ cancelStream: true, code: CancelCode.CANCELLED, reason: 'splice_handoff_failed' });
      return;
    }
    if (targetHandoff) {
      // Once `targetHandoff` is taken, `conn.stream` is irreversibly detached
      // from JS: NEVER fall through to the TS relay, and ALWAYS reset/abort
      // native endpoints and clean up listeners on every exit path.
      let spliceCompleted = false;
      let cancelSplice: (() => void) | undefined;
      try {
        if (tracker.finished || stream.closed || signal.aborted || deps.sessionSignal.aborted) {
          return;
        }
        const hublinkHandle = await stream.takeNativeSpliceHandle();
        if (hublinkHandle === null || tracker.finished || stream.closed || signal.aborted || deps.sessionSignal.aborted) {
          return;
        }
        const splice = addon.spliceStreams(hublinkHandle, targetHandoff.handle, targetHandoff.initialReadBytes, MAX_CHUNK_BYTES);
        cancelSplice = () => splice.cancel();
        if (tracker.finished || signal.aborted || deps.sessionSignal.aborted) {
          cancelSplice();
        } else {
          signal.addEventListener('abort', cancelSplice, { once: true });
          deps.sessionSignal.addEventListener('abort', cancelSplice, { once: true });
        }
        await splice.wait();
        spliceCompleted = true;
      } catch {
        // Splice or taker failed; finally ensures both endpoints are reset/cancelled.
      } finally {
        if (!spliceCompleted) {
          targetHandoff.abort?.();
          try {
            conn.close();
          } catch {
            // ignore
          }
          if (!stream.closed) {
            try {
              stream.cancel(CancelCode.CANCELLED, 'aborted');
            } catch {
              // ignore
            }
          }
        }
        if (cancelSplice) {
          signal.removeEventListener('abort', cancelSplice);
          deps.sessionSignal.removeEventListener('abort', cancelSplice);
        }
        signal.removeEventListener('abort', onRetire);
        deps.sessionSignal.removeEventListener('abort', onSessionAbort);
        abort.abort();
      }
      return;
    }
  }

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
  await Promise.all([pumpOutbound(), done]);
}
