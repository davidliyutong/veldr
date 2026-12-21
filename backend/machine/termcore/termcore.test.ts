import screenVectors from '../../../spec/vectors/terminal-screen.json';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { DatabaseSync } from 'node:sqlite';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { posix } from 'node:path';
import { duplexPair } from 'node:stream';
import { HOLDER_BUILD_TIMEOUT_MS, testHolder } from '#shared/testdata/ptyHolder.ts';
import type { Dirs } from '#shared/host/hostdirs.ts';
import { Reader } from '#shared/lib/streamio.ts';
import { extended } from '#shared/testdata/extended.ts';
import { Op, readLine, writeLine, type Header, type Reply } from '#shared/proto/agentproto/index.ts';
import { Conn, HCError, probe, type Hello, type Notification, type Terminal } from '#shared/proto/hc/index.ts';
import { FrameKind, Checkpoint, CURSOR_BYTES, type SyncKind } from '../../../packages/hub-contract/src/terminal.ts';
import { WINDOW } from '#shared/proto/hc/wire.ts';
import { Session as Yamux, closeStream } from '#shared/proto/yamux.ts';
import { TerminalCore } from '../core.ts';
import { serveHC } from '../coreop.ts';
import { FakeCore } from '../testdata/fakehc.ts';
import { OutputWindow } from './output.ts';
import { EventBus } from './events.ts';
import { execInHolder, exitRecordPath, exitReservationPath } from './holder.ts';
import { InternalCoreServer } from './server.ts';
import { VtTracker, sameForeground } from './vt.ts';

function makeDirs(root: string, name: string): Dirs {
  const home = posix.join(root, name);
  const base = posix.join(home, '.state');
  const host = posix.join(base, 'h');
  const run = posix.join(root, `r-${name}`);
  for (const d of [home, base, host, run]) mkdirSync(d, { recursive: true, mode: 0o700 });
  return { home, base, host, run };
}

async function dialCore(sockPath: string): Promise<{ conn: Conn; hello: Hello }> {
  const sock = connect(sockPath);
  sock.on('error', () => {});
  await new Promise<void>((res, rej) => {
    sock.once('connect', res);
    sock.once('error', rej);
  });
  return Conn.dial(sock, AbortSignal.timeout(5000));
}

async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await Bun.sleep(25);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
}

async function nextMatchingEvent(
  events: { recv(sig?: AbortSignal): Promise<Notification> },
  pred: (n: Notification) => boolean,
  timeoutMs = 5000,
): Promise<Notification> {
  const sig = AbortSignal.timeout(timeoutMs);
  for (;;) {
    const n = await events.recv(sig);
    if (pred(n)) return n;
  }
}

async function callServeHC(hc: TerminalCore, header: Header): Promise<Reply> {
  const [a, b] = duplexPair();
  const client = new Yamux(a, true);
  const server = new Yamux(b, false);
  const srvTask = (async () => {
    const st = await server.accept();
    const reader = new Reader(st);
    const h = await readLine<Header>(reader);
    await serveHC({ stream: st, reader }, h, hc, AbortSignal.timeout(10_000));
    reader.release();
    closeStream(st);
  })();
  try {
    const st = await client.open();
    const reader = new Reader(st);
    await writeLine(st, header);
    const rep = await readLine<Reply>(reader);
    reader.release();
    closeStream(st);
    await srvTask;
    return rep;
  } finally {
    client.close();
    server.close();
  }
}

