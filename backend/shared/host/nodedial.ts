// The local hub and the SSH dial command negotiate the same host service.
// Only locating the executable and choosing its environment differ.
import { once } from 'node:events';
import { connect } from 'node:net';
import { posix } from 'node:path';
import type { Duplex } from 'node:stream';
import type { Logger } from '../lib/log.ts';
import { Reader } from '../lib/streamio.ts';
import { failFromSystemError } from '../lib/syserr.ts';
import { Wake } from '../lib/wait.ts';
import { NodeOp, newer, readLine, writeLine, type NodeHello, type NodeInfo, type Reply } from '../proto/agentproto/index.ts';
import { pairDuplex } from '../proto/yamux.ts';
import { dirsFor, makeDirs, type Dirs } from './hostdirs.ts';
import { nodeReadyFail, startDetachedNode, type StartNodeOptions } from './nodestart.ts';

export const nodeSocket = (run: string) => posix.join(run, 'node.sock');

export function nodeDirs(instance: string) {
  const dirs = dirsFor(instance);
  try {
    makeDirs(dirs);
    return dirs;
  } catch (e) {
    throw failFromSystemError(e, 'start_failed', 502);
  }
}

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

export interface NodeClient {
  instance: string;
  client: string;
  sshConnection?: string;
  logger: Logger;
  signal?: AbortSignal;
}

export async function connectNode(
  dirs: Dirs,
  options: NodeClient,
  me: NodeInfo,
  launch: Pick<StartNodeOptions, 'command' | 'cwd' | 'env'>,
): Promise<Duplex> {
  const sock = nodeSocket(dirs.run);
  const hello: NodeHello = {
    op: NodeOp.Serve,
    node: me,
    ...(options.client ? { client: options.client } : {}),
    ...(options.sshConnection ? { ssh_connection: options.sshConnection } : {}),
  };
  const usable = (n?: NodeInfo) => !!n && (n.build === me.build || !newer(me, n));
  const first = await dialNodeSocket(sock, hello, undefined, options.signal).catch(() => undefined);
  if (first && usable(first.node) && !options.signal?.aborted) return first.conn;
  first?.conn.destroy();
  options.signal?.throwIfAborted();
  if (first?.node) options.logger(`node: build ${me.build} (${me.version}) takes over from ${first.node.build} (${first.node.version})`);

  const launched = startDetachedNode({ ...launch, instance: options.instance, hostDir: dirs.host, takeover: !!first });
  // Readiness can wake a poll once. Older nodes close the pipe without
  // answering, so the socket remains the authority for the running build.
  const wake = new Wake();
  const failure = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, failure.signal]) : failure.signal;
  void launched.ready.then((r) => {
    if (r.kind === 'error') failure.abort(nodeReadyFail(r.code, r.detail));
    else wake.wake();
  });
  const deadline = Date.now() + 15_000;
  try {
    for (;;) {
      signal.throwIfAborted();
      const last = Date.now() >= deadline;
      try {
        const { conn, node } = await dialNodeSocket(sock, hello, undefined, signal);
        // At the deadline allow the old node if it is still serving.
        if (!signal.aborted && (last || usable(node))) return conn;
        conn.destroy();
      } catch (e) {
        signal.throwIfAborted();
        if (last) throw new Error(`no node answers on ${sock}; see ${posix.join(dirs.host, 'node.log')}: ${(e as Error).message}`);
      }
      await wake.until(50, signal);
    }
  } finally {
    launched.dispose();
  }
}
