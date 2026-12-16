// The collaboration MCP server of a chat's agent (docs/features/47): the
// collab-mcp command (hosts/machine/collabmcp.ts), which the chat host gives
// the agent of a chat that collaborates (chatproto Request.collab) for its
// agent session, the chat's id, and the agent runs on stdio. Each request
// goes through the node's <run>/collab.sock (0600, in the 0700 run
// directory, and only this user's processes; serveCollabSocket), which
// hands it to a hub over the node's own agent connection (op collab.mcp):
// the hub takes the node's identity from that connection and lets the call
// act only as the agent sessions bound to the node (hub.ts serveNodeMcp).
// The hub's build defines the tools and handles their calls. Cancellation
// closes the connection and with it the hub's stream.
import type { Socket } from 'node:net';
import { posix } from 'node:path';
import { ProtocolError, ProtocolErrorCode, type CallToolResult, type ListToolsResult } from '../../../backend/shared/vendor/mcp.ts';
import { NAME, SLUG } from '../../../backend/shared/lib/brand.ts';
import { Reader, end as endSocket, writeLine as writeSocketLine } from '../../../backend/shared/lib/streamio.ts';
import { waitMs as pause } from '../../../backend/shared/lib/wait.ts';
import type { MachineSession } from '../../../backend/machine/feature.ts';
import { MAX_MCP_LINE, mcpServer } from '../../../backend/machine/mcp.ts';
import { serveQueuedPeerSocket, type ServePeerSocketOptions } from '../../../backend/machine/sockets.ts';
import { notSentTo, relayToHubs, unanswered, type Rpc, type SocketRequest } from './relay.ts';

/** The server's name in MCP (serverInfo) and in the agents' configurations. */
export const SERVER_NAME = `${SLUG}-collab`;
/** The node's socket in the instance's run directory. */
export const SOCKET_NAME = 'collab.sock';
/** Bounds the hub's answer (a terminal's screen, a page read). */
const MAX_RESPONSE = 16 << 20;
/** How long a connection to the socket has to send its request. */
const REQUEST_MS = 30_000;
/** Bounds the calls relayed at once; more wait. */
const MAX_CONNS = 32;
/** How long the server asks again for the tools while its request reaches
 * no hub (the node starts, or its hub connects again): an agent lists its
 * servers' tools once, at its start, and one that got none then has none
 * as long as it runs. Below the agents' own bounds of a server's start
 * (STARTUP_TIMEOUT_SEC of hosts/machine/collabmcp.ts is Codex's). */
export const LIST_WAIT_MS = 15_000;
/** The same for a tool call, which the agent may make while the hub
 * starts again. */
export const CALL_WAIT_MS = 5_000;
/** The waits between two tries, the last one repeated. */
const RETRY_MS = [100, 200, 400, 800, 1000] as const;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const INSTRUCTIONS = `${NAME}'s workspace-scoped agent collaboration: terminals, other agents, files, the browser and the user. Call whoami and guide first.`;

/** Reads one request from c, a connection to the socket, relays it and
 * writes the answer. */
async function serveConnection(c: Socket, sessions: () => readonly Pick<MachineSession, 'ask'>[], signal: AbortSignal): Promise<void> {
  const gone = new AbortController();
  const stop = () => {
    gone.abort();
    c.destroy();
  };
  c.once('close', stop);
  signal.addEventListener('abort', stop, { once: true });
  try {
    const timer = setTimeout(() => c.destroy(), REQUEST_MS);
    let line: string;
    try {
      const reader = new Reader(c);
      line = await reader.line(MAX_MCP_LINE);
      // This connection carries one request. EOF withdraws it.
      reader.release().once('end', stop).once('error', stop).resume();
      if (gone.signal.aborted || c.destroyed || c.readableEnded) return;
    } finally {
      clearTimeout(timer);
    }
    let req: SocketRequest | undefined;
    try {
      const raw: unknown = JSON.parse(line);
      if (!isObject(raw) || typeof raw.session !== 'string' || !isObject(raw.rpc) || raw.rpc.jsonrpc !== '2.0') throw new Error();
      req = { session: raw.session, rpc: raw.rpc as unknown as Rpc };
    } catch {
      // A malformed request gets a JSON-RPC error below.
    }
    const res: Rpc = req
      ? await relayToHubs(sessions(), req, gone.signal)
      : { jsonrpc: '2.0', id: null, error: { code: ProtocolErrorCode.InvalidRequest, message: 'Invalid Request' } };
    await writeSocketLine(c, res);
    // writeSocketLine may return while part of the reply is still buffered.
    await endSocket(c);
  } catch {
    // the connection went away, or the relay with it
  } finally {
    signal.removeEventListener('abort', stop);
    c.off('close', stop);
    c.destroy();
  }
}

