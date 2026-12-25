import screenVectors from '../../../spec/vectors/terminal-screen.json';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { DatabaseSync } from 'node:sqlite';
import {
  existsSync,
  lstatSync,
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
import { connect, createServer, type Server, type Socket } from 'node:net';
import { posix } from 'node:path';
import { duplexPair } from 'node:stream';
import { HOLDER_BUILD_TIMEOUT_MS, testHolder, testTermcore } from '#shared/testdata/ptyHolder.ts';
import type { Dirs } from '#shared/host/hostdirs.ts';
import { Reader } from '#shared/lib/streamio.ts';
import { extended } from '#shared/testdata/extended.ts';
import { Op, readLine, writeLine, type Header, type Reply } from '#shared/proto/agentproto/index.ts';
import { Conn, HCError, probe, type Hello, type Notification, type Terminal } from '#shared/proto/hc/index.ts';
import { FrameKind, Checkpoint, CURSOR_BYTES, type SyncKind } from '../../../packages/hub-contract/src/terminal.ts';
import { WINDOW } from '#shared/proto/hc/wire.ts';
import { Session as Yamux, closeStream } from '#shared/proto/yamux.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { TerminalCore } from '../core.ts';
import { serveHC } from '../coreop.ts';
import { FakeCore } from '../testdata/fakehc.ts';
import { InternalCore } from './backend.ts';
import { newPersistedTerminal, TermcoreStore } from './store.ts';
import { encodeFrame, exitRecordPath, exitReservationPath, PtyMsgKind } from './testdata/holderV1.ts';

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
  test('screen vectors fixture is non-empty and well-formed', () => {
    expect(screenVectors.length).toBeGreaterThan(0);
    for (const v of screenVectors) {
      expect(typeof v.input).toBe('string');
      expect(typeof v.text).toBe('string');
    }
  });

  test('InternalCore.inspectRunning classifies match, mismatch-standalone and legacy-ts', async () => {
    const root = tempDir('/tmp/tc-meta-');
    const dirs = makeDirs(root, 'm');
    const sock = posix.join(dirs.run, 'hc.sock');
    const ic = new InternalCore({
      dirs,
      session: 's',
      socket: sock,
      logger: () => {},
      holderBin: process.execPath,
      coreBin: process.execPath,
      version: 'internal-2.0.0',
    });
    const adopted = {
      phase: 'adopted-internal' as const,
      coreId: 'cid',
      version: 'internal-2.0.0',
      pid: 4242,
      startToken: 'tok',
      socketId: '1/999/3',
      standalone: true,
      hostedHere: false,
    };
    // A hello without the daemon's mark -> Generation-2 in-node TS InternalCoreServer.
    expect(await ic.inspectRunning({ ...adopted, standalone: false })).toBe('legacy-ts');

    // No termcore.meta: still a daemon of its own.
    expect(await ic.inspectRunning(adopted)).toBe('mismatch-standalone');

    // Wrong socket inode or wrong PID -> mismatch-standalone.
    writeFileSync(ic.metaPath, JSON.stringify({ pid: 4242, version: 'internal-2.0.0', digest: '', holder_digest: '', socket_ino: '111' }));
    expect(await ic.inspectRunning(adopted)).toBe('mismatch-standalone');

    // Matching PID & inode, different version -> mismatch-standalone.
    writeFileSync(ic.metaPath, JSON.stringify({ pid: 4242, version: 'internal-1.0.0', digest: '', holder_digest: '', socket_ino: '999' }));
    expect(await ic.inspectRunning(adopted)).toBe('mismatch-standalone');

    // Matching PID, inode, version, and digests -> match!
    const exeDigest = await import('node:crypto').then((c) => c.createHash('sha256').update(readFileSync(process.execPath)).digest('hex'));
    writeFileSync(
      ic.metaPath,
      JSON.stringify({
        pid: 4242,
        core_id: 'cid',
        version: 'internal-2.0.0',
        digest: exeDigest,
        holder_digest: exeDigest,
        socket_dev: '1',
        socket_ino: '999',
      }),
    );
    expect(await ic.inspectRunning(adopted)).toBe('match');

    // Mismatched socket_dev or core_id -> mismatch-standalone.
    writeFileSync(
      ic.metaPath,
      JSON.stringify({
        pid: 4242,
        core_id: 'other-cid',
        version: 'internal-2.0.0',
        digest: exeDigest,
        holder_digest: exeDigest,
        socket_dev: '1',
        socket_ino: '999',
      }),
    );
    expect(await ic.inspectRunning(adopted)).toBe('mismatch-standalone');
    writeFileSync(
      ic.metaPath,
      JSON.stringify({
        pid: 4242,
        core_id: 'cid',
        version: 'internal-2.0.0',
        digest: exeDigest,
        holder_digest: exeDigest,
        socket_dev: '2',
        socket_ino: '999',
      }),
    );
    expect(await ic.inspectRunning(adopted)).toBe('mismatch-standalone');

    // Live hello version mismatch -> mismatch-standalone.
    writeFileSync(
      ic.metaPath,
      JSON.stringify({
        pid: 4242,
        core_id: 'cid',
        version: 'internal-2.0.0',
        digest: exeDigest,
        holder_digest: exeDigest,
        socket_dev: '1',
        socket_ino: '999',
      }),
    );
    expect(await ic.inspectRunning({ ...adopted, version: 'internal-1.9.9' })).toBe('mismatch-standalone');

    // Different holder digest -> mismatch-standalone.
    writeFileSync(
      ic.metaPath,
      JSON.stringify({
        pid: 4242,
        core_id: 'cid',
        version: 'internal-2.0.0',
        digest: exeDigest,
        holder_digest: '0'.repeat(64),
        socket_dev: '1',
        socket_ino: '999',
      }),
    );
    expect(await ic.inspectRunning(adopted)).toBe('mismatch-standalone');

    // Symlinked termcore.meta is refused by O_NOFOLLOW.
    const realMeta = posix.join(dirs.run, 'real-meta.json');
    writeFileSync(
      realMeta,
      JSON.stringify({
        pid: 4242,
        core_id: 'cid',
        version: 'internal-2.0.0',
        digest: exeDigest,
        holder_digest: exeDigest,
        socket_dev: '1',
        socket_ino: '999',
      }),
    );
    rmSync(ic.metaPath, { force: true });
    symlinkSync(realMeta, ic.metaPath);
    expect(ic.readMeta()).toBeNull();
    expect(await ic.inspectRunning(adopted)).toBe('mismatch-standalone');
  });
});

