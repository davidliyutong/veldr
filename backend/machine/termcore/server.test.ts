import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { connect, type Server } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dirsOf, makeDirs } from '#shared/host/hostdirs.ts';
import { Fail } from '#shared/lib/fail.ts';
import { HCCode } from '#shared/proto/agentproto/index.ts';
import { Conn, HCError, type Terminal } from '#shared/proto/hc/index.ts';
import { HOLDER_BUILD_TIMEOUT_MS, testHolder, testTermcore } from '#shared/testdata/ptyHolder.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { until } from '../testing.ts';
import * as coresocket from '../coresocket.ts';
import { listenUnix } from '../sockets.ts';
import { InternalCore } from './backend.ts';

describe('InternalCore socket occupancy guard', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  });

  test('InternalCore.start() runs prepareCoreSocket once and rejects occupied socket with 409 before touching binaries or pty-exec', async () => {
    const spy = spyOn(coresocket, 'prepareCoreSocket');
    try {
      const root = tempDir('/tmp/tcs-');
      const dirs = dirsOf(join(root, '.s'));
      makeDirs(dirs);
      const sock = join(dirs.run, 'hc.sock');
      const execDir = join(dirs.run, 'pty-exec');
      mkdirSync(execDir, { recursive: true, mode: 0o700 });
      const oldExecSock = join(execDir, 'old.sock');
      const staleExec = await listenUnix(oldExecSock, (c) => c.destroy());
      await new Promise<void>((r) => staleExec.server.close(() => r()));
      const elevenMinAgo = new Date(Date.now() - 11 * 60_000);
      utimesSync(oldExecSock, elevenMinAgo, elevenMinAgo);

      let probes = 0;
      const live = await listenUnix(sock, (c) => {
        probes++;
        c.on('error', () => {});
        c.destroy();
      });
      servers.push(live.server);

      const ic = new InternalCore({
        dirs,
        session: 's',
        socket: sock,
        logger: () => {},
        holderBin: process.execPath,
        coreBin: process.execPath,
      });
      let err: unknown;
      try {
        await ic.start();
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Fail);
      expect((err as Fail).code).toBe(HCCode.StartFailed);
      expect((err as Fail).status).toBe(409);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(probes).toBe(1);
      expect(ic.running).toBe(false);
      // Occupied socket must fail BEFORE starting termcore or pruning exec sockets.
      expect(existsSync(oldExecSock)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe.skipIf(!process.env.EXTENDED_TESTS || process.platform === 'win32')('InternalCore standalone lifecycle', () => {
  let tmpRoot = '';
  let holderBin = '';
  let coreBin = '';
  const cores: InternalCore[] = [];

  beforeAll(() => {
    tmpRoot = mkdtempSync('/tmp/tcsx-');
    holderBin = testHolder(tmpRoot);
    coreBin = testTermcore(tmpRoot);
  }, HOLDER_BUILD_TIMEOUT_MS);

  afterEach(async () => {
    for (const c of cores.splice(0)) await c.stop().catch(() => {});
  });

  afterAll(() => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('clean start and stale refused socket recovery each invoke prepareCoreSocket once', async () => {
    const spy = spyOn(coresocket, 'prepareCoreSocket');
    try {
      const root1 = join(tmpRoot, 'd1');
      const dirs1 = dirsOf(join(root1, '.s'));
      makeDirs(dirs1);
      const sock1 = join(dirs1.run, 'hc.sock');
      const ic1 = new InternalCore({ dirs: dirs1, session: 's', socket: sock1, logger: () => {}, holderBin, coreBin });
      cores.push(ic1);
      await ic1.start();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(ic1.running).toBe(true);
      await ic1.stop();
      expect(ic1.running).toBe(false);

      spy.mockClear();
      const stale = await listenUnix(sock1, (c) => c.destroy());
      await new Promise<void>((r) => stale.server.close(() => r()));
      const icStale = new InternalCore({ dirs: dirs1, session: 's', socket: sock1, logger: () => {}, holderBin, coreBin });
      cores.push(icStale);
      await icStale.start();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(icStale.running).toBe(true);
      await icStale.stop();
    } finally {
      spy.mockRestore();
    }
  });

  /** A daemon started without a node, on directories of its own. */
  class Daemon {
    readonly dir: string;
    readonly child: ChildProcess;
    readonly exited: Promise<unknown[]>;
    private readonly conns: Conn[] = [];
    constructor(name: string, args: string[] = []) {
      this.dir = join(tmpRoot, name);
      mkdirSync(join(this.dir, 'run'), { recursive: true, mode: 0o700 });
      const own = ['--sock', this.sock, '--db', this.db, '--holder-bin', holderBin, '--session', 's', '--home', this.dir];
      this.child = spawn(coreBin, [...own, ...this.dirArgs, '--heartbeat-ms', '0', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
      this.exited = once(this.child, 'exit');
      daemons.push(this);
    }
    get sock() {
      return join(this.dir, 'run', 'hc.sock');
    }
    get db() {
      return join(this.dir, 't.db');
    }
    get dirArgs() {
      return ['--pty-dir', join(this.dir, 'run', 'pty'), '--exec-dir', join(this.dir, 'run', 'exec')];
    }
    get running() {
      return this.child.exitCode === null && this.child.signalCode === null;
    }
    async dial(): Promise<Conn> {
      for (const until = Date.now() + 10_000; ; await Bun.sleep(20)) {
        const s = connect(this.sock);
        try {
          await once(s, 'connect');
          const { conn } = await Conn.dial(s, AbortSignal.timeout(5000));
          this.conns.push(conn);
          return conn;
        } catch (e) {
          if (Date.now() > until || !this.running) throw e;
        }
      }
    }
    async detach(): Promise<void> {
      for (const c of this.conns.splice(0)) c.close();
      if (this.running) this.child.kill('SIGTERM');
      await this.exited;
    }
    /** `termcore --stop-all` over what the daemon left. */
    async stopAll(): Promise<{ code: unknown; stderr: string }> {
      const p = spawn(coreBin, ['--stop-all', ...this.dirArgs], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      p.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
      const [code] = await once(p, 'close');
      return { code, stderr };
    }
  }
  const daemons: Daemon[] = [];
  afterEach(async () => {
    for (const d of daemons.splice(0)) {
      await d.detach();
      await d.stopAll();
    }
  });

  const answer = () => ({ signal: AbortSignal.timeout(5000) });
  const alive = (pid: number) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  const run = (conn: Conn, script: string) =>
    conn.call<Terminal>('terminal.run', { argv: ['/bin/sh', '-c', script] }, { signal: AbortSignal.timeout(10_000) });
  const refusal = async (p: Promise<unknown>): Promise<string | undefined> => {
    const e = await p.then(
      () => undefined,
      (err: unknown) => err,
    );
    if (e !== undefined && !(e instanceof HCError)) throw e;
    return e?.kind;
  };

  test('text cut inside an emoji and values nested too deeply are answered, also when already stored', async () => {
    const cut = 'a\ud83d';
    const nested = (n: number) => '['.repeat(n) + ']'.repeat(n);
    const first = new Daemon('js');
    let conn = await first.dial();
    const doc = async (name: string) => (await conn.call<{ value: unknown }>('doc.get', { name }, answer())).value;
    await conn.call('doc.set', { name: 'd', value: { title: cut } }, answer());
    expect(await doc('d')).toEqual({ title: 'a\ufffd' });
    const t = await run(conn, 'sleep 60');
    const labelled = await conn.call<Terminal>('terminal.label', { terminal: t.address, labels: { name: cut } }, answer());
    expect(labelled.labels).toEqual({ name: 'a\ufffd' });
    expect(await refusal(conn.call('doc.set', { name: 'deep', value: JSON.parse(nested(20_000)) }, answer()))).toBe('usage');
    await first.detach();

    const db = new DatabaseSync(first.db);
    db.prepare('UPDATE docs SET value = ?').run(JSON.stringify({ title: cut }));
    db.prepare("INSERT INTO docs VALUES ('deep', ?, 1, 0)").run(nested(20_000));
    db.prepare('UPDATE terminals SET labels_json = ?').run(JSON.stringify({ name: cut, kept: 'yes' }));
    db.close();
    conn = await new Daemon('js').dial();
    expect(await doc('d')).toEqual({ title: cut });
    expect(await doc('deep')).toBe(nested(20_000));
    const { terminals } = await conn.call<{ terminals: Terminal[] }>('terminal.list', {}, answer());
    expect(terminals.map((x) => x.labels)).toEqual([{ name: 'a\ufffd', kept: 'yes' }]);
  }, 30_000);

  test('a viewer behind on the output of a removed terminal still gets the rest and how it ended', async () => {
    const conn = await new Daemon('rm').dial();
    const t = await run(conn, 'sleep 1; head -c 1000000 /dev/zero | tr "\\\\0" x; printf END; sleep 60');
    const { stream } = await conn.attach({ terminal: t.address, cols: 80, rows: 24 } as never, answer());
    const until = Date.now() + 15_000;
    // The core's own screen shows the end while the viewer has taken nothing.
    for (;;) {
      const { text } = await conn.call<{ text: string }>('terminal.read', { terminal: t.address, lines: 0 }, answer());
      if (text.includes('END')) break;
      expect(Date.now()).toBeLessThan(until);
      await Bun.sleep(50);
    }
    await conn.call('terminal.rm', { terminal: t.address, force: true }, answer());
    expect((await conn.call<{ terminals: Terminal[] }>('terminal.list', {}, answer())).terminals).toEqual([]);
    let tail = '';
    for (;;) {
      const out = await stream.recv(AbortSignal.timeout(5000));
      if (!out) break;
      if (!('data' in out)) continue;
      tail = (tail + out.data.toString('latin1')).slice(-200);
      stream.ack(out.data.length);
    }
    expect(tail).toContain('END');
    expect(stream.exit()?.reason).toBe('killed');
  }, 40_000);

  test('a terminal whose record cannot be deleted is not reported removed', async () => {
    const d = new Daemon('del');
    const conn = await d.dial();
    const t = await run(conn, 'exit 0');
    const db = new DatabaseSync(d.db);
    try {
      db.exec("CREATE TRIGGER keep BEFORE DELETE ON terminals BEGIN SELECT RAISE(ABORT, 'no'); END");
      const remove = () => conn.call('terminal.rm', { terminal: t.address, force: true }, answer());
      expect(await refusal(remove())).toBe('internal');
      const { terminals } = await conn.call<{ terminals: Terminal[] }>('terminal.list', {}, answer());
      expect(terminals.map((x) => x.address)).toEqual([t.address]);
      db.exec('DROP TRIGGER keep');
      await remove();
      expect(db.prepare('SELECT count(*) AS n FROM terminals').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  }, 30_000);

  test('a start that fails after opening its database exits by itself', async () => {
    const dir = join(tmpRoot, 'fail', 'run');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'hc.sock'), '');
    expect(await new Daemon('fail').exited).toEqual([1, null]);
  }, 20_000);

  test('a command that ignores its end does not hold up the other clients', async () => {
    const daemon = new Daemon('block');
    const conn = await daemon.dial();
    const started = join(daemon.dir, 'started');
    const gone = new AbortController();
    const exec = conn.call(
      'machine.exec',
      { argv: ['/bin/sh', '-c', 'trap \'\' TERM HUP; : > "$1"; exec sleep 30', 'sh', started] },
      { signal: gone.signal },
    );
    exec.catch(() => {});
    await until(() => existsSync(started), 'the command to ignore TERM');
    gone.abort();
    const from = performance.now();
    await conn.call('templates.list', {}, answer());
    // The holder waits 500 ms before it kills.
    expect(performance.now() - from).toBeLessThan(400);
  }, 30_000);

  test('without its hc.sock the daemon ends, says so in its log, and leaves the terminals', async () => {
    const log = join(tmpRoot, 'gone.log');
    const d = new Daemon('gone', ['--log', log]);
    const t = await run(await d.dial(), 'sleep 60');
    rmSync(d.sock);
    expect(await d.exited).toEqual([0, null]);
    expect(alive(t.pid!)).toBe(true);
    expect(statSync(log).mode & 0o777).toBe(0o600);
    expect(readFileSync(log, 'utf8')).toContain('hc.sock is gone');
  }, 30_000);

  test('--stop-all ends terminals that ignore SIGTERM side by side, and reports what stays', async () => {
    const d = new Daemon('all');
    const conn = await d.dial();
    const script = "trap '' TERM HUP; echo READY; while :; do sleep 1; done";
    const terms = await Promise.all(Array.from({ length: 24 }, () => run(conn, script)));
    await d.detach();
    const from = performance.now();
    expect(await d.stopAll()).toEqual({ code: 0, stderr: '' });
    expect(performance.now() - from).toBeLessThan(4000);
    expect(terms.filter((t) => alive(t.pid!))).toEqual([]);

    const deaf = await listenUnix(join(d.dir, 'run', 'pty', 't999.sock'), (c) => c.on('error', () => {}));
    try {
      const left = await d.stopAll();
      expect(left.code).toBe(1);
      expect(left.stderr).toContain('1 terminal holder(s) did not stop');
    } finally {
      deaf.server.close();
      rmSync(join(d.dir, 'run', 'pty', 't999.sock'), { force: true });
    }
  }, 60_000);

  test('core.own: any owner keeps the daemon, another client does not, and without one it detaches', async () => {
    const grace = 700;
    const past = 2 * grace;
    const d = new Daemon('own', ['--owner-grace-ms', String(grace)]);
    const viewer = await d.dial();
    const owners = [await d.dial(), await d.dial()];
    for (const o of owners) {
      await o.call('core.own', {}, answer());
      await o.call('core.own', {}, answer());
    }
    const t = await run(viewer, 'sleep 60');
    await Bun.sleep(past);
    owners[0]!.close();
    await Bun.sleep(past);
    expect(d.running).toBe(true);
    // An owner that comes within the grace takes over.
    owners[1]!.close();
    await Bun.sleep(grace / 4);
    const next = await d.dial();
    await next.call('core.own', {}, answer());
    await Bun.sleep(past);
    expect(d.running).toBe(true);
    next.close();
    expect(await d.exited).toEqual([0, null]);
    expect(viewer.err).not.toBeNull();
    expect(alive(t.pid!)).toBe(true);

    // One that nobody ever owned ends as well.
    expect(await new Daemon('own', ['--owner-grace-ms', String(grace)]).exited).toEqual([0, null]);
  }, 40_000);
});