export interface CollabSocketOptions extends ServePeerSocketOptions {
  run: string;
  sessions: () => readonly Pick<MachineSession, 'ask'>[];
  maxConns?: number;
}

/** Serves <run>/collab.sock until signal ends; the newest agent of the
 * instance serves it (#machine/sockets.ts). */
export function serveCollabSocket(o: CollabSocketOptions): Promise<void> {
  return serveQueuedPeerSocket('collab', posix.join(o.run, SOCKET_NAME), (c) => () => serveConnection(c, o.sessions, o.signal), {
    ...o,
    maxConns: Math.max(1, o.maxConns ?? MAX_CONNS),
  });
}

/** What the MCP server needs from outside. */
export interface CollabMcpOptions {
  /** Connects to the node's socket. */
  dial(signal: AbortSignal): Promise<Socket>;
  /** The agent session the calls act as (the chat's id). */
  session: string;
  /** How long tools/list and a tool call are asked again while they reach
   * no hub (LIST_WAIT_MS, CALL_WAIT_MS). */
  listWaitMs?: number;
  callWaitMs?: number;
}

/** Sends one request through the node's socket; its answer, or the
 * answer to a request nothing answered (no node runs). */
export async function ask(o: CollabMcpOptions, method: string, params: unknown, signal: AbortSignal): Promise<Rpc> {
  const rpc: Rpc = { jsonrpc: '2.0', id: 1, method, ...(params !== undefined ? { params } : {}) };
  let c: Socket;
  try {
    c = await o.dial(signal);
  } catch (e) {
    if (signal.aborted) throw e;
    return unanswered(rpc, 'unavailable', `the ${NAME} node is not running on this machine (${(e as Error).message})`, true);
  }
  const end = () => c.destroy();
  signal.addEventListener('abort', end, { once: true });
  try {
    signal.throwIfAborted();
    await writeSocketLine(c, { session: o.session, rpc } satisfies SocketRequest);
    let line: string;
    try {
      line = await new Reader(c).line(MAX_RESPONSE);
    } catch (e) {
      if (signal.aborted) throw e;
      return unanswered(rpc, 'unavailable', `no answer from the ${NAME} node (${(e as Error).message})`);
    }
    const res: unknown = JSON.parse(line);
    if (!isObject(res) || res.jsonrpc !== '2.0') return unanswered(rpc, 'unavailable', `the ${NAME} node's answer is no JSON-RPC response`);
    return res as unknown as Rpc;
  } finally {
    signal.removeEventListener('abort', end);
    c.destroy();
  }
}

/** ask, again while the request reaches no hub (no node serves the socket
 * yet, or no hub is connected to it: relay.ts notSentTo), for at most
 * waitMs: the last answer then. A request a hub took is never sent
 * twice. */
export async function askReady(o: CollabMcpOptions, method: string, params: unknown, signal: AbortSignal, waitMs: number): Promise<Rpc> {
  const until = Date.now() + waitMs;
  for (let n = 0; ; n++) {
    const res = await ask(o, method, params, signal);
    const wait = RETRY_MS[Math.min(n, RETRY_MS.length - 1)]!;
    if (!notSentTo(res) || Date.now() + wait > until) return res;
    await pause(wait, signal);
  }
}

/** The result of an answer, or its error thrown as the client gets it. */
function resultOf<T>(res: Rpc): T {
  if (res.error) throw new ProtocolError(res.error.code, res.error.message, res.error.data);
  return res.result as T;
}

export const serveCollabMcp = mcpServer<CollabMcpOptions>({
  name: SERVER_NAME,
  instructions: INSTRUCTIONS,
  list: (o, params, signal) => askReady(o, 'tools/list', params, signal, o.listWaitMs ?? LIST_WAIT_MS).then(resultOf<ListToolsResult>),
  call: (o, params, signal) => askReady(o, 'tools/call', params, signal, o.callWaitMs ?? CALL_WAIT_MS).then(resultOf<CallToolResult>),
});
