// Remote port forwarding over hublink `forward` streams on the `bulk` lane
// (PLAN.md §6.7, capability `forward.stream`):
//
//   - Client opens a `forward` stream (bulk <-> bulk) with JSON OPEN payload
//     `{ m: <machineId>, port: <1..65535> }` (optional `t: 'forward'`).
//   - Backend checks the paired device's mapped user has `operate` level on
//     machine `m` (plus plugin `browser` tags and `'forward'` device class
//     operation, rejecting mobile clients and view-only users).
//   - Backend dials `port` on machine `m`'s loopback via Node (injected
//     ForwardDialer) and pipes raw bytes bidirectionally over the `bulk` stream.
import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';
import { CancelCode } from '#shared/proto/hublink/frame.ts';
import type { MuxStream } from '#shared/proto/hublink/mux.ts';
import type { Access } from '../access/index.ts';
import type { Audit } from '../audit.ts';
import type { Store as Settings } from '../config/settings/index.ts';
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

export interface ServeForwardDeps {
  readonly device: PairedDevice;
  readonly access: Access;
  readonly audit: Audit;
  readonly machines: Machines;
  readonly settings?: Settings;
  readonly dialForward?: ForwardDialer;
  readonly sessionSignal: AbortSignal;
  readonly onTrack?: (entry: ActiveForward) => () => void;
}

export interface ActiveForward {
  readonly machineId: string;
  readonly user: string;
  readonly deviceClass: PairedDevice['deviceClass'];
  close(reason: string): void;
}

function browserEnabled(settings?: Settings): boolean {
  if (!settings) return true;
  try {
    return settings.bool('plugins.browser.enabled' as never);
  } catch {
    return true;
  }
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
  const resourceTags = [...new Set([...deps.access.tagsFor('machine', target.m), ...deps.access.tagsFor('plugin', 'browser')])];
  const decision = deps.access.evaluate({
    user: who,
    client: 'browser',
    deviceClass: deps.device.deviceClass,
    resourceTags,
    requiredLevel: 'operate',
    operation: 'forward',
  });
  if (!decision.allowed) {
    const event = decision.reason === 'device_class_denied' ? 'denied.device_class' : 'denied.access';
    deps.audit.log(who, event, {
      forward: true,
      machine: target.m,
      port: target.port,
      device: deps.device.id,
      device_class: deps.device.deviceClass,
      reason: decision.reason,
    });
    stream.cancel(CancelCode.REFUSED, decision.reason ?? 'forbidden');
    return;
  }

  if (!browserEnabled(deps.settings)) {
    stream.cancel(CancelCode.REFUSED, 'plugin_disabled');
    return;
  }

  if (!deps.dialForward) {
    stream.cancel(CancelCode.REFUSED, 'forward_unavailable');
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
  let closed = false;
  let remoteConn: ForwardTargetStream | undefined;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const cleanup = (cancelStream: boolean, code: (typeof CancelCode)[keyof typeof CancelCode] = CancelCode.CANCELLED, reason = '') => {
    if (closed) return;
    closed = true;
    deps.sessionSignal.removeEventListener('abort', onSessionAbort);
    abort.abort();
    untrack?.();
    try {
      remoteConn?.close();
    } catch {
      // ignore close errors
    }
    if (cancelStream && !stream.closed) {
      stream.cancel(code, reason);
    }
    resolveDone();
  };

  const onSessionAbort = () => cleanup(true, CancelCode.CANCELLED, 'session closed');
  if (deps.sessionSignal.aborted) {
    cleanup(true, CancelCode.CANCELLED, 'session closed');
    return;
  }
  deps.sessionSignal.addEventListener('abort', onSessionAbort, { once: true });

  const untrack = deps.onTrack?.({
    machineId: target.m,
    user: deps.device.user,
    deviceClass: deps.device.deviceClass,
    close: (reason) => cleanup(true, CancelCode.REFUSED, reason),
  });

  stream.onCancel(() => cleanup(false));

  try {
    remoteConn = await deps.dialForward(machine, target.port, abort.signal);
  } catch (err) {
    const f = failOf(err);
    deps.audit.log(who, 'browser.forward', {
      machine: target.m,
      port: target.port,
      device: deps.device.id,
      via: 'hublink',
      status: f.status,
      error: f.code,
    });
    cleanup(true, CancelCode.REFUSED, f.code);
    return;
  }

  if (closed || abort.signal.aborted || stream.closed) {
    cleanup(true, CancelCode.CANCELLED, 'aborted');
    return;
  }

  deps.audit.log(who, 'browser.forward', {
    machine: target.m,
    port: target.port,
    device: deps.device.id,
    via: 'hublink',
    status: 200,
  });

  const conn = remoteConn;
  let localEnded = false;
  let remoteEnded = false;

  const maybeFinish = () => {
    if (localEnded && remoteEnded) cleanup(false);
  };

  // Hublink stream -> machine loopback socket
  stream.onMessage((chunk) => {
    if (closed || chunk.byteLength === 0) return;
    try {
      const ok = conn.writable.write(chunk);
      if (!ok) {
        stream.pause();
        conn.writable.once('drain', () => {
          if (!closed) stream.resume();
        });
      }
    } catch {
      cleanup(true, CancelCode.CANCELLED, 'write failed');
    }
  });

  stream.onEnd(() => {
    remoteEnded = true;
    try {
      conn.writable.end();
    } catch {
      // ignore
    }
    maybeFinish();
  });

  conn.writable.on('error', () => cleanup(true, CancelCode.CANCELLED, 'target write error'));

  // Machine loopback socket -> hublink stream (chunked for flow control)
  const pumpOutbound = async () => {
    try {
      for await (const raw of conn.readable) {
        if (closed) break;
        const buf = raw instanceof Uint8Array ? raw : Buffer.from(String(raw));
        for (let off = 0; off < buf.byteLength; off += MAX_CHUNK_BYTES) {
          if (closed) break;
          const slice = buf.subarray(off, Math.min(off + MAX_CHUNK_BYTES, buf.byteLength));
          await stream.send(slice);
        }
      }
      if (!closed) {
        localEnded = true;
        stream.end();
        maybeFinish();
      }
    } catch {
      if (!closed) cleanup(true, CancelCode.CANCELLED, 'target read error');
    }
  };

  stream.resume();
  void pumpOutbound();
  await done;
}
