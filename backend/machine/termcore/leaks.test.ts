// Who owns a pty-holder and how it ends (AGENTS.md rule 6,
// docs/deployment.md#remote-resources): no path leaves one running that no
// node can reach or knows of.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Dirs } from '#shared/host/hostdirs.ts';
import { extended } from '#shared/testdata/extended.ts';
import { Conn, type Terminal } from '#shared/proto/hc/index.ts';
import { InternalCore } from './backend.ts';
import { discoverAndAttachHolders, encodeFrame, spawnPtyHolder, stopHolderAt, PtyMsgKind } from './holder.ts';
import { FINISHED_RETENTION_MS, InternalCoreServer } from './server.ts';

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
    const fake = createServer((c) => {
      c.write(
        encodeFrame(
          PtyMsgKind.Hello,
          Buffer.from(
            JSON.stringify({
              v: 2,
              pid: 1,
              pgid: 1,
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
    await core.stop({ killTerminals: true });
    expect(got).toContain(PtyMsgKind.Stop);
    expect(existsSync(sockPath)).toBe(false);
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
      process.kill(parentOf(kept.pid!), 'SIGKILL');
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

  extended(
    "a terminal whose program floods a node that stands still stays live, and its holder the node's",
    async () => {
      const dirs = nextDirs('f');
      const core = newCore(dirs);
      await core.start();
      const conn = await dialCore(core.socketPath);
      try {
        const t = await conn.call<Terminal>('terminal.run', { argv: ['/bin/sh', '-c', 'yes 0123456789012345678901234567890123456789'] });
        pids.push(t.pid!);
        for (let i = 0; i < 6; i++) {
          await Bun.sleep(500);
          // The node's loop stands still for a moment.
          if (i === 2) Bun.sleepSync(400);
          expect((await conn.call<Terminal>('terminal.get', { terminal: t.address })).state).toBe('live');
        }
        // Still the node's: it ends the program.
        await conn.call('terminal.rm', { terminal: t.address, force: true });
        await waitFor(() => !alive(t.pid!), 5000, 'the program to end');
      } finally {
        conn.close();
      }
    },
    30_000,
  );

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

  test('a live holder that times out HELLO past the fast retries stays live and recovers', async () => {
    const dirs = nextDirs('t');
    const ptyDir = posix.join(dirs.run, 'pty');
    mkdirSync(ptyDir, { recursive: true, mode: 0o700 });
    const sockPath = posix.join(ptyDir, 't1.sock');
    const hello = encodeFrame(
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
          ring_end_seq: 0,
        }),
      ),
    );
    const replayEnd = encodeFrame(PtyMsgKind.ReplayEnd, Buffer.alloc(8));
    let connects = 0;
    let initialSock: import('node:net').Socket | null = null;
    const handleFrame = (s: import('node:net').Socket) => (d: Buffer) => {
      if (d[0] === PtyMsgKind.Stop) {
        s.end();
        srv.close();
        rmSync(sockPath, { force: true });
      } else if (d[0] === PtyMsgKind.Replay) {
        s.write(replayEnd);
      }
    };
    const srv = createServer((s) => {
      s.on('error', () => {});
      connects++;
      if (connects === 1) {
        // Initial adoption succeeds.
        initialSock = s;
        s.write(hello);
        s.on('data', handleFrame(s));
      } else if (connects <= 4) {
        // Next 3 reconnect attempts accept the socket but stall HELLO (ETIMEDOUT).
      } else {
        // 5th connection (after fast retries + live retry) answers HELLO again.
        s.write(hello);
        s.on('data', handleFrame(s));
      }
    });
    servers.push(srv);
    await new Promise<void>((res) => srv.listen(sockPath, res));
    // Seed a DB record so adoptHolders adopts t1.
    const { TermcoreStore, newPersistedTerminal } = await import('./store.ts');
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
      expect((await conn.call<Terminal>('terminal.get', { terminal: 't1' })).state).toBe('live');
      // Drop the initial connection so reattach triggers.
      initialSock!.destroy();
      await waitFor(() => connects >= 5, 3000, 'reattach to retry past fast waits and recover');
      await Bun.sleep(50);
      expect((await conn.call<Terminal>('terminal.get', { terminal: 't1' })).state).toBe('live');
    } finally {
      conn.close();
    }
  });

  extended(
    'a holder that dropped its node for making no progress is attached to again',
    async () => {
      const dirs = nextDirs('s');
      const core = newCore(dirs);
      await core.start();
      const conn = await dialCore(core.socketPath);
      try {
        const t = await conn.call<Terminal>('terminal.run', { argv: ['/bin/sh', '-c', 'yes 0123456789012345678901234567890123456789'] });
        pids.push(t.pid!);
        await Bun.sleep(300);
        // Longer than the holder waits for a client that reads nothing (5 s).
        Bun.sleepSync(6500);
        await Bun.sleep(1500);
        expect((await conn.call<Terminal>('terminal.get', { terminal: t.address })).state).toBe('live');
        await conn.call('terminal.rm', { terminal: t.address, force: true });
        await waitFor(() => !alive(t.pid!), 5000, 'the program to end');
      } finally {
        conn.close();
      }
    },
    40_000,
  );
});

/** The holder of a program of this file's own: its parent. */
function parentOf(program: number): number {
  return Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(program)], { encoding: 'utf8' }).trim());
}
