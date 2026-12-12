// Deterministic extended tests for the collaboration MCP server's socket
// retry/backoff path (LIST_WAIT_MS, CALL_WAIT_MS, RETRY_MS in mcp.ts) against
// a fault-injected local Unix socket server.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Reader, end as endSocket, writeLine as writeSocketLine } from '#shared/lib/streamio.ts';
import { extendedDescribe } from '#shared/testdata/extended.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { CALL_WAIT_MS, LIST_WAIT_MS, askReady, dialSocket, serveCollabMcp, type CollabMcpOptions } from './mcp.ts';
import { unanswered, type SocketRequest } from './relay.ts';

setDefaultTimeout(20_000);

type Msg = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const TOOLS = [{ name: 'whoami', description: 'Identify this agent session.', inputSchema: { type: 'object', properties: {} } }];

const okTool = (req: SocketRequest, body: Record<string, unknown>) => ({
  jsonrpc: '2.0',
  id: req.rpc.id,
  result: { content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body, isError: false },
});

const toolResult = (m: Msg) => ({ isError: m.result.isError === true, body: JSON.parse(m.result.content[0].text) as Msg });

/** Minimal stdio MCP client wired directly to serveCollabMcp. */
class McpClient {
  readonly in = new PassThrough();
  readonly out = new PassThrough();
  private readonly r = new Reader(this.out);
  private id = 0;
  readonly ac = new AbortController();
  readonly done: Promise<Error | null>;

  constructor(o: CollabMcpOptions) {
    this.done = serveCollabMcp(o, this.in, this.out, this.ac.signal).then(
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
      clientInfo: { name: 'retry-test', version: '1' },
    });
    this.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return r;
  }

  async close(): Promise<void> {
    this.ac.abort();
    this.in.end();
    await this.done;
  }
}

type FaultAction = { kind: 'reply'; body: unknown } | { kind: 'raw'; line: string } | { kind: 'drop' };

/** Fault-injected Unix domain socket speaking collab.sock's line protocol. */
interface FaultSocketServer {
  readonly path: string;
  readonly timestamps: number[];
  readonly requests: SocketRequest[];
  close(): Promise<void>;
}

