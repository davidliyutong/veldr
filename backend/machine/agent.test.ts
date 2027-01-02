import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { duplexPair, PassThrough } from 'node:stream';
import { z } from 'zod';
import { SLUG } from '#shared/lib/brand.ts';
import { Fail } from '#shared/lib/fail.ts';
import { Reader } from '#shared/lib/streamio.ts';
import { ChunkWriter, MAX_INLINE, Op, readLine, writeLine, type Reply } from '#shared/proto/agentproto/index.ts';
import { Conn as HCConn } from '#shared/proto/hc/index.ts';
import { defineProtocol } from '#shared/proto/protocol.ts';
import { closeStream, pairDuplex, Session as Yamux } from '#shared/proto/yamux.ts';
import { loadNativeAddonSync, resolveNativeAddonSync } from '#shared/native/index.ts';
import { AgentError } from '#kernel/machines/transport/session.ts';
import { dirsOf, makeDirs } from '#shared/host/hostdirs.ts';
import { DATA_DIR_NAME } from '#shared/lib/brand.ts';
import { extended } from '#shared/testdata/extended.ts';
import { Agent, AgentSession } from './agent.ts';
import { defineMachine } from './feature.ts';
import { pipeUnix } from './pipe.ts';
import { FakeCore } from './testdata/fakehc.ts';
import { rig, tempHome, until, type Rig } from './testing.ts';

let r: Rig | undefined;
afterEach(async () => {
  await r?.close();
  r = undefined;
});

const refusalOf = async (p: Promise<unknown>): Promise<Reply> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof AgentError && e.reply) return e.reply;
    throw e;
  }
  throw new Error('not refused');
};

describe('machine sockets', () => {
  test('only sockets in the run directory are dialed', async () => {
    r = await rig();
    const outside = join(r.home, 'x.sock');
    const srv = createServer((c) => c.end('outside'));
    await new Promise<void>((res) => srv.listen(outside, res));
    try {
      await expect(r.session.request({ op: Op.DialUnix, path: outside })).rejects.toThrow(/outside/);
      await expect(r.session.request({ op: Op.DialUnix, path: `${r.dirs.run}/../x.sock` })).rejects.toThrow(/outside/);
    } finally {
      srv.close();
    }
    const inside = join(r.dirs.run, 'in.sock');
    const srv2 = createServer((c) => c.end('inside'));
    await new Promise<void>((res) => srv2.listen(inside, res));
    try {
      const { conn } = await r.session.open({ op: Op.DialUnix, path: 'in.sock' });
      expect((await conn.reader.line(100)).toString()).toBe('inside');
    } finally {
      srv2.close();
    }

    // Missing socket inside run dir returns an error without leaking or hanging the agent.
    await expect(r.session.request({ op: Op.DialUnix, path: 'missing.sock' })).rejects.toThrow(/missing\.sock/);
    expect((await r.session.request({ op: Op.Logs })).ok).toBe(true);

    // Bidirectional streaming + independent half-close + pre-read bytes past header.
    const echoSock = join(r.dirs.run, 'echo.sock');
    let echoAccepts = 0;
    const srv3 = createServer({ allowHalfOpen: true }, (c) => {
      echoAccepts++;
      const chunks: Buffer[] = [];
      c.on('data', (d) => chunks.push(typeof d === 'string' ? Buffer.from(d) : d));
      c.once('end', () => {
        c.end(Buffer.concat([Buffer.from('got:'), Buffer.concat(chunks)]));
      });
    });
    await new Promise<void>((res) => srv3.listen(echoSock, res));
    try {
      const { conn } = await r.session.open({ op: Op.DialUnix, path: 'echo.sock' }, { body: Buffer.from('preread-') });
      conn.stream.end('tail');
      const parts: Buffer[] = [];
      for (let b = await conn.reader.chunk(); b; b = await conn.reader.chunk()) parts.push(b);
      expect(Buffer.concat(parts).toString()).toBe('got:preread-tail');
      expect(echoAccepts).toBe(1);

      // Pipelined header + body + immediate peer FIN (stream enters 'received-fin' before
      // takeNativeSpliceHandle): pipeUnix must splice on ONE Unix connect (no phantom accept).
      if (resolveNativeAddonSync()) loadNativeAddonSync();
      echoAccepts = 0;
      const [agentEnd, rawClientEnd] = duplexPair();
      void r.agent.serve(agentEnd, 'pipelined-hub', '');
      const rawMux = new Yamux(rawClientEnd, true);
      try {
        const pipeStream = await rawMux.open();
        pipeStream.write(JSON.stringify({ op: Op.DialUnix, path: 'echo.sock' }) + '\n');
        pipeStream.end('hello-pipelined');
        const pipeReader = new Reader(pipeStream);
        expect(await readLine<Reply>(pipeReader)).toEqual({ ok: true });
        const pipedParts: Buffer[] = [];
        for (let b = await pipeReader.chunk(); b; b = await pipeReader.chunk()) pipedParts.push(b);
        expect(Buffer.concat(pipedParts).toString()).toBe('got:hello-pipelined');
        expect(echoAccepts).toBe(1);
      } finally {
        rawMux.close();
        rawClientEnd.destroy();
      }

      // Fallback path when stream has no native splice handle (plain Duplex).
      const [hubEnd, nodeEnd] = duplexPair();
      const nodeReader = new Reader(nodeEnd);
      const piped = pipeUnix({ stream: nodeEnd, reader: nodeReader }, echoSock);
      const hubReader = new Reader(hubEnd);
      expect(await readLine<Reply>(hubReader)).toEqual({ ok: true });
      hubEnd.end('fallback-body');
      const fbParts: Buffer[] = [];
      for (let b = await hubReader.chunk(); b; b = await hubReader.chunk()) fbParts.push(b);
      expect(Buffer.concat(fbParts).toString()).toBe('got:fallback-body');
      await piped;
    } finally {
      srv3.close();
    }

    // A framed Unix socket tunnel (pipeUnix native splice <-> FakeCore <-> hc/Conn HcFramer).
    const core = new FakeCore();
    await core.listen(join(r.dirs.run, 'hc.sock'));
    try {
      const { conn } = await r.session.open({ op: Op.DialUnix, path: 'hc.sock' });
      const { conn: hc, hello } = await HCConn.dial(pairDuplex(conn.reader.release(), conn.stream), AbortSignal.timeout(5000));
      expect(hello.framed).toBe(true);
      const ran = await hc.call<{ address: string }>('terminal.run', { argv: ['/bin/sh'], name: 'splice-test' });
      expect(ran.address).toBe('t1');
      const listed = await hc.call<{ terminals: Array<{ name?: string }> }>('terminal.list', {});
      expect(listed.terminals.map((t) => t.name)).toEqual(['splice-test']);
      hc.close();
      await hc.done();
    } finally {
      core.close();
    }
  });
});

