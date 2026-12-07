// The collaboration MCP server of a chat's agent and the node's
// collab.sock (docs/features/47-agent-collab.md): the server speaks MCP on
// stdio and relays tools/list and tools/call through the socket to the
// hubs of the node's sessions, over streams of op collab.mcp.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Reader } from '#shared/lib/streamio.ts';
import { Op, readLine, writeLine, type Header } from '#shared/proto/agentproto/index.ts';
import type { Session } from '#kernel/machines/transport/session.ts';
import { rig, until, type Rig } from '#machine/testing.ts';
import { STARTUP_TIMEOUT_SEC, TOOL_TIMEOUT_SEC, collabMcpServer } from '#hosts/machine/collabmcp.ts';
import { collabMachine } from '../machine.ts';
import { COLLAB_TOOLS } from '../mcp.ts';
import { MAX_REPLY_WAIT_SECONDS } from '../types.ts';
import { KNOWN_SESSION } from '../protocol.ts';
import { LIST_WAIT_MS, SERVER_NAME, SOCKET_NAME, dialSocket, serveCollabMcp, type CollabMcpOptions } from './mcp.ts';
import type { SocketRequest } from './relay.ts';

type Msg = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** A client of a server in this process: what it sends goes to the
 * server's input, what it reads is the server's output. */
class Client {
  readonly in = new PassThrough();
  readonly out = new PassThrough();
  private readonly r = new Reader(this.out);
  private id = 0;
  readonly done: Promise<unknown>;

  constructor(o: CollabMcpOptions) {
    this.done = serveCollabMcp(o, this.in, this.out, new AbortController().signal).then(
      () => null,
      (e: Error) => e,
    );
  }

  send(v: unknown): void {
    this.in.write(JSON.stringify(v) + '\n');
  }

  async read(): Promise<Msg> {
    return JSON.parse(await this.r.line(64 << 20)) as Msg;
  }

  async call(method: string, params?: unknown): Promise<Msg> {
    const id = ++this.id;
    this.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
    const resp = await this.read();
    expect(resp.id).toBe(id);
    return resp;
  }

  async init(): Promise<Msg> {
    const r = await this.call('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    this.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return r;
  }
}

/** A hub of session s: answers each stream of op collab.mcp with
 * answer(request); null leaves it unanswered until the stream closes. Every
 * request, and every stream closed before its answer. */
function hub(s: Session, answer: (req: SocketRequest) => unknown) {
  const seen: SocketRequest[] = [];
  const dropped: SocketRequest[] = [];
  void (async () => {
    for (;;) {
      const st = await s.accept().catch(() => null);
      if (!st) return;
      void (async () => {
        const rd = new Reader(st);
        const h = await readLine<Header>(rd);
        if (h.op !== Op.CollabMcp) return st.end();
        await writeLine(st, { ok: true });
        const req = await readLine<SocketRequest>(rd);
        seen.push(req);
        const res = answer(req);
        if (res !== null) await writeLine(st, res);
        else {
          await new Promise((r) => st.once('close', r));
          dropped.push(req);
        }
        st.end();
      })().catch(() => {});
    }
  })();
  return { seen, dropped };
}

const TOOLS = [{ name: 'whoami', description: 'Who the session is.', inputSchema: { type: 'object', properties: {} } }];
const ok = (req: SocketRequest, body: Record<string, unknown>) => ({
  jsonrpc: '2.0',
  id: req.rpc.id,
  result: { content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body, isError: false },
});

let r: Rig | undefined;
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) {
    c.in.end();
    await c.done;
  }
  await r?.close();
  r = undefined;
});

const start = async () => {
  r = await rig({ features: [collabMachine({ socketWatchMs: 50 })] });
  const sock = join(r.dirs.run, SOCKET_NAME);
  await until(() => existsSync(sock), 'the collaboration socket');
  return sock;
};
const client = (sock: string, session: string, o: Partial<CollabMcpOptions> = {}) => {
  const c = new Client({ dial: dialSocket(sock), session, ...o });
  clients.push(c);
  return c;
};
const toolResult = (m: Msg) => ({ isError: m.result.isError === true, body: JSON.parse(m.result.content[0].text) as Msg });

