import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Conn, HCError, type Terminal } from '#shared/proto/hc/index.ts';
import { HOLDER_BUILD_TIMEOUT_MS, testHolder, testTermcore } from '#shared/testdata/ptyHolder.ts';
import { until } from '../testing.ts';
import { listenUnix } from '../sockets.ts';
import { TestDaemon } from './testdata/daemon.ts';

describe.skipIf(!process.env.EXTENDED_TESTS || process.platform === 'win32')('Standalone Zig termcore', () => {
  let tmpRoot = '';
  let holderBin = '';
  let coreBin = '';

  beforeAll(() => {
    tmpRoot = mkdtempSync('/tmp/tcsx-');
    holderBin = testHolder(tmpRoot);
    coreBin = testTermcore(tmpRoot);
  }, HOLDER_BUILD_TIMEOUT_MS);

  afterAll(() => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  class Daemon extends TestDaemon {
    constructor(name: string, args: string[] = []) {
      const dir = join(tmpRoot, name);
      super({
        dirs: { home: dir, base: dir, run: join(dir, 'run') },
        session: 's',
        dbPath: join(dir, 't.db'),
        holderBin,
        coreBin,
        daemonArgs: ['--heartbeat-ms', '0', ...args],
      });
      this.launch();
      daemons.push(this);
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

    const db = new DatabaseSync(first.dbPath);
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
    const db = new DatabaseSync(d.dbPath);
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
