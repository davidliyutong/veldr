import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { duplexPair, PassThrough } from 'node:stream';
import { Op, readLine, writeLine, type Reply } from '#shared/proto/agentproto/index.ts';
import {
  QuicFrameDecoder,
  QuicFrameType,
  QuicMux,
  encodeQuicEvent,
  encodeQuicFrame,
  type QuicCommand,
  type QuicHelperProcess,
  type QuicStdioFrame,
} from '#shared/proto/quicmux.ts';
import { fakeAgent, localSpec, sshSpec, waitFor, type FakeAgent, type FakeAgentOptions } from '../testing.ts';

const flush = () => new Promise<void>((r) => setTimeout(r, 0));
import { Machine, type Dialer, type StreamHandler } from './machine.ts';
import type { State } from './spec.ts';
import { closeStream, Session } from './transport/session.ts';

/** Creates an in-memory connected pair of QuicMux instances (client + server)
 * wired over two cross-connected PassThrough helpers for deterministic tests. */
async function quicMuxPair(): Promise<{ client: QuicMux; server: QuicMux; kill: () => void }> {
  const clientStdin = new PassThrough();
  const clientStdout = new PassThrough();
  const serverStdin = new PassThrough();
  const serverStdout = new PassThrough();
  const clientEmitter = new EventEmitter();
  const serverEmitter = new EventEmitter();

  let dead = false;
  let nextClientStreamId = 0;
  let nextServerStreamId = 1;

  const wireSide = (fromStdin: PassThrough, toOwnStdout: PassThrough, toPeerStdout: PassThrough, allocStreamId: () => number) => {
    const dec = new QuicFrameDecoder();
    fromStdin.on('data', (chunk: Buffer) => {
      if (dead) return;
      dec.push(chunk, (frame: QuicStdioFrame) => {
        if (dead) return;
        if (frame.type === QuicFrameType.Cmd) {
          const cmd = JSON.parse(Buffer.from(frame.body).toString('utf8')) as QuicCommand;
          if (cmd.op === 'listen') {
            toOwnStdout.write(encodeQuicEvent({ event: 'listening', port: 40000, addr: '127.0.0.1:40000', spkiSha256: 'b'.repeat(64) }));
          } else if (cmd.op === 'dial') {
            toOwnStdout.write(encodeQuicEvent({ event: 'connected', remoteAddr: '127.0.0.1:40000' }));
            toPeerStdout.write(encodeQuicEvent({ event: 'connected', remoteAddr: '127.0.0.1:50000' }));
          } else if (cmd.op === 'openStream') {
            const streamId = allocStreamId();
            toOwnStdout.write(encodeQuicEvent({ event: 'streamOpened', reqId: cmd.reqId, streamId, initiator: 'local' }));
            toPeerStdout.write(encodeQuicEvent({ event: 'streamOpened', streamId, initiator: 'remote' }));
          } else if (cmd.op === 'shutdown' || cmd.op === 'close') {
            dead = true;
            toPeerStdout.write(encodeQuicEvent({ event: 'closed', reason: 'peer_closed' }));
            toOwnStdout.end();
            toPeerStdout.end();
          }
        } else {
          // STREAM_DATA, STREAM_FIN, STREAM_RESET, STREAM_CREDIT forward directly to peer
          toPeerStdout.write(encodeQuicFrame(frame));
        }
      });
    });
  };

  wireSide(clientStdin, clientStdout, serverStdout, () => {
    const id = nextClientStreamId;
    nextClientStreamId += 4;
    return id;
  });
  wireSide(serverStdin, serverStdout, clientStdout, () => {
    const id = nextServerStreamId;
    nextServerStreamId += 4;
    return id;
  });

  const clientProc: QuicHelperProcess = {
    stdin: clientStdin,
    stdout: clientStdout,
    kill: () => true,
    on: (ev, fn) => clientEmitter.on(ev, fn as (...args: unknown[]) => void),
  };
  const serverProc: QuicHelperProcess = {
    stdin: serverStdin,
    stdout: serverStdout,
    kill: () => true,
    on: (ev, fn) => serverEmitter.on(ev, fn as (...args: unknown[]) => void),
  };

  const client = new QuicMux({ process: clientProc, shutdownGraceMs: 0 });
  const server = new QuicMux({ process: serverProc, shutdownGraceMs: 0 });

  clientStdout.write(encodeQuicEvent({ event: 'ready', version: 1, spkiSha256: 'a'.repeat(64) }));
  serverStdout.write(encodeQuicEvent({ event: 'ready', version: 1, spkiSha256: 'b'.repeat(64) }));
  await Promise.all([client.start(), server.start()]);

  const listening = await server.listen({ peerSpkiSha256: 'a'.repeat(64), token: 'tok' });
  await Promise.all([client.dial({ addr: listening.addr, peerSpkiSha256: 'b'.repeat(64), token: 'tok' }), listening.connected]);

  return {
    client,
    server,
    kill() {
      if (dead) return;
      dead = true;
      clientStdout.write(encodeQuicEvent({ event: 'closed', reason: 'network_drop' }));
      serverStdout.write(encodeQuicEvent({ event: 'closed', reason: 'network_drop' }));
      clientStdout.end();
      serverStdout.end();
    },
  };
}