describe("a chat agent's collaboration MCP server", () => {
  test("speaks MCP, and relays the hub's tools and their calls as its agent session", async () => {
    const sock = await start();
    // The full catalog can fill the Unix socket's send buffer.
    const h = hub(r!.session, (req) =>
      req.rpc.method === 'tools/list'
        ? { jsonrpc: '2.0', id: req.rpc.id, result: { tools: COLLAB_TOOLS } }
        : ok(req, { sessionId: req.session }),
    );
    const c = client(sock, 'chat_1');
    const init = await c.init();
    expect(init.result.serverInfo.name).toBe(SERVER_NAME);
    expect(init.result.capabilities.tools).toBeDefined();

    const listed = await c.call('tools/list');
    expect(listed.error).toBeUndefined();
    expect(listed.result.tools).toEqual(COLLAB_TOOLS);
    const called = await c.call('tools/call', { name: 'whoami', arguments: {} });
    expect(toolResult(called)).toEqual({ isError: false, body: { sessionId: 'chat_1' } });
    // Every request carries the session; the handshake stays with the server.
    expect(h.seen.map((q) => [q.session, q.rpc.method])).toEqual([
      ['chat_1', 'tools/list'],
      ['chat_1', 'tools/call'],
    ]);
    expect(h.seen[1]!.rpc.params).toMatchObject({ name: 'whoami', arguments: {} });
  });

  test('a tool call goes to the hub that has the session; the rest to the newest hub', async () => {
    const sock = await start();
    // The older hub registered the session; the newer one did not.
    const older = hub(r!.session, (req) => ok(req, { hub: 'older', sessionId: req.session }));
    const newer = hub(r!.connect('hub-2'), (req) =>
      req.rpc.method === 'tools/call' ? { unknownSession: true } : { jsonrpc: '2.0', id: req.rpc.id, result: { tools: TOOLS } },
    );
    await until(() => r!.agent.liveSessions().length === 2, 'two hubs');
    const c = client(sock, 'chat_1');
    await c.init();
    expect((await c.call('tools/list')).result.tools).toEqual(TOOLS);
    expect(toolResult(await c.call('tools/call', { name: 'whoami', arguments: {} })).body).toEqual({ hub: 'older', sessionId: 'chat_1' });
    expect(newer.seen.map((q) => q.rpc.method)).toEqual(['tools/list', 'tools/call']);
    expect(older.seen.map((q) => q.rpc.method)).toEqual(['tools/call']);
  });

  test('a listing goes on to an older hub when the newer one refuses it', async () => {
    const sock = await start();
    // The newer hub's collab plugin is off: it answers every call with an error.
    const older = hub(r!.session, (req) => ({ jsonrpc: '2.0', id: req.rpc.id, result: { tools: TOOLS } }));
    const newer = hub(r!.connect('hub-2'), (req) => ({
      jsonrpc: '2.0',
      id: req.rpc.id,
      error: { code: -32603, message: 'plugin_disabled: the plugin is off' },
    }));
    await until(() => r!.agent.liveSessions().length === 2, 'two hubs');
    const c = client(sock, 'chat_1');
    await c.init();
    expect((await c.call('tools/list')).result.tools).toEqual(TOOLS);
    expect(newer.seen.map((q) => q.rpc.method)).toEqual(['tools/list']);
    expect(older.seen.map((q) => q.rpc.method)).toEqual(['tools/list']);
  });

  test('a session no hub has, no hub and no node are told as the call’s failure', async () => {
    const sock = await start();
    hub(r!.session, () => ({ unknownSession: true }));
    const c = client(sock, 'chat_x');
    await c.init();
    expect(toolResult(await c.call('tools/call', { name: 'whoami', arguments: {} }))).toEqual({
      isError: true,
      body: { error: 'session_not_found', message: 'no hub connected to this machine has the agent session chat_x' },
    });

    // The node not running: a tool call fails, the listing is an error,
    // once the server asked again for as long as it waits.
    const gone = client(join(r!.dirs.run, 'nothing.sock'), 'chat_1', { listWaitMs: 150, callWaitMs: 150 });
    await gone.init();
    const failed = toolResult(await gone.call('tools/call', { name: 'whoami', arguments: {} }));
    expect(failed.isError).toBe(true);
    expect(failed.body.error).toBe('unavailable');
    const listed = await gone.call('tools/list');
    expect(listed.error.message).toStartWith('unavailable: ');
  });

  test('an agent that starts before the node serves its socket gets its tools once it does', async () => {
    const absent = dialSocket('/nonexistent/collab.sock');
    let dials = 0;
    const c = new Client({
      session: 'chat_1',
      dial: async (signal) => {
        // The node starts once the server asked twice in vain.
        if (++dials < 3) return absent(signal);
        if (!r) {
          const sock = await start();
          hub(r!.session, (req) => ({ jsonrpc: '2.0', id: req.rpc.id, result: { tools: TOOLS } }));
          return dialSocket(sock)(signal);
        }
        return dialSocket(join(r.dirs.run, SOCKET_NAME))(signal);
      },
    });
    clients.push(c);
    await c.init();
    expect((await c.call('tools/list')).result.tools).toEqual(TOOLS);
    expect(dials).toBe(3);
  });

  test('a node no hub is connected to yet: the listing waits for the hub, and a call a hub took is never sent twice', async () => {
    const sock = await start();
    // The node's only hub is gone: nothing answers until another connects.
    r!.session.close();
    await until(() => r!.agent.liveSessions().length === 0, 'no hub');
    const c = client(sock, 'chat_1');
    await c.init();
    const listing = c.call('tools/list');
    const calls: SocketRequest[] = [];
    const h = hub(r!.connect('hub-2'), (req) => {
      if (req.rpc.method === 'tools/list') return { jsonrpc: '2.0', id: req.rpc.id, result: { tools: TOOLS } };
      calls.push(req);
      // The hub breaks the call it took: it is not asked again.
      return { nothing: true };
    });
    expect((await listing).result.tools).toEqual(TOOLS);
    const failed = toolResult(await c.call('tools/call', { name: 'send_text', arguments: { terminalId: 't1', text: 'x' } }));
    expect(failed).toMatchObject({ isError: true, body: { error: 'unavailable' } });
    expect(calls).toHaveLength(1);
    expect(h.seen.map((q) => q.rpc.method)).toEqual(['tools/list', 'tools/call']);
  });

  test("a listing is answered by the session's own hub before another's", async () => {
    const sock = await start();
    const mark = (known: boolean) => (req: SocketRequest) => ({
      jsonrpc: '2.0',
      id: req.rpc.id,
      result: { tools: known ? TOOLS : [], _meta: { [KNOWN_SESSION]: known } },
    });
    const older = hub(r!.session, mark(true));
    const newer = hub(r!.connect('hub-2'), mark(false));
    await until(() => r!.agent.liveSessions().length === 2, 'two hubs');
    const c = client(sock, 'chat_1');
    await c.init();
    expect((await c.call('tools/list')).result.tools).toEqual(TOOLS);
    expect(newer.seen).toHaveLength(1);
    expect(older.seen).toHaveLength(1);
    // No hub has it: the newest's answer.
    older.seen.length = 0;
    newer.seen.length = 0;
    await r!.close();
    r = undefined;
    const again = await start();
    hub(r!.session, mark(false));
    const d = client(again, 'chat_2');
    await d.init();
    expect((await d.call('tools/list')).result.tools).toEqual([]);
  });

  test('a call the agent cancels closes its stream to the hub', async () => {
    const sock = await start();
    const h = hub(r!.session, () => null);
    const c = client(sock, 'chat_1');
    await c.init();
    c.send({
      jsonrpc: '2.0',
      id: 'w1',
      method: 'tools/call',
      params: { name: 'wait_for', arguments: { terminalId: 't1', pattern: 'done' } },
    });
    await until(() => h.seen.length === 1, 'the call at the hub');
    c.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'w1', reason: 'the user stopped' } });
    await until(() => h.dropped.length === 1, 'the stream to close');
  });

  test("the socket is the user's own: another uid's connection and a request of no form are refused", async () => {
    r = await rig({ features: [collabMachine({ socketWatchMs: 50, peerCred: () => ({ pid: 1, uid: process.getuid!() + 1 }) })] });
    const sock = join(r.dirs.run, SOCKET_NAME);
    await until(() => existsSync(sock), 'the collaboration socket');
    const h = hub(r.session, (req) => ok(req, {}));
    const c = connect(sock);
    await new Promise((res, rej) => c.once('connect', res).once('error', rej));
    c.write(JSON.stringify({ session: 'chat_1', rpc: { jsonrpc: '2.0', id: 1, method: 'tools/list' } }) + '\n');
    await new Promise((res) => c.once('close', res));
    expect(h.seen).toHaveLength(0);
  });

  test('the server the chat host gives a collaborating chat: this build on the run directory’s socket', () => {
    expect(collabMcpServer('/run/u', 'chat_7', ['/opt/veldr/bin/x'])).toEqual({
      name: SERVER_NAME,
      command: '/opt/veldr/bin/x',
      args: ['collab-mcp', '--session', 'chat_7', '--socket', `/run/u/${SOCKET_NAME}`],
      env: {},
      toolTimeoutSec: TOOL_TIMEOUT_SEC,
      startupTimeoutSec: STARTUP_TIMEOUT_SEC,
    });
    // Longer than the server asks again for its tools, so that an agent
    // whose own bound is shorter (Codex's 10 s) does not give up first.
    expect(STARTUP_TIMEOUT_SEC * 1000).toBeGreaterThan(LIST_WAIT_MS);
    // Longer than the hub's longest approval and wait.
    expect(TOOL_TIMEOUT_SEC).toBeGreaterThan(600 + MAX_REPLY_WAIT_SECONDS);
    expect(collabMcpServer('/run/u', 'chat_7', ['/usr/bin/bun', '/src/main.ts']).args.slice(0, 2)).toEqual(['/src/main.ts', 'collab-mcp']);
  });
});