describe('termcore units', () => {
  test('unit: VtTracker OSC 7/7501 & EventBus missed-snapshot overflow recovery', () => {
    const vt = new VtTracker(40, 5);
    const goB64 = Buffer.from('go').toString('base64');
    const d1 = vt.feed(Buffer.from(`hello\r\n\x1b]7;file://host/tmp/my%20dir\x07\x1b]7501;state=working:msg=${goB64}\x1b\\`));
    expect(d1.cwdChanged).toBe('/tmp/my dir');
    expect(d1.statusChanged?.status).toEqual({ state: 'working', msg: 'go' });
    const d2 = vt.feed(Buffer.from('\x1b]7501;state=clear\x07'));
    expect(d2.statusChanged?.status).toBeNull();
    expect(d2.statusChanged?.reported).toBe(true);
    expect(d2.statusChanged?.turn).toBe(1);

    // EventBus overflow collapses queued events into a `missed` snapshot once credit returns.
    const frames: string[] = [];
    const snapTerm = { address: 't1', state: 'live', argv: null, cwd: '/', cols: 80, rows: 24, created_ms: 1, labels: {}, screen: '' };
    const bus = new EventBus({ maxQueueItems: 2, heartbeatMs: 0, snapshot: () => [snapTerm] });
    const { sub } = bus.subscribe({}, { writeData: (b) => frames.push(b.toString('utf8')), isOpen: () => true });
    // Drain initial credit window so subsequent events queue and overflow.
    const bigPayload = 'x'.repeat(WINDOW);
    bus.emit({ type: 'updated', terminal: 't1', data: bigPayload, record: snapTerm });
    bus.emit({ type: 'updated', terminal: 't1', data: 'a', record: snapTerm });
    bus.emit({ type: 'updated', terminal: 't1', data: 'b', record: snapTerm });
    bus.emit({ type: 'updated', terminal: 't1', data: 'c', record: snapTerm });
    frames.length = 0;
    sub.addCredit(WINDOW);
    const joined = frames.join('');
    expect(joined).toContain('"method":"missed"');
    expect(joined).toContain('"address":"t1"');
    sub.close();
  });

  test('unit: sameForeground compares argv element-by-element alongside pid, name and cwd', () => {
    const base = { pid: 42, name: 'sh', argv: ['/bin/sh', '-c', 'exec /tmp/claude'], cwd: '/tmp' };
    expect(sameForeground(null, null)).toBe(true);
    expect(sameForeground(base, null)).toBe(false);
    expect(sameForeground(base, { ...base, argv: ['/bin/sh', '-c', 'exec /tmp/claude'] })).toBe(true);
    expect(sameForeground(base, { ...base, argv: ['/bin/sh', '/tmp/claude'] })).toBe(false);
    expect(sameForeground(base, { ...base, argv: ['/bin/sh', '-c', 'exec /tmp/codex'] })).toBe(false);
    expect(sameForeground(base, { ...base, argv: null })).toBe(false);
    expect(sameForeground({ ...base, argv: null }, { ...base, argv: null })).toBe(true);
    expect(sameForeground({ ...base, argv: [] }, { ...base, argv: null })).toBe(false);
    expect(sameForeground(base, { ...base, pid: 43 })).toBe(false);
    expect(sameForeground(base, { ...base, name: 'bash' })).toBe(false);
    expect(sameForeground(base, { ...base, cwd: '/var' })).toBe(false);
  });

  test('unit: pre-registration SQLITE_FULL rejects terminal.run with no_space without spawning any holder, while runtime OSC persistence never crashes node', async () => {
    if (process.platform === 'win32') return;
    // Generate a genuine node:sqlite SQLITE_FULL error (errcode 13).
    const mem = new DatabaseSync(':memory:');
    mem.exec('PRAGMA page_size = 1024; PRAGMA max_page_count = 2; CREATE TABLE t(x TEXT);');
    let realSqliteFull: unknown;
    try {
      mem.prepare('INSERT INTO t VALUES (?)').run('x'.repeat(32768));
    } catch (e) {
      realSqliteFull = e;
    } finally {
      mem.close();
    }
    expect(realSqliteFull).toBeDefined();

    const root = mkdtempSync('/tmp/tc-full-');
    const logs: string[] = [];
    const dirs = makeDirs(root, 'u');
    const core = new InternalCoreServer({
      dirs,
      session: 'sess-full',
      ptyHolderBin: posix.join(root, 'never-invoked-holder'),
      heartbeatMs: 0,
      foregroundPollMs: 0,
      logger: (line) => logs.push(line),
    });
    try {
      await core.start();
      const internal = core as unknown as {
        store: { upsertTerminal: (rec: unknown) => void };
        terminals: Map<
          string,
          {
            meta: { title: string; cwd: string; address: string; sock_path: string; state: string };
            vt: VtTracker;
            output: OutputWindow;
            streams: Set<unknown>;
            lastSeq: bigint;
          }
        >;
        handleHolderData: (term: unknown, raw: Uint8Array, seq: bigint) => void;
        ptyDir: string;
      };
      const origUpsert = internal.store.upsertTerminal.bind(internal.store);
      internal.store.upsertTerminal = () => {
        throw realSqliteFull;
      };

      // 1. Pre-registration failure rejects terminal.run with no_space and spawns ZERO holders.
      const { conn } = await dialCore(core.socketPath);
      try {
        let err: unknown;
        try {
          await conn.call('terminal.run', { argv: ['/bin/sh'], cwd: dirs.home });
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(HCError);
        expect((err as HCError).kind).toBe('no_space');
        expect(existsSync(internal.ptyDir) ? readdirSync(internal.ptyDir) : []).toEqual([]);
      } finally {
        conn.close();
      }

      // 2. Runtime OSC title & cwd update hitting real SQLITE_FULL does NOT throw,
      //    preserves in-memory state, and emits a rate-limited log warning.
      const fakeTerm = {
        meta: {
          address: 't99',
          name: '',
          state: 'live',
          sock_path: posix.join(internal.ptyDir, 't99.sock'),
          argv: ['/bin/sh'],
          cwd: '/tmp',
          title: '',
          cols: 80,
          rows: 24,
          pid: 12345,
          created_ms: Date.now(),
          finished_ms: null,
          reason: null,
          exit_code: null,
          signal: null,
          parent: null,
          labels: {},
          keep: false,
        },
        vt: new VtTracker(80, 24),
        output: new OutputWindow(),
        streams: new Set(),
        lastSeq: 0n,
      };
      expect(() =>
        internal.handleHolderData(fakeTerm, Buffer.from('\x1b]2;NewTitle\x07\x1b]7;file://host/tmp/newcwd\x07'), 48n),
      ).not.toThrow();
      expect(fakeTerm.meta.title).toBe('NewTitle');
      expect(fakeTerm.meta.cwd).toBe('/tmp/newcwd');
      expect(logs.some((l) => l.includes('no_space'))).toBe(true);

      // Restore store and verify a second server adoption stops zero terminals.
      internal.store.upsertTerminal = origUpsert;
      await core.stop({ killTerminals: false });
      const core2 = new InternalCoreServer({
        dirs,
        session: 'sess-full',
        ptyHolderBin: posix.join(root, 'never-invoked-holder'),
        heartbeatMs: 0,
        foregroundPollMs: 0,
      });
      await core2.start();
      const { conn: conn2 } = await dialCore(core2.socketPath);
      try {
        const list = await conn2.call<{ terminals: Terminal[] }>('terminal.list', {});
        expect(list.terminals).toEqual([]);
      } finally {
        conn2.close();
        await core2.stop({ killTerminals: true });
      }
    } finally {
      await core.stop({ killTerminals: true }).catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!process.env.EXTENDED_TESTS || process.platform === 'win32')('InternalCoreServer', () => {
  let tmpRoot = '';
  let holderBin = '';
  let caseSeq = 0;
  const cleanupCores: InternalCoreServer[] = [];
  const cleanupTcs: TerminalCore[] = [];

  const nextDirs = (tag: string): Dirs => makeDirs(tmpRoot, `${tag}${++caseSeq}`);

  beforeAll(() => {
    // Keep unix socket paths short (macOS sun_path max is 104 bytes).
    tmpRoot = mkdtempSync('/tmp/tc-');
    holderBin = testHolder(tmpRoot);
  }, HOLDER_BUILD_TIMEOUT_MS);

  afterEach(async () => {
    for (const c of cleanupCores.splice(0)) await c.stop({ killTerminals: true }).catch(() => {});
    for (const tc of cleanupTcs.splice(0)) await tc.internal.stop().catch(() => {});
  });

  afterAll(() => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('1. handshake Hello, doc.set / doc.get + CAS conflict + doc subscription event, templates.list', async () => {
    const dirs = nextDirs('h');
    const core = new InternalCoreServer({ dirs, session: 'sess-doc', ptyHolderBin: holderBin, heartbeatMs: 0 });
    cleanupCores.push(core);
    await core.start();

    expect(statSync(core.socketPath).mode & 0o777).toBe(0o600);
    expect(statSync(core.dbPath).mode & 0o777).toBe(0o600);

    // Probe (unframed handshake) reports internal version and closes cleanly.
    const probeSock = connect(core.socketPath);
    await new Promise<void>((r) => probeSock.once('connect', r));
    const probed = await probe(probeSock, AbortSignal.timeout(5000));
    expect(probed.generation).toBe(1);
    expect(probed.version.startsWith('internal-')).toBe(true);
    expect(probed.framed).toBe(false);
    expect(probed.core.name).toBe('sess-doc');
    expect(probed.features).toEqual(['paint_end', 'internal', 'vt_snapshot']);

    const { conn, hello } = await dialCore(core.socketPath);
    try {
      expect(hello.framed).toBe(true);
      expect(hello.core.id).toBe(core.id);
      expect(hello.methods).toContain('terminal.run');
      expect(hello.methods).toContain('doc.set');

      // templates.list returns []
      expect(await conn.call('templates.list')).toEqual([]);

      // doc.get on absent doc -> version 0, value null
      expect(await conn.call('doc.get', { name: 'layout' })).toEqual({ name: 'layout', version: 0, value: null });

      const { events, subscribed } = await conn.subscribe({ docs: ['layout'] });
      expect(subscribed.terminals).toEqual([]);

      // doc.set version 0 -> version 1 + doc subscription notification
      expect(await conn.call('doc.set', { name: 'layout', value: { v: 2, workspaces: [] }, version: 0 })).toEqual({
        name: 'layout',
        version: 1,
      });
      const ev = await nextMatchingEvent(events, (n) => n.type === 'doc');
      expect(ev.terminal).toBe('');
      expect(ev.data).toEqual({ name: 'layout', version: 1 });

      // doc.get reads persisted value
      expect(await conn.call('doc.get', { name: 'layout' })).toEqual({
        name: 'layout',
        version: 1,
        value: { v: 2, workspaces: [] },
      });

      // Stale CAS version fails with conflict
      const err = await conn.call('doc.set', { name: 'layout', value: { v: 3 }, version: 0 }).catch((e) => e);
      expect(err).toBeInstanceOf(HCError);
      expect((err as HCError).kind).toBe('conflict');

      events.close();
    } finally {
      conn.close();
    }
  });

  test('2. terminal.run, list, get, label, keep, read, OSC 0 title & OSC 7501 status + events.subscribe', async () => {
    const dirs = nextDirs('r');
    const core = new InternalCoreServer({ dirs, session: 'sess-run', ptyHolderBin: holderBin, heartbeatMs: 0, foregroundPollMs: 50 });
    cleanupCores.push(core);
    await core.start();

    const { conn } = await dialCore(core.socketPath);
    try {
      const { events } = await conn.subscribe({});

      const created = await conn.call<Terminal>('terminal.run', {
        argv: ['/bin/sh'],
        cwd: dirs.home,
        name: 'work-sh',
        labels: { app: 'demo' },
        size: { cols: 80, rows: 24 },
      });
      expect(created.address).toBe('t1');
      expect(created.name).toBe('work-sh');
      expect(created.state).toBe('live');
      expect(created.pid).toBeGreaterThan(0);

      const createdEv = await nextMatchingEvent(events, (n) => n.type === 'created' && n.terminal === 't1');
      expect((createdEv.data as Terminal).address).toBe('t1');

      // Duplicate live name is refused with name_taken.
      const dupErr = await conn.call('terminal.run', { argv: ['/bin/sh'], name: 'work-sh' }).catch((e) => e);
      expect((dupErr as HCError).kind).toBe('name_taken');

      // list, get, label, keep
      const listRes = await conn.call<{ terminals: Terminal[] }>('terminal.list');
      expect(listRes.terminals.map((t) => t.address)).toEqual(['t1']);

      const got = await conn.call<Terminal>('terminal.get', { terminal: 'work-sh' });
      expect(got.address).toBe('t1');
      expect(got.foreground?.pid).toBeGreaterThan(0);

      const labeled = await conn.call<Terminal>('terminal.label', { terminal: 't1', labels: { role: 'build', app: '' } });
      expect(labeled.labels).toEqual({ role: 'build' });
      await nextMatchingEvent(events, (n) => n.type === 'labels' && n.terminal === 't1');

      const kept = await conn.call<Terminal>('terminal.keep', { terminal: 't1', keep: true });
      expect(kept.keep).toBe(true);
      await nextMatchingEvent(events, (n) => n.type === 'keep' && n.terminal === 't1');

      // Attach and emit visible output, OSC 0 title, and OSC 7501 status transitions.
      // Emit working and wait for its event before emitting done: a PTY may coalesce
      // back-to-back writes into a single DATA chunk, and VtTracker.feed emits only
      // the final status snapshot of a chunk.
      const { stream } = await conn.attach({ terminal: 't1', cols: 80, rows: 24 });
      const compilingB64 = Buffer.from('compiling').toString('base64');
      const readyB64 = Buffer.from('ready').toString('base64');
      stream.write(
        Buffer.from(
          'printf "SCREEN_MARKER_42\\n"\n' +
            'printf "\\033]0;MyBuildTitle\\007"\n' +
            `printf "\\033]7501;state=working:app=agent:msg=${compilingB64}:progress=50\\033\\\\"\n`,
        ),
      );

      const titleEv = await nextMatchingEvent(events, (n) => n.type === 'title' && n.terminal === 't1');
      expect(titleEv.data).toEqual({ title: 'MyBuildTitle' });

      const statusWorking = await nextMatchingEvent(
        events,
        (n) => n.type === 'status' && n.terminal === 't1' && (n.data as { status?: { state?: string } })?.status?.state === 'working',
      );
      expect(
        (statusWorking.data as { status: { state: string; app: string; msg: string; progress: number }; reported: boolean }).status,
      ).toEqual({
        state: 'working',
        app: 'agent',
        msg: 'compiling',
        progress: 50,
      });

      stream.write(Buffer.from(`printf "\\033]7501;state=done:app=agent:msg=${readyB64}\\033\\\\"\n`));

      const statusDone = await nextMatchingEvent(
        events,
        (n) => n.type === 'status' && n.terminal === 't1' && (n.data as { status?: { state?: string } })?.status?.state === 'done',
      );
      expect((statusDone.data as { status: { msg: string }; turn: number; reported: boolean }).status.msg).toBe('ready');
      expect((statusDone.data as { turn: number; reported: boolean }).turn).toBe(1);
      expect((statusDone.data as { reported: boolean }).reported).toBe(true);

      await waitFor(
        async () => {
          const rd = await conn.call<{ text: string }>('terminal.read', { terminal: 't1' });
          return rd.text.includes('SCREEN_MARKER_42');
        },
        5000,
        'terminal.read SCREEN_MARKER_42',
      );

      const finalRec = await conn.call<Terminal>('terminal.get', { terminal: 't1' });
      expect(finalRec.title).toBe('MyBuildTitle');
      expect(finalRec.status?.state).toBe('done');
      expect(finalRec.turn).toBe(1);

      // A child process that leaves OSC 7501 working status behind clears when
      // returning to the root interactive shell.
      const stopChild = posix.join(dirs.home, 'stop-child');
      stream.write(
        Buffer.from(
          `/bin/sh -c 'printf "\\033]7501;state=working:app=codex\\033\\\\"; while [ ! -e "${stopChild}" ]; do sleep 0.02; done'\n`,
        ),
      );
      let sawCodexStatus = false;
      let sawChildFg = false;
      const deadline = Date.now() + 5000;
      while (!sawCodexStatus || !sawChildFg) {
        const left = deadline - Date.now();
        if (left <= 0) throw new Error(`timed out waiting for child status/fg (${sawCodexStatus}/${sawChildFg})`);
        const n = await events.recv(AbortSignal.timeout(left));
        if (n.terminal !== 't1') continue;
        if (n.type === 'status' && (n.data as { status?: { app?: string } })?.status?.app === 'codex') sawCodexStatus = true;
        if (
          n.type === 'foreground' &&
          typeof (n.data as { pid?: unknown })?.pid === 'number' &&
          (n.data as { pid: number }).pid !== created.pid
        )
          sawChildFg = true;
      }
      writeFileSync(stopChild, '');
      const clearedOnShellReturn = await nextMatchingEvent(
        events,
        (n) => n.type === 'status' && n.terminal === 't1' && (n.data as { status?: unknown })?.status === null,
      );
      expect((clearedOnShellReturn.data as { turn: number }).turn).toBe(2);

      // terminal.interrupt sends SIGINT, and terminal.kill ends with reason 'killed'.
      await conn.call('terminal.interrupt', { terminal: 't1' });
      await conn.call('terminal.kill', { terminal: 't1' });
      const finEv = await nextMatchingEvent(events, (n) => n.type === 'finished' && n.terminal === 't1');
      expect((finEv.data as { reason?: string }).reason).toBe('killed');
      expect((await conn.call<Terminal>('terminal.get', { terminal: 't1' })).status).toBeNull();

      stream.close();
      events.close();
    } finally {
      conn.close();
    }
  });

  test('3. terminal.attach interactive echo, resize, credit-window backpressure, and clean Exit frame on exit 7', async () => {
    const dirs = nextDirs('a');
    const core = new InternalCoreServer({ dirs, session: 'sess-att', ptyHolderBin: holderBin, heartbeatMs: 0 });
    cleanupCores.push(core);
    await core.start();

    const { conn } = await dialCore(core.socketPath);
    try {
      const term = await conn.call<Terminal>('terminal.run', { argv: ['/bin/sh'], cwd: dirs.home, size: { cols: 80, rows: 24 } });
      const { stream } = await conn.attach({ terminal: term.address, cols: 80, rows: 24 });

      const readUntil = async (needle: string, ack = true): Promise<string> => {
        let acc = '';
        const sig = AbortSignal.timeout(8000);
        while (!acc.includes(needle)) {
          const out = await stream.recv(sig);
          if (!out) throw new Error(`stream closed before ${needle}; got ${JSON.stringify(acc)}`);
          if ('data' in out) {
            acc += out.data.toString('utf8');
            if (ack) stream.ack(out.data.length);
          }
        }
        return acc;
      };

      // Interactive echo + resize verification via stty size.
      stream.resize(112, 34);
      await Bun.sleep(60);
      stream.write(Buffer.from('echo "ECHO_OK $(stty size)"\n'));
      expect(await readUntil('ECHO_OK 34 112')).toContain('ECHO_OK 34 112');

      // Backpressure test: emit > WINDOW (~320 KiB) without matching command echo.
      // First hold acks briefly while verifying Conn never disconnects on credit overrun,
      // then ack each chunk until the sentinel prints after awk completes.
      stream.write(Buffer.from('awk "BEGIN{for(i=0;i<4096;i++) printf \\"%079d\\\\n\\", i}" && printf "BP_%s\\\\n" DONE\n'));
      let bpBytes = 0;
      let bpTail = '';
      let unacked = 0;
      const bpSig = AbortSignal.timeout(10_000);
      while (!bpTail.includes('BP_DONE')) {
        const out = await stream.recv(bpSig);
        if (!out) throw new Error('stream ended during backpressure test');
        if ('data' in out) {
          bpBytes += out.data.length;
          unacked += out.data.length;
          bpTail = (bpTail + out.data.toString('utf8')).slice(-256);
          if (unacked >= 32 * 1024 || bpTail.includes('BP_DONE')) {
            stream.ack(unacked);
            unacked = 0;
          }
        }
      }
      if (unacked > 0) stream.ack(unacked);
      expect(bpBytes).toBeGreaterThan(WINDOW);
      expect(conn.err).toBeNull();

      // Clean Exit frame on `exit 7`
      stream.write(Buffer.from('exit 7\n'));
      const exitSig = AbortSignal.timeout(5000);
      for (;;) {
        const out = await stream.recv(exitSig);
        if (out === null) break;
        if ('data' in out) stream.ack(out.data.length);
      }
      expect(stream.exit()).toEqual({ reason: 'exited', exit_code: 7, signal: null });

      // Finished terminal can be removed with terminal.rm.
      await conn.call('terminal.rm', { terminal: term.address });
      const list = await conn.call<{ terminals: Terminal[] }>('terminal.list');
      expect(list.terminals).toEqual([]);
    } finally {
      conn.close();
    }
  }, 15_000);

  test('4. Hot-Restart Survival: node restart preserves live PTYs, ring-buffer replay, and live continuation', async () => {
    const dirs = nextDirs('hr');
    const core1 = new InternalCoreServer({ dirs, session: 'sess-hot', ptyHolderBin: holderBin, heartbeatMs: 0 });
    cleanupCores.push(core1);
    await core1.start();

    let addr = '';
    let childPid = 0;
    {
      const { conn } = await dialCore(core1.socketPath);
      try {
        const term = await conn.call<Terminal>('terminal.run', {
          argv: ['/bin/sh'],
          cwd: dirs.home,
          name: 'survivor',
          labels: { keep_tag: 'yes' },
          keep: true,
          size: { cols: 90, rows: 28 },
        });
        addr = term.address;
        childPid = term.pid!;
        const { stream } = await conn.attach({ terminal: addr, cols: 90, rows: 28 });
        stream.write(Buffer.from('echo "BEFORE_RESTART_TOKEN_999"\n'));
        let seen = '';
        const sig = AbortSignal.timeout(5000);
        while (!seen.includes('BEFORE_RESTART_TOKEN_999')) {
          const out = await stream.recv(sig);
          if (out && 'data' in out) {
            seen += out.data.toString('utf8');
            stream.ack(out.data.length);
          }
        }
        stream.close();
      } finally {
        conn.close();
      }
    }

    // Simulate node restart / upgrade: stop core #1 WITHOUT killing terminals!
    await core1.stop({ killTerminals: false });
    cleanupCores.pop();

    // Child shell process MUST still be alive!
    expect(() => process.kill(childPid, 0)).not.toThrow();

    // Start core #2 on the exact same dirs (SQLite + `<run>/pty/*.sock`).
    const core2 = new InternalCoreServer({ dirs, session: 'sess-hot', ptyHolderBin: holderBin, heartbeatMs: 0 });
    cleanupCores.push(core2);
    await core2.start();

    const { conn } = await dialCore(core2.socketPath);
    try {
      const list = await conn.call<{ terminals: Terminal[] }>('terminal.list');
      expect(list.terminals).toHaveLength(1);
      expect(list.terminals[0]!.address).toBe(addr);
      expect(list.terminals[0]!.state).toBe('live');
      expect(list.terminals[0]!.pid).toBe(childPid);
      expect(list.terminals[0]!.name).toBe('survivor');
      expect(list.terminals[0]!.labels).toEqual({ keep_tag: 'yes' });

      // Attach on core #2 -> receive ring-buffer replay from before restart + live echo!
      const { stream } = await conn.attach({ terminal: addr, cols: 90, rows: 28 });
      let buf = '';
      const sig = AbortSignal.timeout(5000);
      while (!buf.includes('BEFORE_RESTART_TOKEN_999')) {
        const out = await stream.recv(sig);
        if (!out) throw new Error('stream closed before ring replay');
        if ('data' in out) {
          buf += out.data.toString('utf8');
          stream.ack(out.data.length);
        }
      }
      expect(buf).toContain('BEFORE_RESTART_TOKEN_999');

      stream.write(Buffer.from('echo "AFTER_RESTART_ALIVE_777"\n'));
      while (!buf.includes('AFTER_RESTART_ALIVE_777')) {
        const out = await stream.recv(sig);
        if (!out) throw new Error('stream closed before live response');
        if ('data' in out) {
          buf += out.data.toString('utf8');
          stream.ack(out.data.length);
        }
      }
      expect(buf).toContain('AFTER_RESTART_ALIVE_777');
      stream.close();
    } finally {
      conn.close();
    }
  });

  test('an adopted holder checkpoints both screens and a half-written CSI after losing the entire byte prefix', async () => {
    const dirs = nextDirs('vt');
    const options = { dirs, session: 'sess-checkpoint', ptyHolderBin: holderBin, heartbeatMs: 0, ringBytes: 64 << 10 };
    const first = new InternalCoreServer(options);
    cleanupCores.push(first);
    await first.start();
    const old = await dialCore(first.socketPath);
    let address: string;
    let epoch: string;
    try {
      const program = [
        'stty raw -echo',
        "printf 'SHELL\\033]2;offline\\007\\033[?1049h\\033[HHEAD\\033[?1000;1006;2004h'",
        'dd if=/dev/zero bs=65536 count=2 2>/dev/null',
        "printf '\\033[2;4H\\033[6n'",
        'dsr=$(dd bs=1 count=6 2>/dev/null | od -An -tx1)',
        'printf \'\\033[2;1HQUERY:%s\\033[3;\' "$dsr"',
        'key=$(dd bs=1 count=1 2>/dev/null)',
        'printf \'4HTAIL:%s\' "$key"',
        'cat >/dev/null',
      ];
      const record = await old.conn.call<Terminal>('terminal.run', {
        argv: ['/bin/sh', '-c', program.join('; ')],
        cwd: dirs.home,
        size: { cols: 80, rows: 24 },
      });
      address = record.address;
      // The holder answers the device status request with no viewer.
      let initial = '';
      await waitFor(async () => {
        const text = (await old.conn.call<{ text: string }>('terminal.read', { terminal: address })).text;
        initial = text;
        return text.includes('QUERY:');
      });
      expect(initial.trim().split('QUERY:')[1]?.trim().split(/\s+/)).toEqual(['1b', '5b', '32', '3b', '34', '52']);
      const prior = await old.conn.attach({ terminal: address, cols: 0, rows: 0, sync: true });
      epoch = prior.attached.epoch!;
      expect(epoch).toBeTruthy();
      prior.stream.close();
    } finally {
      old.conn.close();
    }
    await first.stop();
    cleanupCores.pop();

    const next = new InternalCoreServer(options);
    cleanupCores.push(next);
    await next.start();
    const { conn } = await dialCore(next.socketPath);
    const viewer = new VtTracker(1, 1);
    try {
      // Attach immediately, before waiting for a terminal.read or a repaint.
      const { stream, attached } = await conn.attach({ terminal: address, cols: 80, rows: 24, sync: { epoch, seq: '0' } });
      expect(attached.epoch).toBeTruthy();
      expect(attached.epoch).not.toBe(epoch);
      const deadline = AbortSignal.timeout(5000);
      const receive = async (kind: SyncKind) => {
        const out = await stream.recv(deadline);
        if (!out || !('data' in out)) throw new Error('expected ordered terminal output');
        expect(out.kind).toBe(kind);
        stream.ack(out.data.length);
        return out.data;
      };
      const firstChunk = await receive(FrameKind.Snapshot);
      const checkpoint = new Checkpoint(firstChunk, true);
      checkpoint.append(firstChunk);
      while (!checkpoint.complete) checkpoint.append(await receive(FrameKind.Snapshot));
      expect(viewer.restore(checkpoint.bytes)).toMatchObject({ cols: 80, rows: 24 });
      expect(viewer.title).toBe('offline');
      expect(viewer.screenText()).toMatch(/^HEAD\s+QUERY:/);
      stream.writeAutomatic(Buffer.from('X'));
      stream.write(Buffer.from('K'));
      let seq = checkpoint.seq;
      while (!viewer.screenText().includes('TAIL:')) {
        const buf = await receive(FrameKind.Output);
        const delta = buf.subarray(CURSOR_BYTES);
        seq += BigInt(delta.length);
        expect(buf.readBigUInt64BE()).toBe(seq);
        viewer.feed(delta);
      }
      expect(viewer.screenText().split('\n')[2]).toBe('   TAIL:K');
      viewer.feed(Buffer.from('\x1b[?1049l'));
      expect(viewer.screenText()).toMatch(/^SHELL/);
      stream.close();
    } finally {
      viewer.dispose();
      conn.close();
    }
  }, 20_000);

  test("5. the terminal's variables and machine.exec in a pty-holder of its own", async () => {
    const dirs = nextDirs('v');
    const core = new InternalCoreServer({ dirs, session: 'sess-var', ptyHolderBin: holderBin, heartbeatMs: 0 });
    cleanupCores.push(core);
    await core.start();
    const { conn } = await dialCore(core.socketPath);
    try {
      const out = posix.join(dirs.home, 'vars.txt');
      const t = await conn.call<Terminal>('terminal.run', {
        argv: ['/bin/sh', '-c', `printf '%s|%s' "$HC_TERMINAL_SOCKET" "$HC_TERMINAL_ID" > ${out}`],
        cwd: dirs.home,
      });
      await waitFor(() => existsSync(out) && readFileSync(out, 'utf8').includes('|'), 5000, 'the variables');
      expect(readFileSync(out, 'utf8')).toBe(`${core.socketPath}|${t.address}`);

      const res = await conn.call<{ code: number | null; stdout: string; timed_out: boolean }>('machine.exec', {
        argv: ['/bin/sh', '-c', 'echo probe-ok; exit 3'],
        timeout: 10,
      });
      expect(res.code).toBe(3);
      expect(res.timed_out).toBe(false);
      expect(res.stdout).toContain('probe-ok');

      // Startup + delayed output arrives once each without duplication.
      const mixed = await conn.call<{ code: number | null; stdout: string; timed_out: boolean }>('machine.exec', {
        argv: ['/bin/sh', '-c', 'echo START_TOKEN; sleep 0.05; echo END_TOKEN'],
        timeout: 10,
      });
      expect(mixed.code).toBe(0);
      expect(mixed.timed_out).toBe(false);
      expect(mixed.stdout.match(/START_TOKEN/g)).toHaveLength(1);
      expect(mixed.stdout.match(/END_TOKEN/g)).toHaveLength(1);
      expect(mixed.stdout.indexOf('START_TOKEN')).toBeLessThan(mixed.stdout.indexOf('END_TOKEN'));
    } finally {
      conn.close();
    }
  });

  test('6. which core: a running herdr-core is adopted, else the choice; the node lets go and adopts again', async () => {
    // A herdr-core already answers on hc.sock: it is adopted whatever the
    // hub asks for, and nothing is started over it.
    const dirsH = nextDirs('lg');
    const herdr = new FakeCore();
    await herdr.listen(posix.join(dirsH.run, 'hc.sock'));
    try {
      const tc = new TerminalCore('test', dirsH, { ptyHolderBin: holderBin });
      cleanupTcs.push(tc);
      expect(await tc.choose('internal')).toEqual({ kind: 'herdr-core', running: true });
      const st = await tc.status();
      expect([st.running, st.version, st.kind]).toEqual([true, '9.9.9', 'herdr-core']);
      const ensured = await callServeHC(tc, { op: Op.HC, action: 'ensure', core: 'internal' });
      expect(ensured.ok).toBe(true);
      expect([ensured.hc?.running, ensured.hc?.kind]).toEqual([true, 'herdr-core']);
      expect(tc.internal.running).toBe(false);
    } finally {
      herdr.close();
    }

    // Nothing runs: the choice decides; auto takes the node's own core when
    // there is a pty-holder.
    const dirsI = nextDirs('in');
    const tc = new TerminalCore('test', dirsI, { ptyHolderBin: holderBin });
    cleanupTcs.push(tc);
    expect(await tc.choose('auto')).toEqual({ kind: 'internal', running: false });
    expect(await tc.choose('herdr-core')).toEqual({ kind: 'herdr-core', running: false });
    // herdr-core asked for but missing: not installed, nothing started.
    const missing = await callServeHC(tc, { op: Op.HC, action: 'start', core: 'herdr-core' });
    expect([missing.ok, missing.code]).toEqual([false, 'not_installed']);

    const ensured = await callServeHC(tc, { op: Op.HC, action: 'ensure' });
    expect(ensured.ok).toBe(true);
    expect([ensured.hc?.running, ensured.hc?.kind, ensured.hc?.atomic_ensure]).toEqual([true, 'internal', true]);
    expect(ensured.hc?.version?.startsWith('internal-')).toBe(true);
    // A hub of an earlier release checks herdr-core's digest only when it runs.
    expect(ensured.hc?.digest).toBeUndefined();

    // A shell; the node lets go (exit or hand-over): the shell lives on, and
    // the pty-holders alone make the next start the node's own core again,
    // whatever is asked for.
    let shellPid = 0;
    {
      const { conn } = await dialCore(tc.socket);
      try {
        shellPid = (await conn.call<Terminal>('terminal.run', { argv: ['/bin/sh'], cwd: dirsI.home })).pid!;
      } finally {
        conn.close();
      }
    }
    await tc.close();
    expect(tc.internal.running).toBe(false);
    expect(() => process.kill(shellPid, 0)).not.toThrow();
    expect(await tc.choose('herdr-core')).toEqual({ kind: 'internal', running: false });

    // Another node of the instance adopts them (the lock is free again).
    const next = new TerminalCore('test', dirsI, { ptyHolderBin: holderBin });
    cleanupTcs.push(next);
    const adopted = await callServeHC(next, { op: Op.HC, action: 'ensure', core: 'herdr-core' });
    expect([adopted.ok, adopted.hc?.kind, adopted.hc_action]).toEqual([true, 'internal', 'start']);
    {
      const { conn } = await dialCore(next.socket);
      try {
        const list = await conn.call<{ terminals: Terminal[] }>('terminal.list');
        expect(list.terminals.some((t) => t.pid === shellPid && t.state === 'live')).toBe(true);
      } finally {
        conn.close();
      }
    }
    // A restart keeps the kind and the terminals, also with a client
    // connected (the hub's), which it disconnects.
    const held = await dialCore(next.socket);
    const restarted = await callServeHC(next, { op: Op.HC, action: 'ensure', restart: true, core: 'herdr-core' });
    expect([restarted.ok, restarted.error, restarted.hc?.kind, restarted.hc_action]).toEqual([true, undefined, 'internal', 'restart']);
    held.conn.close();
    const again = await callServeHC(next, { op: Op.HC, action: 'restart' });
    expect([again.ok, again.error, again.hc?.kind]).toEqual([true, undefined, 'internal']);
    {
      const { conn } = await dialCore(next.socket);
      try {
        const list = await conn.call<{ terminals: Terminal[] }>('terminal.list');
        expect(list.terminals.some((t) => t.pid === shellPid && t.state === 'live')).toBe(true);
      } finally {
        conn.close();
      }
    }
    // One server per instance: a second one waits for the lock in vain.
    await expect(tc.internal.start()).rejects.toThrow(/still runs its terminal core/);

    const stopped = await callServeHC(next, { op: Op.HC, action: 'stop' });
    expect(stopped.ok).toBe(true);
    expect(stopped.hc?.running).toBe(false);
    expect(next.internal.running).toBe(false);
    await waitFor(
      () => {
        try {
          process.kill(shellPid, 0);
          return false;
        } catch {
          return true;
        }
      },
      5000,
      'the shell to end',
    );
  }, 40_000);

  test('9. a kept terminal comes back as a new shell at its address, in its directory, when the core runs again; others are gone', async () => {
    const dirs = nextDirs('kp');
    const work = posix.join(dirs.home, 'work');
    mkdirSync(work);
    const core1 = new InternalCoreServer({ dirs, session: 'sess-keep', ptyHolderBin: holderBin, heartbeatMs: 0 });
    cleanupCores.push(core1);
    await core1.start();
    let kept: Terminal;
    let plain: Terminal;
    {
      const { conn } = await dialCore(core1.socketPath);
      try {
        // Started in the home, then cd'd into work: it comes back where its
        // shell was.
        kept = await conn.call<Terminal>('terminal.run', {
          argv: ['/bin/sh'],
          cwd: dirs.home,
          name: 'kept',
          keep: true,
          size: { cols: 90, rows: 28 },
        });
        const { stream } = await conn.attach({ terminal: kept.address, cols: 90, rows: 28 });
        stream.write(Buffer.from(`cd '${work}' && echo CD_$((40+2))\n`));
        let seen = '';
        const sig = AbortSignal.timeout(5000);
        while (!seen.includes('CD_42')) {
          const out = await stream.recv(sig);
          if (out && 'data' in out) {
            seen += out.data.toString('utf8');
            stream.ack(out.data.length);
          }
        }
        stream.close();
        plain = await conn.call<Terminal>('terminal.run', { argv: ['/bin/sh'], cwd: work });
      } finally {
        conn.close();
      }
    }
    // Stopped, ending its terminals (the UI's Stop Terminal Service).
    await core1.stop({ killTerminals: true });
    cleanupCores.pop();
    const core2 = new InternalCoreServer({ dirs, session: 'sess-keep', ptyHolderBin: holderBin, heartbeatMs: 0 });
    cleanupCores.push(core2);
    await core2.start();
    const { conn } = await dialCore(core2.socketPath);
    try {
      const list = (await conn.call<{ terminals: Terminal[] }>('terminal.list')).terminals;
      const again = list.find((t) => t.address === kept.address)!;
      expect([again.state, again.name, realpathSync(again.cwd), again.keep, again.cols]).toEqual([
        'live',
        'kept',
        realpathSync(work),
        true,
        90,
      ]);
      expect(again.pid).not.toBe(kept.pid);
      expect(() => process.kill(again.pid!, 0)).not.toThrow();
      // A terminal not kept ended with the core and is gone.
      expect(list.some((t) => t.address === plain.address)).toBe(false);
    } finally {
      conn.close();
    }
  });

  extended(
    'a kept program stays closed across failed exit writes and repeated adoptions',
    async () => {
      const dirs = nextDirs('intent');
      const options = { dirs, session: 'sess-intent', ptyHolderBin: holderBin, heartbeatMs: 0, exitGraceMs: 100 };
      const first = new InternalCoreServer(options);
      cleanupCores.push(first);
      await first.start();
      const { conn } = await dialCore(first.socketPath);
      const db = new DatabaseSync(first.dbPath);
      try {
        const run = () => conn.call<Terminal>('terminal.run', { argv: ['/bin/sleep', '60'], cwd: dirs.home, keep: true });
        const explicit = await run();
        const signaled = await run();
        const unrelated = await run();
        const get = (terminal: string) => conn.call<Terminal>('terminal.get', { terminal });
        // Refuse a stop that cannot be tied durably to this incarnation.
        db.exec(
          "CREATE TRIGGER refuse_intent BEFORE UPDATE ON terminals WHEN NEW.reason='stop_requested' BEGIN SELECT RAISE(ABORT,'read only'); END",
        );
        await expect(conn.call('terminal.kill', { terminal: explicit.address })).rejects.toThrow();
        expect((await get(explicit.address)).state).toBe('live');
        db.exec(
          "DROP TRIGGER refuse_intent; CREATE TRIGGER refuse_finish BEFORE UPDATE ON terminals WHEN NEW.state='finished' BEGIN SELECT RAISE(ABORT,'disk full'); END",
        );
        await conn.call('terminal.kill', { terminal: explicit.address });
        await conn.call('terminal.kill', { terminal: signaled.address, signal: 'SIGTERM' });
        await conn.call('terminal.kill', { terminal: unrelated.address, signal: 'SIGWINCH' });
        expect(await get(unrelated.address)).toMatchObject({ state: 'live', reason: null, signal: null });
        process.kill(unrelated.pid!, 'SIGTERM');
        for (const t of [explicit, signaled, unrelated]) await waitFor(async () => (await get(t.address)).state === 'finished');
        expect((await get(unrelated.address)).reason).toBe('holder_lost');
        const record = posix.join(first.ptyDir, signaled.address + '.exit');
        await waitFor(() => [explicit, signaled, unrelated].every((t) => !existsSync(posix.join(first.ptyDir, t.address + '.sock'))));
        expect(existsSync(record)).toBe(true);
        conn.close();
        await first.stop({ killTerminals: false });
        cleanupCores.pop();
        let replacement: number | undefined;
        for (const failing of [true, false]) {
          if (!failing) db.exec('DROP TRIGGER refuse_finish');
          const next = new InternalCoreServer(options);
          cleanupCores.push(next);
          await next.start();
          const adopted = await dialCore(next.socketPath);
          try {
            for (const t of [explicit, signaled])
              expect(await adopted.conn.call('terminal.get', { terminal: t.address })).toMatchObject({
                state: 'finished',
                pid: t.pid,
                reason: 'killed',
              });
            const live = await adopted.conn.call<Terminal>('terminal.get', { terminal: unrelated.address });
            expect(live.state).toBe('live');
            expect(live.pid).not.toBe(unrelated.pid);
            if (failing) replacement = live.pid!;
            else expect(live.pid).toBe(replacement);
            expect(existsSync(record)).toBe(failing);
          } finally {
            adopted.conn.close();
          }
          if (failing) {
            await next.stop({ killTerminals: false });
            cleanupCores.pop();
          }
        }
      } finally {
        conn.close();
        db.close();
      }
    },
    20000,
  );

  extended(
    'kept terminals use the same exit evidence online, during holder grace and after the holder exits',
    async () => {
      for (const delivery of ['online', 'grace', 'record'] as const) {
        const dirs = nextDirs('ex');
        const go = posix.join(dirs.home, 'go');
        const start = async () => {
          const core = new InternalCoreServer({
            dirs,
            session: 'sess-exit',
            ptyHolderBin: holderBin,
            heartbeatMs: 0,
            exitGraceMs: delivery === 'record' ? 200 : 10_000,
          });
          cleanupCores.push(core);
          await core.start();
          const { conn } = await dialCore(core.socketPath);
          return {
            conn,
            get: (terminal: string) => conn.call<Terminal>('terminal.get', { terminal }),
            async stop(killTerminals = false) {
              conn.close();
              await core.stop({ killTerminals });
              cleanupCores.pop();
            },
          };
        };

        // Only the child signals itself. A trap can turn TERM into a
        // normal process exit. Neither 0 nor 143 identifies a shutdown.
        const first = await start();
        const subjects: { term: Terminal; code: number | null; sock: string; record: string }[] = [];
        let explicit: Terminal | undefined;
        try {
          for (const [code, command] of [
            [3, 'exit 3'],
            [0, "trap 'exit 0' TERM; kill -TERM $$; exit 99"],
            [143, "trap 'exit 143' TERM; kill -TERM $$; exit 99"],
            [null, 'kill -TERM $$'],
          ] as const) {
            const argv = ['/bin/sh', '-c', `while [ ! -e '${go}' ]; do sleep 0.05; done; ${command}`];
            const term = await first.conn.call<Terminal>('terminal.run', { argv, cwd: dirs.home, keep: true });
            const sock = posix.join(dirs.run, 'pty', term.address + '.sock');
            subjects.push({ term, code, sock, record: exitRecordPath(sock) });
          }
          if (delivery === 'online') {
            explicit = await first.conn.call<Terminal>('terminal.run', { argv: ['/bin/sleep', '60'], cwd: dirs.home, keep: true });
            await first.conn.call('terminal.kill', { terminal: explicit.address, signal: 'SIGTERM' });
          } else await first.stop();
        } finally {
          writeFileSync(go, '');
        }

        let replacement: number | undefined;
        const check = async (owner: typeof first, adopted: boolean) => {
          if (explicit) expect(await owner.get(explicit.address)).toMatchObject({ state: 'finished', reason: 'killed', pid: explicit.pid });
          for (const { term, code } of subjects) {
            const actual = await owner.get(term.address);
            if (code !== null) {
              expect(actual).toMatchObject({ state: 'finished', reason: 'exited', exit_code: code, signal: null, pid: term.pid });
            } else if (!adopted) {
              expect(actual).toMatchObject({ state: 'finished', reason: 'holder_lost', signal: 15, pid: term.pid });
            } else {
              expect(actual).toMatchObject({ state: 'live', restored_shell: true });
              expect(actual.pid).not.toBe(term.pid);
              replacement ??= actual.pid!;
              expect(actual.pid).toBe(replacement);
            }
          }
        };
        if (delivery === 'online') {
          for (const term of [explicit!, ...subjects.map((s) => s.term)])
            await waitFor(async () => (await first.get(term.address)).state === 'finished');
          await check(first, false);
          await first.stop();
        } else {
          await waitFor(() => subjects.every(({ record, sock }) => existsSync(record) && (delivery === 'grace' || !existsSync(sock))));
          for (const { term, code, sock, record } of subjects) {
            expect(existsSync(sock)).toBe(delivery === 'grace');
            expect(readFileSync(record, 'utf8')).toBe(`${code === null ? '-1 15' : code + ' 0'} ${term.pid}\n`);
          }
        }

        for (const last of [false, true]) {
          const next = await start();
          await check(next, true);
          for (const { record } of subjects) expect(existsSync(record)).toBe(false);
          await next.stop(last);
        }
      }
    },
    30_000,
  );

  test("7. a run directory that is a link or not the user's: no core starts or stops in it", async () => {
    const dirs = nextDirs('ln');
    const real = posix.join(tmpRoot, `elsewhere${caseSeq}`);
    mkdirSync(real, { mode: 0o700 });
    rmSync(dirs.run, { recursive: true, force: true });
    symlinkSync(real, dirs.run);
    const tc = new TerminalCore('test', dirs, { ptyHolderBin: holderBin });
    cleanupTcs.push(tc);
    await expect(tc.internal.start()).rejects.toThrow(/is not a directory/);
    await expect(tc.stop()).rejects.toThrow(/is not a directory/);
    expect(readdirSync(real)).toEqual([]);
  });

  extended(
    '8. machine.exec past its limit: timed out, its program and pty-holder gone, nothing left in pty-exec',
    async () => {
      const dirs = nextDirs('ex');
      const execDir = posix.join(dirs.run, 'pty-exec');
      const marker = posix.join(dirs.home, 'exec-pid');
      const t0 = Date.now();
      const r = await execInHolder(holderBin, ['/bin/sh', '-c', `echo $$ > ${marker}; exec sleep 30`], {
        cwd: dirs.home,
        execDir,
        timeoutSec: 1,
      });
      expect(r.timed_out).toBe(true);
      expect(Date.now() - t0).toBeLessThan(10_000);
      const pid = Number(readFileSync(marker, 'utf8').trim());
      await waitFor(
        () => {
          try {
            process.kill(pid, 0);
            return false;
          } catch {
            return true;
          }
        },
        5000,
        'the program to end',
      );
      expect(readdirSync(execDir)).toEqual([]);
      // One that ends on its own leaves nothing either: not its program's exit.
      expect(await execInHolder(holderBin, ['/bin/sh', '-c', 'exit 3'], { cwd: dirs.home, execDir, timeoutSec: 5 })).toMatchObject({
        code: 3,
        timed_out: false,
      });
      expect(readdirSync(execDir)).toEqual([]);
    },
    20_000,
  );

  // The node tracks every terminal's screen on its one thread: feeding is
  // what a flood of output costs it. Measured about 70 MiB/s of coloured
  // build output on an Apple M-series machine (December 2026); the floor
  // here only catches a fall by an order of magnitude.
  extended('VtTracker.feed keeps up with a flood of output', () => {
    const enc = new TextEncoder();
    const line = (i: number) => `\x1b[32m${String(i).padStart(6)}\x1b[0m built \x1b[1m/usr/lib/x${i}.so\x1b[0m\r\n`;
    let text = '';
    for (let i = 0; text.length < 64 << 10; i++) text += line(i);
    const chunk = enc.encode(text);
    const vt = new VtTracker(200, 50);
    const rounds = 128; // 8 MiB
    const t0 = performance.now();
    for (let r = 0; r < rounds; r++) vt.feed(chunk);
    const mibPerSec = (chunk.byteLength * rounds) / 1048576 / ((performance.now() - t0) / 1000);
    expect(mibPerSec).toBeGreaterThan(8);
  });

  test('same-pid exec changing argv emits a foreground event via poll and terminal.get', async () => {
    for (const mode of ['poll', 'get'] as const) {
      const dirs = nextDirs(`fg-${mode}`);
      const go = posix.join(dirs.home, 'go');
      const ready = posix.join(dirs.home, 'ready');
      const script = posix.join(dirs.home, 'target-agent');
      writeFileSync(script, `#!/bin/sh\necho ready > '${ready}'\nsleep 30\n`, { mode: 0o755 });
      const core = new InternalCoreServer({
        dirs,
        session: `sess-fg-${mode}`,
        ptyHolderBin: holderBin,
        heartbeatMs: 0,
        foregroundPollMs: mode === 'poll' ? 40 : 0,
      });
      cleanupCores.push(core);
      await core.start();
      const { conn } = await dialCore(core.socketPath);
      try {
        const { events } = await conn.subscribe({});
        const wrapperArgv = ['/bin/sh', '-c', `while [ ! -e '${go}' ]; do sleep 0.02; done; exec /bin/sh '${script}'`];
        const term = await conn.call<Terminal>('terminal.run', {
          argv: wrapperArgv,
          cwd: dirs.home,
        });
        await nextMatchingEvent(events, (n) => n.type === 'created' && n.terminal === term.address);
        const pid = term.pid!;
        expect(pid).toBeGreaterThan(0);
        // Confirm the initial foreground is still the `-c` wrapper before releasing `go`.
        const before = await conn.call<Terminal>('terminal.get', { terminal: term.address });
        expect(before.foreground?.pid).toBe(pid);
        expect(before.foreground?.argv).toEqual(wrapperArgv);

        writeFileSync(go, '');
        await waitFor(() => existsSync(ready), 5000, 'exec target ready');
        if (mode === 'get') {
          await conn.call<Terminal>('terminal.get', { terminal: term.address });
        }
        const fgEv = await nextMatchingEvent(events, (n) => {
          if (n.type !== 'foreground' || n.terminal !== term.address) return false;
          const fg = n.data as { pid?: number; argv?: string[] | null } | null;
          return (
            fg !== null &&
            fg.pid === pid &&
            Array.isArray(fg.argv) &&
            fg.argv.length === 2 &&
            fg.argv[0] === '/bin/sh' &&
            fg.argv[1] === script
          );
        });
        expect((fgEv.data as { pid: number; argv: string[] }).pid).toBe(pid);
        expect((fgEv.data as { pid: number; argv: string[] }).argv).toEqual(['/bin/sh', script]);
        events.close();
      } finally {
        conn.close();
      }
    }
  });

  test('kept terminal .exitres survives node restart, cleans orphan .exitres, and renames in-place to .exit when exiting offline', async () => {
    const dirs = nextDirs('exitres-restart');
    const go = posix.join(dirs.home, 'go');
    const core1 = new InternalCoreServer({
      dirs,
      session: 'sess-exitres',
      ptyHolderBin: holderBin,
      heartbeatMs: 0,
      foregroundPollMs: 0,
      exitGraceMs: 100,
    });
    cleanupCores.push(core1);
    await core1.start();
    let addr = '';
    const { conn: c1 } = await dialCore(core1.socketPath);
    try {
      const term = await c1.call<Terminal>('terminal.run', {
        argv: ['/bin/sh', '-c', `while [ ! -e '${go}' ]; do sleep 0.02; done; exit 0`],
        cwd: dirs.home,
        keep: true,
      });
      addr = term.address;
    } finally {
      c1.close();
    }

    const ptyDir = posix.join(dirs.run, 'pty');
    const sockPath = posix.join(ptyDir, `${addr}.sock`);
    const resPath = exitReservationPath(sockPath);
    const exitPath = exitRecordPath(sockPath);
    expect(existsSync(resPath)).toBe(true);
    const resIno = statSync(resPath).ino;

    // Node 1 detaches (idle exit) and an orphan .exitres is left behind.
    await core1.stop({ killTerminals: false });
    const orphanRes = posix.join(ptyDir, 'dead999.exitres');
    writeFileSync(orphanRes, '0'.repeat(64));

    // Node 2 adopts (calling removeExitRecords & orphan cleanup): live .exitres stays, orphan is deleted.
    const core2 = new InternalCoreServer({
      dirs,
      session: 'sess-exitres',
      ptyHolderBin: holderBin,
      heartbeatMs: 0,
      foregroundPollMs: 0,
      exitGraceMs: 100,
    });
    cleanupCores.push(core2);
    await core2.start();
    expect(existsSync(resPath)).toBe(true);
    expect(statSync(resPath).ino).toBe(resIno);
    expect(existsSync(orphanRes)).toBe(false);

    // Node 2 also detaches before the kept terminal exits cleanly with exit 0.
    await core2.stop({ killTerminals: false });
    writeFileSync(go, '');
    await waitFor(() => existsSync(exitPath) && !existsSync(sockPath), 5000, 'offline .exit rename and holder exit');
    expect(existsSync(resPath)).toBe(false);
    expect(statSync(exitPath).ino).toBe(resIno);

    // Node 3 starts: reads .exit and records normal exit 0 (never holder_lost / never respawned).
    const core3 = new InternalCoreServer({
      dirs,
      session: 'sess-exitres',
      ptyHolderBin: holderBin,
      heartbeatMs: 0,
      foregroundPollMs: 0,
      exitGraceMs: 100,
    });
    cleanupCores.push(core3);
    await core3.start();
    const { conn: c3 } = await dialCore(core3.socketPath);
    try {
      const rec = await c3.call<Terminal>('terminal.get', { terminal: addr });
      expect(rec.state).toBe('finished');
      expect(rec.reason).toBe('exited');
      expect(rec.exit_code).toBe(0);
    } finally {
      c3.close();
    }
  });
});

describe('VtTracker visible text', () => {
  for (const { input, text: expected, resize, resized, steps } of screenVectors) {
    test(`visible cells ${JSON.stringify([input, steps])}`, () => {
      for (const split of [true, false]) {
        const vt = new VtTracker(10, 5);
        const apply = (action: string | number) => {
          if (typeof action === 'number') vt.resize(action, 5);
          else {
            const bytes = Buffer.from(action);
            if (split) for (const byte of bytes) vt.feed(Uint8Array.of(byte));
            else vt.feed(bytes);
          }
        };
        apply(input);
        expect(vt.screenText()).toBe(expected);
        if (resize) {
          apply(resize);
          expect(vt.screenText()).toBe(resized);
        }
        for (const step of steps ?? []) {
          apply(step.action);
          expect(vt.screenText()).toBe(step.text);
        }
      }
    });
  }
  test('history stays in order across ring wrap, row reuse, and scrollback clear', () => {
    const vt = new VtTracker(12, 2);
    const input = Array.from({ length: 2010 }, (_, i) => String(i));
    vt.feed(Buffer.from(input.join('\r\n')));
    expect(vt.readText(5000).split('\n')).toEqual(input.slice(-2002));
    expect(vt.readText(2).split('\n')).toEqual(input.slice(-4));
    vt.feed(Buffer.from('\x1b[3J'));
    expect(vt.readText(5000)).toBe('2008\n2009');
    vt.feed(Buffer.from('\r\n2010'));
    expect(vt.readText(5000)).toBe('2008\n2009\n2010');
  });

  test('erase scrollback keeps visible cells and clears only the primary history', () => {
    const vt = new VtTracker(10, 2);
    vt.feed(Buffer.from('a\r\nb\r\nc'));
    expect(vt.readText(1)).toBe('a\nb\nc');
    vt.feed(Buffer.from('\x1b[3J'));
    expect(vt.readText(1)).toBe('b\nc');
  });
  test('reflows soft wraps but keeps hard breaks', () => {
    const vt = new VtTracker(10, 6);
    vt.feed(Buffer.from('0123456789ABCDE\r\nnext'));
    vt.resize(6, 6);
    expect(vt.screenText()).toBe('012345\n6789AB\nCDE\nnext');
    vt.resize(20, 6);
    expect(vt.screenText()).toBe('0123456789ABCDE\nnext');
    vt.feed(Buffer.from('!'));
    expect(vt.screenText()).toBe('0123456789ABCDE\nnext!');
  });
});
