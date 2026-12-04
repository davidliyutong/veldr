// Client-side helpers for Hublink pairing requests and remote port forwards.
import { CancelCode } from '#shared/proto/hublink/frame.ts';
import type { MuxStream } from '#shared/proto/hublink/mux.ts';
import type { HublinkSession } from '#shared/proto/hublink/session.ts';
import type { DeviceClass } from '../../access/index.ts';

/** Client helper: submits a pairing request over a `mode === 'pairing'` HublinkSession. */
export function submitHublinkPairRequest(
  session: HublinkSession,
  req: { deviceName: string; deviceClass?: DeviceClass; remote?: string },
  timeoutMs = 5000,
): Promise<
  | {
      ok: true;
      hubId: string;
      request: {
        id: string;
        pubkey: string;
        deviceName: string;
        deviceClass: DeviceClass;
        remote?: string;
        createdAt: number;
        expiresAt: number;
      };
    }
  | { ok: false; error: string; message: string }
> {
  const payload = Buffer.from(
    JSON.stringify({
      t: 'pair_request',
      deviceName: req.deviceName,
      deviceClass: req.deviceClass ?? 'desktop',
      ...(req.remote ? { remote: req.remote } : {}),
    }),
    'utf8',
  );
  const stream = session.openStream({ kind: 'request', payload, fin: true });
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      stream.cancel(CancelCode.CANCELLED, 'timeout');
      reject(new Error(`pair request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();

    const finish = (err: Error | null, res?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(res as never);
    };

    stream.onMessage((msg) => {
      try {
        finish(null, JSON.parse(Buffer.from(msg.buffer, msg.byteOffset, msg.byteLength).toString('utf8')));
      } catch (e) {
        finish(e instanceof Error ? e : new Error(String(e)));
      }
    });
    stream.onCancel((code, reason) => finish(new Error(`pair request cancelled (${code}): ${reason}`)));
    stream.onEnd(() => finish(new Error('pair request ended without reply')));
  });
}

/** Client helper: opens a `forward` stream on the `bulk` lane for machine `m`, loopback `port`. */
export function openHublinkForward(session: HublinkSession, m: string, port: number): MuxStream {
  const payload = Buffer.from(JSON.stringify({ t: 'forward', m, port }), 'utf8');
  return session.openStream({ kind: 'forward', payload });
}