describe('what features see of the sessions', () => {
  test('a withdrawn request never writes a header to a late stream', async () => {
    let grant!: (stream: PassThrough) => void;
    const session = new AgentSession(
      1,
      {
        kind: 'yamux',
        closed: false,
        open: () => new Promise<PassThrough>((resolve) => (grant = resolve)),
        accept: async () => {
          throw new Error('unexpected accept');
        },
        close() {},
        onClose() {},
      },
      'hub',
      '',
    );
    const reason = new Error('client gone');
    const ask = (signal: AbortSignal) => session.ask({ op: Op.CollabMcp }, 30_000, signal);
    await expect(ask(AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(grant).toBeUndefined();
    const ac = new AbortController();
    const pending = ask(ac.signal);
    ac.abort(reason);
    await expect(pending).rejects.toBe(reason);
    const late = new PassThrough();
    const closed = new Promise<void>((resolve) => late.once('close', resolve));
    grant(late);
    await closed;
    expect(late.readableLength).toBe(0);
  });

  // A feature's op learns its session; the agent's sessions count their
  // pipes to each socket (VS Code keeps code-server for the hubs that
  // show it); the node's hand-over and the agent's end reach the features.
  test('sessions, their pipes, the hand-over and the end', async () => {
    const seen: Array<{ id: number; client: string; sessions: number[] }> = [];
    const events: string[] = [];
    const side = defineMachine(defineProtocol('s', {}), () => ({
      actions: {},
      ops: {
        [Op.GUI]: async (conn, _h, ctx) => {
          seen.push({ id: ctx.session.id, client: ctx.session.client, sessions: ctx.sessions().map((s) => s.id) });
          await writeLine(conn.stream, { ok: true });
        },
      },
      handOver: (next) => void events.push(`hand over to ${next.pid}`),
      close: async () => {
        await new Promise((res) => setTimeout(res, 0));
        events.push('closed');
      },
    }));
    r = await rig({ features: [side], client: 'hub-1' });
    const second = r.connect('hub-2');
    await r.session.request({ op: Op.GUI });
    await second.request({ op: Op.GUI });
    expect(seen).toEqual([
      { id: 1, client: 'hub-1', sessions: [1, 2] },
      { id: 2, client: 'hub-2', sessions: [1, 2] },
    ]);

    const sock = join(r.dirs.run, 'p.sock');
    const srv = createServer((c) => c.on('error', () => {}));
    await new Promise<void>((res) => srv.listen(sock, res));
    try {
      const [one, two] = r.agent.liveSessions();
      expect(one.dialed(sock)).toEqual({ open: 0, last: 0 });
      const { conn } = await second.open({ op: Op.DialUnix, path: 'p.sock' });
      await until(() => two.dialed(sock).open === 1, 'the pipe to count');
      expect(two.dialed(sock).last).toBeGreaterThan(0);
      expect(one.dialed(sock).open).toBe(0);
      conn.stream.destroy();
      await until(() => two.dialed(sock).open === 0, 'the pipe to end');
      expect(two.dialed(sock).last).toBeGreaterThan(0);
    } finally {
      srv.close();
    }

    r.agent.retire({ build: 'b', version: 'v', exe_time: 0, pid: 4321 });
    expect(events).toEqual(['hand over to 4321']);
    await r.agent.close();
    expect(events).toEqual(['hand over to 4321', 'closed']);
  });

  // A feature whose end never comes holds the node's exit no longer than
  // the bound; the others end meanwhile, and the log names the one left.
  test('the agent’s close waits for a feature that hangs no longer than its bound', async () => {
    const closed: string[] = [];
    const lines: string[] = [];
    const hangs = defineMachine(defineProtocol('hangs', {}), () => ({ actions: {}, close: () => new Promise<void>(() => {}) }));
    const ends = defineMachine(defineProtocol('ends', {}), () => ({ actions: {}, close: () => void closed.push('ends') }));
    const h = tempHome();
    const dirs = dirsOf(join(h.home, DATA_DIR_NAME));
    makeDirs(dirs);
    const agent = new Agent({ instance: '', dirs, logger: (l) => lines.push(l), features: [hangs, ends], closeMs: 50 });
    try {
      const t0 = performance.now();
      await agent.close();
      expect(performance.now() - t0).toBeLessThan(3000);
      expect(closed).toEqual(['ends']);
      expect(lines).toContain('close: hangs did not end within 0.05 s');
    } finally {
      h.remove();
    }
  });
});

test('a service shares resources only with admitted sessions and drains after its last withdrawal', async () => {
  r = await rig({ client: 'first' });
  const second = r.connect('second');
  const [a, b] = r.agent.liveSessions();
  const seen: string[][] = [];
  let closed = 0;
  const service = defineMachine(defineProtocol('agents', {}), (env) => ({
    actions: {},
    ops: {
      [Op.Detect]: async (conn, _h, ctx) => {
        seen.push(
          env.sessions().map((s) => s.client),
          ctx.sessions().map((s) => s.client),
        );
        await writeLine(conn.stream, { ok: true });
      },
    },
    close() {
      closed++;
    },
  }));
  const { programs } = r.agent;
  const start = (s: AgentSession, digest = 'one') => programs.use(s.packages, service, digest, r!.agent.env('agents'));
  await start(a!);
  await r.session.request({ op: Op.Detect });
  expect((await refusalOf(second.request({ op: Op.Detect }))).code).toBe('unknown_plugin');
  await expect(start(b!, 'two')).rejects.toThrow('conflicting machine service');
  await start(b!);
  await second.request({ op: Op.Detect });
  await programs.release(a!.packages, ['agents']);
  expect(closed).toBe(0);
  await second.request({ op: Op.Detect });
  await programs.release(b!.packages);
  expect(closed).toBe(1);
  expect(seen).toEqual([['first'], ['first'], ['first', 'second'], ['first', 'second'], ['second'], ['second']]);
});

test('withdraw revokes the whole batch before closing and reports every failure', async () => {
  r = await rig();
  const { programs } = r.agent;
  const owner = r.agent.liveSessions()[0]!.packages;
  const closed: string[] = [];
  const remaining: string[][] = [];
  for (const id of ['first', 'second']) {
    const side = defineMachine(defineProtocol(id, {}), () => ({
      actions: {},
      async close() {
        remaining.push([...owner.services.keys()]);
        closed.push(id);
        if (id === 'first') throw Error('failed');
      },
    }));
    await programs.use(owner, side, 'old', r.agent.env(id));
  }
  await expect(programs.release(owner)).rejects.toThrow('first: Error: failed');
  expect(remaining).toEqual([[], []]);
  expect(closed).toEqual(['first', 'second']);
  await programs.use(
    owner,
    defineMachine(defineProtocol('second', {}), () => ({ actions: {} })),
    'new',
    r.agent.env('second'),
  );
  expect(owner.services.get('second')?.digest).toBe('new');
});

test('agent shutdown waits for an in-flight final service cleanup', async () => {
  r = await rig();
  const agent = r.agent;
  const owner = agent.liveSessions()[0]!.packages;
  const closing = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const order: string[] = [];
  await agent.programs.use(
    owner,
    defineMachine(defineProtocol('delayed', {}), () => ({
      actions: {},
      async close() {
        closing.resolve();
        await done.promise;
        order.push('service');
      },
    })),
    'one',
    agent.env('delayed'),
  );
  const release = agent.programs.release(owner);
  await closing.promise;
  const stop = agent.close().then(() => order.push('host'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  done.resolve();
  await Promise.all([release, stop]);
  expect(order).toEqual(['service', 'host']);
});

extended('log rotation includes services added after startup', async () => {
  const h = tempHome();
  const dirs = dirsOf(join(h.home, DATA_DIR_NAME));
  makeDirs(dirs);
  const agent = new Agent({ instance: 'dev', dirs, logger: () => {}, features: [], logCheckMs: 25 });
  const [a, b] = duplexPair();
  const running = agent.serve(a, 'hub', '');
  const file = join(dirs.host, 'dynamic.log');
  try {
    const owner = agent.liveSessions()[0]!.packages;
    await agent.programs.use(
      owner,
      defineMachine(defineProtocol('dynamic', {}), () => ({ actions: {}, logs: [file] })),
      'one',
      agent.env('dynamic'),
    );
    writeFileSync(file, Buffer.alloc((1 << 20) + 1));
    await until(() => statSync(file).size === 0, 'dynamic log rotated');
    expect(statSync(join(dirs.host, 'dynamic.old.log')).size).toBe(1 << 20);
  } finally {
    b.destroy();
    await agent.close();
    await running;
    h.remove();
  }
});

describe('ops this build does not serve', () => {
  test('are refused as an unknown plugin is; an unknown op fails', async () => {
    r = await rig();
    for (const op of [Op.CodeServer, Op.GUI, Op.Detect]) {
      const rep = await refusalOf(r.session.request({ op, action: 'status' }));
      expect(rep.code).toBe('unknown_plugin');
    }
    for (const plugin of ['agents', 'usage', 'chat']) {
      const rep = await refusalOf(r.session.request({ op: Op.Plugin, plugin, action: 'open', params: {} }));
      expect(rep).toEqual({ ok: false, code: 'unknown_plugin', error: `unknown_plugin: unknown plugin "${plugin}"` });
    }
    const rep = await refusalOf(r.session.request({ op: 'nope' as Op }));
    expect(rep.error).toContain('unknown op');
    // The agent still answers.
    expect((await r.session.request({ op: Op.Logs })).ok).toBe(true);
  });
});

const testProto = defineProtocol('t', {
  echo: { params: z.object({ text: z.string() }), result: z.object({ text: z.string() }) },
  big: { params: z.object({ n: z.int() }), result: z.object({ data: z.string() }) },
  fail: { params: z.object({ code: z.string(), detail: z.string().optional() }), result: z.object({}) },
  boom: { params: z.object({}), result: z.object({}) },
  wait: { params: z.object({}), result: z.object({}) },
  pipe: { params: z.object({}), result: z.object({}), stream: true },
});

describe('the plugin op', () => {
  const ended: string[] = [];
  let waitStarted = Promise.withResolvers<void>();
  const side = defineMachine(testProto, () => ({
    actions: {
      echo: (p) => ({ text: p.text }),
      big: (p) => ({ data: 'x'.repeat(p.n) }),
      fail: (p) => {
        throw new Fail(p.code, 400, 'it went wrong', { detail: p.detail });
      },
      boom: () => {
        throw new TypeError('a bug');
      },
      wait: (_, ctx) => {
        waitStarted.resolve();
        return new Promise((res) => {
          ctx.signal.addEventListener('abort', () => {
            ended.push('wait');
            res({});
          });
        });
      },
      pipe: async (_, _ctx, s) => {
        await s.reply();
        const line = await s.reader.line(100);
        await writeLine(s.stream, { got: line });
      },
    },
  }));

  test('params in the header or after it, results inline or after the reply', async () => {
    r = await rig({ features: [side] });
    const call = async (action: string, params: unknown) => {
      const raw = Buffer.from(JSON.stringify(params));
      const h =
        raw.length > MAX_INLINE
          ? { op: Op.Plugin, plugin: 't', action, params_length: raw.length }
          : { op: Op.Plugin, plugin: 't', action, params };
      const { conn, reply } = await r!.session.open(h, { body: raw.length > MAX_INLINE ? raw : undefined });
      let result = reply.plugin;
      if (reply.plugin_length) result = JSON.parse((await conn.reader.exactly(reply.plugin_length)).toString());
      closeStream(conn.stream);
      return result;
    };
    expect(await call('echo', { text: 'hi' })).toEqual({ text: 'hi' });
    const long = 'y'.repeat(MAX_INLINE + 10);
    expect(await call('echo', { text: long })).toEqual({ text: long });
    expect(((await call('big', { n: MAX_INLINE * 2 })) as { data: string }).data.length).toBe(MAX_INLINE * 2);
  });

  test('refusals carry codes; a throwing handler fails its action, not the agent', async () => {
    r = await rig({ features: [side] });
    const ask = (action: string, params: unknown) => refusalOf(r!.session.request({ op: Op.Plugin, plugin: 't', action, params }));
    expect(await ask('fail', { code: 'conflict' })).toEqual({ ok: false, code: 'conflict', error: 'conflict: it went wrong' });
    // What a program said comes as the refusal's detail.
    expect(await ask('fail', { code: 'git_failed', detail: 'fatal: bad\n' })).toEqual({
      ok: false,
      code: 'git_failed',
      error: 'git_failed: it went wrong',
      detail: 'fatal: bad',
    });
    expect((await ask('boom', {})).code).toBe('failed');
    expect((await ask('echo', { text: 7 })).code).toBe('bad_params');
    expect((await ask('nope', {})).code).toBe('bad_params');
    expect((await ask('toString', {})).code).toBe('bad_params');
    expect((await refusalOf(r.session.request({ op: Op.Plugin, plugin: 't' }))).code).toBe('bad_params');
    expect((await r.session.request({ op: Op.Logs })).ok).toBe(true);
  });

  test('an action ends when the hub gives up on it; a streaming one goes on after its reply', async () => {
    r = await rig({ features: [side] });
    waitStarted = Promise.withResolvers<void>();
    const ac = new AbortController();
    const p = r.session.request({ op: Op.Plugin, plugin: 't', action: 'wait', params: {} }, { signal: ac.signal, timeoutMs: 60_000 });
    p.catch(() => {});
    await waitStarted.promise;
    ac.abort();
    await until(() => ended.includes('wait'), 'the action to end');

    const { conn } = await r.session.open({ op: Op.Plugin, plugin: 't', action: 'pipe', params: {} });
    await writeLine(conn.stream, 'ping');
    expect(await readLine(conn.reader)).toEqual({ got: '"ping"' });
    closeStream(conn.stream);
  });
});

describe('the terminal core', () => {
  test('a build that carries herdr-core reports it and installs it from its own copy, checked by its digest', async () => {
    const { gzipSync } = await import('node:zlib');
    const { createHash } = await import('node:crypto');
    const exe = Buffer.from('#!/bin/sh\necho carried\n');
    const digest = createHash('sha256').update(exe).digest('hex');
    r = await rig({ carryHC: () => ({ gz: gzipSync(exe), digest }) });
    const st = await r.session.request({ op: Op.HC, action: 'status' });
    expect(st.hc?.embedded).toBe(digest);
    expect(st.hc?.digest).toBeUndefined();
    expect((await refusalOf(r.session.request({ op: Op.HC, action: 'install-embedded', digest: 'c'.repeat(64) }))).code).toBe('bad_digest');
    const done = await r.session.request({ op: Op.HC, action: 'install-embedded', digest });
    expect(done.hc?.digest).toBe(digest);
    expect(readFileSync(join(r.dirs.host, 'hc', 'herdr-core'))).toEqual(exe);
  });

  test('a build that carries none refuses install-embedded', async () => {
    r = await rig();
    expect((await r.session.request({ op: Op.HC, action: 'status' })).hc?.embedded).toBeUndefined();
    expect((await refusalOf(r.session.request({ op: Op.HC, action: 'install-embedded', digest: 'a'.repeat(64) }))).code).toBe(
      'not_installed',
    );
  });

  test('a start needs the executable the hub expects; status names the session and socket', async () => {
    r = await rig();
    const st = await r.session.request({ op: Op.HC, action: 'status' });
    expect(st.hc?.running).toBe(false);
    expect(st.hc?.socket).toBe(join(r.dirs.run, 'hc.sock'));
    expect(st.hc?.session).toMatch(new RegExp(`^${SLUG}-[0-9a-z_.-]+$`));
    const rep = await refusalOf(r.session.request({ op: Op.HC, action: 'start', digest: 'a'.repeat(64) }));
    expect(rep.code).toBe('not_installed');
    expect(existsSync(join(r.dirs.host, 'hc', 'herdr-core'))).toBe(false);
  });

  test('an install is checked against its digest before it replaces anything', async () => {
    r = await rig();
    const { gzipSync } = await import('node:zlib');
    const { createHash } = await import('node:crypto');
    const exe = Buffer.from('#!/bin/sh\necho "$HC_SESSION $*" >> "\${0%/*}/hc.log"\n');
    const digest = createHash('sha256').update(exe).digest('hex');
    const install = async (d: string) => {
      const { conn } = await r!.session.open({ op: Op.HC, action: 'install', digest: d });
      const cw = new ChunkWriter(conn.stream);
      await cw.write(gzipSync(exe));
      await cw.finish();
      const rep = await readLine<Reply>(new Reader(conn.reader.release()));
      closeStream(conn.stream);
      return rep;
    };
    const bad = await install('b'.repeat(64));
    expect(bad.code).toBe('bad_digest');
    expect(existsSync(join(r.dirs.host, 'hc', 'herdr-core'))).toBe(false);
    const good = await install(digest);
    expect(good.ok).toBe(true);
    expect(good.hc?.digest).toBe(digest);
    expect(statSync(join(r.dirs.host, 'hc', 'herdr-core')).mode & 0o777).toBe(0o700);
    // It runs once it is the one expected, for the instance's session.
    const started = await r.session.request({ op: Op.HC, action: 'start', digest });
    expect(started.ok).toBe(true);
    expect(readFileSync(join(r.dirs.host, 'hc', 'hc.log'), 'utf8')).toContain('server start --json');
    expect(readdirSync(join(r.dirs.host, 'hc')).filter((n) => n.startsWith('.fetch-'))).toEqual([]);
  });
});

describe('through the hub', () => {
  test("the kernel's call runs an action and checks its result by the protocol", async () => {
    const { call } = await import('#kernel/agent.ts');
    const { machineOf } = await import('./testing.ts');
    const proto = defineProtocol('k', { add: { params: z.object({ a: z.int(), b: z.int() }), result: z.object({ sum: z.int() }) } });
    r = await rig({ features: [defineMachine(proto, () => ({ actions: { add: (p) => ({ sum: p.a + p.b }) } }))] });
    expect(await call(machineOf(r.session), proto, 'add', { a: 2, b: 3 })).toEqual({ sum: 5 });
  });
});

describe('one thread for every hub', () => {
  extended('an archive omits a FIFO without waiting for a writer', async () => {
    r = await rig();
    const dir = join(r.home, 'with-fifo');
    mkdirSync(dir);
    writeFileSync(join(dir, 'a.txt'), 'a');
    Bun.spawnSync(['mkfifo', join(dir, 'p')]);
    const { conn } = await r.session.open({ op: Op.FsArchive, paths: [dir] }, { timeoutMs: 5000 });
    let n = 0;
    for (let b = await conn.reader.chunk(); b; b = await conn.reader.chunk()) n += b.length;
    expect(n).toBeGreaterThan(0);
  });
});
