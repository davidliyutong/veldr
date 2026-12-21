// A node's clients: `node dial` (what ssh runs for a hub: standard input
// and output piped to the node, which it starts when none answers, or
// takes over from when the one that answers is of an older build), `node
// stop` and the takeover's hello.
import { readdirSync } from 'node:fs';
import { posix } from 'node:path';
import { dirsFor } from '#shared/host/hostdirs.ts';
import { connectNode, dialNodeSocket, nodeDirs, type NodeClient } from '#shared/host/nodedial.ts';
import { NodeOp, type NodeInfo } from '#shared/proto/agentproto/index.ts';
import { selfCommand, selfInfo } from './self.ts';

/** Asks the node on sock to give way to me. */
export async function askTakeover(sock: string, me: NodeInfo): Promise<void> {
  const { conn } = await dialNodeSocket(sock, { op: NodeOp.Takeover, node: me });
  conn.destroy();
}

export function dialNode(client: NodeClient) {
  client.signal?.throwIfAborted();
  const dirs = nodeDirs(client.instance);
  return connectNode(dirs, client, selfInfo(), { command: selfCommand(), cwd: dirs.home });
}

/** Asks every node of the instance to stop (also those of earlier builds,
 * on node-<build>.sock); how many did. */
export async function stopNodes(instance: string): Promise<number> {
  const dirs = dirsFor(instance);
  let names: string[] = [];
  try {
    names = readdirSync(dirs.run).filter((n) => /^node.*\.sock$/.test(n));
  } catch {
    return 0;
  }
  let n = 0;
  for (const name of names) {
    try {
      const { conn } = await dialNodeSocket(posix.join(dirs.run, name), { op: NodeOp.Stop }, 5000);
      conn.destroy();
      n++;
    } catch {
      // nothing answers there
    }
  }
  return n;
}