async function startFaultServer(
  sockPath: string,
  handler: (req: SocketRequest, attempt: number) => FaultAction,
): Promise<FaultSocketServer> {
  const timestamps: number[] = [];
  const requests: SocketRequest[] = [];
  const sockets = new Set<Socket>();

  const server: Server = createServer((c) => {
    sockets.add(c);
    c.on('error', () => {});
    c.once('close', () => sockets.delete(c));
    void (async () => {
      try {
        const line = await new Reader(c).line(1 << 20);
        const req = JSON.parse(line) as SocketRequest;
        timestamps.push(Date.now());
        requests.push(req);
        const action = handler(req, requests.length);
        if (action.kind === 'drop') {
          c.destroy();
          return;
        }
        if (action.kind === 'raw') {
          c.write(action.line);
          await endSocket(c);
          return;
        }
        await writeSocketLine(c, action.body);
        await endSocket(c);
      } catch {
        // client aborted or disconnected
      } finally {
        c.destroy();
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, () => {
      server.off('error', reject);
      resolve();
    });
  });

  return {
    path: sockPath,
    timestamps,
    requests,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

extendedDescribe('collab MCP retry and backoff against fault-injected local Unix socket', () => {
  const servers: FaultSocketServer[] = [];
  const clients: McpClient[] = [];

  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close();
    for (const s of servers.splice(0)) await s.close();
  });

  const makeSock = () => join(tempDir('cm-'), 'c.sock');

  test('tools/list recovers cleanly when the Unix socket binds after transient startup ENOENT failures', async () => {
    const sock = makeSock();
    const rawDial = dialSocket(sock);
    const dialTimes: number[] = [];
    let bound: Promise<void> | null = null;

    const c = new McpClient({
      session: 'chat_boot',
      dial: async (signal) => {
        dialTimes.push(Date.now());
        if (dialTimes.length === 3 && !bound) {
          bound = startFaultServer(sock, (req) => ({
            kind: 'reply',
            body: { jsonrpc: '2.0', id: req.rpc.id, result: { tools: TOOLS } },
          })).then((srv) => {
            servers.push(srv);
          });
        }
        if (bound) await bound;
        return rawDial(signal);
      },
    });
    clients.push(c);
    await c.init();

    const listed = await c.call('tools/list');
    expect(listed.error).toBeUndefined();
    expect(listed.result.tools).toEqual(TOOLS);
    expect(dialTimes).toHaveLength(3);
    // Backoff steps between attempts 1->2 (~100ms) and 2->3 (~200ms).
    expect(dialTimes[1]! - dialTimes[0]!).toBeGreaterThanOrEqual(70);
    expect(dialTimes[2]! - dialTimes[1]!).toBeGreaterThanOrEqual(150);
  });

  test('tools/list and tools/call back off through transient notSent responses and recover', async () => {
    const sock = makeSock();
    let listAttempts = 0;
    let callAttempts = 0;
    const listTimes: number[] = [];
    const callTimes: number[] = [];

    const srv = await startFaultServer(sock, (req) => {
      if (req.rpc.method === 'tools/list') {
        listTimes.push(Date.now());
        if (++listAttempts <= 3) {
          return { kind: 'reply', body: unanswered(req.rpc, 'unavailable', 'no hub connected yet', true) };
        }
        return { kind: 'reply', body: { jsonrpc: '2.0', id: req.rpc.id, result: { tools: TOOLS } } };
      }
      callTimes.push(Date.now());
      if (++callAttempts <= 2) {
        return { kind: 'reply', body: unanswered(req.rpc, 'unavailable', 'hub reconnecting', true) };
      }
      return { kind: 'reply', body: okTool(req, { sessionId: req.session, attempt: callAttempts }) };
    });
    servers.push(srv);

    const c = new McpClient({ dial: dialSocket(sock), session: 'chat_recover' });
    clients.push(c);
    await c.init();

    const listed = await c.call('tools/list');
    expect(listed.error).toBeUndefined();
    expect(listed.result.tools).toEqual(TOOLS);
    expect(listAttempts).toBe(4);
    // RETRY_MS = [100, 200, 400, ...]: verify monotonic escalation.
    expect(listTimes[1]! - listTimes[0]!).toBeGreaterThanOrEqual(70);
    expect(listTimes[2]! - listTimes[1]!).toBeGreaterThanOrEqual(150);
    expect(listTimes[3]! - listTimes[2]!).toBeGreaterThanOrEqual(320);

    const called = await c.call('tools/call', { name: 'whoami', arguments: {} });
    expect(toolResult(called)).toEqual({ isError: false, body: { sessionId: 'chat_recover', attempt: 3 } });
    expect(callAttempts).toBe(3);
    expect(callTimes[1]! - callTimes[0]!).toBeGreaterThanOrEqual(70);
    expect(callTimes[2]! - callTimes[1]!).toBeGreaterThanOrEqual(150);
  });

  test('mid-flight failures without notSent (socket drop, hub failure, malformed reply) are never retried', async () => {
    const sock = makeSock();
    let n = 0;
    const srv = await startFaultServer(sock, (req) => {
      n++;
      if (n === 1) return { kind: 'drop' };
      if (n === 2) return { kind: 'reply', body: unanswered(req.rpc, 'unavailable', 'hub dropped stream', false) };
      if (n === 3) return { kind: 'raw', line: '{"notJsonRpc":true}\n' };
      return { kind: 'drop' };
    });
    servers.push(srv);

    const c = new McpClient({ dial: dialSocket(sock), session: 'chat_once' });
    clients.push(c);
    await c.init();

    const r1 = toolResult(await c.call('tools/call', { name: 'whoami', arguments: {} }));
    expect(r1).toMatchObject({ isError: true, body: { error: 'unavailable' } });
    expect(n).toBe(1);

    const r2 = toolResult(await c.call('tools/call', { name: 'whoami', arguments: {} }));
    expect(r2).toMatchObject({ isError: true, body: { error: 'unavailable' } });
    expect(n).toBe(2);

    const r3 = toolResult(await c.call('tools/call', { name: 'whoami', arguments: {} }));
    expect(r3).toMatchObject({ isError: true, body: { error: 'unavailable' } });
    expect(n).toBe(3);

    const r4 = await c.call('tools/list');
    expect(r4.error?.message).toStartWith('unavailable: ');
    expect(n).toBe(4);
  });

  test('retry exhaustion stops before overshooting waitMs (custom listWaitMs and default CALL_WAIT_MS plateau)', async () => {
    expect(LIST_WAIT_MS).toBe(15_000);
    expect(CALL_WAIT_MS).toBe(5_000);

    const sock = makeSock();
    const srv = await startFaultServer(sock, (req) => ({
      kind: 'reply',
      body: unanswered(req.rpc, 'unavailable', 'no hub connected', true),
    }));
    servers.push(srv);

    // Bounded listWaitMs = 750ms: retries 100 + 200 + 400 = 700ms (4 attempts) and
    // stops cleanly before the next 800ms sleep would overshoot 750ms.
    const cShort = new McpClient({ dial: dialSocket(sock), session: 'chat_exhaust_list', listWaitMs: 750 });
    clients.push(cShort);
    await cShort.init();

    const tListStart = Date.now();
    const listResp = await cShort.call('tools/list');
    const listElapsed = Date.now() - tListStart;
    expect(listResp.error?.message).toStartWith('unavailable: ');
    expect(srv.requests.length).toBeGreaterThanOrEqual(3);
    expect(srv.requests.length).toBeLessThanOrEqual(4);
    expect(listElapsed).toBeGreaterThanOrEqual(550);
    expect(listElapsed).toBeLessThan(1500);

    // Default CALL_WAIT_MS (5000ms): exercises the full RETRY_MS ramp
    // [100, 200, 400, 800, 1000] including repeated 1000ms plateau waits and
    // exits cleanly before overshooting CALL_WAIT_MS.
    const beforeCall = srv.timestamps.length;
    const cDefault = new McpClient({ dial: dialSocket(sock), session: 'chat_exhaust_call' });
    clients.push(cDefault);
    await cDefault.init();

    const tCallStart = Date.now();
    const callResp = toolResult(await cDefault.call('tools/call', { name: 'whoami', arguments: {} }));
    const callElapsed = Date.now() - tCallStart;
    const callTimes = srv.timestamps.slice(beforeCall);
    expect(callResp).toMatchObject({ isError: true, body: { error: 'unavailable' } });
    // 100 + 200 + 400 + 800 + 1000 + 1000 + 1000 = 4500ms -> 8 attempts (or 7 under heavy jitter).
    expect(callTimes.length).toBeGreaterThanOrEqual(6);
    expect(callTimes.length).toBeLessThanOrEqual(8);
    expect(callElapsed).toBeGreaterThanOrEqual(3400);
    expect(callElapsed).toBeLessThan(CALL_WAIT_MS + 1000);
    // Final retry step hits the 1000ms backoff cap.
    const lastGap = callTimes[callTimes.length - 1]! - callTimes[callTimes.length - 2]!;
    expect(lastGap).toBeGreaterThanOrEqual(850);
    expect(lastGap).toBeLessThan(1600);
  });

  test('AbortSignal, notifications/cancelled, and server shutdown cancel cleanly during LIST_WAIT_MS backoff without hanging', async () => {
    const sock = makeSock();
    let seen = 0;
    let notifyWaiter: (() => void) | null = null;
    const waitForSeen = (target: number) =>
      new Promise<void>((resolve) => {
        if (seen >= target) return resolve();
        notifyWaiter = () => {
          if (seen >= target) {
            notifyWaiter = null;
            resolve();
          }
        };
      });

    const srv = await startFaultServer(sock, (req) => {
      seen++;
      notifyWaiter?.();
      return { kind: 'reply', body: unanswered(req.rpc, 'unavailable', 'no hub connected', true) };
    });
    servers.push(srv);

    // 1. Direct askReady cancellation during LIST_WAIT_MS (15s) backoff sleep.
    const ac = new AbortController();
    const t0 = Date.now();
    const secondAttempt = waitForSeen(2);
    const pending = askReady({ dial: dialSocket(sock), session: 'chat_abort' }, 'tools/list', {}, ac.signal, LIST_WAIT_MS);
    await secondAttempt;
    ac.abort(new Error('cancelled'));
    let threw: unknown = null;
    try {
      await pending;
    } catch (e) {
      threw = e;
    }
    expect(threw).toBeTruthy();
    expect(Date.now() - t0).toBeLessThan(1500);

    // 2. MCP notifications/cancelled cancels an in-flight retrying tools/list
    // and keeps the server responsive, and shutdown finishes promptly.
    const c = new McpClient({ dial: dialSocket(sock), session: 'chat_cancel' });
    clients.push(c);
    await c.init();

    const t1 = Date.now();
    const mcpRetryAttempt = waitForSeen(seen + 2);
    c.send({ jsonrpc: '2.0', id: 'l-cancel', method: 'tools/list' });
    await mcpRetryAttempt;
    c.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'l-cancel', reason: 'user cancelled' } });
    // Ping immediately proves the server is responsive and not stuck waiting on LIST_WAIT_MS.
    const pong = await c.call('ping');
    expect(pong.error).toBeUndefined();
    expect(Date.now() - t1).toBeLessThan(1500);

    // 3. Server shutdown while another retrying tools/list is sleeping in backoff.
    const t2 = Date.now();
    const shutdownAttempt = waitForSeen(seen + 2);
    c.send({ jsonrpc: '2.0', id: 'l-shutdown', method: 'tools/list' });
    await shutdownAttempt;
    await c.close();
    expect(Date.now() - t2).toBeLessThan(1500);
  });
});
