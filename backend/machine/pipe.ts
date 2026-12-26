// Pipes from a node's stream to a unix socket of the machine (op hc-api to
// the terminal core's socket, op dial-unix).
import { connect, type Socket } from 'node:net';
import { PassThrough, type Readable, type Writable } from 'node:stream';
import { Fail } from '#shared/lib/fail.ts';
import { getLoadedNativeAddonSync, type NativeUnixSpliceHandle } from '#shared/native/index.ts';
import { writeLine, type Reply } from '#shared/proto/agentproto/index.ts';
import type { NativeSpliceHandoff } from '#shared/proto/mux.ts';
import { pipeSocket } from '#shared/proto/socketPipe.ts';
import { closeStream, defaultConfig } from '#shared/proto/yamux.ts';
import type { Conn } from './stream.ts';

const SPLICE_CHUNK_BYTES = 64 * 1024;
const STREAM_CLOSE_TIMEOUT_MS = defaultConfig.streamCloseTimeoutMs;

function concatInitial(a: Buffer, b?: Buffer): Buffer | undefined {
  if (!b || b.length === 0) return a.length > 0 ? a : undefined;
  if (a.length === 0) return b;
  return Buffer.concat([a, b]);
}

function prependReadable(prefix: Buffer, stream: Readable): Readable {
  if (prefix.length === 0 && !stream.readableEnded) return stream;
  const out = new PassThrough();
  if (prefix.length > 0) out.write(prefix);
  if (stream.readableEnded) out.end();
  else {
    stream.pipe(out);
    stream.once('error', (e) => out.destroy(e));
  }
  return out;
}

function formatUnixConnectError(path: string, err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes(`socket ${path}:`)) return msg;
  return `socket ${path}: ${msg}`;
}

/** Writes a JSON reply line and waits until the underlying stream's `_write`
 * callback finishes, ensuring the reply bytes leave JS before handing the
 * native send stream over to `net-splice`. */
function writeLineFlushed(w: Writable, v: unknown): Promise<void> {
  if (w.destroyed || w.writableEnded) return Promise.reject(new Error('stream closed'));
  const line = JSON.stringify(v) + '\n';
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const done = (e?: Error | null) => {
      if (settled) return;
      settled = true;
      w.off('error', done).off('close', onClose);
      if (e) reject(e);
      else resolve();
    };
    const onClose = () => done(new Error('stream closed'));
    w.once('error', done).once('close', onClose);
    try {
      w.write(line, (e) => done(e));
    } catch (e) {
      done(e as Error);
    }
  });
}

/** Connects to the unix socket at path within 5 s. */
export function dialSocket(path: string, timeoutMs = 5000): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const c = connect({ path, allowHalfOpen: true });
    const t = setTimeout(() => {
      c.destroy();
      reject(new Fail('timeout', 504, `socket ${path}: no answer`));
    }, timeoutMs);
    c.once('connect', () => {
      clearTimeout(t);
      c.removeAllListeners('error');
      resolve(c);
    });
    c.once('error', (e) => {
      clearTimeout(t);
      reject(new Error(`socket ${path}: ${e.message}`));
    });
  });
}

/** Pipes conn's stream (after its header) to the unix socket at path: the
 * reply, then bytes both ways until both directions finish. opened runs once the pipe is open. */
export async function pipeUnix(conn: Conn, path: string, opened?: () => void): Promise<void> {
  const st = conn.stream;
  const addon = st.takeNativeSpliceHandle && !st.readableEnded ? getLoadedNativeAddonSync() : null;
  if (addon?.unixConnectSpliceHandle && st.takeNativeSpliceHandle) {
    let unix: NativeUnixSpliceHandle;
    try {
      unix = await addon.unixConnectSpliceHandle(path, 5000);
    } catch (e) {
      await writeLine(st, { ok: false, error: formatUnixConnectError(path, e) } satisfies Reply).catch(() => {});
      conn.reader.release();
      closeStream(st);
      return;
    }

    let unixConsumed = false;
    let handoff: NativeSpliceHandoff | null = null;
    try {
      try {
        await writeLineFlushed(st, { ok: true } satisfies Reply);
      } catch {
        conn.reader.release();
        closeStream(st);
        return;
      }
      opened?.();

      const preRead = conn.reader.releaseRaw();
      handoff = await st.takeNativeSpliceHandle();
      if (!handoff) {
        unix.close();
        unixConsumed = true;
        if (st.destroyed) return;
        let fallbackSock: Socket;
        try {
          fallbackSock = await dialSocket(path);
        } catch {
          closeStream(st);
          return;
        }
        await pipeSocket(fallbackSock, prependReadable(preRead, st), st);
        return;
      }

      const initial = concatInitial(preRead, handoff.initialReadBytes);
      const session = addon.spliceStreams(unix.handle, handoff.handle, initial, SPLICE_CHUNK_BYTES, STREAM_CLOSE_TIMEOUT_MS);
      unixConsumed = true;
      unix.close();

      const onClose = () => session.cancel();
      if (st.destroyed) {
        session.cancel();
      } else {
        st.once('close', onClose);
      }
      try {
        await session.wait();
      } finally {
        st.off('close', onClose);
      }
    } catch {
      if (!unixConsumed) {
        handoff?.abort?.();
      }
      if (!handoff) {
        closeStream(st);
      }
    } finally {
      if (!unixConsumed) {
        unix.close();
      }
    }
    return;
  }

  let c: Socket;
  try {
    c = await dialSocket(path);
  } catch (e) {
    await writeLine(st, { ok: false, error: (e as Error).message } satisfies Reply).catch(() => {});
    conn.reader.release();
    closeStream(st);
    return;
  }
  try {
    await writeLine(st, { ok: true } satisfies Reply);
  } catch {
    c.destroy();
    conn.reader.release();
    closeStream(st);
    return;
  }
  opened?.();
  await pipe(conn, c);
}

export function pipe(conn: Conn, c: Socket): Promise<void> {
  return pipeSocket(c, conn.reader.release(), conn.stream);
}
