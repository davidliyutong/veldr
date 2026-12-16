// Who owns a pty-holder and how it ends (AGENTS.md rule 6,
// docs/deployment.md#remote-resources): no path leaves one running that no
// node can reach or knows of.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Dirs } from '#shared/host/hostdirs.ts';
import { parentOf } from '../sys/proc.ts';
import { Conn, type Terminal } from '#shared/proto/hc/index.ts';
import { InternalCore } from './backend.ts';
import { discoverAndAttachHolders, encodeFrame, spawnPtyHolder, stopHolderAt, PtyMsgKind } from './holder.ts';
import { FINISHED_RETENTION_MS, InternalCoreServer } from './server.ts';
import { TermcoreStore, newPersistedTerminal } from './store.ts';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BUILD_SH = posix.join(REPO_ROOT, 'native/build.sh');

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

async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await Bun.sleep(25);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
}

describe.skipIf(!process.env.EXTENDED_TESTS || process.platform === 'win32')('pty-holder ownership', () => {
  let tmpRoot = '';
  let holderBin = '';
  let seq = 0;
  const cores: InternalCoreServer[] = [];
  /** Holders and programs of this file's own tests, ended whatever a test did. */
  const pids: number[] = [];
  const servers: Server[] = [];

  const nextDirs = (tag: string): Dirs => makeDirs(tmpRoot, `${tag}${++seq}`);
  const newCore = (dirs: Dirs, o: Partial<ConstructorParameters<typeof InternalCoreServer>[0]> = {}) => {
    const core = new InternalCoreServer({ dirs, session: 's', ptyHolderBin: holderBin, heartbeatMs: 0, ...o });
    cores.push(core);
    return core;
  };

  beforeAll(() => {
    // Short: macOS limits unix socket paths to 104 bytes.
    tmpRoot = mkdtempSync('/tmp/tl-');
    const explicit = process.env.PTY_HOLDER_BIN;
    if (explicit && existsSync(explicit)) {
      holderBin = explicit;
    } else {
      holderBin = posix.join(tmpRoot, 'pty-holder');
      execFileSync(BUILD_SH, ['host', 'pty-holder', holderBin], { stdio: 'pipe' });
    }
  }, 60_000);
  afterEach(async () => {
    for (const c of cores.splice(0)) await c.stop({ killTerminals: true }).catch(() => {});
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
    const client = await spawnPtyHolder(holderBin, { sockPath, argv: ['/bin/sh', '-c', 'sleep 300'] });
    const holder = client.holderPid!;
    const program = client.info.pid;
    pids.push(holder, program);
    // Attached, it stays, socket or not: its node still owns it.
    rmSync(dir, { recursive: true, force: true });
    await Bun.sleep(300);
    expect(alive(holder)).toBe(true);
    expect(alive(program)).toBe(true);
    // The node lets go: no one can attach again.
    client.disconnect();
    await waitFor(() => !alive(holder) && !alive(program), 5000, 'the holder and its program to end');
  });

  test('a holder nobody is attached to stays while its socket is there', async () => {
    const sockPath = posix.join(tmpRoot, `stay${++seq}`, 'a.sock');
    const client = await spawnPtyHolder(holderBin, { sockPath, argv: ['/bin/sh', '-c', 'sleep 300'] });
    pids.push(client.holderPid!, client.info.pid);
    await expect(spawnPtyHolder(holderBin, { sockPath, argv: ['/bin/true'] })).rejects.toThrow('occupied');
    expect((await client.status()).pid).toBe(client.info.pid);
    client.disconnect();
    await Bun.sleep(400);
    expect(alive(client.holderPid!)).toBe(true);
    expect(await stopHolderAt(sockPath)).toBe('stopped');
    await waitFor(() => !alive(client.holderPid!) && !existsSync(sockPath), 3000, 'the holder to end');
  });

  test('a holder whose launcher was killed before it learned of it does not stay', async () => {
    const sockPath = posix.join(tmpRoot, `nl${++seq}`, 'a.sock');
    const mark = posix.join(tmpRoot, `mark${seq}`);
    // The launcher's stdout is closed at once: a holder's own pipe to a
    // launcher that is gone looks the same to it.
    const child = spawn(holderBin, ['--detach', '--sock', sockPath, '--', '/bin/sh', '-c', `echo $$ > ${mark}; sleep 300`], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    child.kill('SIGKILL');
    await new Promise((r) => child.once('close', r));
    // Either the holder never got to its program, or both are gone again.
    await Bun.sleep(500);
    if (existsSync(mark)) {
      const program = Number(readFileSync(mark, 'utf8').trim());
      pids.push(program);
      await waitFor(() => !alive(program), 3000, 'the program to end');
    }
    await waitFor(() => !existsSync(sockPath), 3000, 'the socket to go');
  });

  test('a start that fails after the launcher ran ends the holder it left', async () => {
    const sockPath = posix.join(tmpRoot, `ab${++seq}`, 'a.sock');
    const mark = posix.join(tmpRoot, `mark${seq}`);
    const ac = new AbortController();
    const started = spawnPtyHolder(holderBin, { sockPath, argv: ['/bin/sh', '-c', `echo $$ > ${mark}; sleep 300`], signal: ac.signal });
    await waitFor(() => existsSync(mark), 5000, 'the program to start');
    ac.abort(new Error('gave up'));
    // The holder may have been attached to already: then it is the caller's.
    const client = await started.catch(() => null);
    const program = Number(readFileSync(mark, 'utf8').trim());
    pids.push(program);
    if (client) await client.stop();
    await waitFor(() => !alive(program) && !existsSync(sockPath), 5000, 'the holder and its program to end');
  });

  test('a holder of another protocol version is not adopted, and is ended when the core stops', async () => {
    const dirs = nextDirs('v');
    const ptyDir = posix.join(dirs.run, 'pty');
    mkdirSync(ptyDir, { recursive: true, mode: 0o700 });
    const sockPath = posix.join(ptyDir, 't9.sock');
    const got: number[] = [];
    // A holder of a later version, as far as a node sees one.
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

    const lines: string[] = [];
    const adopted = await discoverAndAttachHolders(ptyDir, (l) => lines.push(l));
    expect(adopted).toEqual([]);
    expect(lines.join('\n')).toContain('unsupported protocol version 2');
    // Left as it is: a node that speaks its version adopts it.
    expect(existsSync(sockPath)).toBe(true);

    const core = newCore(dirs);
    await core.start();
    const conn = await dialCore(core.socketPath);
    try {
      expect((await conn.call<{ terminals: Terminal[] }>('terminal.list', {})).terminals).toEqual([]);
    } finally {
      conn.close();
    }
    await core.stop();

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
    await retained.stop();
    // A compatible owner is adopted on retry. A different program at the
    // same address must not receive the old stream or imply an exit.
    version = 1;
    const live = newCore(dirs);
    await live.start();
    const viewer = await dialCore(live.socketPath);
    try {
      const { stream } = await viewer.attach({ terminal: 't9', cols: 80, rows: 24, resumed: true });
      pid++;
      peer!.destroy();
      expect(await stream.recv(AbortSignal.timeout(2000))).toBeNull();
      expect(stream.exit()).toBeNull();
      expect(await viewer.call('terminal.get', { terminal: 't9' })).toMatchObject({ pid: null, state: 'lost' });
    } finally {
      viewer.close();
      await live.stop();
    }
    version = 2;
    renameSync(reservation, exit);
    const retry = newCore(dirs);
    await retry.start();
    const waiting = await dialCore(retry.socketPath);
    try {
      expect(await waiting.call('terminal.get', { terminal: 'reserved' })).toMatchObject({ address: 't9', pid: null, state: 'lost' });
      expect(await waiting.call('terminal.read', { terminal: 't9' })).toMatchObject({ complete: false });
      await expect(waiting.call('terminal.kill', { terminal: 't9' })).rejects.toMatchObject({ kind: 'unavailable' });
      await expect(waiting.call('terminal.rm', { terminal: 't9', force: true })).rejects.toMatchObject({ kind: 'unavailable' });
      await expect(waiting.call('terminal.run', { name: 'reserved', argv: ['/bin/true'] })).rejects.toMatchObject({ kind: 'name_taken' });
      expect(existsSync(exit)).toBe(true);
      expect(await stopHolderAt(sockPath, 1000, { holderPid: process.pid + 1 })).toBe('failed');
      expect(got).not.toContain(PtyMsgKind.Stop);
    } finally {
      waiting.close();
    }
    await retry.stop({ killTerminals: true });
    expect(got).toContain(PtyMsgKind.Stop);
    expect(existsSync(sockPath)).toBe(false);
    const next = newCore(dirs);
    await next.start();
    const after = await dialCore(next.socketPath);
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
    // Started beside the core, as one left by a node that ended between the
    // holder's start and its record.
    const stray = await spawnPtyHolder(holderBin, { sockPath: posix.join(ptyDir, 't77.sock'), argv: ['/bin/sh', '-c', 'sleep 300'] });
    pids.push(stray.holderPid!, stray.info.pid);
    stray.disconnect();
    const exec = await spawnPtyHolder(holderBin, {
      sockPath: posix.join(dirs.run, 'pty-exec', 'x.sock'),
      argv: ['/bin/sh', '-c', 'sleep 300'],
    });
    pids.push(exec.holderPid!, exec.info.pid);
    exec.disconnect();
    // One whose holder was killed: its socket stays, nothing listens.
    const dead = await spawnPtyHolder(holderBin, { sockPath: posix.join(ptyDir, 't78.sock'), argv: ['/bin/sh', '-c', 'sleep 300'] });
    pids.push(dead.info.pid);
    dead.disconnect();
    process.kill(dead.holderPid!, 'SIGKILL');
    await waitFor(() => !alive(dead.holderPid!), 3000, 'the killed holder to go');
    expect(existsSync(dead.sockPath)).toBe(true);

    await core.stop({ killTerminals: true });
    await waitFor(() => ![stray, exec].some((c) => alive(c.holderPid!) || alive(c.info.pid)), 3000, 'the strays to end');
    expect(readdirSync(ptyDir)).toEqual([]);
    expect(readdirSync(posix.join(dirs.run, 'pty-exec'))).toEqual([]);
  });

  test('a core that stops while a terminal starts leaves no holder', async () => {
    const dirs = nextDirs('r');
    const core = newCore(dirs);
    await core.start();
    const conn = await dialCore(core.socketPath);
    const run = conn.call<Terminal>('terminal.run', { argv: ['/bin/sh', '-c', 'sleep 300'] }).catch((e: Error) => e);
    // The request is on its way; the core stops before the holder is up.
    await Bun.sleep(5);
    await core.stop({ killTerminals: true });
    await run;
    conn.close();
    await waitFor(() => readdirSync(posix.join(dirs.run, 'pty')).length === 0, 5000, 'no holder socket to remain');
  });

  test("finished terminals' records go after a day; a kept one that comes back stays", async () => {
    const dirs = nextDirs('p');
    let now = Date.now();
    const core = newCore(dirs, { now: () => now });
    await core.start();
    const conn = await dialCore(core.socketPath);
    try {
      const done = await conn.call<Terminal>('terminal.run', { argv: ['/bin/sh', '-c', 'exit 0'] });
      const live = await conn.call<Terminal>('terminal.run', { argv: ['/bin/sh', '-c', 'sleep 300'] });
      const kept = await conn.call<Terminal>('terminal.run', { argv: ['/bin/sh', '-c', 'sleep 300'], keep: true });
      pids.push(live.pid!, kept.pid!);
      const state = async (a: string) =>
        (await conn.call<{ terminals: Terminal[] }>('terminal.list', {})).terminals.find((t) => t.address === a)?.state;
      await waitFor(async () => (await state(done.address)) === 'finished', 5000, 'the program to finish');
      // The kept one's holder is lost under the node: it comes back when the core runs again.
      const owner = parentOf(kept.pid!);
      if (!owner || owner.ppid <= 1 || owner.ppid === process.pid) throw new Error('no holder for the test program');
      process.kill(owner.ppid, 'SIGKILL');
      await waitFor(async () => (await state(kept.address)) === 'finished', 8000, 'the kept terminal to be lost');

      expect(core.pruneFinished()).toBe(0);
      now += FINISHED_RETENTION_MS + 1000;
      expect(core.pruneFinished()).toBe(1);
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
    const left = await spawnPtyHolder(holderBin, { sockPath, argv: ['/bin/sh', '-c', 'sleep 300'] });
    pids.push(left.holderPid!, left.info.pid);
    left.disconnect();
    const old = new Date(Date.now() - 11 * 60_000);
    utimesSync(sockPath, old, old);
    const ic = new InternalCore({ dirs, session: 's', socket: posix.join(dirs.run, 'hc.sock'), logger: () => {}, holderBin });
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
    const stray = await spawnPtyHolder(holderBin, {
      sockPath: posix.join(ptyDir, 't99.sock'),
      argv: ['/bin/sh', '-c', 'sleep 300'],
    });
    pids.push(stray.holderPid!, stray.info.pid);
    stray.disconnect();
    const core = newCore(dirs);
    await core.start();
    const conn = await dialCore(core.socketPath);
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
    const handleFrame = (s: Socket) => (d: Buffer) => {
      if (d[0] === PtyMsgKind.Stop) {
        s.end();
        srv.close();
        rmSync(sockPath, { force: true });
      } else if (d[0] === PtyMsgKind.Replay) {
        // No REPLAY_END until the next connection, which repeats one byte.
        if (s === first) s.write(data(4, 'BOOT'));
        else s.write(Buffer.concat([data(9, '!TAIL'), encodeFrame(PtyMsgKind.ReplayEnd, cursor(9))]));
      } else if (d[0] === PtyMsgKind.Input) {
        s.write(data(5, '!'));
      }
    };
    const srv = createServer((s) => {
      s.on('error', () => {});
      connects++;
      if (connects === 1) first = s;
      // The next three connections stall at HELLO, as does any opened
      // before the test has checked the disconnected terminal.
      if (connects > 1 && (connects <= 4 || !recover)) return;
      if (connects > 1) replacement = s;
      s.write(hello(connects === 1 ? 4 : 9));
      s.on('data', handleFrame(s));
    });
    servers.push(srv);
    await new Promise<void>((res) => srv.listen(sockPath, res));
    // Seed a DB record so adoptHolders adopts t1.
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
    const conn = await dialCore(core.socketPath);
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
      // One missing byte before exit cannot be recovered by seeing the tail.
      const exit = encodeFrame(PtyMsgKind.Exited, Buffer.from(JSON.stringify({ exit_code: 7, signal: 0 })));
      replacement!.write(Buffer.concat([data(11, 'Z'), exit]));
      await waitFor(async () => (await conn.call<Terminal>('terminal.get', { terminal })).state === 'finished', 1000, 'exit after the gap');
      expect(await read()).toMatchObject({ complete: false, text: expect.stringContaining('BOOT!TAILZ') });
      stream.close();
    } finally {
      conn.close();
    }
  });

  for (const stalled of [false, true]) {
    test(
      stalled
        ? 'a holder that dropped its node for making no progress is attached to again'
        : 'a short pause drains via the ring on the same holder connection',
      async () => {
        const dirs = nextDirs('f');
        const done = posix.join(dirs.home, 'written');
        const core = newCore(dirs, { ringBytes: 64 * 1024 });
        await core.start();
        const conn = await dialCore(core.socketPath);
        try {
          // One bounded transfer, gated by input after the socket is paused.
          // The program waits for the next line while its node catches up.
          const script = [
            'stty -echo || exit 1',
            'printf "READY:%s\\n" "$$"',
            'read -r start && [ "$start" = burst ] || exit 2',
            'dd if=/dev/zero bs=65536 count=32 2>/dev/null || exit 3',
            'printf "\\nTAIL:%s\\n" "$$"',
            ': > "$1"',
            'read -r line || exit 4',
            'printf "REPLY:%s:%s\\n" "$$" "$line"',
            'read -r end',
          ].join('\n');
          const t = await conn.call<Terminal>(
            'terminal.run',
            { argv: ['/bin/sh', '-c', script, 'sh', done] },
            { signal: AbortSignal.timeout(5000) },
          );
          const terminal = t.address;
          const original = core['terminals'].get(terminal)!.holder!;
          pids.push(t.pid!, original.holderPid!);
          const { stream } = await conn.attach({ terminal, cols: 80, rows: 24 });
          async function receive(marker: string) {
            const signal = AbortSignal.timeout(5000);
            let tail = '';
            while (!tail.includes(marker)) {
              const out = await stream.recv(signal);
              if (!out) throw new Error('stream ended before ' + marker);
              if ('data' in out) {
                tail = tail.slice(-marker.length) + out.data.toString();
                stream.ack(out.data.length);
              }
            }
          }
          await receive('READY:' + t.pid);
          const socket = original['socket'];
          socket.pause();
          try {
            stream.write(Buffer.from('burst\n'));
            await waitFor(() => existsSync(done), 5000, 'output to drain while the node is paused');
            expect((await conn.call<Terminal>('terminal.get', { terminal })).state).toBe('live');
            // The native deadline is five seconds after the last successful write.
            if (stalled) await Bun.sleep(5500);
          } finally {
            socket.resume();
          }
          await receive('TAIL:' + t.pid);
          const current = core['terminals'].get(terminal)!.holder!;
          expect(original.closed).toBe(stalled);
          expect(current === original).toBe(!stalled);
          expect(current.info.pid).toBe(t.pid!);
          expect(await conn.call('terminal.get', { terminal })).toMatchObject({ state: 'live', pid: t.pid });
          // The ring wrapped. Seeing its tail is not proof that no bytes were lost.
          expect(await conn.call('terminal.read', { terminal })).toMatchObject({ complete: false });
          stream.write(Buffer.from('ping\n'));
          await receive('REPLY:' + t.pid + ':ping');
          stream.close();
          await conn.call('terminal.rm', { terminal, force: true }, { signal: AbortSignal.timeout(5000) });
          await waitFor(
            () => !alive(t.pid!) && !alive(original.holderPid!) && !existsSync(original.sockPath),
            5000,
            'program and holder to end',
          );
        } finally {
          conn.close();
        }
      },
      30_000,
    );
  }
});
