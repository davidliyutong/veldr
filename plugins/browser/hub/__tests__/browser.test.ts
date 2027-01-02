// The browser pane's port forwards: listeners on the hub host's loopback
// that carry connections to a machine's port through its agent (a fake of
// the node's dial action, which connects to this host's loopback, so
// the test's services are the machine's), their bounds and their ends;
// the machine's listening ports; the settings.
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Op, readBody, writeLine, type Header, type Reply } from '../../../../backend/shared/proto/agentproto/index.ts';
import { catalogModules } from '../../../../backend/kernel/config/registry.ts';
import { Settings } from '../../../../backend/kernel/config/settings/index.ts';
import { createHub } from '../../../../backend/kernel/hub.ts';
import { Guard } from '../../../../backend/kernel/http/guard.ts';
import { closeStream, type AgentStream } from '../../../../backend/kernel/machines/transport/session.ts';
import {
  agentDialer,
  checkGuarded,
  localSpec,
  memoryAudit,
  running,
  sshSpec,
  TEST_HOST,
  testHub,
  testMachines,
  testPeer,
  waitFor,
} from '../../../../backend/kernel/testing.ts';
import { browserPlugin, LISTENING_CACHE_TTL_MS, PROBE_CACHE_TTL_MS, type BrowserOptions } from '../index.ts';
import {
  Forwards,
  listenLoopback,
  preferredLocal,
  MAX_FORWARDS,
  MAX_LABEL_LEN,
  sanitizeLabel,
  temporary,
  type Listening,
} from '../forwards.ts';
import { SavedForwards } from '../saved.ts';
import { ChannelStream } from '../../../../backend/shared/proto/channelStream.ts';
import type { ChannelHandlers } from '../../../../backend/kernel/channel.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { Fail } from '../../../../backend/kernel/fail.ts';
import { DEFAULT_IDLE, settings } from '../settings.ts';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** Serves the browser actions as the agent does, on this host. */
const browserAgent =
  (listening: () => Reply, probe?: (params: { ports?: number[] }) => Reply, stop?: (params: { port?: number; pid?: number }) => Reply) =>
  async (h: Header, conn: AgentStream) => {
    if (h.op !== Op.Plugin || h.plugin !== 'browser') {
      await writeLine(conn.stream, { ok: false, error: 'unsupported' }).catch(() => {});
      conn.reader.release();
      return closeStream(conn.stream);
    }
    const params = (h.params_length ? await readBody(conn.reader, h.params_length) : (h.params ?? {})) as {
      host?: string;
      port?: number;
      ports?: number[];
      pid?: number;
    };
    if (h.action === 'connect' && params.host !== 'service.corp') {
      await writeLine(conn.stream, { ok: false, code: 'refused', error: 'no such host' });
      conn.reader.release();
      return closeStream(conn.stream);
    }
    if (h.action === 'stop') {
      await writeLine(conn.stream, stop ? stop(params) : { ok: false, code: 'bad_params', error: 'unknown action "stop"' });
      conn.reader.release();
      return closeStream(conn.stream);
    }
    if (h.action === 'listening') {
      await writeLine(conn.stream, listening());
      conn.reader.release();
      return closeStream(conn.stream);
    }
    if (h.action === 'probe') {
      const reply = probe ? probe(params) : { ok: false, code: 'bad_params', error: 'unknown action "probe"' };
      await writeLine(conn.stream, reply);
      conn.reader.release();
      return closeStream(conn.stream);
    }
    // dial: 127.0.0.1, else ::1.
    const dial = (host: string) =>
      new Promise<Socket>((resolve, reject) => {
        const s = connect({ host, port: params.port ?? 0, allowHalfOpen: h.action === 'connect' });
        s.once('connect', () => resolve(s)).once('error', reject);
      });
    let sock: Socket;
    try {
      sock = await dial('127.0.0.1').catch(() => dial('::1'));
    } catch (e) {
      await writeLine(conn.stream, { ok: false, code: 'refused', error: (e as Error).message }).catch(() => {});
      conn.reader.release();
      return closeStream(conn.stream);
    }
    await writeLine(conn.stream, { ok: true });
    const rest = conn.reader.release();
    const end = () => {
      sock.destroy();
      closeStream(conn.stream);
    };
    if (h.action === 'connect') {
      sock.on('error', end);
      rest.on('error', end);
      rest.pipe(sock);
      sock.pipe(conn.stream);
      return;
    }
    sock.on('error', end).on('close', end);
    rest.on('error', end).on('end', end).on('close', end);
    rest.pipe(sock);
    sock.pipe(conn.stream, { end: false });
  };

interface Setup {
  request(method: string, path: string, o?: { body?: string; remote?: string }): Promise<{ status: number; body: Record<string, unknown> }>;
  forwards: Forwards;
  hasReapTimer(): boolean;
  settings: Settings;
  toggle(enabled: boolean): Promise<void>;
  audit: ReturnType<typeof memoryAudit>;
  events: Array<Record<string, unknown>>;
  logs: string[];
  forget(m: string): void;
  fetch(path: string, peer: Parameters<typeof testPeer>[0]): Promise<Response>;
}

/** The feature in a hub with two machines: x, an ssh machine whose agent
 * reaches the test's loopback, and the local one (not connected). */
async function setup(
  o: BrowserOptions & {
    listening?: () => Reply;
    probe?: (params: { ports?: number[] }) => Reply;
    stop?: (params: { port?: number; pid?: number }) => Reply;
  } = {},
): Promise<Setup> {
  const listening = o.listening ?? (() => ({ ok: true, plugin: { ports: [] } }));
  const machines = testMachines([sshSpec('x'), localSpec('here', false)], {
    dial: agentDialer({ serve: browserAgent(listening, o.probe, o.stop) }),
  });
  const feature = browserPlugin(o);
  const st = new Settings('', { catalog: catalogModules([feature]) });
  const audit = memoryAudit();
  const logs: string[] = [];
  const hub = createHub({
    guard: new Guard(),
    audit: audit.audit,
    logger: (l) => logs.push(l),
    machines,
    settings: st,
    catalog: [feature],
  });
  const events: Array<Record<string, unknown>> = [];
  hub.pages.connect(
    { send: (d) => void events.push(JSON.parse(d as string) as Record<string, unknown>), buffered: 0, close() {} },
    { client: 'remote', who: {} },
  );
  audit.lines.length = 0;
  cleanups.push(running(hub));
  await hub.ready;
  await waitFor('x ready', () => machines.get('x')!.ready);
  return {
    async request(method, path, r = {}) {
      // The desktop app's window, on the hub's host; with remote, a paired
      // device over hublink from that address.
      const res = await hub.fetch(
        new Request(`https://${TEST_HOST}${path}`, { method, headers: { Host: TEST_HOST }, body: r.body }),
        testPeer(r.remote === undefined ? { desktop: true } : { remote: r.remote }),
      );
      const text = await res.text();
      return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
    },
    get forwards() {
      return feature.forwards()!;
    },
    toggle: async (enabled) => {
      st.set('plugins.browser.enabled', '', enabled);
      await hub.plugins.idle();
    },
    hasReapTimer: () => feature.hasReapTimer(),
    settings: st,
    audit,
    events,
    logs,
    forget: (m) => hub.forget(m),
    fetch: async (path, peer) =>
      await hub.fetch(new Request(`https://${TEST_HOST}${path}`, { headers: { Host: TEST_HOST, upgrade: 'websocket' } }), testPeer(peer)),
  };
}

