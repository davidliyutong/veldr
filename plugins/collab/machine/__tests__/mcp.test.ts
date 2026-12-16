// The collaboration MCP server of a chat's agent and the node's
// collab.sock (docs/features/47-agent-collab.md): the server speaks MCP on
// stdio and relays tools/list and tools/call through the socket to the
// hubs of the node's sessions, over streams of op collab.mcp.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { dialMcpSocket } from '../../../../backend/machine/mcp.ts';
import { dialUnix } from '../../../../backend/machine/sockets.ts';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { Reader } from '../../../../backend/shared/lib/streamio.ts';
import { Op, readLine, writeLine, type Header } from '../../../../backend/shared/proto/agentproto/index.ts';
import type { Session } from '../../../../backend/kernel/machines/transport/session.ts';
import { rig, until, type Rig } from '../../../../backend/machine/testing.ts';
import { STARTUP_TIMEOUT_SEC, TOOL_TIMEOUT_SEC, collabMcpServer } from '../../../../backend/hosts/machine/collabmcp.ts';
import { collabMachine } from '../index.ts';
import { COLLAB_TOOLS } from '../../hub/mcp.ts';
import { MAX_REPLY_WAIT_SECONDS } from '../../shared/types.ts';
import { KNOWN_SESSION } from '../../protocol.ts';
import { LIST_WAIT_MS, SERVER_NAME, SOCKET_NAME, serveCollabSocket } from '../mcp.ts';
import { askHub, unanswered, type SocketRequest } from '../relay.ts';
import { collabClients, listed as listReply, ok, TOOLS } from './mcpFixture.ts';

/** A hub of session s: answers each stream of op collab.mcp with
 * answer(request). Undefined closes without a reply. Null waits for the
 * caller to cancel. */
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
        if (res === undefined) return st.end();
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

let r: Rig | undefined;
const { client, close } = collabClients();
afterEach(async () => {
  await close();
  await r?.close();
  r = undefined;
});

const start = async () => {
  r = await rig({ features: [collabMachine({ socketWatchMs: 50 })] });
  const sock = join(r.dirs.run, SOCKET_NAME);
  await until(() => existsSync(sock), 'the collaboration socket');
  return sock;
};

