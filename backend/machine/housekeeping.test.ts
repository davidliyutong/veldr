import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { afterAll, describe, expect, test } from 'bun:test';
import { extended } from '#shared/testdata/extended.ts';
import {
  existsSync,
  lutimesSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { Access } from '#shared/proto/agentproto/index.ts';
import { dirsOf } from '#shared/host/hostdirs.ts';
import { HOLDER_PINS } from '#shared/host/holder.ts';
import { HOLDER_BIN } from '#shared/lib/brand.ts';
import { discard } from '#shared/lib/log.ts';
import { prepareHolder, pruneHolderPins } from './holder.ts';
import { cleanEnv } from './env.ts';
import { TerminalCore } from './core.ts';
import { housekeepOnce, pruneHosts, pruneOlder, pruneStaged, pruneTermcoreDBs } from './housekeeping.ts';
import { pruneTempSockets } from './sockets.ts';
import { accessOf, childAccess, FDA_SCRIPT, filesAccess, privacyStatus, terminalsAccess } from './privacy.ts';
import { FakeCore } from './testdata/fakehc.ts';
import { tempHome } from './testing.ts';

const h = tempHome();
afterAll(() => h.remove());
const DAY = 24 * 60 * 60_000;
const age = (p: string, ms: number) => {
  const t = new Date(Date.now() - ms);
  utimesSync(p, t, t);
};

describe('housekeeping', () => {
  test('old code-server logs go and recent ones stay', async () => {
    const base = join(h.home, '.x');
    const host = join(base, 'hosts', 'me');
    mkdirSync(join(host, 'cs-data', 'logs', 'old'), { recursive: true });
    mkdirSync(join(host, 'cs-data', 'logs', 'new'), { recursive: true });
    age(join(host, 'cs-data', 'logs', 'old'), 8 * DAY);
    await housekeepOnce(base, host, discard);
    expect(existsSync(join(host, 'cs-data', 'logs', 'old'))).toBe(false);
    expect(existsSync(join(host, 'cs-data', 'logs', 'new'))).toBe(true);
  });

  extended('concurrent first users of a holder pin share one publication', async () => {
    const host = join(h.home, 'concurrent');
    const digest = createHash('sha256').update('holder').digest('hex');
    const started = Promise.withResolvers<void>();
    const first = prepareHolder(host, {
      digest,
      gz: async () => {
        started.resolve();
        await Bun.sleep(100);
        return gzipSync('holder');
      },
    });
    await Promise.race([started.promise, first]);
    const second = prepareHolder(host, {
      digest,
      gz: async () => {
        throw Error('the second caller tried to replace the pending publication');
      },
    });
    const [a, b] = await Promise.all([first, second]);
    expect(a.path).toBe(b.path);
    expect(readFileSync(b.path, 'utf8')).toBe('holder');
  });

  test('a busy chat keeps its generation without replacing a newer macOS authorization path', async () => {
    const host = join(h.home, 'upgrade');
    mkdirSync(host, { mode: 0o700 });
    const stable = join(host, HOLDER_BIN);
    const build = (text: string) => ({ digest: createHash('sha256').update(text).digest('hex'), gz: gzipSync(text) });
    writeFileSync(stable, 'v1', { mode: 0o700 });
    const old = await prepareHolder(host, build('v1'));
    expect(statSync(old.path).ino).toBe(statSync(stable).ino);
    writeFileSync(stable + '.stage', 'v2', { mode: 0o700 });
    renameSync(stable + '.stage', stable);
    const next = await prepareHolder(host, build('v2'));
    expect((await prepareHolder(host, build('v1'))).path).toBe(old.path);
    expect(readFileSync(stable, 'utf8')).toBe('v2');
    expect(readFileSync(old.path, 'utf8')).toBe('v1');
    await pruneHolderPins(host, new Date(Date.now() + 20 * DAY), discard);
    expect(existsSync(old.path)).toBe(true);
    rmdirSync(join(dirname(old.path), 'use.' + process.pid));
    await pruneHolderPins(host, new Date(Date.now() + 20 * DAY), discard);
    expect(existsSync(old.path)).toBe(false);
    expect(readFileSync(next.path, 'utf8')).toBe('v2');
  });

  test("other hosts' files go after 30 days unused, but their terminal core's executable until 180", async () => {
    const dir = join(h.home, 'hosts');
    for (const name of ['me', 'idle', 'gone', 'recent']) mkdirSync(join(dir, name, 'hc'), { recursive: true });
    for (const name of ['idle', 'gone']) writeFileSync(join(dir, name, 'node.log'), '');
    writeFileSync(join(dir, 'idle', HOLDER_BIN), '');
    writeFileSync(join(dir, 'idle', 'termcore'), '');
    writeFileSync(join(dir, 'idle', 'chat-host.mjs'), '');
    age(join(dir, 'idle'), 40 * DAY);
    age(join(dir, 'gone'), 200 * DAY);
    const pin = join(dir, 'remote', HOLDER_PINS, 'a'.repeat(64), 'use.9876543');
    mkdirSync(pin, { recursive: true });
    age(join(dir, 'remote'), 200 * DAY);
    age(join(dir, 'me'), 400 * DAY);
    await pruneHosts(dir, 'me', new Date(), discard);
    expect(existsSync(join(dir, 'idle', 'hc'))).toBe(true);
    expect(existsSync(join(dir, 'idle', HOLDER_BIN))).toBe(true);
    expect(existsSync(join(dir, 'idle', 'termcore'))).toBe(true);
    expect(existsSync(join(dir, 'idle', 'chat-host.mjs'))).toBe(true);
    expect(existsSync(join(dir, 'idle', 'node.log'))).toBe(false);
    expect(Date.now() - statSync(join(dir, 'idle')).mtimeMs).toBeGreaterThan(39 * DAY);
    expect(existsSync(join(dir, 'gone'))).toBe(false);
    expect(existsSync(pin)).toBe(true);
    expect(existsSync(join(dir, 'me'))).toBe(true);
    expect(existsSync(join(dir, 'recent'))).toBe(true);
  });

  test('ambiguous multi-candidate legacy host directories of another machine stay untouched', async () => {
    const dir = join(h.home, 'hosts-ambiguous');
    for (const name of ['me', 'alpha-11223344', 'alpha-2-11223344', 'solo-55667788']) {
      mkdirSync(join(dir, name), { recursive: true });
      writeFileSync(join(dir, name, 'node.log'), 'log');
      age(join(dir, name), 200 * DAY);
    }
    await pruneHosts(dir, 'me', new Date(), discard);
    expect(existsSync(join(dir, 'alpha-11223344', 'node.log'))).toBe(true);
    expect(existsSync(join(dir, 'alpha-2-11223344', 'node.log'))).toBe(true);
    expect(existsSync(join(dir, 'solo-55667788'))).toBe(false);
  });
});

test("another host's terminal core state goes with its directory, after 180 days unused; this host's stays", async () => {
  const base = join(h.home, '.tc');
  mkdirSync(base, { recursive: true });
  for (const f of ['termcore-me.db', 'termcore-me.db-wal', 'termcore-old.db', 'termcore-old.db-shm', 'termcore-new.db'])
    writeFileSync(join(base, f), '');
  for (const f of ['termcore-me.db', 'termcore-old.db', 'termcore-old.db-shm']) age(join(base, f), 200 * DAY);
  writeFileSync(join(base, 'termcore-idle.db'), '');
  age(join(base, 'termcore-idle.db'), 40 * DAY);
  const remote = join(base, 'termcore-remote.db');
  writeFileSync(remote, '');
  age(remote, 200 * DAY);
  mkdirSync(join(base, 'hosts', 'remote', HOLDER_PINS), { recursive: true });
  await pruneTermcoreDBs(base, 'me', new Date(), discard);
  expect(existsSync(remote)).toBe(true);
  expect(existsSync(join(base, 'termcore-old.db'))).toBe(false);
  expect(existsSync(join(base, 'termcore-old.db-shm'))).toBe(false);
  expect(existsSync(join(base, 'termcore-new.db'))).toBe(true);
  // 40 days: its host's veldr-holders may still run.
  expect(existsSync(join(base, 'termcore-idle.db'))).toBe(true);
  expect(existsSync(join(base, 'termcore-me.db'))).toBe(true);
});

// A socket listenUnix bound under its temporary name and a process that
// ended before renaming it left goes after 10 minutes; nothing else of the
// run directory does.
test("listenUnix's temporary sockets left behind go", async () => {
  const run = join(h.home, '.run-tmp');
  mkdirSync(run, { recursive: true });
  /** A socket file at name, its server gone. */
  const leave = async (name: string) => {
    const at = join(run, 'bind.sock');
    const srv = createServer();
    await new Promise<void>((res) => srv.listen(at, res));
    renameSync(at, join(run, name));
    await new Promise((res) => srv.close(res));
  };
  await leave('.0a1b2c3d4e5f60');
  await leave('.0a1b');
  await leave('node.sock');
  writeFileSync(join(run, '.0abc'), '');
  for (const f of ['.0a1b2c3d4e5f60', 'node.sock', '.0abc']) age(join(run, f), 20 * 60_000);
  await pruneTempSockets(run, Date.now(), discard);
  expect(readdirSync(run).sort()).toEqual(['.0a1b', '.0abc', 'node.sock']);
});

describe('housekeeping follows no link', () => {
  test('an old directory a link in hosts/ names keeps its files; an old link in uploads/ goes, its target stays', async () => {
    const outside = join(h.home, 'outside');
    mkdirSync(join(outside, 'keep'), { recursive: true });
    writeFileSync(join(outside, 'keep', 'f'), 'mine');
    // Between 30 and 180 days: the age at which a host directory's files go.
    age(outside, 40 * DAY);
    const dir = join(h.home, 'linked-hosts');
    mkdirSync(dir);
    symlinkSync(outside, join(dir, 'planted'));
    lutimesSync(join(dir, 'planted'), new Date(Date.now() - 400 * DAY), new Date(Date.now() - 400 * DAY));
    await pruneHosts(dir, 'me', new Date(), discard);
    expect(existsSync(join(outside, 'keep', 'f'))).toBe(true);
    const uploads = join(h.home, 'uploads-links');
    mkdirSync(uploads);
    symlinkSync(outside, join(uploads, 'l'));
    lutimesSync(join(uploads, 'l'), new Date(Date.now() - 9 * DAY), new Date(Date.now() - 9 * DAY));
    await pruneOlder(uploads, Date.now() - 7 * DAY, discard);
    expect(existsSync(join(uploads, 'l'))).toBe(false);
    expect(existsSync(join(outside, 'keep', 'f'))).toBe(true);
  });

  test('what an interrupted install left in a build directory goes after an hour', async () => {
    const agents = join(h.home, 'a', 'agent');
    const v = join(agents, 'v1');
    mkdirSync(v, { recursive: true });
    for (const f of ['.upload.123', '.upload.123.in', '.upload.123.rc', 'veldr.upload.77', 'veldr', '.upload.new', '.upload.12.inx'])
      writeFileSync(join(v, f), '');
    writeFileSync(join(v, '.upload.456'), '');
    for (const f of ['.upload.123', '.upload.123.in', '.upload.123.rc', 'veldr.upload.77', 'veldr', '.upload.new', '.upload.12.inx'])
      age(join(v, f), 2 * 60 * 60_000);
    await pruneStaged([agents], Date.now() - 60 * 60_000, discard);
    expect(existsSync(join(v, '.upload.123'))).toBe(false);
    expect(existsSync(join(v, '.upload.123.in'))).toBe(false);
    expect(existsSync(join(v, '.upload.123.rc'))).toBe(false);
    expect(existsSync(join(v, '.upload.12.inx'))).toBe(true);
    expect(existsSync(join(v, 'veldr.upload.77'))).toBe(false);
    expect(existsSync(join(v, 'veldr'))).toBe(true);
    expect(existsSync(join(v, '.upload.new'))).toBe(true);
    expect(existsSync(join(v, '.upload.456'))).toBe(true); // recent: an upload running
  });

  test('content-addressed .partial.<sha256> goes after 24h and a live holder protects its lock and partial regardless of age', async () => {
    const agents = join(h.home, 'p', 'agent');
    const v = join(agents, 'v2');
    mkdirSync(v, { recursive: true });
    const shaOld = 'a'.repeat(64);
    const shaFresh = 'b'.repeat(64);
    const shaDeadLock = 'c'.repeat(64);
    const shaLiveLock = 'd'.repeat(64);
    const shaAgedLock = 'e'.repeat(64);

    writeFileSync(join(v, `.partial.${shaOld}`), 'old');
    writeFileSync(join(v, `.partial.${shaFresh}`), 'fresh');
    age(join(v, `.partial.${shaOld}`), 25 * 60 * 60_000);
    age(join(v, `.partial.${shaFresh}`), 2 * 60 * 60_000);

    mkdirSync(join(v, `.partial.${shaDeadLock}.lock`));
    writeFileSync(join(v, `.partial.${shaDeadLock}.lock`, 'pid'), '999999999\n');

    mkdirSync(join(v, `.partial.${shaLiveLock}.lock`));
    writeFileSync(join(v, `.partial.${shaLiveLock}.lock`, 'pid'), `${process.pid}\n`);

    mkdirSync(join(v, `.partial.${shaAgedLock}.lock`));
    writeFileSync(join(v, `.partial.${shaAgedLock}.lock`, 'pid'), `${process.pid}\n`);
    writeFileSync(join(v, `.partial.${shaAgedLock}`), 'in use');
    age(join(v, `.partial.${shaAgedLock}`), 25 * 60 * 60_000);
    age(join(v, `.partial.${shaAgedLock}.lock`), 45 * 60_000);

    const now = Date.now();
    await pruneStaged([agents], now - 60 * 60_000, discard, {
      nowMs: now,
      partialCutoff: now - 24 * 60 * 60_000,
      lockCutoff: now - 30 * 60_000,
    });
    expect(existsSync(join(v, `.partial.${shaOld}`))).toBe(false);
    expect(existsSync(join(v, `.partial.${shaFresh}`))).toBe(true);
    expect(existsSync(join(v, `.partial.${shaDeadLock}.lock`))).toBe(false);
    expect(existsSync(join(v, `.partial.${shaLiveLock}.lock`))).toBe(true);
    expect(existsSync(join(v, `.partial.${shaAgedLock}.lock`))).toBe(true);
    expect(existsSync(join(v, `.partial.${shaAgedLock}`))).toBe(true);
  });
});

describe('the environment of what the agent starts', () => {
  test("drops terminals', multiplexers' and coding agents' session variables, keeps the product's and agents' configuration", () => {
    const env = cleanEnv({
      PATH: '/bin',
      TMUX: 'x',
      TMUX_PANE: '%1',
      STY: 's',
      ZELLIJ: '0',
      ZELLIJ_SESSION_NAME: 'z',
      HC_SESSION: 'h',
      HERDR_PANE_ID: 'p',
      VELDR_DEBUG: '1',
      CLAUDECODE: '1',
      CLAUDE_CODE_CHILD_SESSION: '1',
      CLAUDE_CONFIG_DIR: '/c',
      CODEX_THREAD_ID: 't',
      CODEX_HOME: '/h',
    });
    expect(env).toEqual({ PATH: '/bin', VELDR_DEBUG: '1', CLAUDE_CONFIG_DIR: '/c', CODEX_HOME: '/h' });
  });
});

describe('Full Disk Access', () => {
  test('EPERM is denied, another error unknown; the first folder that exists is opened', () => {
    expect(accessOf(undefined)).toBe(Access.Granted);
    expect(accessOf('EPERM')).toBe(Access.Denied);
    expect(accessOf('EACCES')).toBe(Access.Unknown);
    mkdirSync(join(h.home, 'f2'));
    expect(filesAccess([join(h.home, 'f1'), join(h.home, 'f2')])).toBe(Access.Granted);
    expect(filesAccess([join(h.home, 'f1')])).toBe(Access.Unknown);
  });

  extended('the script tells an open folder, a refused one and none', () => {
    const run = (...dirs: string[]) => Bun.spawnSync(['/bin/sh', '-c', FDA_SCRIPT, 'sh', ...dirs]).exitCode;
    expect(run(join(h.home, 'none'), h.home)).toBe(0);
    expect(run(join(h.home, 'none'))).toBe(3);
  });

  test("the app's side tells a probe's answer from one that did not run", async () => {
    expect(await childAccess(['/bin/sh', '-c', 'exit 0'])).toBe(Access.Granted);
    expect(await childAccess(['/bin/sh', '-c', 'exit 1'])).toBe(Access.Denied);
    expect(await childAccess(['/bin/sh', '-c', 'exit 2'])).toBe(Access.Unknown);
    expect(await childAccess([join(h.home, 'none')])).toBe(Access.Unknown);
  });

  test("the terminals' side runs in the terminal core; without one it is unknown; other systems are unknown", async () => {
    const sock = join(h.home, 'fda.sock');
    expect(await terminalsAccess(sock, ['probe', h.home])).toBe(Access.Unknown);
    const core = new FakeCore();
    await core.listen(sock);
    try {
      core.exec = { code: 1 };
      expect(await terminalsAccess(sock, ['probe', h.home])).toBe(Access.Denied);
      core.exec = { code: 0 };
      expect(await terminalsAccess(sock, ['probe', h.home])).toBe(Access.Granted);
      core.exec = { code: null, timed_out: true };
      expect(await terminalsAccess(sock, ['probe', h.home])).toBe(Access.Unknown);
      expect(core.calls.at(-1)?.params.argv).toEqual(['probe', h.home]);
    } finally {
      core.close();
    }
    const hc = new TerminalCore('', dirsOf(join(h.home, '.p')));
    expect(await privacyStatus(h.home, hc, undefined, 'linux')).toEqual({
      files: Access.Unknown,
      terminals: Access.Unknown,
      accessibility: { app: Access.Unknown, terminals: Access.Unknown },
      hc: hc.herdr.bin,
      kind: 'herdr-core',
    });
  });
});