/** Opens the proxy channel of machine x as a client does. */
async function proxied(s: Setup, host: string, port: number, who: { desktop?: true; remote?: string } = { desktop: true }) {
  let server: ChannelHandlers | undefined;
  const client: ChannelStream = new ChannelStream({
    send: (d) => queueMicrotask(() => server?.message(d)),
    close: () => server?.close?.(1000, ''),
  });
  client.on('error', () => {});
  const res = await s.fetch(`/api/m/x/p/browser/connect?host=${host}&port=${port}`, {
    ...who,
    upgrade: (open) => {
      server = open({
        send: (d) => queueMicrotask(() => client.receive(d)),
        buffered: 0,
        close: () => queueMicrotask(() => client.channelClosed()),
      });
      return new Response(null, { status: 200 });
    },
  });
  return { res, client, opened: () => !!server };
}

test('a proxied connection carries both directions, for a paired desktop too, and its audit names no host', async () => {
  const s = await setup();
  const srv = createServer({ allowHalfOpen: true }, (c) => {
    let got = '';
    c.on('error', () => {});
    c.on('data', (d) => (got += d)).on('end', () => c.end('reply to ' + got));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  cleanups.push(() => void srv.close());
  const port = (srv.address() as AddressInfo).port;
  for (const who of [{ desktop: true as const }, { remote: '192.0.2.1' }]) {
    const { client, res } = await proxied(s, 'service.corp', port, who);
    expect(res.status).toBe(200);
    client.end('a question');
    let text = '';
    client.on('data', (d) => (text += d));
    await new Promise((r) => client.once('close', r));
    expect(text).toBe('reply to a question');
  }
  const lines = JSON.stringify(s.audit.lines);
  expect(lines).toContain('browser.proxy');
  expect(lines).not.toContain('service.corp');
});

test('a proxied connection is refused before the upgrade, and ends with the plugin', async () => {
  const s = await setup();
  const srv = createServer((c) => void c.on('error', () => {}));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  cleanups.push(() => void srv.close());
  const port = (srv.address() as AddressInfo).port;
  const other = await proxied(s, 'other.corp', port);
  expect([other.res.status, await other.res.json(), other.opened()]).toEqual([400, expect.objectContaining({ error: 'refused' }), false]);
  expect((await proxied(s, 'service.corp', 0)).res.status).toBe(400);
  const { client } = await proxied(s, 'service.corp', port);
  const closed = new Promise((r) => client.once('close', r));
  await s.toggle(false);
  await closed;
});

test('a forwarded client can send FIN before the service replies', async () => {
  const srv = createServer({ allowHalfOpen: true }, (c) => {
    let data = '';
    c.on('data', (chunk) => {
      data += chunk;
    });
    c.once('end', () => c.end('received ' + data));
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => void srv.close());
  const port = (srv.address() as AddressInfo).port;
  const forwards = new Forwards({
    logger: () => {},
    dial: async () => {
      const target = connect({ host: '127.0.0.1', port, allowHalfOpen: true });
      return { readable: target, writable: target, close: () => target.destroy() };
    },
  });
  cleanups.push(() => forwards.close());
  const f = await forwards.ensure('x', port);
  const client = connect({ host: '127.0.0.1', port: f.local });
  cleanups.push(() => void client.destroy());
  client.end('request');
  let data = '';
  for await (const chunk of client) data += chunk;
  expect(data).toBe('received request');
  await waitFor('forward drained', () => forwards.entry('x', port)?.conns === 0);
});

/** A service on loopback that answers each line with "echo: " and it. */
async function echo(): Promise<number> {
  const srv = createServer((c) => {
    let buf = '';
    c.on('error', () => {});
    c.on('data', (d) => {
      buf += d.toString();
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        c.write(`echo: ${buf.slice(0, i)}\n`);
        buf = buf.slice(i + 1);
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  cleanups.push(() => void srv.close());
  return (srv.address() as AddressInfo).port;
}

/** A connection that reads lines. */
async function dial(host: string, port: number) {
  const s = connect({ host, port });
  s.on('error', () => {});
  await new Promise<void>((resolve, reject) => s.once('connect', () => resolve()).once('error', reject));
  cleanups.push(() => void s.destroy());
  let buf = '';
  const waiters: Array<() => void> = [];
  let ended = false;
  s.on('data', (d) => {
    buf += d.toString();
    for (const w of waiters.splice(0)) w();
  });
  s.on('close', () => {
    ended = true;
    for (const w of waiters.splice(0)) w();
  });
  return {
    s,
    async line(text: string): Promise<string> {
      s.write(text + '\n');
      while (!buf.includes('\n')) {
        if (ended) throw new Error(`no answer to ${text}`);
        await new Promise<void>((r) => waiters.push(r));
      }
      const i = buf.indexOf('\n');
      const l = buf.slice(0, i);
      buf = buf.slice(i + 1);
      return l;
    },
    /** Whether the other side closed it within 5 s. */
    ended: () =>
      waitFor('the connection to end', () => ended).then(
        () => true,
        () => false,
      ),
  };
}

const refusedAt = (host: string, port: number) =>
  new Promise<boolean>((resolve) => {
    const s = connect({ host, port });
    s.once('connect', () => {
      s.destroy();
      resolve(false);
    });
    s.once('error', () => resolve(true));
  });

const forward = async (t: Setup, port: number) => {
  const r = await t.request('POST', '/api/m/x/p/browser/forwards', { body: JSON.stringify({ port }) });
  if (r.status !== 200) throw new Error(`forward of ${port}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.local as number;
};

// A forward listens on the hub host's loopback and carries connections to
// the machine's port; it is found again, listed, and ends when stopped,
// with its connections.
test('forward', async () => {
  const t = await setup();
  const port = await echo();
  const local = await forward(t, port);
  // The machine is this host here: the service holds its own port and the
  // forward listens on another.
  expect(local !== port && local >= 1024).toBe(true);
  const c = await dial('127.0.0.1', local);
  expect(await c.line('hello')).toBe('echo: hello');
  // On ::1 too, where "localhost" may lead, when the host has it.
  if (t.forwards.entry('x', port)!.servers.length === 2) expect(await (await dial('::1', local)).line('six')).toBe('echo: six');
  // Asked again it is the same one.
  expect(await forward(t, port)).toBe(local);
  let r = await t.request('GET', '/api/p/browser/forwards');
  expect(r.body).toMatchObject({ forwards: [{ m: 'x', port, local }], available: true });
  expect(typeof (r.body.forwards as Array<{ created: string }>)[0]!.created).toBe('string');
  r = await t.request('GET', '/api/p/browser/forwards', { remote: '10.0.0.5' });
  expect(r.body.available).toBe(false);
  expect(t.audit.records().map((a) => [a.event, a.port, a.local, a.status])).toEqual([
    ['browser.forward', port, local, 200],
    ['browser.forward', port, local, 200],
  ]);
  // Stopping ends the listener and the open connections.
  r = await t.request('DELETE', `/api/m/x/p/browser/forwards/${port}`);
  expect([r.status, r.body]).toEqual([200, { ok: true }]);
  expect(t.audit.records().at(-1)).toMatchObject({ event: 'browser.forward_stop', machine: 'x', port: String(port), status: 200 });
  expect(await c.ended()).toBe(true);
  expect(await refusedAt('127.0.0.1', local)).toBe(true);
  r = await t.request('DELETE', `/api/m/x/p/browser/forwards/${port}`);
  expect([r.status, r.body.error]).toEqual([404, 'not_found']);
  r = await t.request('DELETE', '/api/m/x/p/browser/forwards/http');
  expect([r.status, r.body.error]).toEqual([400, 'bad_request']);
});

// Asks for the same port at once make one forward; one that failed to
// listen leaves the next ask to try again.
test('one forward per port', async () => {
  let fail = true;
  let active = 0;
  let peak = 0;
  let calls = 0;
  let gate = Promise.withResolvers<void>();
  const t = await setup({
    listen: async (pref) => {
      calls++;
      active++;
      peak = Math.max(peak, active);
      try {
        await gate.promise;
        if (fail) throw new Error('no port');
        return listenLoopback(pref);
      } finally {
        active--;
      }
    },
  });
  const port = await echo();
  const ask = () => t.request('POST', '/api/m/x/p/browser/forwards', { body: JSON.stringify({ port }) });
  const failing = Promise.all([ask(), ask()]);
  await waitFor('first listen call', () => calls === 1);
  await new Promise((r) => setTimeout(r, 0));
  gate.resolve();
  const failed = await failing;
  expect(peak).toBe(1);
  expect(failed.map((r) => [r.status, r.body.error])).toEqual([
    [400, 'listen'],
    [400, 'listen'],
  ]);
  fail = false;
  const callsBeforeMake = calls;
  gate = Promise.withResolvers<void>();
  const making = Promise.all([ask(), ask(), ask()]);
  await waitFor('make listen call', () => calls === callsBeforeMake + 1);
  await new Promise((r) => setTimeout(r, 0));
  gate.resolve();
  const made = await making;
  expect(calls).toBe(callsBeforeMake + 1);
  expect(peak).toBe(1);
  expect(new Set(made.map((r) => r.body.local)).size).toBe(1);
  expect(t.forwards.list().length).toBe(1);
});

test('forgetting a machine cancels requests sharing an unfinished listener', async () => {
  const binding = Promise.withResolvers<Listening>();
  const forwards = new Forwards({
    logger: () => {},
    dial: async () => {
      throw new Error('no connection expected');
    },
    listen: () => binding.promise,
  });
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    if (server.listening) server.close();
  });
  const port = (server.address() as AddressInfo).port;
  const requests = Promise.allSettled([forwards.ensure('x', port), forwards.ensure('x', port)]);
  expect(forwards.closeWhere((f) => f.m === 'x')).toBe(1);
  binding.resolve({ local: port, servers: [server] });
  expect((await requests).map((r) => r.status)).toEqual(['rejected', 'rejected']);
  expect(forwards.list()).toEqual([]);
  expect(server.listening).toBe(false);
});

// Forwards are for clients on the hub's host and for other machines'
// ports; a port nothing answers on closes its connections.
test('refusals', async () => {
  const t = await setup();
  const port = await echo();
  const body = JSON.stringify({ port });
  let r = await t.request('POST', '/api/m/x/p/browser/forwards', { body, remote: '10.0.0.5' });
  expect([r.status, r.body.error]).toEqual([403, 'forward_local_only']);
  r = await t.request('POST', '/api/m/local/p/browser/forwards', { body });
  expect([r.status, r.body.error]).toEqual([400, 'local_machine']);
  for (const bad of ['{"port":0}', '{"port":65536}', '{"port":-1}', '{}', '{"port":"80"}', '{"port":80.5}', 'x', '']) {
    r = await t.request('POST', '/api/m/x/p/browser/forwards', { body: bad });
    expect([bad, r.status, r.body.error]).toEqual([bad, 400, 'bad_request']);
  }
  expect(t.forwards.list()).toEqual([]);
  // A port without a service: the forward exists, its connections end.
  const srv = createServer();
  await new Promise<void>((res) => srv.listen(0, '127.0.0.1', () => res()));
  const dead = (srv.address() as AddressInfo).port;
  await new Promise((res) => srv.close(res));
  const local = await forward(t, dead);
  const c = await dial('127.0.0.1', local);
  expect(await c.ended()).toBe(true);
});

/** A clock the test moves. */
const clock = () => {
  const c = { t: Date.now(), now: () => c.t };
  return c;
};

const MIN = 60_000;

// Forwards end unused after the idle time, when their machine is removed,
// and are bounded.
test('ends and bounds', async () => {
  const c = clock();
  const t = await setup({ now: c.now });
  const port = await echo();
  await forward(t, port);
  c.t += (DEFAULT_IDLE - 1) * MIN;
  t.forwards.reap(DEFAULT_IDLE * MIN);
  expect(t.forwards.list().length).toBe(1);
  c.t += 2 * MIN;
  t.forwards.reap(DEFAULT_IDLE * MIN);
  expect(t.forwards.list().length).toBe(0);
  // A removed machine's forwards end.
  await forward(t, port);
  t.forget('other');
  expect(t.forwards.list().length).toBe(1);
  t.forget('x');
  expect(t.forwards.list().length).toBe(0);
  // At most MAX_FORWARDS.
  for (let i = 0; i < MAX_FORWARDS; i++) await forward(t, 20000 + i);
  const r = await t.request('POST', '/api/m/x/p/browser/forwards', { body: '{"port":19999}' });
  expect([r.status, r.body.error]).toEqual([400, 'too_many']);
});

// What keeps a forward is its use: a connection accepted, bytes carried,
// a client asking for it. A connection that only stays open keeps
// nothing: the forward ends idle with it, and closes it.
test('idle is about use', async () => {
  const c = clock();
  const t = await setup({ now: c.now });
  const port = await echo();
  const local = await forward(t, port);
  const almost = (DEFAULT_IDLE - 1) * MIN;
  const rest = 2 * MIN;
  const stays = (what: string) => {
    t.forwards.reap(DEFAULT_IDLE * MIN);
    expect([what, t.forwards.list().length]).toEqual([what, 1]);
  };
  // Asking for it again is a use.
  c.t += almost;
  await forward(t, port);
  c.t += rest;
  stays('asked for again');
  // A connection accepted is one.
  c.t += almost - rest;
  const conn = await dial('127.0.0.1', local);
  await waitFor('the connection', () => t.forwards.entry('x', port)!.conns === 1);
  c.t += rest;
  stays('a connection accepted');
  // Bytes carried are one, in a connection as old as it may be.
  c.t += almost - rest;
  await conn.line('still here');
  c.t += rest;
  stays('bytes carried');
  // They are noted at most every second.
  c.t += 1000;
  await conn.line('one');
  const first = t.forwards.entry('x', port)!.used;
  expect(first).toBe(c.t);
  c.t += 500;
  await conn.line('two');
  expect(t.forwards.entry('x', port)!.used).toBe(first);
  // The connection stays open and carries nothing: the forward ends with it.
  c.t += almost;
  stays('not idle long enough');
  c.t += rest;
  t.forwards.reap(DEFAULT_IDLE * MIN);
  expect(t.forwards.list().length).toBe(0);
  expect(await conn.ended()).toBe(true);
  expect(await refusedAt('127.0.0.1', local)).toBe(true);
});

// The service reaps with the setting's time; at 0 forwards stay until
// stopped, with the feature off none does, and none outlives the hub.
test('reaper', async () => {
  const c = clock();
  const t = await setup({ now: c.now, reapEveryMs: 1 });
  let reapTicks = 0;
  const origReap = t.forwards.reap.bind(t.forwards);
  t.forwards.reap = (...args) => {
    reapTicks++;
    return origReap(...args);
  };
  const port = await echo();
  t.settings.set('browser.forwardIdle', '', 5);
  await forward(t, port);
  c.t += 4 * MIN;
  const ticksBefore = reapTicks;
  await waitFor('reap tick before idle deadline', () => reapTicks > ticksBefore);
  expect(t.forwards.list().length).toBe(1);
  c.t += 2 * MIN;
  await waitFor('reaped', () => t.forwards.list().length === 0);
  t.settings.set('browser.forwardIdle', '', 0);
  await forward(t, port);
  c.t += 48 * 60 * MIN;
  expect(t.hasReapTimer()).toBe(false);
  expect(t.forwards.reap(0)).toBe(0);
  expect(t.forwards.list().length).toBe(1);
  await t.toggle(false);
  await waitFor('ended with the feature off', () => t.forwards.list().length === 0);
  await t.toggle(true);
  const local = await forward(t, port);
  await cleanups.shift()!(); // the hub stops
  expect(t.forwards.list()).toEqual([]);
  expect(await refusedAt('127.0.0.1', local)).toBe(true);
  // No new listener may start after shutdown.
  const r = await t.request('POST', '/api/m/x/p/browser/forwards', { body: JSON.stringify({ port }) });
  expect([r.status, r.body.error]).toEqual([503, 'unavailable']);
});

// A forward carries at most maxConns connections at a time: one more is
// closed at once, the earlier ones go on, and a place that is freed is
// taken again.
test('connections bound', async () => {
  const t = await setup({ maxConns: 2 });
  const port = await echo();
  const local = await forward(t, port);
  const a = await dial('127.0.0.1', local);
  const b = await dial('127.0.0.1', local);
  expect([await a.line('a'), await b.line('b')]).toEqual(['echo: a', 'echo: b']);
  await waitFor('two connections', () => t.forwards.entry('x', port)!.conns === 2);
  const over = await dial('127.0.0.1', local);
  over.s.write('over\n');
  expect(await over.ended()).toBe(true);
  expect(t.forwards.list()[0]!.connections).toBe(2);
  expect([await a.line('a again'), await b.line('b again')]).toEqual(['echo: a again', 'echo: b again']);
  a.s.destroy();
  await waitFor('one connection', () => t.forwards.entry('x', port)!.conns === 1);
  expect(await (await dial('127.0.0.1', local)).line('after')).toBe('echo: after');
  expect(await b.line('b still')).toBe('echo: b still');
});

// A listener's failure that passes keeps its forward; one for good ends
// it, with every listener and connection of its own, and says so.
test('listener failures', async () => {
  const sys = (code: string) => Object.assign(new Error(`accept ${code}`), { code, syscall: 'accept' });
  for (const code of ['EMFILE', 'ENFILE', 'ECONNABORTED', 'ETIMEDOUT']) expect([code, temporary(sys(code))]).toEqual([code, true]);
  for (const e of [sys('EINVAL'), sys('EBADF'), new Error('broken'), null]) expect(temporary(e)).toBe(false);

  const t = await setup();
  const port = await echo();
  const local = await forward(t, port);
  const other = await forward(t, port + 1 > 65535 ? 1024 : port + 1);
  const c = await dial('127.0.0.1', local);
  await c.line('hi');
  const servers = t.forwards.entry('x', port)!.servers;
  servers[0]!.emit('error', sys('EMFILE'));
  expect(t.forwards.list().length).toBe(2);
  servers[0]!.emit('error', sys('EINVAL'));
  expect(t.forwards.list().map((f) => f.local)).toEqual([other]);
  expect(await c.ended()).toBe(true);
  for (const s of servers) expect(s.listening).toBe(false);
  expect(t.logs.join('\n')).toContain(`browser: the forward of port ${port} of x ended: accept EINVAL`);
  // Stopping says nothing.
  t.logs.length = 0;
  t.forwards.close();
  expect(t.logs).toEqual([]);
});

// The forward listens on the port asked for when it is free, on loopback
// only, never on a port whose ::1 side another program holds.
test('listenLoopback', async () => {
  const closeAll = (ss: Server[]) => ss.forEach((s) => s.close());
  const listenAt = (host: string, port = 0) =>
    new Promise<Server>((resolve, reject) => {
      const s = createServer();
      s.once('error', reject).listen({ host, port, ipv6Only: host.includes(':') }, () => resolve(s));
    });
  const probe = await listenAt('127.0.0.1');
  const free = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));
  let l = await listenLoopback(free);
  expect(l.local).toBe(free);
  for (const s of l.servers) expect(['127.0.0.1', '::1']).toContain((s.address() as AddressInfo).address);
  closeAll(l.servers);
  // Taken on 127.0.0.1: another port.
  const held = await listenAt('127.0.0.1');
  cleanups.push(() => void held.close());
  const taken = (held.address() as AddressInfo).port;
  l = await listenLoopback(taken);
  expect(l.local).not.toBe(taken);
  closeAll(l.servers);
  // Taken on ::1 only: not used either, or "localhost" could lead there.
  const six = await listenAt('::1').catch(() => null);
  if (six) {
    cleanups.push(() => void six.close());
    const p6 = (six.address() as AddressInfo).port;
    l = await listenLoopback(p6);
    expect(l.local).not.toBe(p6);
    closeAll(l.servers);
  }
  // A port of the system's is not asked for: 10000 above it when free.
  l = await listenLoopback(80);
  expect(l.local).toBeGreaterThanOrEqual(1024);
  closeAll(l.servers);
  expect([80, 443, 1023, 1024, 3000, 0, 70000].map(preferredLocal)).toEqual([10080, 10443, 11023, 1024, 3000, 0, 0]);
});

// The machine's listening ports, with only their port, process and pid; cached
// briefly on the hub and refreshed after TTL.
test('listening', async () => {
  const c = clock();
  let calls = 0;
  let reply: Reply = {
    ok: true,
    plugin: {
      ports: [
        { port: 3000, process: 'node', pid: 7 },
        { port: 5432, process: '' },
      ],
    },
  };
  const t = await setup({
    now: c.now,
    listening: () => {
      calls++;
      return reply;
    },
  });
  let r = await t.request('GET', '/api/m/x/p/browser/listening');
  expect([r.status, r.body]).toEqual([200, { ports: [{ port: 3000, process: 'node', pid: 7 }, { port: 5432 }] }]);
  // Within TTL: served from hub cache without calling the machine again.
  reply = { ok: true, plugin: { ports: [] } };
  r = await t.request('GET', '/api/m/x/p/browser/listening');
  expect([calls, r.body]).toEqual([1, { ports: [{ port: 3000, process: 'node', pid: 7 }, { port: 5432 }] }]);
  // Past TTL: refreshes from the machine.
  c.t += LISTENING_CACHE_TTL_MS;
  r = await t.request('GET', '/api/m/x/p/browser/listening');
  expect([calls, r.body]).toEqual([2, { ports: [] }]);
  r = await t.request('GET', '/api/m/local/p/browser/listening');
  expect([r.status, r.body.error]).toEqual([409, 'offline']);
});

// Ending the program that listens on a port: the machine's stop action,
// audited with the port and the pid, the cached list dropped; refused for
// bad numbers and for the hub's own process on its host.
test('stopping a listening program', async () => {
  const asked: Array<{ port?: number; pid?: number }> = [];
  let listed = 0;
  const t = await setup({
    own: [4242],
    listening: () => {
      listed++;
      return { ok: true, plugin: { ports: [{ port: 3000, process: 'vite', pid: 4242 }] } };
    },
    stop: (p) => {
      asked.push(p);
      return p.pid === 4242 ? { ok: true, plugin: { pid: 4242, process: 'vite' } } : { ok: false, code: 'stale', error: 'another process' };
    },
  });
  await t.request('GET', '/api/m/x/p/browser/listening');
  let r = await t.request('POST', '/api/m/x/p/browser/listening/3000/stop', { body: '{"pid":4242}' });
  expect([r.status, r.body]).toEqual([200, { ok: true, pid: 4242, process: 'vite' }]);
  expect(asked).toEqual([{ port: 3000, pid: 4242 }]);
  expect(t.audit.records().filter((l) => l.event === 'browser.listener_stop')).toMatchObject([
    { machine: 'x', port: '3000', pid: 4242, status: 200 },
  ]);
  // The list is read again after it.
  await t.request('GET', '/api/m/x/p/browser/listening');
  expect(listed).toBe(2);
  // The machine's refusal, by its code.
  r = await t.request('POST', '/api/m/x/p/browser/listening/3000/stop', { body: '{"pid":5}' });
  expect(r.body.error).toBe('stale');
  for (const [path, body] of [
    ['/api/m/x/p/browser/listening/0/stop', '{"pid":4242}'],
    ['/api/m/x/p/browser/listening/3000/stop', '{"pid":1}'],
    ['/api/m/x/p/browser/listening/3000/stop', '{}'],
  ]) {
    r = await t.request('POST', path, { body });
    expect([path, body, r.status, r.body.error]).toEqual([path, body, 400, 'bad_request']);
  }
  // The hub's own process, on its own host: refused before the machine is asked.
  r = await t.request('POST', '/api/m/local/p/browser/listening/3000/stop', { body: '{"pid":4242}' });
  expect([r.status, r.body.error]).toEqual([400, 'invalid_pid']);
  expect(asked).toHaveLength(2);
});

// The guards: the forwards' changes are refused to other sites.
test('guards', async () => {
  const hub = testHub({
    catalog: [browserPlugin()],
    machines: testMachines([sshSpec('x', 'x', 'x', false)]),
    settings: { 'plugins.browser.enabled': true },
  });
  const { problems, checked } = await checkGuarded(hub, { machine: 'x' });
  expect(problems).toEqual([]);
  expect(checked.sort()).toEqual([
    'DELETE /api/m/:id/p/browser/forwards/:port',
    'POST /api/m/:id/p/browser/forwards',
    'POST /api/m/:id/p/browser/forwards/:port/disable',
    'POST /api/m/:id/p/browser/listening/:port/stop',
    'PUT /api/m/:id/p/browser/forwards/:port',
  ]);
});

// Helper: finds an unused loopback port above 1024.
async function freeLoopbackPort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((res) => srv.listen(0, '127.0.0.1', () => res()));
  const port = (srv.address() as AddressInfo).port;
  await new Promise((res) => srv.close(res));
  return port;
}

// Helper: holds a loopback port on host until cleanup.
async function holdPort(host: '127.0.0.1' | '::1'): Promise<number | null> {
  const srv = createServer();
  try {
    await new Promise<void>((res, rej) => srv.once('error', rej).listen({ host, port: 0, ipv6Only: host.includes(':') }, () => res()));
  } catch {
    return null;
  }
  cleanups.push(() => void srv.close());
  return (srv.address() as AddressInfo).port;
}

// Manual forwards are exempt from browser.forwardIdle, keep sanitized labels
// (max 64 chars, control chars stripped), and still end on explicit stop,
// machine removal, plugin disable, and hub exit.
test('manual forwards, label sanitization, and lifecycle', async () => {
  expect(sanitizeLabel('  hello\x00\n\x1bworld\u200b  ')).toBe('helloworld');
  expect(sanitizeLabel('\x00\n\t  ')).toBeUndefined();
  expect(sanitizeLabel('a'.repeat(80))).toBe('a'.repeat(MAX_LABEL_LEN));

  const c = clock();
  const t = await setup({ now: c.now, reapEveryMs: 1 });
  t.settings.set('browser.forwardIdle', '', 5);

  const autoPort = await echo();
  const manualPort = await echo();

  // POST creates an auto forward by default.
  let r = await t.request('POST', '/api/m/x/p/browser/forwards', { body: JSON.stringify({ port: autoPort }) });
  expect([r.status, r.body.mode]).toEqual([200, 'auto']);
  expect(r.body.label).toBeUndefined();

  // PUT creates a manual forward with sanitized label.
  const rawLabel = `  API\x00\n\x1bServer ${'z'.repeat(80)}  `;
  r = await t.request('PUT', `/api/m/x/p/browser/forwards/${manualPort}`, {
    body: JSON.stringify({ label: rawLabel }),
  });
  expect(r.status).toBe(200);
  expect(r.body.mode).toBe('manual');
  expect(r.body.label).toBe(`APIServer ${'z'.repeat(MAX_LABEL_LEN - 10)}`);

  // Re-asking via POST keeps existing manual mode and label.
  r = await t.request('POST', '/api/m/x/p/browser/forwards', { body: JSON.stringify({ port: manualPort }) });
  expect([r.status, r.body.mode, r.body.label]).toEqual([200, 'manual', `APIServer ${'z'.repeat(MAX_LABEL_LEN - 10)}`]);

  // Idle reaping expires the auto forward but keeps the manual forward alive.
  c.t += 60 * MIN;
  await waitFor('auto forward reaped', () => t.forwards.list().length === 1);
  expect(t.forwards.list().map((f) => [f.port, f.mode])).toEqual([[manualPort, 'manual']]);

  // Manual forward still serves traffic after idle period.
  const manualLocal = t.forwards.list()[0]!.local;
  expect(await (await dial('127.0.0.1', manualLocal)).line('manual-ok')).toBe('echo: manual-ok');

  // Clearing label via empty string or null omits label from response.
  r = await t.request('PUT', `/api/m/x/p/browser/forwards/${manualPort}`, { body: JSON.stringify({ label: '' }) });
  expect(r.status).toBe(200);
  expect('label' in r.body).toBe(false);

  // Manual forward ends when the plugin is turned off.
  await t.toggle(false);
  await waitFor('manual forward ended with plugin off', () => t.forwards.list().length === 0);
  await t.toggle(true);

  // Manual forward ends on machine removal.
  r = await t.request('PUT', `/api/m/x/p/browser/forwards/${manualPort}`, { body: JSON.stringify({ mode: 'manual', label: 'temp' }) });
  expect([r.status, t.forwards.list().length]).toEqual([200, 1]);
  t.forget('x');
  expect(t.forwards.list().length).toBe(0);

  // Manual forward ends on explicit stop.
  r = await t.request('PUT', `/api/m/x/p/browser/forwards/${manualPort}`, { body: JSON.stringify({ mode: 'manual' }) });
  expect(r.status).toBe(200);
  r = await t.request('DELETE', `/api/m/x/p/browser/forwards/${manualPort}`);
  expect([r.status, t.forwards.list().length]).toEqual([200, 0]);

  // Manual forward ends when the hub exits.
  r = await t.request('PUT', `/api/m/x/p/browser/forwards/${manualPort}`, { body: JSON.stringify({ mode: 'manual' }) });
  expect(r.status).toBe(200);
  const exitLocal = r.body.local as number;
  await cleanups.shift()!(); // stop hub
  expect(t.forwards.list()).toEqual([]);
  expect(await refusedAt('127.0.0.1', exitLocal)).toBe(true);
});

// Strict listenLoopback returns 409 port_in_use when occupied on either
// 127.0.0.1 or ::1; PUT rebind binds the new port first and preserves the
// existing forward unchanged on failure.
test('strict listenLoopback, port_in_use, and atomic rebind', async () => {
  const taken4 = (await holdPort('127.0.0.1'))!;
  await expect(listenLoopback(taken4, { strict: true })).rejects.toMatchObject({ code: 'port_in_use', status: 409 });

  const taken6 = await holdPort('::1');
  if (taken6 !== null) {
    let caught: unknown;
    try {
      await listenLoopback(taken6, { strict: true });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Fail);
    expect([(caught as Fail).code, (caught as Fail).status]).toEqual(['port_in_use', 409]);
    // 127.0.0.1 was NOT left bound after ::1 failed.
    const probe4 = createServer();
    await new Promise<void>((res, rej) => probe4.once('error', rej).listen({ host: '127.0.0.1', port: taken6 }, () => res()));
    await new Promise((res) => probe4.close(res));
  }

  await expect(listenLoopback(80, { strict: true })).rejects.toMatchObject({ code: 'bad_request', status: 400 });

  const t = await setup();
  const port = await echo();
  const origLocal = await forward(t, port);
  const live = await dial('127.0.0.1', origLocal);
  expect(await live.line('before')).toBe('echo: before');

  // Rebind to an occupied port fails 409 port_in_use and leaves existing
  // forward, mode, label, and live connection completely untouched.
  const revBefore = t.forwards.rev;
  const eventsBefore = t.events.length;
  let r = await t.request('PUT', `/api/m/x/p/browser/forwards/${port}`, {
    body: JSON.stringify({ local: taken4, label: 'should-not-apply', mode: 'manual' }),
  });
  expect([r.status, r.body.error]).toEqual([409, 'port_in_use']);
  expect(t.forwards.list()).toMatchObject([{ m: 'x', port, local: origLocal, mode: 'auto' }]);
  expect(t.forwards.list()[0]!.label).toBeUndefined();
  expect(t.forwards.rev).toBe(revBefore);
  expect(t.events.length).toBe(eventsBefore);
  expect(await live.line('still-alive')).toBe('echo: still-alive');

  // Creating a new forward on an occupied strict local port also returns 409 port_in_use.
  const otherPort = await echo();
  r = await t.request('PUT', `/api/m/x/p/browser/forwards/${otherPort}`, {
    body: JSON.stringify({ local: taken4 }),
  });
  expect([r.status, r.body.error]).toEqual([409, 'port_in_use']);
  expect(t.forwards.list().length).toBe(1);

  // Updating with the same local port succeeds without self-conflict and keeps connections.
  r = await t.request('PUT', `/api/m/x/p/browser/forwards/${port}`, {
    body: JSON.stringify({ local: origLocal, label: 'Same Port', mode: 'manual' }),
  });
  expect([r.status, r.body.local, r.body.label, r.body.mode]).toEqual([200, origLocal, 'Same Port', 'manual']);
  expect(await live.line('same-local')).toBe('echo: same-local');

  // Rebinding to a free local port swaps cleanly and closes the old listener.
  const nextLocal = await freeLoopbackPort();
  r = await t.request('PUT', `/api/m/x/p/browser/forwards/${port}`, {
    body: JSON.stringify({ local: nextLocal, label: 'Moved' }),
  });
  expect([r.status, r.body.local, r.body.label, r.body.mode]).toEqual([200, nextLocal, 'Moved', 'manual']);
  expect(await live.ended()).toBe(true);
  expect(await refusedAt('127.0.0.1', origLocal)).toBe(true);
  expect(await (await dial('127.0.0.1', nextLocal)).line('after')).toBe('echo: after');
});

// PUT enforces sameHost, local_machine, port ranges, and
// audits browser.forward_set without logging raw labels.
test('PUT refusals, and audit without raw label', async () => {
  const t = await setup();
  const port = await echo();
  const secretLabel = 'TOP_SECRET_LABEL_9f8e7d6c';

  // Non-same-host client receives 403 forward_local_only.
  let r = await t.request('PUT', `/api/m/x/p/browser/forwards/${port}`, {
    body: JSON.stringify({ label: secretLabel }),
    remote: '10.0.0.5',
  });
  expect([r.status, r.body.error]).toEqual([403, 'forward_local_only']);

  // Local machine refused with 400 local_machine.
  r = await t.request('PUT', `/api/m/local/p/browser/forwards/${port}`, {
    body: JSON.stringify({ label: secretLabel }),
  });
  expect([r.status, r.body.error]).toEqual([400, 'local_machine']);

  // Bad remote port or bad local port or bad mode -> 400 bad_request.
  for (const [path, body] of [
    ['/api/m/x/p/browser/forwards/0', '{}'],
    ['/api/m/x/p/browser/forwards/65536', '{}'],
    ['/api/m/x/p/browser/forwards/http', '{}'],
    [`/api/m/x/p/browser/forwards/${port}`, '{"local":80}'],
    [`/api/m/x/p/browser/forwards/${port}`, '{"local":1023}'],
    [`/api/m/x/p/browser/forwards/${port}`, '{"local":65536}'],
    [`/api/m/x/p/browser/forwards/${port}`, '{"mode":"sticky"}'],
    [`/api/m/x/p/browser/forwards/${port}`, 'not-json'],
  ]) {
    r = await t.request('PUT', path, { body });
    expect([path, body, r.status, r.body.error]).toEqual([path, body, 400, 'bad_request']);
  }

  // Successful PUT audits browser.forward_set and NEVER records raw label.
  r = await t.request('PUT', `/api/m/x/p/browser/forwards/${port}`, {
    body: JSON.stringify({ label: secretLabel, mode: 'manual' }),
  });
  expect(r.status).toBe(200);
  const rec = t.audit.records().at(-1);
  expect(rec).toMatchObject({
    event: 'browser.forward_set',
    plugin: 'browser',
    machine: 'x',
    port: String(port),
    local: r.body.local,
    mode: 'manual',
    status: 200,
  });
  expect(t.audit.text()).not.toContain(secretLabel);
});

// Broadcasts {t:'forwards', rev, stopped?}: stopped lists ONLY explicitly
// stopped forwards, never idle-reaped or machine-removed ones.
test('forwards broadcasts and stopped field', async () => {
  const c = clock();
  const t = await setup({ now: c.now });
  const p1 = await echo();
  const p2 = await echo();
  const p3 = await echo();

  const fwEvents = () =>
    t.events
      .filter((e) => e.t === 'plugin' && e.plugin === 'browser')
      .map((e) => e.data as { t: string; rev: number; stopped?: Array<{ m: string; port: number }> });

  await forward(t, p1);
  expect(fwEvents().at(-1)).toEqual({ t: 'forwards', rev: 1 });
  expect((await t.request('GET', '/api/p/browser/forwards')).body.rev).toBe(1);

  // Updating via PUT bumps rev without stopped.
  await t.request('PUT', `/api/m/x/p/browser/forwards/${p1}`, { body: JSON.stringify({ label: 'Web' }) });
  expect(fwEvents().at(-1)).toEqual({ t: 'forwards', rev: 2 });

  // Explicit DELETE includes stopped: [{m, port}].
  await t.request('DELETE', `/api/m/x/p/browser/forwards/${p1}`);
  expect(fwEvents().at(-1)).toEqual({ t: 'forwards', rev: 3, stopped: [{ m: 'x', port: p1 }] });

  // Idle reap broadcasts WITHOUT stopped.
  await forward(t, p2);
  expect(fwEvents().at(-1)).toEqual({ t: 'forwards', rev: 4 });
  c.t += (DEFAULT_IDLE + 1) * MIN;
  t.forwards.reap(DEFAULT_IDLE * MIN);
  expect(fwEvents().at(-1)).toEqual({ t: 'forwards', rev: 5 });
  expect('stopped' in fwEvents().at(-1)!).toBe(false);

  // Machine removal broadcasts WITHOUT stopped.
  await forward(t, p3);
  expect(fwEvents().at(-1)).toEqual({ t: 'forwards', rev: 6 });
  t.forget('x');
  expect(fwEvents().at(-1)).toEqual({ t: 'forwards', rev: 7 });
  expect('stopped' in fwEvents().at(-1)!).toBe(false);
});

// A manual forward comes back when the hub starts again: on the local port
// it had, audited; one whose port another program took is listed with why
// and made on no other port, and stopping it forgets it.
test('kept forwards across a restart', async () => {
  // The hub's database, as two runs of the hub open it.
  const store = new SavedForwards(join(tempDir('fwd-'), 'hub.db'), () => {});
  const recs = {
    get size() {
      return store.list().length;
    },
    values: () => store.list(),
  };
  const a = await setup({ store });
  const kept = await echo();
  const lost = await echo();
  const once = await echo();
  let r = await a.request('PUT', `/api/m/x/p/browser/forwards/${kept}`, { body: JSON.stringify({ label: 'API' }) });
  const keptLocal = r.body.local as number;
  r = await a.request('PUT', `/api/m/x/p/browser/forwards/${lost}`, { body: '{}' });
  const lostLocal = r.body.local as number;
  await forward(a, once);
  expect([...recs.values()].map((f) => f.port).sort((x, y) => x - y)).toEqual([kept, lost].sort((x, y) => x - y));
  await cleanups.shift()!(); // the hub stops
  expect(await refusedAt('127.0.0.1', keptLocal)).toBe(true);
  expect(recs.size).toBe(2);

  // Another program takes one of the local ports meanwhile.
  const squatter = createServer();
  await new Promise<void>((res) => squatter.listen(lostLocal, '127.0.0.1', () => res()));
  cleanups.push(() => void squatter.close());

  const b = await setup({ store, retryDelaysMs: [] });
  await waitFor('the kept forward', () => b.forwards.list().length === 1 && b.forwards.unrestored()[0]?.error === 'port_in_use');
  r = await b.request('GET', '/api/p/browser/forwards');
  expect((r.body.forwards as Array<Record<string, unknown>>).map((f) => [f.port, f.local, f.mode, f.label])).toEqual([
    [kept, keptLocal, 'manual', 'API'],
  ]);
  expect((r.body.unrestored as Array<Record<string, unknown>>).map((f) => [f.m, f.port, f.local, f.error, f.retrying])).toEqual([
    ['x', lost, lostLocal, 'port_in_use', false],
  ]);
  expect(await (await dial('127.0.0.1', keptLocal)).line('again')).toBe('echo: again');
  expect(b.audit.records().filter((x) => x.event === 'browser.forward_restore')).toMatchObject([{ m: 'x', port: kept, local: keptLocal }]);

  // Turning the browser plugin off stops the kept forward without forgetting it;
  // turning it back on restores it on the same local port with its label and mode.
  await b.toggle(false);
  await waitFor('forwards stopped when plugin off', () => b.forwards.list().length === 0);
  expect(await refusedAt('127.0.0.1', keptLocal)).toBe(true);
  expect(recs.size).toBe(2);
  await b.toggle(true);
  await waitFor('kept forward restored when plugin back on', () => b.forwards.list().length === 1);
  expect(await (await dial('127.0.0.1', keptLocal)).line('re-enabled')).toBe('echo: re-enabled');
  expect(b.forwards.list()).toMatchObject([{ port: kept, local: keptLocal, mode: 'manual', label: 'API' }]);

  // Retry is on the port it had, and no other.
  r = await b.request('PUT', `/api/m/x/p/browser/forwards/${lost}`, { body: '{}' });
  expect(r.status).toBe(409);
  expect(b.forwards.list().length).toBe(1);
  r = await b.request('DELETE', `/api/m/x/p/browser/forwards/${lost}`);
  expect(r.status).toBe(200);
  expect([b.forwards.unrestored().length, recs.size]).toEqual([0, 1]);
  r = await b.request('DELETE', `/api/m/x/p/browser/forwards/${lost}`);
  expect(r.status).toBe(404);

  // The machine removed: nothing of it is kept.
  b.forget('x');
  expect(recs.size).toBe(0);
});

// A disabled forward ends, stays kept and listed across a restart without
// being made again, and is made on the local port it had when enabled.
test('disabling a kept forward', async () => {
  const store = new SavedForwards(join(tempDir('fwd-'), 'hub.db'), () => {});
  const a = await setup({ store });
  const port = await echo();
  let r = await a.request('PUT', `/api/m/x/p/browser/forwards/${port}`, { body: JSON.stringify({ label: 'API' }) });
  const local = r.body.local as number;
  r = await a.request('POST', `/api/m/x/p/browser/forwards/${port}/disable`);
  expect([r.status, r.body]).toEqual([200, { ok: true }]);
  expect(a.audit.records().at(-1)).toMatchObject({ event: 'browser.forward_disable', machine: 'x', status: 200 });
  const last = a.events.filter((e) => e.t === 'plugin' && e.plugin === 'browser').at(-1)!.data;
  expect(last).toMatchObject({ t: 'forwards', stopped: [{ m: 'x', port }] });
  expect(await refusedAt('127.0.0.1', local)).toBe(true);
  r = await a.request('GET', '/api/p/browser/forwards');
  expect([r.body.forwards, r.body.unrestored]).toEqual([[], []]);
  expect(r.body.disabled).toMatchObject([{ m: 'x', port, local, label: 'API' }]);
  r = await a.request('POST', `/api/m/x/p/browser/forwards/${port + 1}/disable`);
  expect([r.status, r.body.error]).toEqual([404, 'not_found']);
  await cleanups.shift()!(); // the hub stops

  const b = await setup({ store });
  await waitFor('listed', () => b.forwards.disabled().length === 1);
  expect([b.forwards.list(), b.forwards.unrestored()]).toEqual([[], []]);
  expect(await refusedAt('127.0.0.1', local)).toBe(true);
  // Enabled: on the port it had, with its label, kept enabled.
  r = await b.request('PUT', `/api/m/x/p/browser/forwards/${port}`, { body: '{}' });
  expect(r.body).toMatchObject({ port, local, mode: 'manual', label: 'API' });
  expect(await (await dial('127.0.0.1', local)).line('on')).toBe('echo: on');
  expect([b.forwards.disabled(), store.list().map((f) => f.disabled)]).toEqual([[], [undefined]]);
});

// GET /listening?probe=1 caches probe results for 30 s and falls back to
// protocol: 'unknown' on older nodes that do not implement probe.
test('listening?probe=1 cache and older-node fallback', async () => {
  const c = clock();
  let probeCalls = 0;
  let lastProbedPorts: number[] | undefined;
  const ports = [
    { port: 3000, process: 'node' },
    { port: 5432, process: 'postgres' },
  ];
  const t = await setup({
    now: c.now,
    listening: () => ({ ok: true, plugin: { ports } }),
    probe: (p) => {
      probeCalls++;
      lastProbedPorts = p.ports;
      return {
        ok: true,
        plugin: {
          results: [
            { port: 3000, protocol: 'http' },
            { port: 5432, protocol: 'other' },
          ],
        },
      };
    },
  });

  // Plain /listening does not call probe and omits protocol.
  let r = await t.request('GET', '/api/m/x/p/browser/listening');
  expect([r.status, probeCalls, r.body]).toEqual([200, 0, { ports }]);

  // ?probe=1 calls probe once and attaches protocol.
  r = await t.request('GET', '/api/m/x/p/browser/listening?probe=1');
  expect([r.status, probeCalls, lastProbedPorts]).toEqual([200, 1, [3000, 5432]]);
  expect(r.body).toEqual({
    ports: [
      { port: 3000, process: 'node', protocol: 'http' },
      { port: 5432, process: 'postgres', protocol: 'other' },
    ],
  });

  // Past listening TTL (3 s) but within probe TTL (30 s): probe is served from cache.
  c.t += LISTENING_CACHE_TTL_MS + 5_000;
  r = await t.request('GET', '/api/m/x/p/browser/listening?probe=1');
  expect([r.status, probeCalls]).toEqual([200, 1]);

  // Past probe TTL (30 s): re-probes.
  c.t += PROBE_CACHE_TTL_MS;
  r = await t.request('GET', '/api/m/x/p/browser/listening?probe=1');
  expect([r.status, probeCalls]).toEqual([200, 2]);

  // Older node without probe action (bad_params / unsupported / bare error):
  // returns 'unknown' protocol for every listening port and caches for 30 s.
  for (const oldReply of [
    { ok: false, code: 'bad_params', error: 'unknown action "probe"' },
    { ok: false, error: 'unsupported' },
  ] satisfies Reply[]) {
    const oc = clock();
    let oldCalls = 0;
    const old = await setup({
      now: oc.now,
      listening: () => ({ ok: true, plugin: { ports } }),
      probe: () => {
        oldCalls++;
        return oldReply;
      },
    });
    const res1 = await old.request('GET', '/api/m/x/p/browser/listening?probe=1');
    expect([res1.status, oldCalls]).toEqual([200, 1]);
    expect(res1.body).toEqual({
      ports: [
        { port: 3000, process: 'node', protocol: 'unknown' },
        { port: 5432, process: 'postgres', protocol: 'unknown' },
      ],
    });
    const res2 = await old.request('GET', '/api/m/x/p/browser/listening?probe=1');
    expect([res2.status, oldCalls]).toEqual([200, 1]);
  }
});

// The links' setting: loopback addresses in a pane by default; anything
// else is no value of it.
test('settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'browser-settings-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const load = (content: string) => {
    const path = join(dir, 'settings.json');
    writeFileSync(path, content);
    const st = new Settings(path, { modules: [settings] });
    st.load();
    return st;
  };
  expect(load('{}').get('browser.openLinks')).toBe('loopback');
  for (const v of ['all', 'external', 'loopback']) expect(load(`{"browser.openLinks": "${v}"}`).get('browser.openLinks')).toBe(v);
  const st = load('{"browser.openLinks": "tab"}');
  expect([st.get('browser.openLinks'), st.state().problems.length]).toEqual(['loopback', 1]);
  expect(new Settings('', { modules: [settings] }).get('browser.forwardIdle')).toBe(DEFAULT_IDLE);
});

test('reap timer is armed only while auto forwards exist and disarmed when empty or idle=0', async () => {
  const t = await setup({});
  const portA = await echo();
  const portM = await echo();

  // Startup with 0 forwards: no idle timer armed.
  expect(t.hasReapTimer()).toBe(false);

  // Manual forward alone does not arm an idle timer.
  expect((await t.request('PUT', `/api/m/x/p/browser/forwards/${portM}`, { body: JSON.stringify({ mode: 'manual' }) })).status).toBe(200);
  expect(t.hasReapTimer()).toBe(false);

  // Auto forward arms the single-shot timer.
  await forward(t, portA);
  expect(t.hasReapTimer()).toBe(true);

  // Setting idle timeout to 0 disarms the timer immediately.
  t.settings.set('browser.forwardIdle', '', 0);
  expect(t.hasReapTimer()).toBe(false);
  t.settings.set('browser.forwardIdle', '', 5);
  expect(t.hasReapTimer()).toBe(true);

  // Switching the auto forward to manual disarms the timer.
  expect((await t.request('PUT', `/api/m/x/p/browser/forwards/${portA}`, { body: JSON.stringify({ mode: 'manual' }) })).status).toBe(200);
  expect(t.hasReapTimer()).toBe(false);

  // Switching back to auto arms it; stopping disarms it.
  expect((await t.request('PUT', `/api/m/x/p/browser/forwards/${portA}`, { body: JSON.stringify({ mode: 'auto' }) })).status).toBe(200);
  expect(t.hasReapTimer()).toBe(true);
  expect((await t.request('DELETE', `/api/m/x/p/browser/forwards/${portA}`)).status).toBe(200);
  expect(t.hasReapTimer()).toBe(false);
});

test('Forwards rejects an early listenerFailed replayed on attach without saving or clobbering an existing forward', async () => {
  let failOnAttach = true;
  let closedCount = 0;
  let nextPort = 24000;
  const forwards = new Forwards({
    logger: () => {},
    dial: async () => {
      throw new Error('unused');
    },
    bindLocal: async (port) => {
      const local = port || ++nextPort;
      const failNow = failOnAttach;
      return {
        local,
        attach(handlers) {
          if (failNow) handlers.failed(new Error('accept failed'));
        },
        close() {
          closedCount++;
        },
      };
    },
  });
  cleanups.push(() => forwards.close());

  // 1. New forward failing before attach rejects and leaves no dead entry.
  await expect(forwards.set('x', 3000)).rejects.toThrow('accept failed');
  expect(forwards.list()).toEqual([]);
  expect(closedCount).toBe(1);

  // 2. Live forward stays intact when rebind's replacement fails early on attach.
  failOnAttach = false;
  const live = await forwards.set('x', 3000, { local: 24100 });
  expect(live.local).toBe(24100);
  failOnAttach = true;
  await expect(forwards.set('x', 3000, { local: 24200 })).rejects.toThrow('accept failed');
  expect(forwards.list().map((f) => [f.port, f.local])).toEqual([[3000, 24100]]);
});
