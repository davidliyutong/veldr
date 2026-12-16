// The node's relay of its agents' collaboration calls to its hubs
// (docs/features/47-agent-collab.md): each call is a stream of op
// collab.mcp the node opens over its own agent connection to a hub, which
// takes the node's identity from that connection (the relay claims none)
// and lets it act only as the agent sessions bound to the node. The node's
// collab.sock (mcp.ts) relays the calls of its collaborating chats' agents
// with relayToHubs. It needs nothing of the machine but the agent's
// sessions, so the hub's tests relay through it as a node does.
import { NAME } from '../../../backend/shared/lib/brand.ts';
import { Op, readLine, writeLine } from '../../../backend/shared/proto/agentproto/index.ts';
import { closeStream } from '../../../backend/shared/proto/yamux.ts';
import type { MachineSession } from '../../../backend/machine/feature.ts';
import { KNOWN_SESSION } from '../protocol.ts';

/** How long a hub has to take a relayed call's stream. The hub bounds a
 * call's own waits (wait_for, approvals) itself. */
const RELAY_ASK_MS = 15_000;

/** JSON-RPC's code of an internal error. */
const INTERNAL_ERROR = -32603;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A JSON-RPC 2.0 request or response as the relay passes it on. */
export interface Rpc {
  jsonrpc: '2.0';
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** The one line a connection to the socket sends: the agent session and
 * its request. */
export interface SocketRequest {
  session: string;
  rpc: Rpc;
}

/** The answer to rpc when nothing past the node answers it: a tool call's
 * failure is its result, as the hub's are; anything else an error. notSent:
 * the request reached no hub (no node serves the socket, no hub is
 * connected), so that asking again repeats nothing (notSentTo). */
export function unanswered(rpc: Rpc, code: string, message: string, notSent = false): Rpc {
  const id = rpc.id ?? null;
  if (rpc.method === 'tools/call') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ error: code, message }) }],
        isError: true,
        ...(notSent ? { _meta: { [NOT_SENT]: true } } : {}),
      },
    };
  }
  return {
    jsonrpc: '2.0',
    id,
    error: { code: INTERNAL_ERROR, message: `${code}: ${message}`, ...(notSent ? { data: { [NOT_SENT]: true } } : {}) },
  };
}

/** The mark of an answer to a request that reached no hub. */
const NOT_SENT = 'notSent';

/** Whether res answers a request that reached no hub (unanswered's
 * notSent): the request may be sent again. */
export function notSentTo(res: Rpc): boolean {
  const mark = res.error ? res.error.data : isObject(res.result) ? res.result._meta : undefined;
  return isObject(mark) && mark[NOT_SENT] === true;
}

/** Whether res, a hub's answer, says the request's session is another
 * hub's. */
function ofAnotherHub(res: Rpc): boolean {
  const meta = isObject(res.result) ? res.result._meta : undefined;
  return isObject(meta) && meta[KNOWN_SESSION] === false;
}

// Only failures before writing the request are safe to route elsewhere.
class StreamRefused extends Error {}

/** Asks hub's session once, over a stream of op collab.mcp: the hub's
 * answer, a JSON-RPC response, or {unknownSession: true} from a hub that
 * has no such agent session. */
export async function askHub(hub: Pick<MachineSession, 'ask'>, req: SocketRequest, signal?: AbortSignal): Promise<unknown> {
  signal?.throwIfAborted();
  const { conn, reply } = await hub.ask({ op: Op.CollabMcp }, RELAY_ASK_MS, signal).catch((error: Error) => {
    signal?.throwIfAborted();
    throw new StreamRefused(error.message, { cause: error });
  });
  const end = () => conn.stream.destroy();
  signal?.addEventListener('abort', end, { once: true });
  try {
    signal?.throwIfAborted();
    if (!reply.ok) throw new StreamRefused(`${reply.code || 'unavailable'}: ${reply.error || 'the hub refused the call'}`);
    await writeLine(conn.stream, { session: req.session, rpc: req.rpc });
    const response = await readLine<unknown>(conn.reader);
    signal?.throwIfAborted();
    return response;
  } catch (e) {
    signal?.throwIfAborted();
    throw e;
  } finally {
    signal?.removeEventListener('abort', end);
    conn.reader.release();
    if (signal?.aborted) end();
    closeStream(conn.stream);
  }
}

/** Relays req to the hubs of sessions (oldest first, as MachineEnv.sessions
 * lists them), newest first: a tool call until a hub has the session (a
 * node may serve several hubs, and a session is the hub's that registered
 * it), anything else (tools/list, initialize) until a hub answers it
 * without an error, the session's own hub before another (the hub that
 * has the session learns from the request that the agent has its server:
 * KNOWN_SESSION). A refused stream has seen no request body. After sending
 * a tool call, only an explicit unknown-session reply permits another hub. */
export async function relayToHubs(
  sessions: readonly Pick<MachineSession, 'ask'>[],
  req: SocketRequest,
  signal?: AbortSignal,
): Promise<Rpc> {
  const hubs = [...sessions].reverse();
  if (hubs.length === 0) return unanswered(req.rpc, 'unavailable', `no ${NAME} hub is connected to this machine`, true);
  const toolCall = req.rpc.method === 'tools/call';
  let failure = '';
  let refused: Rpc | undefined;
  let other: Rpc | undefined;
  for (const hub of hubs) {
    let res: unknown;
    try {
      res = await askHub(hub, req, signal);
    } catch (e) {
      signal?.throwIfAborted();
      // Even a failed write may have delivered the invocation.
      if (toolCall && !(e instanceof StreamRefused)) return unanswered(req.rpc, 'unavailable', 'the hub gave no answer');
      failure = (e as Error).message;
      continue;
    }
    if (isObject(res) && res.unknownSession === true && Object.keys(res).length === 1) continue;
    const rpc = isObject(res) && res.jsonrpc === '2.0' ? (res as unknown as Rpc) : undefined;
    // Only the node knows it sent nothing. A hub's reply cannot tell the
    // machine's MCP client to repeat an invocation.
    if (!rpc || rpc.id !== req.rpc.id || isObject(rpc.error) === isObject(rpc.result) || notSentTo(rpc)) {
      failure = 'the hub gave no answer';
      if (toolCall) break;
      continue;
    }
    if (toolCall) return rpc;
    if (rpc.error) refused ??= rpc;
    else if (ofAnotherHub(rpc)) other ??= rpc;
    else return rpc;
  }
  if (other) return other;
  if (refused) return refused;
  if (failure) return unanswered(req.rpc, 'unavailable', failure);
  return unanswered(req.rpc, 'session_not_found', `no hub connected to this machine has the agent session ${req.session}`);
}
