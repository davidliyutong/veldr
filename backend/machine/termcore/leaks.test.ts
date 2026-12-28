// Who owns a veldr-holder and how it ends (AGENTS.md rule 6,
// docs/deployment.md#remote-resources): no path leaves one running that no
// node can reach or knows of.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { posix } from 'node:path';
import { HOLDER_BUILD_TIMEOUT_MS, testHolder, testTermcore } from '#shared/testdata/ptyHolder.ts';
import type { Dirs } from '#shared/host/hostdirs.ts';
import { parentOf } from '../sys/proc.ts';
import { Conn, type Terminal } from '#shared/proto/hc/index.ts';
import { InternalCore } from './backend.ts';
import { encodeFrame, PtyMsgKind, spawnHolderV1, stopHolderV1At } from './testdata/holderV1.ts';
import { TermcoreStore, newPersistedTerminal } from './store.ts';

function makeDirs(root: string, name: string): Dirs {
  const home = posix.join(root, name);
  const base = posix.join(home, '.state');
  const host = posix.join(base, 'h');
  const run = posix.join(root, `r-${name}`);
  for (const d of [home, base, host, run]) mkdirSync(d, { recursive: true, mode: 0o700 });
  return { home, base, host, run };
}

async function dialCore(sockPath: string): Promise<Conn> {
  const sock = connect(sockPath);
  sock.on('error', () => {});
  await new Promise<void>((res, rej) => {
    sock.once('connect', res);
    sock.once('error', rej);
  });
  return (await Conn.dial(sock, AbortSignal.timeout(5000))).conn;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

describe.skipIf(!process.env.EXTENDED_TESTS || process.platform === 'win32')('veldr-holder & termcore ownership', () => {
  let tmpRoot = '';
  let holderBin = '';
  let coreBin = '';
  let seq = 0;
  const cores: InternalCore[] = [];
  /** Holders and programs of this file's own tests, ended whatever a test did. */
  const pids: number[] = [];
  const servers: Server[] = [];

  async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await pred()) return;
      await Bun.sleep(25);
    }
    throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
  }

  const nextDirs = (tag: string): Dirs => makeDirs(tmpRoot, `${tag}${++seq}`);
  const newCore = (
    dirs: Dirs,
    o: {
      dbPath?: string;
      ringBytes?: number;
      reattachTimeoutMs?: number;
      reattachWaitsMs?: number[];
      reattachLiveWaitMs?: number;
      finishedRetentionMs?: number;
    } = {},
  ) => {
    const daemonArgs: string[] = ['--heartbeat-ms', '0', '--fg-poll-ms', '0'];
    if (o.ringBytes !== undefined) daemonArgs.push('--ring-bytes', String(o.ringBytes));
    if (o.reattachTimeoutMs !== undefined) daemonArgs.push('--reattach-timeout-ms', String(o.reattachTimeoutMs));
    if (o.reattachWaitsMs !== undefined) daemonArgs.push('--reattach-waits-ms', o.reattachWaitsMs.join(','));
    if (o.reattachLiveWaitMs !== undefined) daemonArgs.push('--reattach-live-wait-ms', String(o.reattachLiveWaitMs));
    if (o.finishedRetentionMs !== undefined) daemonArgs.push('--finished-retention-ms', String(o.finishedRetentionMs));
    const core = new InternalCore({
      dirs,
      session: 's',
      socket: posix.join(dirs.run, 'hc.sock'),
      logger: () => {},
      holderBin,
      coreBin,
      dbPath: o.dbPath,
      daemonArgs,
    });
    cores.push(core);
    return core;
  };

  beforeAll(() => {
    // Short: macOS limits unix socket paths to 104 bytes.
    tmpRoot = mkdtempSync('/tmp/tl-');
    holderBin = testHolder(tmpRoot);
    coreBin = testTermcore(tmpRoot);
  }, HOLDER_BUILD_TIMEOUT_MS);

  afterEach(async () => {
    for (const c of cores.splice(0)) await c.stop().catch(() => {});
    for (const s of servers.splice(0)) s.close();
    for (const pid of pids.splice(0)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ended, as it should have
      }
    }
  });

  afterAll(() => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('a holder nobody is attached to ends with its program once its socket is gone', async () => {
    const dir = posix.join(tmpRoot, `gone${++seq}`);
    const sockPath = posix.join(dir, 'a.sock');
    const client = await spawnHolderV1(holderBin, { sockPath, argv: ['/bin/sh', '-c', 'sleep 300'] });
    const holder = client.holderPid!;
    const program = client.info.pid;
    pids.push(holder, program);
    // Attached, it stays, socket or not: its owner still owns it.
    rmSync(dir, { recursive: true, force: true });
    await Bun.sleep(300);
    expect(alive(holder)).toBe(true);
    expect(alive(program)).toBe(true);
    // Owner lets go: no one can attach again.
    client.disconnect();
    await waitFor(() => !alive(holder) && !alive(program), 5000, 'the holder and its program to end');
  });

  test('a holder nobody is attached to stays while its socket is there', async () => {
    const sockPath = posix.join(tmpRoot, `stay${++seq}`, 'a.sock');
    const client = await spawnHolderV1(holderBin, { sockPath, argv: ['/bin/sh', '-c', 'sleep 300'] });
    pids.push(client.holderPid!, client.info.pid);
    await expect(spawnHolderV1(holderBin, { sockPath, argv: ['/bin/true'] })).rejects.toThrow();
    expect((await client.status()).pid).toBe(client.info.pid);
    client.disconnect();
    await Bun.sleep(400);
    expect(alive(client.holderPid!)).toBe(true);
    expect(await stopHolderV1At(sockPath)).toBe('stopped');
    await waitFor(() => !alive(client.holderPid!) && !existsSync(sockPath), 3000, 'the holder to end');
  });

  test('a holder whose launcher was killed before it learned of it does not stay', async () => {
    const sockPath = posix.join(tmpRoot, `nl${++seq}`, 'a.sock');
    const mark = posix.join(tmpRoot, `mark${seq}`);
    const child = spawn(holderBin, ['--detach', '--sock', sockPath, '--', '/bin/sh', '-c', `echo $$ > ${mark}; sleep 300`], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    child.kill('SIGKILL');
    await new Promise((r) => child.once('close', r));
    await Bun.sleep(500);
    if (existsSync(mark)) {
      const program = Number(readFileSync(mark, 'utf8').trim());
      pids.push(program);
      await waitFor(() => !alive(program), 3000, 'the program to end');
    }
    await waitFor(() => !existsSync(sockPath), 3000, 'the socket to go');
  });

  test('a holder of another protocol version is not adopted, and is ended when the core stops', async () => {
    const dirs = nextDirs('v');
    const ptyDir = posix.join(dirs.run, 'pty');
    mkdirSync(ptyDir, { recursive: true, mode: 0o700 });
    const sockPath = posix.join(ptyDir, 't9.sock');
    const got: number[] = [];
    let version = 2;
    let pid = process.pid;
    let peer: Socket;
    const fake = createServer((c) => {
      peer = c;
      c.write(
        encodeFrame(
          PtyMsgKind.Hello,
          Buffer.from(
            JSON.stringify({
              v: version,
              pid,
              pgid: pid,
              cols: 80,
              rows: 24,
              exited: false,
              exit_code: 0,
              signal: 0,
              ring_start_seq: 0,
              ring_end_seq: 0,
            }),
          ),
        ),
      );
      c.on('error', () => {});
      c.on('data', (d: Buffer) => {
        got.push(d[0]!);
        if (d[0] === PtyMsgKind.Stop) {
          c.destroy();
          fake.close();
          rmSync(sockPath, { force: true });
        }
      });
    });
    servers.push(fake);
    await new Promise<void>((r) => fake.listen(sockPath, r));

    const core = newCore(dirs);
    await core.start();
    const sock = posix.join(dirs.run, 'hc.sock');
    const conn = await dialCore(sock);
    try {
      expect((await conn.call<{ terminals: Terminal[] }>('terminal.list', {})).terminals).toEqual([]);
    } finally {
      conn.close();
    }
    // Left as it is: a node that speaks its version adopts it.
    expect(existsSync(sockPath)).toBe(true);
    await core.detach();

    // The same unknown listener with a recorded kept program. Losing a
    // handshake cannot authorize a replacement, even with an exit on disk.
    const db = TermcoreStore.open(core.dbPath);
    try {
      db.upsertTerminal(newPersistedTerminal('t9', { name: 'reserved', keep: true, sock_path: sockPath, pid: process.pid }));
    } finally {
      db.close();
    }
    const reservation = posix.join(ptyDir, 't9.exitres');
    const exit = posix.join(ptyDir, 't9.exit');
    writeFileSync(reservation, `0 0 ${process.pid}\n`);
    const retained = newCore(dirs);
    await retained.start();
    expect(existsSync(reservation)).toBe(true);
    await retained.detach();

    // A compatible owner is adopted on retry. A different program at the
    // same address must not receive the old stream or imply an exit.
    version = 1;
    const live = newCore(dirs, { reattachWaitsMs: [0, 20, 20], reattachTimeoutMs: 100 });
    await live.start();
    const viewer = await dialCore(sock);
    try {
      const { stream } = await viewer.attach({ terminal: 't9', cols: 80, rows: 24, resumed: true });
      pid++;
      peer!.destroy();
      expect(await stream.recv(AbortSignal.timeout(2000))).toBeNull();
      expect(stream.exit()).toBeNull();
      expect(await viewer.call('terminal.get', { terminal: 't9' })).toMatchObject({ pid: null, state: 'lost' });
    } finally {
      viewer.close();
      await live.detach();
    }

    version = 2;
    renameSync(reservation, exit);
    const retry = newCore(dirs);
    await retry.start();
    const waiting = await dialCore(sock);
    try {
      expect(await waiting.call('terminal.get', { terminal: 'reserved' })).toMatchObject({ address: 't9', pid: null, state: 'lost' });
      expect(await waiting.call('terminal.read', { terminal: 't9' })).toMatchObject({ complete: false });
      await expect(waiting.call('terminal.kill', { terminal: 't9' })).rejects.toMatchObject({ kind: 'unavailable' });
      await expect(waiting.call('terminal.rm', { terminal: 't9', force: true })).rejects.toMatchObject({ kind: 'unavailable' });
      await expect(waiting.call('terminal.run', { name: 'reserved', argv: ['/bin/true'] })).rejects.toMatchObject({ kind: 'name_taken' });
      expect(existsSync(exit)).toBe(true);
    } finally {
      waiting.close();
    }
    await retry.stop();
    expect(got).toContain(PtyMsgKind.Stop);
    expect(existsSync(sockPath)).toBe(false);

    const next = newCore(dirs);
    await next.start();
    const after = await dialCore(sock);
    try {
      expect(await after.call('terminal.get', { terminal: 't9' })).toMatchObject({
        state: 'finished',
        reason: 'exited',
        pid: process.pid,
        exit_code: 0,
      });
    } finally {
      after.close();
    }
  });

  test('stopping the core ends holders no record names and removes sockets nothing listens on', async () => {
    const dirs = nextDirs('o');
    const ptyDir = posix.join(dirs.run, 'pty');
    const core = newCore(dirs);
    await core.start();
    const stray = await spawnHolderV1(holderBin, { sockPath: posix.join(ptyDir, 't77.sock'), argv: ['/bin/sh', '-c', 'sleep 300'] });
    pids.push(stray.holderPid!, stray.info.pid);
    stray.disconnect();
    const exec = await spawnHolderV1(holderBin, {
      sockPath: posix.join(dirs.run, 'pty-exec', 'x.sock'),
      argv: ['/bin/sh', '-c', 'sleep 300'],
    });
    pids.push(exec.holderPid!, exec.info.pid);
    exec.disconnect();
    const dead = await spawnHolderV1(holderBin, { sockPath: posix.join(ptyDir, 't78.sock'), argv: ['/bin/sh', '-c', 'sleep 300'] });
    pids.push(dead.info.pid);
    dead.disconnect();
    process.kill(dead.holderPid!, 'SIGKILL');
    await waitFor(() => !alive(dead.holderPid!), 3000, 'the killed holder to go');
    expect(existsSync(dead.sockPath)).toBe(true);

    await core.stop();
    await waitFor(() => ![stray, exec].some((c) => alive(c.holderPid!) || alive(c.info.pid)), 3000, 'the strays to end');
    expect(readdirSync(ptyDir)).toEqual([]);
    expect(readdirSync(posix.join(dirs.run, 'pty-exec'))).toEqual([]);
  });

  test('a core that stops while a terminal starts leaves no holder', async () => {
    const dirs = nextDirs('r');
    const core = newCore(dirs);
    await core.start();
    const conn = await dialCore(posix.join(dirs.run, 'hc.sock'));
    const run = conn.call<Terminal>('terminal.run', { argv: ['/bin/sh', '-c', 'sleep 300'] }).catch((e: Error) => e);
    await Bun.sleep(5);
    await core.stop();
    await run;
    conn.close();
    await waitFor(() => readdirSync(posix.join(dirs.run, 'pty')).length === 0, 5000, 'no holder socket to remain');
  });

  test("finished terminals' records go after retention; a kept one that comes back stays", async () => {
    const dirs = nextDirs('p');
    const core = newCore(dirs, { finishedRetentionMs: 200 });
    await core.start();
    const conn = await dialCore(posix.join(dirs.run, 'hc.sock'));
    try {
      const done = await conn.call<Terminal>('terminal.run', { argv: ['/bin/sh', '-c', 'exit 0'] });
      const live = await conn.call<Terminal>('terminal.run', { argv: ['/bin/sh', '-c', 'sleep 300'] });
      const kept = await conn.call<Terminal>('terminal.run', { argv: ['/bin/sh', '-c', 'sleep 300'], keep: true });
      pids.push(live.pid!, kept.pid!);
      const state = async (a: string) =>
        (await conn.call<{ terminals: Terminal[] }>('terminal.list', {})).terminals.find((t) => t.address === a)?.state;
      await waitFor(async () => (await state(done.address)) === 'finished', 5000, 'the program to finish');
      const owner = parentOf(kept.pid!);
      if (!owner || owner.ppid <= 1 || owner.ppid === process.pid) throw new Error('no holder for the test program');
      process.kill(owner.ppid, 'SIGKILL');
      await waitFor(async () => (await state(kept.address)) === 'finished', 8000, 'the kept terminal to be lost');

      await Bun.sleep(250);
      const res = await conn.call<{ pruned: number }>('core.prune', {});
      expect(res.pruned).toBe(1);
      expect(await state(done.address)).toBeUndefined();
      expect(await state(live.address)).toBe('live');
      expect(await state(kept.address)).toBe('finished');
    } finally {
      conn.close();
    }
  }, 20_000);

  test("an old machine.exec's holder is ended when the core starts", async () => {
    const dirs = nextDirs('e');
    const sockPath = posix.join(dirs.run, 'pty-exec', 'old.sock');
    const left = await spawnHolderV1(holderBin, { sockPath, argv: ['/bin/sh', '-c', 'sleep 300'] });
    pids.push(left.holderPid!, left.info.pid);
    left.disconnect();
    const old = new Date(Date.now() - 11 * 60_000);
    utimesSync(sockPath, old, old);
    const ic = newCore(dirs);
    await ic.start();
    try {
      await waitFor(() => !alive(left.holderPid!) && !alive(left.info.pid), 3000, 'the exec holder to end');
      expect(existsSync(sockPath)).toBe(false);
    } finally {
      await ic.stop();
    }
  });

  test('adoptHolders stops unrecorded holders instead of adopting nameless terminals', async () => {
    const dirs = nextDirs('u');
    const ptyDir = posix.join(dirs.run, 'pty');
    mkdirSync(ptyDir, { recursive: true, mode: 0o700 });
    const stray = await spawnHolderV1(holderBin, {
      sockPath: posix.join(ptyDir, 't99.sock'),
      argv: ['/bin/sh', '-c', 'sleep 300'],
    });
    pids.push(stray.holderPid!, stray.info.pid);
    stray.disconnect();
    const core = newCore(dirs);
    await core.start();
    const conn = await dialCore(posix.join(dirs.run, 'hc.sock'));
    try {
      const list = await conn.call<{ terminals: Terminal[] }>('terminal.list', {});
      expect(list.terminals).toEqual([]);
      await waitFor(() => !alive(stray.holderPid!) && !alive(stray.info.pid), 3000, 'unrecorded holder stopped');
    } finally {
      conn.close();
    }
  });

  test('adoption accepts input before replay ends and retries a live socket past the fast waits', async () => {
    const dirs = nextDirs('t');
    const ptyDir = posix.join(dirs.run, 'pty');
    mkdirSync(ptyDir, { recursive: true, mode: 0o700 });
    const sockPath = posix.join(ptyDir, 't1.sock');
    const hello = (end: number) =>
      encodeFrame(
        PtyMsgKind.Hello,
        Buffer.from(
          JSON.stringify({
            v: 1,
            pid: process.pid,
            pgid: process.pid,
            cols: 80,
            rows: 24,
            exited: false,
            exit_code: 0,
            signal: 0,
            ring_start_seq: 0,
            ring_end_seq: end,
          }),
        ),
      );
    const cursor = (end: number) => {
      const buf = Buffer.alloc(8);
      buf.writeBigUInt64BE(BigInt(end));
      return buf;
    };
    const data = (end: number, text: string) => encodeFrame(PtyMsgKind.Data, Buffer.concat([cursor(end), Buffer.from(text)]));
    let connects = 0;
    let first: Socket;
    let replacement: Socket;
    let recover = false;
    const handleFrame = (s: Socket) => {
      let buf = Buffer.alloc(0);
      return (d: Buffer) => {
        buf = Buffer.concat([buf, d]);
        while (buf.length >= 5) {
          const kind = buf[0]!;
          const len = buf.readUInt32BE(1);
          if (buf.length < 5 + len) break;
          buf = buf.subarray(5 + len);
          if (kind === PtyMsgKind.Stop) {
            s.end();
            srv.close();
            rmSync(sockPath, { force: true });
          } else if (kind === PtyMsgKind.Replay) {
            if (s === first) s.write(data(4, 'BOOT'));
            else s.write(Buffer.concat([data(9, '!TAIL'), encodeFrame(PtyMsgKind.ReplayEnd, cursor(9))]));
          } else if (kind === PtyMsgKind.Input) {
            s.write(data(5, '!'));
          }
        }
      };
    };
    const srv = createServer((s) => {
      s.on('error', () => {});
      connects++;
      if (connects === 1) first = s;
      if (connects > 1 && (connects <= 4 || !recover)) return;
      if (connects > 1) replacement = s;
      s.write(hello(connects === 1 ? 4 : 9));
      s.on('data', handleFrame(s));
    });
    servers.push(srv);
    await new Promise<void>((res) => srv.listen(sockPath, res));
    const dbPath = posix.join(dirs.base, 't-reattach.db');
    const st = TermcoreStore.open(dbPath);
    st.upsertTerminal(newPersistedTerminal('t1', { sock_path: sockPath, cols: 80, rows: 24, pid: process.pid }));
    st.close();

    const core = newCore(dirs, {
      dbPath,
      reattachTimeoutMs: 60,
      reattachWaitsMs: [0, 20, 20],
      reattachLiveWaitMs: 30,
    });
    await core.start();
    const conn = await dialCore(posix.join(dirs.run, 'hc.sock'));
    try {
      const terminal = 't1';
      const read = () => conn.call<{ text: string; complete: boolean }>('terminal.read', { terminal });
      await waitFor(async () => (await read()).text.includes('BOOT'), 1000, 'the initial bytes without REPLAY_END');
      expect((await read()).complete).toBe(false);
      const { stream } = await conn.attach({ terminal, cols: 80, rows: 24 });
      stream.write(Buffer.from('ping'));
      await waitFor(async () => (await read()).text.includes('BOOT!'), 1000, 'input during replay');
      first!.destroy();
      await waitFor(() => connects >= 2, 1000, 'reattachment to start');
      await expect(conn.attach({ terminal, cols: 80, rows: 24 })).rejects.toMatchObject({ kind: 'unavailable' });
      await expect(conn.call('terminal.kill', { terminal })).rejects.toMatchObject({ kind: 'unavailable' });
      await expect(conn.call('terminal.rm', { terminal, force: true })).rejects.toMatchObject({ kind: 'unavailable' });
      recover = true;
      await waitFor(async () => (await read()).complete, 3000, 'the replacement connection to complete replay');
      expect(connects).toBeGreaterThanOrEqual(5);
      expect((await read()).text).toContain('BOOT!TAIL');
      expect((await conn.call<Terminal>('terminal.get', { terminal })).state).toBe('live');
      const exit = encodeFrame(PtyMsgKind.Exited, Buffer.from(JSON.stringify({ exit_code: 7, signal: 0 })));
      replacement!.write(Buffer.concat([data(11, 'Z'), exit]));
      await waitFor(async () => (await conn.call<Terminal>('terminal.get', { terminal })).state === 'finished', 1000, 'exit after the gap');
      expect(await read()).toMatchObject({ complete: false, text: expect.stringContaining('BOOT!TAILZ') });
      stream.close();
    } finally {
      conn.close();
    }
  });
});