async function makeAgent(kind: 'yamux' | 'quic', o: FakeAgentOptions = {}): Promise<FakeAgent> {
  return fakeAgent(o, kind === 'quic' ? await quicMuxPair() : undefined);
}

describe('Session with StreamMux', () => {
  test('exposes transport kind and suppresses lost when marked superseded', async () => {
    // Yamux session over raw Duplex
    const [a, b] = duplexPair();
    let yamuxLost = 0;
    let yamuxClosed = 0;
    const ys = new Session(
      a,
      () => void yamuxClosed++,
      () => void yamuxLost++,
    );
    expect(ys.transport).toBe('yamux');
    expect(ys.retired.aborted).toBe(false);
    ys.suppressLost();
    expect(ys.retired.aborted).toBe(true);
    b.destroy();
    await ys.done();
    expect(yamuxLost).toBe(0);
    expect(yamuxClosed).toBe(1);

    // QUIC session over StreamMux
    const { client } = await quicMuxPair();
    const qs = new Session(client);
    expect(qs.transport).toBe('quic');
    qs.close();
    await qs.done();
  });
});

describe('Machine transport state & hitless upgradeSession', () => {
  test('reports transport "local" for local machines and "yamux" for SSH machines', async () => {
    const localAgent = await makeAgent('yamux');
    const localMachine = new Machine(localSpec(), {
      dial: async () => ({ session: localAgent.session, platform: 'test/test' }),
      logger: () => {},
      publish: () => {},
      streams: () => undefined,
      localSupported: true,
    });
    const ac1 = new AbortController();
    const run1 = localMachine.run(ac1.signal);
    await waitFor('local ready', () => localMachine.ready);
    expect(localMachine.state().transport).toBe('local');
    ac1.abort();
    await run1;

    const sshAgent = await makeAgent('yamux');
    const sshMachine = new Machine(sshSpec('gpu'), {
      dial: async () => ({ session: sshAgent.session, platform: 'linux/amd64' }),
      logger: () => {},
      publish: () => {},
      streams: () => undefined,
      localSupported: true,
    });
    const ac2 = new AbortController();
    const run2 = sshMachine.run(ac2.signal);
    await waitFor('ssh ready', () => sshMachine.ready);
    expect(sshMachine.state().transport).toBe('yamux');
    ac2.abort();
    await run2;
  });

  test('upgradeSession performs hitless handoff: in-flight drains, new streams use QUIC, transport flips, old close does not drop, QUIC drop reconnects', async () => {
    let dialCount = 0;
    let yamuxLost = 0;
    const yamuxAgents: FakeAgent[] = [];
    let releaseInflight!: () => void;
    const inflightGate = new Promise<void>((r) => (releaseInflight = r));

    const dial: Dialer = async () => {
      dialCount++;
      const idx = dialCount;
      const agent = await makeAgent('yamux', {
        lost: () => {
          if (idx === 1) yamuxLost++;
        },
        serve: async (h, conn) => {
          if (h.op === Op.Plugin && h.action === 'slow') {
            await writeLine(conn.stream, { ok: true, plugin: 'started-on-yamux' } satisfies Reply);
            await inflightGate;
            conn.stream.end('INFLIGHT-DONE');
            return;
          }
          await writeLine(conn.stream, { ok: true, plugin: `yamux-${idx}` } satisfies Reply);
          conn.reader.release();
          closeStream(conn.stream);
        },
      });
      yamuxAgents.push(agent);
      return { session: agent.session, platform: 'linux/amd64' };
    };

    const states: State[] = [];
    const logs: string[] = [];
    const agentOpened: Array<{ machine: string; op: string; action?: string }> = [];
    const handler: StreamHandler = (mc, conn, h) => {
      agentOpened.push({ machine: mc.id, op: h.op, action: h.action });
      void writeLine(conn.stream, { ok: true, plugin: 'hub-ack' } satisfies Reply).then(() => closeStream(conn.stream));
    };

    const m = new Machine(sshSpec('gpu'), {
      dial,
      logger: (l) => void logs.push(l),
      publish: (st) => void states.push(st),
      streams: () => handler,
      localSupported: true,
      timing: { drainGraceMs: 20, sessionRetryMs: 15, backoffMinMs: 15 },
    });

    // Rejects upgrade before machine is ready
    const prematureQuic = await makeAgent('quic');
    expect(m.upgradeSession(prematureQuic.session)).toBe(false);
    prematureQuic.session.close();

    const ac = new AbortController();
    const done = m.run(ac.signal);
    await waitFor('initial yamux ready', () => m.ready);
    expect(m.state().transport).toBe('yamux');
    expect(dialCount).toBe(1);

    // Rejects upgrade to an already closed session or to itself
    expect(m.upgradeSession(m.live())).toBe(false);
    expect(m.upgradeSession(prematureQuic.session)).toBe(false);

    // Start an in-flight stream on the initial Yamux session BEFORE upgrading
    const inflight = await m.open({ op: Op.Plugin, plugin: 'p', action: 'slow' });
    expect(inflight.reply.plugin).toBe('started-on-yamux');

    // Prepare upgraded QUIC session wired to fake agent
    const quicAgent = await makeAgent('quic', {
      serve: async (_h, conn) => {
        await writeLine(conn.stream, { ok: true, plugin: 'served-over-quic' } satisfies Reply);
        conn.reader.release();
        closeStream(conn.stream);
      },
    });

    // Clear recorded states so we can prove status NEVER leaves 'ready' during upgrade + drain
    states.length = 0;

    expect(m.upgradeSession(quicAgent.session)).toBe(true);
    expect(m.ready).toBe(true);
    expect(m.live()).toBe(quicAgent.session);
    expect(m.state().transport).toBe('quic');

    // New requests immediately go over the upgraded QUIC session
    const rep = await m.request({ op: Op.Plugin, plugin: 'p', action: 'fast' });
    expect(rep.plugin).toBe('served-over-quic');

    // Agent-opened streams on the upgraded QUIC session are served by Machine
    const rev = await quicAgent.open({ op: Op.Plugin, plugin: 'p', action: 'from-quic' });
    expect(await readLine<Reply>(rev.reader)).toEqual({ ok: true, plugin: 'hub-ack' });
    expect(agentOpened).toEqual([{ machine: 'gpu', op: Op.Plugin, action: 'from-quic' }]);

    // In-flight stream on the superseded Yamux session still finishes cleanly during drainGraceMs!
    expect(yamuxAgents[0]!.session.closed).toBe(false);
    expect(yamuxAgents[0]!.session.retired.aborted).toBe(true);
    expect(m.live().retired.aborted).toBe(false);
    releaseInflight();
    expect((await inflight.conn.reader.exactly(13)).toString()).toBe('INFLIGHT-DONE');
    inflight.conn.reader.release();
    closeStream(inflight.conn.stream);

    // Wait for drainGraceMs to close the old Yamux session -> machine stays ready on QUIC!
    await yamuxAgents[0]!.session.done();
    await flush();
    await flush();
    expect(m.ready).toBe(true);
    expect(m.state().transport).toBe('quic');
    expect(m.live()).toBe(quicAgent.session);
    expect(dialCount).toBe(1); // no reconnect triggered!
    expect(yamuxLost).toBe(0); // superseded session's lost callback did not run!
    expect(states.length).toBeGreaterThanOrEqual(1);
    expect(states.every((s) => s.status === 'ready')).toBe(true);
    expect(logs).toContain('machine gpu: upgraded transport to quic');

    // Now simulate the upgraded QUIC session dropping unexpectedly -> clean reconnect back to SSH+Yamux!
    quicAgent.kill();
    await waitFor('reconnected on yamux', () => dialCount === 2 && m.ready && m.state().transport === 'yamux');
    expect(m.live()).toBe(yamuxAgents[1]!.session);
    const afterReconnect = await m.request({ op: Op.Plugin, plugin: 'p', action: 'after' });
    expect(afterReconnect.plugin).toBe('yamux-2');

    ac.abort();
    await done;
  });

  test('reconnect moves a ready machine to a new session without leaving ready, and a failed dial keeps the current one', async () => {
    const agents: FakeAgent[] = [];
    let dials = 0;
    let refuse = false;
    const dial: Dialer = async () => {
      dials++;
      if (refuse) throw new Error('unreachable');
      const agent = await makeAgent('yamux');
      agents.push(agent);
      return { session: agent.session, platform: 'linux/amd64' };
    };
    const states: State[] = [];
    const logs: string[] = [];
    const m = new Machine(sshSpec('gpu'), {
      dial,
      logger: (l) => void logs.push(l),
      publish: (st) => void states.push(st),
      streams: () => undefined,
      localSupported: true,
      timing: { drainGraceMs: 20 },
    });
    expect(m.reconnect()).toBe(false);
    const ac = new AbortController();
    const done = m.run(ac.signal);
    await waitFor('ready', () => m.ready);
    // On QUIC, as after an upgrade: the new session is the dial's (yamux).
    const quic = await makeAgent('quic');
    expect(m.upgradeSession(quic.session)).toBe(true);
    states.length = 0;

    expect(m.reconnect()).toBe(true);
    expect(m.state().reconnect).toBe('running');
    expect(m.reconnect()).toBe(false);
    await waitFor('moved to the new session', () => m.live() === agents[1]?.session);
    expect(m.state().transport).toBe('yamux');
    expect(m.state().reconnect).toBeUndefined();
    await quic.session.done();
    expect(m.ready).toBe(true);
    expect(states.every((s) => s.status === 'ready')).toBe(true);
    expect(logs).toContain('machine gpu: reconnected');

    refuse = true;
    expect(m.reconnect()).toBe(true);
    await waitFor('the dial failed', () => logs.some((l) => l.includes('asked to reconnect; connecting again failed')));
    expect(dials).toBe(3);
    expect(m.state().reconnect).toBe('failed');
    expect(m.ready).toBe(true);
    expect(m.live()).toBe(agents[1]!.session);
    expect(states.every((s) => s.status === 'ready')).toBe(true);

    ac.abort();
    await done;
  });

  test('a session upgraded while a reconnect waits for the new node is closed once the reconnect replaces it', async () => {
    let answer!: () => void;
    const answered = new Promise<void>((r) => (answer = r));
    let greeting = false;
    const agents: FakeAgent[] = [];
    const m = new Machine(sshSpec('gpu'), {
      dial: async () => {
        const agent = await makeAgent('yamux');
        if (agents.push(agent) === 2) {
          const request = agent.session.request.bind(agent.session);
          agent.session.request = async (...args) => {
            greeting = true;
            await answered;
            return request(...args);
          };
        }
        return { session: agent.session, platform: 'linux/amd64' };
      },
      logger: () => {},
      publish: () => {},
      streams: () => undefined,
      localSupported: true,
      timing: { drainGraceMs: 20 },
    });
    const ac = new AbortController();
    const done = m.run(ac.signal);
    await waitFor('ready', () => m.ready);
    expect(m.reconnect()).toBe(true);
    await waitFor('the new node is asked', () => greeting);
    const quic = await makeAgent('quic');
    expect(m.upgradeSession(quic.session)).toBe(true);
    answer();
    await waitFor('reconnected', () => m.live() === agents[1]!.session);
    await waitFor('the replaced sessions closed', () => quic.session.closed && agents[0]!.session.closed);
    expect(m.ready).toBe(true);
    expect(agents[1]!.session.closed).toBe(false);
    ac.abort();
    await done;
  });

  test('old session dying early during drainGraceMs suppresses lost and keeps upgraded session ready', async () => {
    let oldLost = 0;
    let dialCount = 0;
    let firstAgent!: FakeAgent;
    const m = new Machine(sshSpec('box'), {
      dial: async () => {
        dialCount++;
        const a = await makeAgent('yamux', {
          lost: () => void oldLost++,
        });
        if (dialCount === 1) firstAgent = a;
        return { session: a.session, platform: 'linux/amd64' };
      },
      logger: () => {},
      publish: () => {},
      streams: () => undefined,
      localSupported: true,
      timing: { drainGraceMs: 5000, sessionRetryMs: 15 },
    });

    const ac = new AbortController();
    const done = m.run(ac.signal);
    await waitFor('ready', () => m.ready);

    const quicAgent = await makeAgent('quic', {
      serve: async (_h, conn) => {
        await writeLine(conn.stream, { ok: true, plugin: 'quic-ok' } satisfies Reply);
        conn.reader.release();
        closeStream(conn.stream);
      },
    });
    expect(m.upgradeSession(quicAgent.session)).toBe(true);

    // Kill the old Yamux connection immediately before drainGraceMs expires
    firstAgent.kill();
    await firstAgent.session.done();
    await flush();
    await flush();

    // Old lost callback stayed suppressed, no reconnect occurred, machine still ready on QUIC
    expect(oldLost).toBe(0);
    expect(dialCount).toBe(1);
    expect(m.ready).toBe(true);
    expect(m.state().transport).toBe('quic');
    expect((await m.request({ op: Op.Plugin, plugin: 'p' })).plugin).toBe('quic-ok');

    // Aborting run() immediately closes the upgraded session cleanly
    ac.abort();
    await done;
    expect(quicAgent.session.closed).toBe(true);
  });

  test('aborting Machine.run() closes still-draining superseded sessions immediately', async () => {
    let firstAgent!: FakeAgent;
    const m = new Machine(sshSpec('box'), {
      dial: async () => {
        firstAgent = await makeAgent('yamux');
        return { session: firstAgent.session, platform: 'linux/amd64' };
      },
      logger: () => {},
      publish: () => {},
      streams: () => undefined,
      localSupported: true,
      timing: { drainGraceMs: 60_000 },
    });

    const ac = new AbortController();
    const done = m.run(ac.signal);
    await waitFor('ready', () => m.ready);

    const quicAgent = await makeAgent('quic');
    expect(m.upgradeSession(quicAgent.session)).toBe(true);
    expect(firstAgent.session.closed).toBe(false);

    ac.abort();
    await done;
    expect(quicAgent.session.closed).toBe(true);
    expect(firstAgent.session.closed).toBe(true);
  });
});