describe("a chat agent's collaboration MCP server", () => {
  test("speaks MCP, and relays the hub's tools and their calls as its agent session", async () => {
    const sock = await start();
    // The full catalog can fill the Unix socket's send buffer.
    const h = hub(r!.session, (req) =>
      req.rpc.method === 'tools/list'
        ? { jsonrpc: '2.0', id: req.rpc.id, result: { tools: COLLAB_TOOLS } }
        : ok(req, { sessionId: req.session }),
    );
    const c = await client(sock);
    expect(c.handshake.result.serverInfo.name).toBe(SERVER_NAME);
    expect(c.handshake.result.capabilities.tools).toBeDefined();

    const listed = await c.call('tools/list');
    expect(listed.error).toBeUndefined();
    expect(listed.result.tools).toEqual(COLLAB_TOOLS);
    expect(await c.tool()).toEqual({ isError: false, body: { sessionId: 'chat_1' } });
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
    const newer = hub(r!.connect('hub-2'), (req) => (req.rpc.method === 'tools/call' ? { unknownSession: true } : listReply(req)));
    await until(() => r!.agent.liveSessions().length === 2, 'two hubs');
    const c = await client(sock);
    expect((await c.call('tools/list')).result.tools).toEqual(TOOLS);
    // The third hub declines the header before receiving any tool arguments.
    const disabled = r!.connect('hub-3');
    await until(() => r!.agent.liveSessions().length === 3, 'three hubs');
    const header = disabled.accept().then(async (stream) => {
      const req = await readLine<Header>(new Reader(stream));
      await writeLine(stream, { ok: false, code: 'plugin_disabled' });
      stream.end();
      return req;
    });
    expect((await c.tool()).body).toEqual({ hub: 'older', sessionId: 'chat_1' });
    expect((await header).op).toBe(Op.CollabMcp);
    expect(newer.seen.map((q) => q.rpc.method)).toEqual(['tools/list', 'tools/call']);
    expect(older.seen.map((q) => q.rpc.method)).toEqual(['tools/call']);
  });

  test('a listing goes on to an older hub when the newer one refuses it', async () => {
    const sock = await start();
    // The newer hub's collab plugin is off: it answers every call with an error.
    const older = hub(r!.session, listReply);
    const newer = hub(r!.connect('hub-2'), (req) => ({
      jsonrpc: '2.0',
      id: req.rpc.id,
      error: { code: -32603, message: 'plugin_disabled: the plugin is off' },
    }));
    await until(() => r!.agent.liveSessions().length === 2, 'two hubs');
    const c = await client(sock);
    expect((await c.call('tools/list')).result.tools).toEqual(TOOLS);
    expect(newer.seen.map((q) => q.rpc.method)).toEqual(['tools/list']);
    expect(older.seen.map((q) => q.rpc.method)).toEqual(['tools/list']);
  });

  test('a session no hub has, no hub and no node are told as the call’s failure', async () => {
    const sock = await start();
    hub(r!.session, () => ({ unknownSession: true }));
    const c = await client(sock, 'chat_x');
    expect(await c.tool()).toEqual({
      isError: true,
      body: { error: 'session_not_found', message: 'no hub connected to this machine has the agent session chat_x' },
    });

    // The node not running: a tool call fails, the listing is an error,
    // once the server asked again for as long as it waits.
    const gone = await client(join(r!.dirs.run, 'nothing.sock'), 'chat_1', { listWaitMs: 150, callWaitMs: 150 });
    const failed = await gone.tool();
    expect(failed.isError).toBe(true);
    expect(failed.body.error).toBe('unavailable');
    const listed = await gone.call('tools/list');
    expect(listed.error.message).toStartWith('unavailable: ');
  });

  test('an agent that starts before the node serves its socket gets its tools once it does', async () => {
    const absent = '/nonexistent/collab.sock';
    let dials = 0;
    const c = await client(absent, 'chat_1', {
      dial: async (signal) => {
        if (++dials < 3) return dialMcpSocket(absent)(signal);
        if (!r) {
          await start();
          hub(r!.session, listReply);
        }
        return dialMcpSocket(join(r!.dirs.run, SOCKET_NAME))(signal);
      },
    });
    expect((await c.call('tools/list')).result.tools).toEqual(TOOLS);
    expect(dials).toBe(3);
  });

  test('a node no hub is connected to yet: the listing waits for the hub, and a call a hub took is never sent twice', async () => {
    const sock = await start();
    // The node's only hub is gone: nothing answers until another connects.
    r!.session.close();
    await until(() => r!.agent.liveSessions().length === 0, 'no hub');
    const c = await client(sock);
    const listing = c.call('tools/list');
    const older = hub(r!.connect('hub-2'), (req) => (req.rpc.method === 'tools/list' ? listReply(req) : ok(req, { duplicate: true })));
    expect((await listing).result.tools).toEqual(TOOLS);

    const newer = hub(r!.connect('hub-3'), (req) => {
      if (req.rpc.method === 'tools/list') return undefined;
      const { text } = (req.rpc.params as { arguments: { text: string } }).arguments;
      if (text === 'lost') return undefined;
      if (text === 'malformed') return { nothing: true };
      return unanswered(req.rpc, 'unavailable', 'retry', true);
    });
    await until(() => r!.agent.liveSessions().length === 2, 'two hubs');
    // A listing may fall back after a dropped reply. Calls cannot.
    expect((await c.call('tools/list')).result.tools).toEqual(TOOLS);
    for (const text of ['lost', 'malformed', 'retry']) {
      const failed = await c.tool('send_text', { terminalId: 't1', text });
      expect(failed).toMatchObject({ isError: true, body: { error: 'unavailable' } });
    }
    expect(newer.seen.map((q) => q.rpc.method)).toEqual(['tools/list', 'tools/call', 'tools/call', 'tools/call']);
    expect(older.seen.map((q) => q.rpc.method)).toEqual(['tools/list', 'tools/list']);
  });

  test("a listing is answered by the session's own hub before another's", async () => {
    const sock = await start();
    const mark = (older: boolean) => (req: SocketRequest) => ({
      jsonrpc: '2.0',
      id: req.rpc.id,
      result: { tools: older ? TOOLS : [], _meta: { [KNOWN_SESSION]: older && req.session === 'chat_1' } },
    });
    const older = hub(r!.session, mark(true));
    const newer = hub(r!.connect('hub-2'), mark(false));
    await until(() => r!.agent.liveSessions().length === 2, 'two hubs');
    const c = await client(sock);
    expect((await c.call('tools/list')).result.tools).toEqual(TOOLS);
    expect(newer.seen).toHaveLength(1);
    expect(older.seen).toHaveLength(1);
    // If neither hub owns the session, use the newest hub's answer.
    const d = await client(sock, 'chat_2');
    expect((await d.call('tools/list')).result.tools).toEqual([]);
  });

  test('a call the agent cancels closes its stream to the hub', async () => {
    const sock = await start();
    const h = hub(r!.session, () => null);
    const c = await client(sock);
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

  test('cancelling at the header reply closes the stream before sending tool arguments', async () => {
    const ac = new AbortController();
    const stream = new PassThrough();
    const reader = new Reader(stream);
    const bytes: Buffer[] = [];
    stream.on('data', (b) => bytes.push(b));
    const ask = async () => {
      ac.abort(new Error('client gone'));
      return { reply: { ok: true }, conn: { stream, reader } };
    };
    const req: SocketRequest = { session: 'chat_1', rpc: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami' } } };
    await expect(askHub({ ask }, req, ac.signal)).rejects.toBe(ac.signal.reason);
    expect(bytes).toHaveLength(0);
    expect(stream.destroyed).toBe(true);
  });

  test('the socket refuses another uid and malformed requests, and stops queued relays on shutdown', async () => {
    const run = tempDir('cm-');
    const path = join(run, SOCKET_NAME);
    const ac = new AbortController();
    const peers: Socket[] = [];
    const connected: Socket[] = [];
    let relayed = 0;
    const serving = serveCollabSocket({
      run,
      signal: ac.signal,
      logger: discard,
      maxConns: 1,
      peerCred(c) {
        peers.push(c);
        return { pid: 1, uid: process.getuid!() + (peers.length === 1 ? 1 : 0) };
      },
      sessions() {
        relayed++;
        return [];
      },
    });
    const dial = async () => {
      const c = await dialUnix(path);
      connected.push(c);
      return c;
    };
    try {
      await until(() => existsSync(path), 'the collaboration socket');
      const foreign = await dial();
      await expect(new Reader(foreign).line(4096)).rejects.toThrow();
      const malformed = await dial();
      await writeLine(malformed, { rpc: {} });
      expect(JSON.parse(await new Reader(malformed).line(4096))).toMatchObject({ id: null, error: { code: -32600 } });

      // One reader holds the slot with a partial request. The following
      // complete request must never start when shutdown releases that slot.
      const active = await dial();
      active.write('{');
      const queued = await dial();
      await writeLine(queued, { session: 'chat_1', rpc: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
      await until(() => peers.length === 4 && peers[3]!.readableLength > 0, 'a queued request');
      ac.abort();
      await serving;
      expect(relayed).toBe(0);
      expect(peers.slice(2).every((peer) => peer.destroyed)).toBe(true);
    } finally {
      ac.abort();
      for (const c of connected) c.destroy();
      await serving;
    }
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
