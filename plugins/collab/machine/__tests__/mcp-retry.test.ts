// Deterministic extended tests for the collaboration MCP server's socket
// retry/backoff path (LIST_WAIT_MS, CALL_WAIT_MS, RETRY_MS in mcp.ts) against
// a fault-injected local Unix socket server.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { dialMcpSocket } from '../../../../backend/machine/mcp.ts';
import { until } from '../../../../backend/machine/testing.ts';
import { Reader, end as endSocket, writeLine as writeSocketLine } from '../../../../backend/shared/lib/streamio.ts';
import { extendedDescribe } from '../../../../backend/shared/testdata/extended.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { CALL_WAIT_MS, LIST_WAIT_MS, askReady } from '../mcp.ts';
import { unanswered, type SocketRequest } from '../relay.ts';
import { collabClients, listed as listReply, ok, TOOLS } from './mcpFixture.ts';

setDefaultTimeout(20_000);

const servers: Array<() => Promise<void>> = [];

/** A null answer drops the socket after the request reached the node. */
async function startFaultServer(sockPath: string, answer: (req: SocketRequest, attempt: number) => unknown) {
  const timestamps: number[] = [];
  const sockets = new Set<Socket>();

  const server = createServer((c) => {
    sockets.add(c);
    c.on('error', () => {});
    c.once('close', () => sockets.delete(c));
    void (async () => {
      try {
        const line = await new Reader(c).line(1 << 20);
        const req = JSON.parse(line) as SocketRequest;
        timestamps.push(Date.now());
        const reply = answer(req, timestamps.length);
        if (reply === null) return;
        await writeSocketLine(c, reply);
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

  servers.push(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return timestamps;
}

extendedDescribe('collab MCP retry and backoff against fault-injected local Unix socket', () => {
  const { client, close } = collabClients();

  afterEach(async () => {
    await close();
    for (const stop of servers.splice(0)) await stop();
  });

  const makeSock = () => join(tempDir('cm-'), 'c.sock');

  test('tools/list recovers cleanly when the Unix socket binds after transient startup ENOENT failures', async () => {
    const sock = makeSock();
    const rawDial = dialMcpSocket(sock);
    const dialTimes: number[] = [];
    const c = await client(sock, 'chat_boot', {
      dial: async (signal) => {
        dialTimes.push(Date.now());
        if (dialTimes.length === 3) await startFaultServer(sock, listReply);
        return rawDial(signal);
      },
    });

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
    const listTimes: number[] = [];
    const callTimes: number[] = [];
    await startFaultServer(sock, (req) => {
      if (req.rpc.method === 'tools/list') {
        listTimes.push(Date.now());
        return listTimes.length <= 3 ? unanswered(req.rpc, 'unavailable', 'no hub connected yet', true) : listReply(req);
      }
      callTimes.push(Date.now());
      return callTimes.length <= 2
        ? unanswered(req.rpc, 'unavailable', 'hub reconnecting', true)
        : ok(req, { sessionId: req.session, attempt: callTimes.length });
    });
    const c = await client(sock, 'chat_recover');

    const listed = await c.call('tools/list');
    expect(listed.error).toBeUndefined();
    expect(listed.result.tools).toEqual(TOOLS);
    expect(listTimes).toHaveLength(4);
    // RETRY_MS = [100, 200, 400, ...]: verify monotonic escalation.
    expect(listTimes[1]! - listTimes[0]!).toBeGreaterThanOrEqual(70);
    expect(listTimes[2]! - listTimes[1]!).toBeGreaterThanOrEqual(150);
    expect(listTimes[3]! - listTimes[2]!).toBeGreaterThanOrEqual(320);

    expect(await c.tool()).toEqual({ isError: false, body: { sessionId: 'chat_recover', attempt: 3 } });
    expect(callTimes).toHaveLength(3);
    expect(callTimes[1]! - callTimes[0]!).toBeGreaterThanOrEqual(70);
    expect(callTimes[2]! - callTimes[1]!).toBeGreaterThanOrEqual(150);
  });

  test('mid-flight failures without notSent (socket drop, hub failure, malformed reply) are never retried', async () => {
    const sock = makeSock();
    const attempts = await startFaultServer(sock, (req, attempt) => {
      if (attempt === 2) return unanswered(req.rpc, 'unavailable', 'hub dropped stream', false);
      if (attempt === 3) return { notJsonRpc: true };
      return null;
    });
    const c = await client(sock, 'chat_once');
    for (let n = 1; n <= 3; n++) {
      expect(await c.tool()).toMatchObject({ isError: true, body: { error: 'unavailable' } });
      expect(attempts).toHaveLength(n);
    }
    expect((await c.call('tools/list')).error.message).toStartWith('unavailable: ');
    expect(attempts).toHaveLength(4);
  });

  test('retry exhaustion stops before overshooting waitMs (custom listWaitMs and default CALL_WAIT_MS plateau)', async () => {
    expect(LIST_WAIT_MS).toBe(15_000);
    expect(CALL_WAIT_MS).toBe(5_000);

    const sock = makeSock();
    const times = await startFaultServer(sock, (req) => unanswered(req.rpc, 'unavailable', 'no hub connected', true));

    // Bounded listWaitMs = 750ms: retries 100 + 200 + 400 = 700ms (4 attempts) and
    // stops cleanly before the next 800ms sleep would overshoot 750ms.
    const cShort = await client(sock, 'chat_exhaust_list', { listWaitMs: 750 });

    const tListStart = Date.now();
    const listResp = await cShort.call('tools/list');
    const listElapsed = Date.now() - tListStart;
    expect(listResp.error?.message).toStartWith('unavailable: ');
    expect(times.length).toBeGreaterThanOrEqual(3);
    expect(times.length).toBeLessThanOrEqual(4);
    expect(listElapsed).toBeGreaterThanOrEqual(550);
    expect(listElapsed).toBeLessThan(1500);

    // Default CALL_WAIT_MS (5000ms): exercises the full RETRY_MS ramp
    // [100, 200, 400, 800, 1000] including repeated 1000ms plateau waits and
    // exits cleanly before overshooting CALL_WAIT_MS.
    const beforeCall = times.length;
    const cDefault = await client(sock, 'chat_exhaust_call');

    const tCallStart = Date.now();
    const callResp = await cDefault.tool();
    const callElapsed = Date.now() - tCallStart;
    const callTimes = times.slice(beforeCall);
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
    const times = await startFaultServer(sock, (req) => unanswered(req.rpc, 'unavailable', 'no hub connected', true));
    const waitForSeen = (target: number) => until(() => times.length >= target, 'a retry at the socket');

    // 1. Direct askReady cancellation during LIST_WAIT_MS (15s) backoff sleep.
    const ac = new AbortController();
    const t0 = Date.now();
    const secondAttempt = waitForSeen(2);
    const pending = askReady({ dial: dialMcpSocket(sock), session: 'chat_abort' }, 'tools/list', {}, ac.signal, LIST_WAIT_MS);
    await secondAttempt;
    ac.abort(new Error('cancelled'));
    await expect(pending).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(1500);

    // 2. MCP notifications/cancelled cancels an in-flight retrying tools/list
    // and keeps the server responsive, and shutdown finishes promptly.
    const c = await client(sock, 'chat_cancel');

    const t1 = Date.now();
    const mcpRetryAttempt = waitForSeen(times.length + 2);
    c.send({ jsonrpc: '2.0', id: 'l-cancel', method: 'tools/list' });
    await mcpRetryAttempt;
    c.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'l-cancel', reason: 'user cancelled' } });
    // Ping immediately proves the server is responsive and not stuck waiting on LIST_WAIT_MS.
    const pong = await c.call('ping');
    expect(pong.error).toBeUndefined();
    expect(Date.now() - t1).toBeLessThan(1500);

    // 3. Server shutdown while another retrying tools/list is sleeping in backoff.
    const t2 = Date.now();
    const shutdownAttempt = waitForSeen(times.length + 2);
    c.send({ jsonrpc: '2.0', id: 'l-shutdown', method: 'tools/list' });
    await shutdownAttempt;
    await c.close();
    expect(Date.now() - t2).toBeLessThan(1500);
  });
});
