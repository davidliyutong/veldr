// The collaboration MCP server of a chat's agent (docs/features/47): the
// collab-mcp command (hosts/machine/collabmcp.ts), which the chat host gives
// the agent of a chat that collaborates (chatproto Request.collab) for its
// agent session, the chat's id, and the agent runs on stdio. Each request
// goes through the node's <run>/collab.sock (0600, in the 0700 run
// directory, and only this user's processes; serveCollabSocket), which
// hands it to a hub over the node's own agent connection (op collab.mcp):
// the hub takes the node's identity from that connection and lets the call
// act only as the agent sessions bound to the node (hub.ts serveNodeMcp).
//
// The protocol is the official MCP TypeScript SDK's (@modelcontextprotocol/
// server): its stdio transport, the handshake and its version negotiation,
// ping, "method not found" for what is not served, and the client's
// notifications/cancelled, which closes the call's connection and with it
// the hub's stream (a wait ends). tools/list and tools/call are the hub's:
// the tools and what they do are the hub's build's.
import { connect, type Socket } from 'node:net';
import { once } from 'node:events';
import { posix } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { ProtocolError, ProtocolErrorCode, Server, type CallToolResult, type ListToolsResult } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { NAME, SLUG } from '#shared/lib/brand.ts';
import type { Logger } from '#shared/lib/log.ts';
import { Reader, end as endSocket, writeLine as writeSocketLine } from '#shared/lib/streamio.ts';
import { VERSION } from '#shared/proto/agentproto/index.ts';
import type { MachineSession } from '#machine/feature.ts';
import { serveSocket } from '#machine/sockets.ts';
import { peerCred, socketFd } from '#machine/sys/proc.ts';
import { notSentTo, relayToHubs, unanswered, type Rpc, type SocketRequest } from './relay.ts';

/** The server's name in MCP (serverInfo) and in the agents' configurations. */
export const SERVER_NAME = `${SLUG}-collab`;
/** The node's socket in the instance's run directory. */
export const SOCKET_NAME = 'collab.sock';
/** The longest line taken from the agent, and from a connection to the
 * socket. */
export const MAX_LINE = 4 << 20;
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
  const stop = () => gone.abort();
  c.once('close', stop);
  signal.addEventListener('abort', stop, { once: true });
  try {
    const timer = setTimeout(() => c.destroy(), REQUEST_MS);
    let line: string;
    try {
      line = await new Reader(c).line(MAX_LINE);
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

export interface CollabSocketOptions {
  run: string;
  sessions: () => readonly Pick<MachineSession, 'ask'>[];
  signal: AbortSignal;
  logger: Logger;
  everyMs?: number;
  /** Who connected (tests). */
  peerCred?: (c: Socket) => { pid: number; uid: number };
}

/** Serves <run>/collab.sock until signal ends; the newest agent of the
 * instance serves it (#machine/sockets.ts). */
export function serveCollabSocket(o: CollabSocketOptions): Promise<void> {
  let active = 0;
  const waiting: Array<() => void> = [];
  const slot = async () => {
    if (active < MAX_CONNS) {
      active++;
      return;
    }
    await new Promise<void>((r) => waiting.push(r));
  };
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active--;
  };
  return serveSocket(
    'collab',
    posix.join(o.run, SOCKET_NAME),
    (c: Socket) => {
      c.on('error', () => {});
      let cred: { pid: number; uid: number };
      try {
        cred = (o.peerCred ?? ((s: Socket) => peerCred(socketFd(s))))(c);
      } catch (e) {
        o.logger(`collab: refused a connection (${(e as Error).message})`);
        c.destroy();
        return;
      }
      if (cred.uid !== process.getuid!()) {
        o.logger(`collab: refused a connection from uid ${cred.uid}`);
        c.destroy();
        return;
      }
      void (async () => {
        await slot();
        try {
          await serveConnection(c, o.sessions, o.signal);
        } finally {
          release();
        }
      })();
    },
    { signal: o.signal, logger: o.logger, everyMs: o.everyMs },
  );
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

/** A connection to the socket at path. */
export function dialSocket(path: string): (signal: AbortSignal) => Promise<Socket> {
  return async (signal) => {
    signal.throwIfAborted();
    const c = connect(path);
    c.on('error', () => {});
    try {
      await once(c, 'connect', { signal });
      signal.throwIfAborted();
      return c;
    } catch (e) {
      c.destroy();
      throw e;
    }
  };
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

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      if (signal.aborted) reject(signal.reason as Error);
      else resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });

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
function resultOf(res: Rpc): unknown {
  if (res.error) throw new ProtocolError(res.error.code, res.error.message, res.error.data);
  return res.result;
}

/** Serves MCP on input and output until input ends (the agent closed it) or
 * signal does (a signal to the process): the calls still running are then
 * cancelled, and serveCollabMcp returns once they are. A line longer than
 * MAX_LINE ends it with an error. */
export async function serveCollabMcp(o: CollabMcpOptions, input: Readable, output: Writable, signal: AbortSignal): Promise<void> {
  const server = new Server(
    { name: SERVER_NAME, version: VERSION },
    { capabilities: { tools: { listChanged: false } }, instructions: INSTRUCTIONS },
  );
  const calls = new Set<Promise<unknown>>();
  const track = <T>(p: Promise<T>): Promise<T> => {
    const q = p.catch(() => {}).finally(() => calls.delete(q));
    calls.add(q);
    return p;
  };
  server.setRequestHandler('tools/list', (request, ctx) =>
    track(
      askReady(o, 'tools/list', request.params, ctx.mcpReq.signal, o.listWaitMs ?? LIST_WAIT_MS).then(
        (res) => resultOf(res) as ListToolsResult,
      ),
    ),
  );
  server.setRequestHandler('tools/call', (request, ctx) =>
    track(
      askReady(o, 'tools/call', request.params, ctx.mcpReq.signal, o.callWaitMs ?? CALL_WAIT_MS).then(
        (res) => resultOf(res) as CallToolResult,
      ),
    ),
  );
  let failure: Error | null = null;
  let inputEnded = false;
  input.once('end', () => (inputEnded = true));
  const closed = new Promise<void>((resolve) => {
    server.onclose = () => resolve();
  });
  server.onerror = (e) => {
    // The transport ends on a line that does not fit; anything else (a
    // message that is no JSON-RPC, a response it could not send) is the
    // one message's.
    if (/exceeded maximum size/.test(e.message)) failure = e;
  };
  const transport = new StdioServerTransport(input, output, { maxBufferSize: MAX_LINE });
  const stop = () => void server.close();
  signal.addEventListener('abort', stop, { once: true });
  try {
    await server.connect(transport);
    if (signal.aborted) stop();
    await closed;
  } finally {
    signal.removeEventListener('abort', stop);
    // The close aborted every call: their connections are closed.
    await Promise.allSettled([...calls]);
  }
  if (failure && !inputEnded) throw failure;
}
