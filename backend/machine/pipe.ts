// Pipes from a node's stream to a unix socket of the machine (op hc-api to
// the terminal core's socket, op dial-unix).
import { connect, type Socket } from 'node:net';
import { Fail } from '#shared/lib/fail.ts';
import { writeLine, type Reply } from '#shared/proto/agentproto/index.ts';
import { pipeSocket } from '#shared/proto/socketPipe.ts';
import { closeStream } from '#shared/proto/yamux.ts';
import type { Conn } from './stream.ts';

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
