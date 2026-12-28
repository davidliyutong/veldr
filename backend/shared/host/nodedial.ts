import { once } from 'node:events';
import { connect } from 'node:net';
import { posix } from 'node:path';
import type { Duplex } from 'node:stream';
import { Reader } from '../lib/streamio.ts';
import { readLine, writeLine, type NodeHello, type NodeInfo, type Reply } from '../proto/agentproto/index.ts';
import { pairDuplex } from '../proto/yamux.ts';

export const nodeSocket = (run: string) => posix.join(run, 'node.sock');

export async function dialNodeSocket(
  sock: string,
  hello: NodeHello,
  timeoutMs = 10_000,
  signal?: AbortSignal,
): Promise<{ conn: Duplex; node?: NodeInfo }> {
  signal?.throwIfAborted();
  const c = connect(sock);
  // The Reader takes over after connect, and the session takes over after
  // the reply. An error between owners must not escape the socket.
  c.on('error', () => {});
  const abort = () => c.destroy(new Error('node: dial cancelled'));
  const timer = setTimeout(() => c.destroy(new Error('node: no answer')), timeoutMs);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await once(c, 'connect');
    signal?.throwIfAborted();
    await writeLine(c, hello);
    const reader = new Reader(c);
    const reply = await readLine<Reply>(reader);
    signal?.throwIfAborted();
    if (!reply.ok) throw new Error(`node: ${reply.error ?? ''}`);
    // A keepalive can have arrived in the same read as the hello.
    const rest = reader.release();
    return { conn: rest === c ? c : pairDuplex(rest, c), node: reply.node };
  } catch (e) {
    c.destroy();
    signal?.throwIfAborted();
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