describe.skipIf(!process.env.EXTENDED_TESTS || process.platform === 'win32')('Standalone Zig termcore', () => {
  let tmpRoot = '';
  let holderBin = '';
  let coreBin = '';
  let caseSeq = 0;
  const cleanupCores: InternalCore[] = [];
  const cleanupTcs: TerminalCore[] = [];
  const cleanupServers: Server[] = [];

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

  const nextDirs = (tag: string): Dirs => makeDirs(tmpRoot, `${tag}${++caseSeq}`);

  const newCore = (
    dirs: Dirs,
    session: string,
    opts: {
      holderBinOverride?: string;
      fgPollMs?: number;
      exitGraceMs?: number;
      ringBytes?: number;
      maxDbPages?: number;
      dbPath?: string;
    } = {},
  ) => {
    const daemonArgs = ['--heartbeat-ms', '0'];
    if (opts.fgPollMs !== undefined) daemonArgs.push('--fg-poll-ms', String(opts.fgPollMs));
    if (opts.exitGraceMs !== undefined) daemonArgs.push('--exit-grace-ms', String(opts.exitGraceMs));
    if (opts.ringBytes !== undefined) daemonArgs.push('--ring-bytes', String(opts.ringBytes));
    if (opts.maxDbPages !== undefined) daemonArgs.push('--max-db-pages', String(opts.maxDbPages));
    const core = new InternalCore({
      dirs,
      session,
      socket: posix.join(dirs.run, 'hc.sock'),
      logger: () => {},
      holderBin: opts.holderBinOverride ?? holderBin,
      coreBin,
      dbPath: opts.dbPath,
      daemonArgs,
    });
    cleanupCores.push(core);
    return core;
  };

  beforeAll(() => {
    // Keep unix socket paths short (macOS sun_path max is 104 bytes).
    tmpRoot = mkdtempSync('/tmp/tc-');
    holderBin = testHolder(tmpRoot);
    coreBin = testTermcore(tmpRoot);
  }, HOLDER_BUILD_TIMEOUT_MS);

  afterEach(async () => {
    for (const c of cleanupCores.splice(0)) await c.stop().catch(() => {});
    for (const tc of cleanupTcs.splice(0)) await tc.internal.stop().catch(() => {});
    for (const s of cleanupServers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  });

  afterAll(() => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('1. handshake Hello, doc.set / doc.get + CAS conflict + doc subscription event, templates.list', async () => {
    const dirs = nextDirs('h');
    const core = newCore(dirs, 'sess-doc');
    await core.start();
    const sockPath = posix.join(dirs.run, 'hc.sock');

    expect(statSync(sockPath).mode & 0o777).toBe(0o600);
    expect(statSync(core.dbPath).mode & 0o777).toBe(0o600);

    const probeSock = connect(sockPath);
    await new Promise<void>((r) => probeSock.once('connect', r));
    const probed = await probe(probeSock, AbortSignal.timeout(5000));
    expect(probed.generation).toBe(1);
    expect(probed.version.startsWith('internal-')).toBe(true);
    expect(probed.framed).toBe(false);
    expect(probed.core.name).toBe('sess-doc');
    expect(probed.features).toEqual(['paint_end', 'internal', 'vt_snapshot']);

    const { conn, hello } = await dialCore(sockPath);
    try {
      expect(hello.framed).toBe(true);
      expect(hello.core.id).toBe(probed.core.id);
      expect(hello.methods).toContain('terminal.run');
      expect(hello.methods).toContain('doc.set');

      expect(await conn.call('templates.list')).toEqual([]);
      expect(await conn.call('doc.get', { name: 'layout' })).toEqual({ name: 'layout', version: 0, value: null });

      const { events, subscribed } = await conn.subscribe({ docs: ['layout'] });
      expect(subscribed.terminals).toEqual([]);

      expect(await conn.call('doc.set', { name: 'layout', value: { v: 2, workspaces: [] }, version: 0 })).toEqual({
        name: 'layout',
        version: 1,
      });
      const ev = await nextMatchingEvent(events, (n) => n.type === 'doc');
      expect(ev.terminal).toBe('');
      expect(ev.data).toEqual({ name: 'layout', version: 1 });

      expect(await conn.call('doc.get', { name: 'layout' })).toEqual({
        name: 'layout',
        version: 1,
        value: { v: 2, workspaces: [] },
      });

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
    const core = newCore(dirs, 'sess-run', { fgPollMs: 50 });
    await core.start();

    const { conn } = await dialCore(posix.join(dirs.run, 'hc.sock'));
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

      const dupErr = await conn.call('terminal.run', { argv: ['/bin/sh'], name: 'work-sh' }).catch((e) => e);
      expect((dupErr as HCError).kind).toBe('name_taken');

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
    const core = newCore(dirs, 'sess-att');
    await core.start();

    const { conn } = await dialCore(posix.join(dirs.run, 'hc.sock'));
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

      stream.resize(112, 34);
      await Bun.sleep(60);
      stream.write(Buffer.from('echo "ECHO_OK $(stty size)"\n'));
      expect(await readUntil('ECHO_OK 34 112')).toContain('ECHO_OK 34 112');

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

      stream.write(Buffer.from('exit 7\n'));
      const exitSig = AbortSignal.timeout(5000);
      for (;;) {
        const out = await stream.recv(exitSig);
        if (out === null) break;
        if ('data' in out) stream.ack(out.data.length);
      }
      expect(stream.exit()).toEqual({ reason: 'exited', exit_code: 7, signal: null });

      await conn.call('terminal.rm', { terminal: term.address });
      const list = await conn.call<{ terminals: Terminal[] }>('terminal.list');
      expect(list.terminals).toEqual([]);

      // auto_rm (rm: true) exiting with >256 KiB unread output removes itself from terminal.list
      // immediately while letting attached streams drain the full buffered output before Exit.
      const autoTerm = await conn.call<Terminal>('terminal.run', {
        argv: [
          '/bin/sh',
          '-c',
          'sleep 0.15; awk "BEGIN{for(i=0;i<4500;i++) printf \\"%079d\\\\n\\", i}"; printf "AUTO_RM_DONE\\n"; exit 3',
        ],
        cwd: dirs.home,
        size: { cols: 80, rows: 24 },
        rm: true,
      });
      const { stream: autoStream } = await conn.attach({ terminal: autoTerm.address, cols: 80, rows: 24 });
      // Wait for the terminal to exit and disappear from terminal.list BEFORE acking stream credit.
      await waitFor(
        async () => (await conn.call<{ terminals: Terminal[] }>('terminal.list')).terminals.length === 0,
        5000,
        'auto_rm terminal removed from list on exit',
      );
      let autoBytes = 0;
      let autoTail = '';
      const autoSig = AbortSignal.timeout(8000);
      for (;;) {
        const out = await autoStream.recv(autoSig);
        if (out === null) break;
        if ('data' in out) {
          autoBytes += out.data.length;
          autoTail = (autoTail + out.data.toString('utf8')).slice(-256);
          autoStream.ack(out.data.length);
        }
      }
      expect(autoBytes).toBeGreaterThan(WINDOW);
      expect(autoTail).toContain('AUTO_RM_DONE');
      expect(autoStream.exit()).toEqual({ reason: 'exited', exit_code: 3, signal: null });
    } finally {
      conn.close();
    }
  }, 15_000);

  test('4. Hot-Restart Survival: termcore SIGTERM detach preserves live PTYs, ring-buffer replay, and live continuation', async () => {
    const dirs = nextDirs('hr');
    const core1 = newCore(dirs, 'sess-hot');
    await core1.start();
    const sockPath = posix.join(dirs.run, 'hc.sock');

    let addr = '';
    let childPid = 0;
    {
      const { conn } = await dialCore(sockPath);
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

    await core1.detach();
    cleanupCores.pop();
    expect(() => process.kill(childPid, 0)).not.toThrow();

    const core2 = newCore(dirs, 'sess-hot');
    await core2.start();

    const { conn } = await dialCore(sockPath);
    try {
      const list = await conn.call<{ terminals: Terminal[] }>('terminal.list');
      expect(list.terminals).toHaveLength(1);
      expect(list.terminals[0]!.address).toBe(addr);
      expect(list.terminals[0]!.state).toBe('live');
      expect(list.terminals[0]!.pid).toBe(childPid);
      expect(list.terminals[0]!.name).toBe('survivor');
      expect(list.terminals[0]!.labels).toEqual({ keep_tag: 'yes' });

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
    const first = newCore(dirs, 'sess-checkpoint', { ringBytes: 64 << 10 });
    await first.start();
    const sockPath = posix.join(dirs.run, 'hc.sock');
    const old = await dialCore(sockPath);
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
        'exitKey=$(dd bs=1 count=1 2>/dev/null)',
        "printf '\\033[?1049l'",
        'cat >/dev/null',
      ];
      const record = await old.conn.call<Terminal>('terminal.run', {
        argv: ['/bin/sh', '-c', program.join('; ')],
        cwd: dirs.home,
        size: { cols: 80, rows: 24 },
      });
      address = record.address;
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
    await first.detach();
    cleanupCores.pop();

    const next = newCore(dirs, 'sess-checkpoint', { ringBytes: 64 << 10 });
    await next.start();
    const { conn } = await dialCore(sockPath);
    try {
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
      expect(checkpoint.bytes.length).toBeGreaterThan(0);

      // Verify restored replica state on the new Zig termcore daemon.
      const rec = await conn.call<Terminal>('terminal.get', { terminal: address });
      expect(rec.title).toBe('offline');
      expect((await conn.call<{ text: string }>('terminal.read', { terminal: address })).text).toMatch(/^HEAD\s+QUERY:/);

      stream.writeAutomatic(Buffer.from('X'));
      stream.write(Buffer.from('K'));
      let seq = checkpoint.seq;
      let tailSeen = '';
      while (!tailSeen.includes('TAIL:K')) {
        const buf = await receive(FrameKind.Output);
        const delta = buf.subarray(CURSOR_BYTES);
        seq += BigInt(delta.length);
        expect(buf.readBigUInt64BE()).toBe(seq);
        tailSeen += delta.toString('utf8');
      }
      await waitFor(
        async () => (await conn.call<{ text: string }>('terminal.read', { terminal: address })).text.split('\n')[2] === '   TAIL:K',
      );
      // Leave alternate screen: primary screen SHELL must still be intact!
      stream.write(Buffer.from('Q'));
      await waitFor(async () => (await conn.call<{ text: string }>('terminal.read', { terminal: address })).text.startsWith('SHELL'));
      stream.close();
    } finally {
      conn.close();
    }
  }, 20_000);

  test("5. the terminal's variables and machine.exec in a pty-holder of its own", async () => {
    const dirs = nextDirs('v');
    const core = newCore(dirs, 'sess-var');
    await core.start();
    const sockPath = posix.join(dirs.run, 'hc.sock');
    const { conn } = await dialCore(sockPath);
    try {
      const out = posix.join(dirs.home, 'vars.txt');
      const t = await conn.call<Terminal>('terminal.run', {
        argv: ['/bin/sh', '-c', `printf '%s|%s' "$HC_TERMINAL_SOCKET" "$HC_TERMINAL_ID" > ${out}`],
        cwd: dirs.home,
      });
      await waitFor(() => existsSync(out) && readFileSync(out, 'utf8').includes('|'), 5000, 'the variables');
      expect(readFileSync(out, 'utf8')).toBe(`${sockPath}|${t.address}`);

      const res = await conn.call<{ code: number | null; stdout: string; timed_out: boolean }>('machine.exec', {
        argv: ['/bin/sh', '-c', 'echo probe-ok; exit 3'],
        timeout: 10,
      });
      expect(res.code).toBe(3);
      expect(res.timed_out).toBe(false);
      expect(res.stdout).toContain('probe-ok');

      const mixed = await conn.call<{ code: number | null; stdout: string; timed_out: boolean }>('machine.exec', {
        argv: ['/bin/sh', '-c', 'echo START_TOKEN; sleep 0.05; echo END_TOKEN'],
        timeout: 10,
      });
      expect(mixed.code).toBe(0);
      expect(mixed.timed_out).toBe(false);
      expect(mixed.stdout.match(/START_TOKEN/g)).toHaveLength(1);
      expect(mixed.stdout.match(/END_TOKEN/g)).toHaveLength(1);
      expect(mixed.stdout.indexOf('START_TOKEN')).toBeLessThan(mixed.stdout.indexOf('END_TOKEN'));

      // Timeout cleans up child and pty-exec socket.
      const marker = posix.join(dirs.home, 'exec-pid');
      const timed = await conn.call<{ code: number | null; stdout: string; timed_out: boolean }>('machine.exec', {
        argv: ['/bin/sh', '-c', `echo $$ > ${marker}; exec sleep 30`],
        timeout: 1,
      });
      expect(timed.timed_out).toBe(true);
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
        'timed-out exec child to exit',
      );
      expect(readdirSync(core.execDir)).toEqual([]);
    } finally {
      conn.close();
    }
  }, 20_000);

  test('6. which core: a running herdr-core is adopted, else the choice; standalone termcore survives detach & same-version ensure', async () => {
    const dirsH = nextDirs('lg');
    const herdr = new FakeCore();
    await herdr.listen(posix.join(dirsH.run, 'hc.sock'));
    try {
      const tc = new TerminalCore('test', dirsH, { ptyHolderBin: holderBin, termcoreBin: coreBin });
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

    const dirsI = nextDirs('in');
    const tc = new TerminalCore('test', dirsI, { ptyHolderBin: holderBin, termcoreBin: coreBin });
    cleanupTcs.push(tc);
    expect(await tc.choose('auto')).toEqual({ kind: 'internal', running: false });
    expect(await tc.choose('herdr-core')).toEqual({ kind: 'herdr-core', running: false });
    const missing = await callServeHC(tc, { op: Op.HC, action: 'start', core: 'herdr-core' });
    expect([missing.ok, missing.code]).toEqual([false, 'not_installed']);

    const ensured = await callServeHC(tc, { op: Op.HC, action: 'ensure' });
    expect(ensured.ok).toBe(true);
    expect([ensured.hc?.running, ensured.hc?.kind, ensured.hc?.atomic_ensure]).toEqual([true, 'internal', true]);
    expect(ensured.hc?.version?.startsWith('internal-')).toBe(true);
    expect(ensured.hc?.digest).toBeUndefined();

    // Same-version node connecting while termcore is running reuses it with ZERO client disconnect!
    const liveViewer = await dialCore(tc.socket);
    const sameBuildNext = new TerminalCore('test', dirsI, { ptyHolderBin: holderBin, termcoreBin: coreBin });
    cleanupTcs.push(sameBuildNext);
    const sameInoBefore = lstatSync(tc.socket, { bigint: true }).ino;
    const reused = await callServeHC(sameBuildNext, { op: Op.HC, action: 'ensure', core: 'herdr-core' });
    expect([reused.ok, reused.hc?.kind, reused.hc_action]).toEqual([true, 'internal', undefined]);
    expect(lstatSync(tc.socket, { bigint: true }).ino).toBe(sameInoBefore);
    // Live viewer connection remained open and responsive!
    const shellPid = (await liveViewer.conn.call<Terminal>('terminal.run', { argv: ['/bin/sh'], cwd: dirsI.home })).pid!;
    liveViewer.conn.close();

    // Detach closes termcore without ending shell; pty-holders force internal core on next start.
    await tc.handOver(true);
    expect(tc.internal.running).toBe(false);
    expect(() => process.kill(shellPid, 0)).not.toThrow();
    expect(await tc.choose('herdr-core')).toEqual({ kind: 'internal', running: false });

    const next = new TerminalCore('test', dirsI, { ptyHolderBin: holderBin, termcoreBin: coreBin });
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

    // Explicit restart replaces termcore daemon while preserving live terminals.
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

    // One daemon per instance: a second direct start() waits for termcore.lock and rejects.
    const contender = new InternalCore({
      dirs: dirsI,
      session: tc.session,
      socket: tc.socket,
      logger: () => {},
      holderBin,
      coreBin,
      lockWaitMs: 300,
    });
    await expect(contender.start()).rejects.toThrow(/still runs its terminal core/);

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

  test('a daemon runs for the nodes that own it, whoever else is connected, and ends without them', async () => {
    const dirs = nextDirs('ow');
    const node = () => {
      const tc = new TerminalCore('test', dirs, { ptyHolderBin: holderBin, termcoreBin: coreBin });
      cleanupTcs.push(tc);
      (tc.internal as unknown as { o: { daemonArgs: string[] } }).o.daemonArgs = ['--owner-grace-ms', '600'];
      return tc;
    };
    const past = 1500;
    const first = node();
    await callServeHC(first, { op: Op.HC, action: 'ensure' });
    const pid = first.internal.pid!;
    const viewer = await dialCore(first.socket);
    const shellPid = (await viewer.conn.call<Terminal>('terminal.run', { argv: ['/bin/sh'], cwd: dirs.home })).pid!;

    // A node whose event loop stands still keeps its hold.
    Bun.sleepSync(past);
    // Two nodes own it while one follows the other.
    const second = node();
    await second.adopt();
    expect(second.internal.pid).toBe(pid);
    first.release();
    await Bun.sleep(past);
    expect(viewer.conn.err).toBeNull();

    // A connection lost under a daemon that runs on is made again.
    (second.internal as unknown as { ownership: { conn: Conn } }).ownership.conn.close();
    await waitFor(() => second.internal.pid === pid, 5000, 'the node to own its daemon again');
    await Bun.sleep(past);
    expect(viewer.conn.err).toBeNull();

    // As when the node is killed: the viewer does not keep it running.
    second.release();
    await waitFor(() => !existsSync(second.socket), 5000, 'the daemon to end');
    expect(() => process.kill(shellPid, 0)).not.toThrow();
    viewer.conn.close();

    // A node that comes back only then (after a sleep) starts it again.
    const revived = await callServeHC(second, { op: Op.HC, action: 'ensure' });
    expect([revived.ok, revived.hc_action]).toEqual([true, 'start']);
    const again = await dialCore(second.socket);
    try {
      const list = await again.conn.call<{ terminals: Terminal[] }>('terminal.list');
      expect(list.terminals.some((t) => t.pid === shellPid && t.state === 'live')).toBe(true);
    } finally {
      again.conn.close();
    }

    // Without termcore.meta it is still known for a daemon: replaced, then stopped.
    rmSync(second.internal.metaPath);
    const replaced = await callServeHC(second, { op: Op.HC, action: 'ensure' });
    expect([replaced.ok, replaced.hc_action]).toEqual([true, 'restart']);
    rmSync(second.internal.metaPath);
    expect(await second.stop()).toBe(true);
    expect(() => process.kill(shellPid, 0)).toThrow();
  }, 40_000);

  test('7. a run directory that is a link or not the user’s: no core starts or stops in it', async () => {
    const dirs = nextDirs('ln');
    const real = posix.join(tmpRoot, `elsewhere${caseSeq}`);
    mkdirSync(real, { mode: 0o700 });
    rmSync(dirs.run, { recursive: true, force: true });
    symlinkSync(real, dirs.run);
    const tc = new TerminalCore('test', dirs, { ptyHolderBin: holderBin, termcoreBin: coreBin });
    cleanupTcs.push(tc);
    await expect(tc.internal.start()).rejects.toThrow(/is not a directory/);
    await expect(tc.stop()).rejects.toThrow(/is not a directory/);
    expect(readdirSync(real)).toEqual([]);
  });

  test('8. pre-registration SQLITE_FULL rejects terminal.run with no_space without spawning any holder, while runtime OSC persistence never crashes termcore', async () => {
    // 1. Genuine SQLITE_FULL via --max-db-pages rejects terminal.run with kind='no_space'
    //    before spawning pty-holder.
    const dirsFull = nextDirs('full');
    const invokedMarker = posix.join(dirsFull.home, 'holder-invoked');
    const stubHolder = posix.join(dirsFull.home, 'never-invoked-holder');
    writeFileSync(stubHolder, `#!/bin/sh\necho 1 > '${invokedMarker}'\nexit 1\n`, { mode: 0o700 });
    const coreFull = newCore(dirsFull, 'sess-full', { holderBinOverride: stubHolder, maxDbPages: 5 });
    await coreFull.start();
    {
      const { conn } = await dialCore(posix.join(dirsFull.run, 'hc.sock'));
      try {
        const err = await conn
          .call('terminal.run', {
            argv: ['/bin/sh'],
            cwd: dirsFull.home,
            labels: { pad: 'X'.repeat(32 * 1024) },
          })
          .catch((e) => e);
        expect(err).toBeInstanceOf(HCError);
        expect((err as HCError).kind).toBe('no_space');
        expect(existsSync(invokedMarker)).toBe(false);
        expect(readdirSync(coreFull.ptyDir)).toEqual([]);
      } finally {
        conn.close();
      }
    }

    // 2. Under DB write failures on an active terminal: terminal.keep / terminal.label fail cleanly
    //    without mutating in-memory state, while runtime OSC title & cwd updates NEVER crash termcore.
    const dirsOsc = nextDirs('oscerr');
    const coreOsc = newCore(dirsOsc, 'sess-oscerr', { fgPollMs: 0 });
    await coreOsc.start();
    const db = new DatabaseSync(coreOsc.dbPath);
    const { conn } = await dialCore(posix.join(dirsOsc.run, 'hc.sock'));
    try {
      const t = await conn.call<Terminal>('terminal.run', { argv: ['/bin/sh'], cwd: dirsOsc.home });
      db.exec("CREATE TRIGGER fail_update BEFORE UPDATE ON terminals BEGIN SELECT RAISE(ABORT,'disk full'); END");

      await expect(conn.call('terminal.keep', { terminal: t.address, keep: true })).rejects.toThrow();
      expect((await conn.call<Terminal>('terminal.get', { terminal: t.address })).keep).toBe(false);

      await expect(conn.call('terminal.label', { terminal: t.address, labels: { a: '1' } })).rejects.toThrow();
      expect((await conn.call<Terminal>('terminal.get', { terminal: t.address })).labels).toEqual({});

      const { stream } = await conn.attach({ terminal: t.address, cols: 80, rows: 24 });
      try {
        stream.write(Buffer.from("printf '\\033]2;survives-db-err\\007\\033]7;file://host/tmp\\007'; echo ALIVE_OK\n"));
        await waitFor(async () => {
          const cur = await conn.call<Terminal>('terminal.get', { terminal: t.address });
          return cur.title === 'survives-db-err' && cur.cwd === '/tmp';
        });
        const cur = await conn.call<Terminal>('terminal.get', { terminal: t.address });
        expect(cur.state).toBe('live');
        expect(cur.title).toBe('survives-db-err');
        expect(cur.cwd).toBe('/tmp');
      } finally {
        stream.close();
      }
      db.exec('DROP TRIGGER fail_update');
    } finally {
      conn.close();
      db.close();
    }
  });

  test('9. a kept terminal comes back as a new shell at its address, in its directory, when the core runs again; others are gone', async () => {
    const dirs = nextDirs('kp');
    const work = posix.join(dirs.home, 'work');
    mkdirSync(work);
    const core1 = newCore(dirs, 'sess-keep');
    await core1.start();
    const sockPath = posix.join(dirs.run, 'hc.sock');
    let kept: Terminal;
    let plain: Terminal;
    {
      const { conn } = await dialCore(sockPath);
      try {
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
    await core1.stop();
    cleanupCores.pop();
    const core2 = newCore(dirs, 'sess-keep');
    await core2.start();
    const { conn } = await dialCore(sockPath);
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
      expect(list.some((t) => t.address === plain.address)).toBe(false);
    } finally {
      conn.close();
    }
  });

  extended(
    'a kept program stays closed across failed exit writes and repeated adoptions',
    async () => {
      const dirs = nextDirs('intent');
      const first = newCore(dirs, 'sess-intent', { exitGraceMs: 100 });
      await first.start();
      const sockPath = posix.join(dirs.run, 'hc.sock');
      const { conn } = await dialCore(sockPath);
      const db = new DatabaseSync(first.dbPath);
      try {
        const run = () => conn.call<Terminal>('terminal.run', { argv: ['/bin/sleep', '60'], cwd: dirs.home, keep: true });
        const explicit = await run();
        const signaled = await run();
        const unrelated = await run();
        const get = (terminal: string) => conn.call<Terminal>('terminal.get', { terminal });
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
        await first.detach();
        cleanupCores.pop();
        let replacement: number | undefined;
        for (const failing of [true, false]) {
          if (!failing) db.exec('DROP TRIGGER refuse_finish');
          const next = newCore(dirs, 'sess-intent', { exitGraceMs: 100 });
          await next.start();
          const adopted = await dialCore(sockPath);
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
            await next.detach();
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
        const sockPath = posix.join(dirs.run, 'hc.sock');
        const start = async () => {
          const core = newCore(dirs, 'sess-exit', { exitGraceMs: delivery === 'record' ? 200 : 10_000 });
          await core.start();
          const { conn } = await dialCore(sockPath);
          return {
            conn,
            get: (terminal: string) => conn.call<Terminal>('terminal.get', { terminal }),
            async stop(killTerminals = false) {
              conn.close();
              if (killTerminals) await core.stop();
              else await core.detach();
              cleanupCores.pop();
            },
          };
        };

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

  test('same-pid exec changing argv emits a foreground event via poll and terminal.get', async () => {
    for (const mode of ['poll', 'get'] as const) {
      const dirs = nextDirs(`fg-${mode}`);
      const go = posix.join(dirs.home, 'go');
      const ready = posix.join(dirs.home, 'ready');
      const script = posix.join(dirs.home, 'target-agent');
      writeFileSync(script, `#!/bin/sh\necho ready > '${ready}'\nsleep 30\n`, { mode: 0o755 });
      const core = newCore(dirs, `sess-fg-${mode}`, { fgPollMs: mode === 'poll' ? 40 : 0 });
      await core.start();
      const { conn } = await dialCore(posix.join(dirs.run, 'hc.sock'));
      try {
        const { events } = await conn.subscribe({});
        const wrapperArgv = ['/bin/sh', '-c', `while [ ! -e '${go}' ]; do sleep 0.02; done; exec /bin/sh '${script}'`];
        const term = await conn.call<Terminal>('terminal.run', { argv: wrapperArgv, cwd: dirs.home });
        await nextMatchingEvent(events, (n) => n.type === 'created' && n.terminal === term.address);
        const pid = term.pid!;
        expect(pid).toBeGreaterThan(0);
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

  test('kept terminal .exitres survives detach, cleans orphan .exitres, and renames in-place to .exit when exiting offline', async () => {
    const dirs = nextDirs('exitres-restart');
    const go = posix.join(dirs.home, 'go');
    const sockPathHc = posix.join(dirs.run, 'hc.sock');
    const core1 = newCore(dirs, 'sess-exitres', { fgPollMs: 0, exitGraceMs: 100 });
    await core1.start();
    let addr = '';
    const { conn: c1 } = await dialCore(sockPathHc);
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

    await core1.detach();
    cleanupCores.pop();
    const orphanRes = posix.join(ptyDir, 'dead999.exitres');
    writeFileSync(orphanRes, '0'.repeat(64));

    const core2 = newCore(dirs, 'sess-exitres', { fgPollMs: 0, exitGraceMs: 100 });
    await core2.start();
    expect(existsSync(resPath)).toBe(true);
    expect(statSync(resPath).ino).toBe(resIno);
    expect(existsSync(orphanRes)).toBe(false);

    await core2.detach();
    cleanupCores.pop();
    writeFileSync(go, '');
    await waitFor(() => existsSync(exitPath) && !existsSync(sockPath), 5000, 'offline .exit rename and holder exit');
    expect(existsSync(resPath)).toBe(false);
    expect(statSync(exitPath).ino).toBe(resIno);

    const core3 = newCore(dirs, 'sess-exitres', { fgPollMs: 0, exitGraceMs: 100 });
    await core3.start();
    const { conn: c3 } = await dialCore(sockPathHc);
    try {
      const rec = await c3.call<Terminal>('terminal.get', { terminal: addr });
      expect(rec.state).toBe('finished');
      expect(rec.reason).toBe('exited');
      expect(rec.exit_code).toBe(0);
    } finally {
      c3.close();
    }
  });

  test('shared terminal-screen.json vectors match Zig termcore native ghostty-vt screen text', async () => {
    const dirs = nextDirs('vec');
    const ptyDir = posix.join(dirs.run, 'pty');
    mkdirSync(ptyDir, { recursive: true, mode: 0o700 });
    const dbPath = posix.join(dirs.base, 'vec.db');
    const store = TermcoreStore.open(dbPath);
    const peers = new Map<string, { sock: Socket; seq: bigint }>();

    // Register one fake protocol.h v1 holder per vector in SQLite, then let real Zig termcore adopt all of them!
    for (let i = 0; i < screenVectors.length; i++) {
      const addr = `t${i + 1}`;
      const sockPath = posix.join(ptyDir, `${addr}.sock`);
      store.upsertTerminal(newPersistedTerminal(addr, { sock_path: sockPath, cols: 10, rows: 5, pid: process.pid }));
      const srv = createServer((s) => {
        s.on('error', () => {});
        peers.set(addr, { sock: s, seq: 0n });
        s.write(
          encodeFrame(
            PtyMsgKind.Hello,
            Buffer.from(
              JSON.stringify({
                v: 1,
                pid: process.pid,
                pgid: process.pid,
                cols: 10,
                rows: 5,
                exited: false,
                exit_code: 0,
                signal: 0,
                ring_start_seq: 0,
                ring_end_seq: 0,
              }),
            ),
          ),
        );
        s.on('data', (d: Buffer) => {
          if (d[0] === PtyMsgKind.Stop) {
            s.end();
            srv.close();
            rmSync(sockPath, { force: true });
          } else if (d[0] === PtyMsgKind.Resize && d.length >= 9) {
            // Accepted without snapshot; termcore updates grid immediately.
          }
        });
      });
      cleanupServers.push(srv);
      await new Promise<void>((r) => srv.listen(sockPath, r));
    }
    store.close();

    const core = newCore(dirs, 'sess-vec', { dbPath, fgPollMs: 0 });
    await core.start();
    const { conn } = await dialCore(posix.join(dirs.run, 'hc.sock'));
    try {
      const sendData = (addr: string, text: string) => {
        const p = peers.get(addr)!;
        const raw = Buffer.from(text, 'utf8');
        if (raw.length === 0) return;
        p.seq += BigInt(raw.length);
        const payload = Buffer.allocUnsafe(8 + raw.length);
        payload.writeBigUInt64BE(p.seq, 0);
        raw.copy(payload, 8);
        p.sock.write(encodeFrame(PtyMsgKind.Data, payload));
      };
      const waitRead = async (addr: string, expected: string) => {
        let got = '';
        await waitFor(
          async () => {
            got = (await conn.call<{ text: string }>('terminal.read', { terminal: addr })).text;
            return got === expected;
          },
          3000,
          `${addr} screen === ${JSON.stringify(expected)} (got ${JSON.stringify(got)})`,
        );
      };

      for (let i = 0; i < screenVectors.length; i++) {
        const vec = screenVectors[i]!;
        const addr = `t${i + 1}`;
        const { stream } = await conn.attach({ terminal: addr, cols: 10, rows: 5 });
        try {
          sendData(addr, vec.input);
          await waitRead(addr, vec.text);
          if (vec.resize !== undefined && vec.resized !== undefined) {
            stream.resize(vec.resize, 5);
            await waitRead(addr, vec.resized);
          }
          for (const step of vec.steps ?? []) {
            if (typeof step.action === 'number') {
              stream.resize(step.action, 5);
            } else {
              sendData(addr, step.action);
            }
            await waitRead(addr, step.text);
          }
        } finally {
          stream.close();
        }
      }
    } finally {
      conn.close();
    }
  }, 20_000);
});
