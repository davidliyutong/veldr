import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { dirsOf, makeDirs } from '#shared/host/hostdirs.ts';
import {
  CHAT_HOST_NAME,
  HCCode,
  HIDDEN_LABEL,
  HIDDEN_CHAT_HOST,
  Op,
  readLine,
  writeLine,
  type Header,
  type Reply,
} from '#shared/proto/agentproto/index.ts';
import { type Terminal } from '#shared/proto/hc/index.ts';
import { Reader } from '#shared/lib/streamio.ts';
import { Session as Yamux, closeStream } from '#shared/proto/yamux.ts';
import { duplexPair } from 'node:stream';
import { extended } from '#shared/testdata/extended.ts';
import { HOLDER_BUILD_TIMEOUT_MS, testHolder, testTermcore } from '#shared/testdata/ptyHolder.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { TerminalCore } from './core.ts';
import { serveHC } from './coreop.ts';
import { holdNodeLease, withDrainedNodes } from './corelease.ts';
import { confirmExit, migrateTerminalCore, type MigrateHooks, type MigrateOptions } from './coremigration.ts';
import { tryLock } from './sys/fs.ts';
import { startToken } from './sys/proc.ts';
import { TermcoreFiles } from './termcore/files.ts';
import { TestDaemon } from './termcore/testdata/daemon.ts';
import { newPersistedTerminal, TermcoreStore, termcoreDbPath } from './termcore/store.ts';
import { attachHolderV1, spawnHolderV1 } from './termcore/testdata/holderV1.ts';
import { FakeCore } from './testdata/fakehc.ts';
import { listenUnix } from './sockets.ts';
import { until } from './testing.ts';

async function callHC(tc: TerminalCore, header: Header, signal = AbortSignal.timeout(10_000)): Promise<Reply> {
  const [a, b] = duplexPair();
  const cli = new Yamux(a, true);
  const srv = new Yamux(b, false);
  const task = (async () => {
    const st = await srv.accept();
    const reader = new Reader(st);
    try {
      const h = await readLine<Header>(reader);
      await serveHC({ stream: st, reader }, h, tc, signal);
    } finally {
      reader.release();
      closeStream(st);
    }
  })();
  try {
    const st = await cli.open();
    const reader = new Reader(st);
    await writeLine(st, header);
    const rep = await readLine<Reply>(reader);
    reader.release();
    closeStream(st);
    await task;
    return rep;
  } catch (e) {
    await task.catch(() => {});
    throw e;
  } finally {
    cli.close();
    srv.close();
  }
}

function isolatedCore() {
  const dirs = dirsOf(join(tempDir('/tmp/hct-'), '.state'));
  makeDirs(dirs);
  return new TerminalCore('it', dirs, { ptyHolderBin: process.execPath, termcoreBin: process.execPath });
}

async function setupLegacyMigration(layout: unknown) {
  const dirs = dirsOf(join(tempDir('/tmp/hct-'), '.state'));
  makeDirs(dirs);
  const exe = Buffer.from('#!/bin/sh\nexit 91\n');
  const digest = createHash('sha256').update(exe).digest('hex');
  const options: MigrateOptions = {
    env: {},
    carryPtyHolder: () => ({ digest, gz: gzipSync(exe) }),
    carryTermcore: () => ({ digest, gz: gzipSync(exe) }),
    carryHC: () => ({ digest, gz: Buffer.alloc(0) }),
  };
  const core = new TerminalCore('it', dirs, options);
  mkdirSync(core.herdr.dir, { recursive: true, mode: 0o700 });
  writeFileSync(core.herdr.bin, exe, { mode: 0o700 });
  const old = new FakeCore();
  old.doc = { version: 8, value: layout };
  await old.listen(core.socket);
  return {
    dirs,
    core,
    old,
    options,
    path: termcoreDbPath(dirs.base),
    migrate: (hooks?: MigrateHooks) => migrateTerminalCore('it', dirs, { ...options, hooks }),
  };
}

test('an earlier hub cannot select the legacy core on an empty packaged machine', async () => {
  const dirs = dirsOf(join(tempDir('/tmp/hct-'), '.state'));
  makeDirs(dirs);
  const packaged = new TerminalCore('it', dirs, {
    carryPtyHolder: () => ({ digest: 'a'.repeat(64), gz: Buffer.alloc(0) }),
    carryTermcore: () => ({ digest: 'b'.repeat(64), gz: Buffer.alloc(0) }),
  });
  expect(await packaged.choose('herdr-core')).toEqual({ kind: 'internal', running: false });
});

test('both serving and draining nodes block the exclusive transition and contention releases earlier locks', async () => {
  const dirs = dirsOf(join(tempDir('/tmp/hct-'), '.state'));
  makeDirs(dirs);
  const serving = holdNodeLease(dirs.run);
  const draining = holdNodeLease(dirs.run);
  try {
    await expect(migrateTerminalCore('it', dirs)).rejects.toThrow('busy');
  } finally {
    closeSync(serving);
  }
  try {
    await expect(migrateTerminalCore('it', dirs)).rejects.toThrow('busy');
  } finally {
    closeSync(draining);
  }
  await withDrainedNodes(dirs.run, async () => {
    expect(() => holdNodeLease(dirs.run)).toThrow('busy');
    await expect(migrateTerminalCore('it', dirs)).rejects.toThrow('busy');
  });
  await expect(withDrainedNodes(dirs.run, async () => true)).resolves.toBe(true);
});

test('an incomplete or moving source, a live chat host and a failed commit all leave the old server reachable', async () => {
  const dirs = dirsOf(join(tempDir('/tmp/hct-'), '.state'));
  makeDirs(dirs);
  const exe = Buffer.from('#!/bin/sh\nexit 91\n');
  const options = {
    env: {},
    carryPtyHolder: () => ({ digest: createHash('sha256').update(exe).digest('hex'), gz: gzipSync(exe) }),
    carryTermcore: () => ({ digest: createHash('sha256').update(exe).digest('hex'), gz: gzipSync(exe) }),
    carryHC: () => ({ digest: createHash('sha256').update(exe).digest('hex'), gz: Buffer.alloc(0) }),
  };
  const core = new TerminalCore('it', dirs, options);
  mkdirSync(core.herdr.dir, { recursive: true, mode: 0o700 });
  writeFileSync(core.herdr.bin, exe, { mode: 0o700 });
  const old = new FakeCore();
  const migrate = () => migrateTerminalCore('it', dirs, options);
  const path = termcoreDbPath(dirs.base);
  await old.listen(core.socket);
  try {
    old.terminals.set('t1', { address: 't1', name: CHAT_HOST_NAME, labels: { [HIDDEN_LABEL]: HIDDEN_CHAT_HOST }, state: 'live', argv: [] });
    await expect(migrate()).rejects.toThrow('not drained');
    old.terminals.clear();
    old.fail.set('doc.get', 'unavailable');
    await expect(migrate()).rejects.toThrow();
    old.fail.clear();
    old.doc = { version: 8, value: { version: 100, workspaces: [] } };
    await expect(migrate()).rejects.toThrow('unknown legacy layout');
    let root: unknown = { terminal: 't915' };
    for (let i = 1; i <= 65; i++) root = { split: 'vertical', children: [{ terminal: 't' + i }, root] };
    old.doc = { version: 8, value: { version: 1, tabs: [{ root }] } };
    await expect(migrate()).rejects.toThrow('invalid legacy layout');
    expect((await core.hello())?.core.id).toBe('x');
    const layout = { version: 2, workspaces: [] };
    old.doc = { version: 8, value: layout };
    await expect(migrateTerminalCore('it', dirs, { ...options, carryHC: () => null })).rejects.toThrow('does not match');
    await expect(migrateTerminalCore('it', dirs, { ...options, carryPtyHolder: () => null })).rejects.toThrow('missing verified');
    await expect(migrateTerminalCore('it', dirs, { ...options, carryTermcore: () => null })).rejects.toThrow('missing verified');
    TermcoreStore.open(path).close();
    const db = new DatabaseSync(path);
    try {
      db.exec("CREATE TRIGGER full BEFORE INSERT ON docs BEGIN SELECT RAISE(ABORT,'no space'); END");
      await expect(migrate()).rejects.toThrow('no space');
      expect(db.prepare("SELECT key FROM meta WHERE key='legacy_import_v1'").get()).toBeUndefined();
      db.exec('DROP TRIGGER full');
    } finally {
      db.close();
    }
    let reads = 0;
    Object.defineProperty(old, 'doc', { get: () => ({ version: ++reads === 3 ? 9 : 8, value: layout }) });
    await expect(migrate()).rejects.toThrow('changed before stop');
    expect((await core.hello())?.core.id).toBe('x');
    const checked = TermcoreStore.open(path);
    try {
      expect(checked.getDoc('layout').version).toBe(1);
    } finally {
      checked.close();
    }
    reads = 1;
    await expect(migrate()).rejects.toThrow('changed before import');
    expect((await core.hello())?.core.id).toBe('x');
  } finally {
    old.close();
  }
});

test('a new terminal added at before-import or before-stop aborts without stopping the legacy core', async () => {
  const layout = { version: 2, workspaces: [{ id: 'w', tabs: [{ root: { terminal: 't10' } }] }] };
  const cases: Array<{ stage: 'before-import' | 'before-stop'; state: 'live' | 'finished'; error: string }> = [
    { stage: 'before-import', state: 'live', error: 'terminal core not drained' },
    { stage: 'before-import', state: 'finished', error: 'legacy state changed before import' },
    { stage: 'before-stop', state: 'live', error: 'terminal core not drained' },
    { stage: 'before-stop', state: 'finished', error: 'legacy state changed before stop' },
  ];
  for (const c of cases) {
    const fx = await setupLegacyMigration(layout);
    let stopCalls = 0;
    try {
      await expect(
        fx.migrate({
          onStage(stage) {
            if (stage === c.stage) {
              fx.old.terminals.set('t77', { address: 't77', state: c.state, argv: ['/bin/sh'], labels: {} });
            }
          },
          async stopLegacy() {
            stopCalls++;
          },
        }),
      ).rejects.toThrow(c.error);
      expect(stopCalls).toBe(0);
      expect((await fx.core.hello())?.core.id).toBe('x');
      if (c.stage === 'before-import') {
        const store = TermcoreStore.open(fx.path);
        try {
          expect(store.legacyImport()).toBeUndefined();
          expect(store.getDoc('layout').version).toBe(0);
        } finally {
          store.close();
        }
      }
    } finally {
      fx.old.close();
    }
  }
});

test('a layout mutation at before-import or before-stop aborts without stopping the legacy core', async () => {
  const initial = { version: 2, workspaces: [{ id: 'w', tabs: [{ root: { terminal: 't10' } }] }] };
  const mutated = { version: 2, workspaces: [{ id: 'w', tabs: [{ root: { terminal: 't42' } }] }] };
  for (const targetStage of ['before-import', 'before-stop'] as const) {
    const fx = await setupLegacyMigration(initial);
    let stopCalls = 0;
    try {
      await expect(
        fx.migrate({
          onStage(stage) {
            if (stage === targetStage) fx.old.doc = { version: 9, value: mutated };
          },
          async stopLegacy() {
            stopCalls++;
          },
        }),
      ).rejects.toThrow(targetStage === 'before-import' ? 'legacy state changed before import' : 'legacy state changed before stop');
      expect(stopCalls).toBe(0);
      expect((await fx.core.hello())?.core.id).toBe('x');
      if (targetStage === 'before-import') {
        const store = TermcoreStore.open(fx.path);
        try {
          expect(store.legacyImport()).toBeUndefined();
          expect(store.getDoc('layout').version).toBe(0);
        } finally {
          store.close();
        }
      }
    } finally {
      fx.old.close();
    }
  }
});

test('a disk write failure during import rolls back all DB state and never stops the legacy core', async () => {
  const layout = { version: 2, workspaces: [{ id: 'w', tabs: [{ root: { terminal: 't55' } }] }] };
  const fx = await setupLegacyMigration(layout);
  let stopCalls = 0;
  try {
    const pre = TermcoreStore.open(fx.path);
    try {
      expect(pre.nextAddress()).toBe('t1');
    } finally {
      pre.close();
    }
    await expect(
      fx.migrate({
        onStage(stage) {
          if (stage !== 'before-import') return;
          const db = new DatabaseSync(fx.path);
          try {
            db.exec("CREATE TRIGGER disk_full BEFORE INSERT ON docs BEGIN SELECT RAISE(ABORT,'disk full'); END");
          } finally {
            db.close();
          }
        },
        async stopLegacy() {
          stopCalls++;
        },
      }),
    ).rejects.toThrow('disk full');
    expect(stopCalls).toBe(0);
    expect((await fx.core.hello())?.core.id).toBe('x');
    const after = TermcoreStore.open(fx.path);
    try {
      expect(after.legacyImport()).toBeUndefined();
      expect(after.getDoc('layout').version).toBe(0);
      expect(after.nextAddress()).toBe('t2');
    } finally {
      after.close();
    }
  } finally {
    fx.old.close();
  }
});

test('a tampered readback after import or executable change after verify aborts before stopLegacy', async () => {
  const layout = { version: 2, workspaces: [{ id: 'w', tabs: [{ root: { terminal: 't33' } }] }] };
  const tamperSqls = [
    'UPDATE docs SET value = \'{"version":2,"workspaces":[]}\' WHERE name = \'layout\'',
    "UPDATE meta SET value = '1' WHERE key = 'next_addr'",
    "UPDATE meta SET value = 'tampered' WHERE key = 'legacy_import_v1'",
  ];
  for (const sql of tamperSqls) {
    const fx = await setupLegacyMigration(layout);
    let stopCalls = 0;
    try {
      await expect(
        fx.migrate({
          onStage(stage) {
            if (stage !== 'after-import') return;
            const db = new DatabaseSync(fx.path);
            try {
              db.exec(sql);
            } finally {
              db.close();
            }
          },
          async stopLegacy() {
            stopCalls++;
          },
        }),
      ).rejects.toThrow('legacy import verification failed');
      expect(stopCalls).toBe(0);
      expect((await fx.core.hello())?.core.id).toBe('x');
    } finally {
      fx.old.close();
    }
  }

  // Executable tampering detected at after-verify before stopLegacy.
  const fx = await setupLegacyMigration(layout);
  let stopCalls = 0;
  try {
    await expect(
      fx.migrate({
        onStage(stage) {
          if (stage === 'after-verify') writeFileSync(fx.core.herdr.bin, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
        },
        async stopLegacy() {
          stopCalls++;
        },
      }),
    ).rejects.toThrow('terminal executable changed');
    expect(stopCalls).toBe(0);
    expect((await fx.core.hello())?.core.id).toBe('x');
  } finally {
    fx.old.close();
  }
});

test('a stop failure preserves the legacy core and identical retry succeeds without bumping layout version or duplicating addresses', async () => {
  const layout = { version: 2, workspaces: [{ id: 'w', tabs: [{ root: { terminal: 't61' } }] }] };
  const fx = await setupLegacyMigration(layout);
  fx.old.terminals.set('t13', { address: 't13', state: 'finished', argv: [], labels: {} });
  const observedToken = startToken(process.pid);
  try {
    await expect(
      fx.migrate({
        async stopLegacy() {
          throw new Error('legacy stop failed');
        },
      }),
    ).rejects.toThrow('legacy stop failed');
    // Original core remains reachable after failed stop.
    expect((await fx.core.hello())?.core.id).toBe('x');

    // Identical retry succeeds, preserves layout version 1, and passes real startToken.
    let confirmed: { pid: number; token: string | null; socket: string } | undefined;
    const result = await fx.migrate({
      async stopLegacy() {
        fx.old.close();
        rmSync(fx.core.socket, { force: true });
      },
      async confirmExit(pid, token, socket, signal) {
        confirmed = { pid, token, socket };
        await confirmExit(pid, token, socket, signal, {
          wait: async () => {},
          readStartToken: () => 'recycled-after-stop',
        });
      },
    });
    expect(result.floor).toBe(61);
    expect(result.layoutVersion).toBe(1);
    expect(result.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(confirmed).toEqual({ pid: process.pid, token: observedToken, socket: fx.core.socket });
    expect(await fx.core.hello()).toBeNull();

    const store = TermcoreStore.open(fx.path);
    try {
      store.verifyLegacyImport(result.fingerprint, layout, 61);
      expect(store.getDoc('layout')).toMatchObject({ value: layout, version: 1 });
      expect(store.nextAddress()).toBe('t62');
      expect(store.nextAddress()).toBe('t63');
    } finally {
      store.close();
    }
  } finally {
    fx.old.close();
  }
});

test('retry after a failed stop and further legacy activity updates layout and allocates strictly above the new floor', async () => {
  const layout1 = { version: 2, workspaces: [{ id: 'w', tabs: [{ root: { terminal: 't61' } }] }] };
  const fx = await setupLegacyMigration(layout1);
  try {
    await expect(
      fx.migrate({
        async stopLegacy() {
          throw new Error('temporary stop failure');
        },
      }),
    ).rejects.toThrow('temporary stop failure');
    expect((await fx.core.hello())?.core.id).toBe('x');

    // Legacy core stays alive, runs & finishes t950, and updates its layout before draining again.
    fx.old.terminals.set('t950', { address: 't950', state: 'finished', argv: ['/bin/sh'], labels: {} });
    const layout2 = { version: 2, workspaces: [{ id: 'w', tabs: [{ root: { terminal: 't80' } }] }] };
    fx.old.doc = { version: 9, value: layout2 };

    const result = await fx.migrate({
      async stopLegacy() {
        fx.old.close();
        rmSync(fx.core.socket, { force: true });
      },
      async confirmExit(pid, token, socket, signal) {
        await confirmExit(pid, token, socket, signal, {
          wait: async () => {},
          readStartToken: () => null,
          probePid: () => {
            const err = new Error('ESRCH') as NodeJS.ErrnoException;
            err.code = 'ESRCH';
            throw err;
          },
        });
      },
    });
    expect(result.floor).toBe(950);
    expect(result.layoutVersion).toBe(2);

    const store = TermcoreStore.open(fx.path);
    try {
      store.verifyLegacyImport(result.fingerprint, layout2, 950);
      expect(store.getDoc('layout')).toMatchObject({ value: layout2, version: 2 });
      expect(store.nextAddress()).toBe('t951');
      expect(store.nextAddress()).toBe('t952');
    } finally {
      store.close();
    }
  } finally {
    fx.old.close();
  }
});

test('confirmExit treats a recycled PID startToken as exited and fails if the socket remains', async () => {
  const dir = tempDir('/tmp/hct-exit-');
  const sock = join(dir, 'hc.sock');
  const ac = new AbortController();

  // Recycled PID: probePid never throws ESRCH, but startToken changes after 2 polls.
  let polls = 0;
  let waits = 0;
  await confirmExit(4242, 'boot:100', sock, ac.signal, {
    readStartToken: () => (++polls <= 2 ? 'boot:100' : 'boot:999'),
    probePid: () => {},
    wait: async () => {
      waits++;
    },
  });
  expect(polls).toBe(3);
  expect(waits).toBe(2);

  // If the socket file still exists after PID exit/recycling, confirmExit must fail.
  writeFileSync(sock, 'stale');
  await expect(
    confirmExit(4242, 'boot:100', sock, ac.signal, {
      readStartToken: () => 'boot:999',
      probePid: () => {},
      wait: async () => {},
    }),
  ).rejects.toThrow('terminal core socket still present');
  rmSync(sock, { force: true });

  // Fallback without startToken (null) relies on ESRCH and still enforces socket removal.
  let probes = 0;
  await confirmExit(4242, null, sock, ac.signal, {
    probePid: () => {
      if (++probes >= 2) {
        const err = new Error('ESRCH') as NodeJS.ErrnoException;
        err.code = 'ESRCH';
        throw err;
      }
    },
    wait: async () => {},
  });
  expect(probes).toBe(2);
});

test('confirmExit requires ESRCH when readStartToken returns null', async () => {
  const dir = tempDir('/tmp/hct-exit-null-esrch-');
  const sock = join(dir, 'hc.sock');
  const ac = new AbortController();

  let probes = 0;
  let waits = 0;
  let sawEsrch = false;
  await confirmExit(4242, 'orig-token', sock, ac.signal, {
    readStartToken: () => null,
    probePid: () => {
      if (++probes === 3) {
        sawEsrch = true;
        const err = new Error('ESRCH') as NodeJS.ErrnoException;
        err.code = 'ESRCH';
        throw err;
      }
    },
    wait: async () => {
      waits++;
    },
  });
  expect(sawEsrch).toBe(true);
  expect(probes).toBe(3);
  expect(waits).toBe(2);
});

test('confirmExit rejects on abort when readStartToken returns null and process stays alive', async () => {
  const dir = tempDir('/tmp/hct-exit-null-alive-');
  const sock = join(dir, 'hc.sock');
  const ac = new AbortController();

  let probes = 0;
  let probesBeforeAbort = 0;
  let waits = 0;
  await expect(
    confirmExit(4242, 'orig-token', sock, ac.signal, {
      readStartToken: () => null,
      probePid: () => {
        probes++;
      },
      wait: async () => {
        if (++waits === 3) {
          probesBeforeAbort = probes;
          ac.abort(new Error('aborted waiting for exit'));
        }
      },
    }),
  ).rejects.toThrow('aborted waiting for exit');
  expect(waits).toBe(3);
  expect(probesBeforeAbort).toBe(3);
  expect(probes).toBe(4);
});

if (process.platform !== 'win32')
  extended(
    'a v1 terminal and its offline exit record are adopted, and the live holder stays readable after detach',
    async () => {
      const tmp = mkdtempSync('/tmp/hct-3g-');
      const dirs = dirsOf(join(tmp, '.state'));
      makeDirs(dirs);
      const holderBin = testHolder(tmp);
      const coreBin = testTermcore(tmp);
      const dbPath = termcoreDbPath(dirs.base);

      const daemon = new TestDaemon({ dirs, session: 'it', holderBin, coreBin, dbPath });
      try {
        const ptyDir = join(dirs.run, 'pty');
        mkdirSync(ptyDir, { recursive: true, mode: 0o700 });
        const holderSock = posix.join(ptyDir, 't1.sock');
        const gen2Holder = await spawnHolderV1(holderBin, {
          sockPath: holderSock,
          argv: ['/bin/sh'],
          cols: 80,
          rows: 24,
          cwd: dirs.home,
          terminal: true,
        });
        const shellPid = gen2Holder.info.pid;
        await gen2Holder.write('echo GEN2_SURVIVES_3GEN\n');
        await Bun.sleep(150);
        gen2Holder.disconnect();

        // Also seed a second kept Gen-2 terminal that exited cleanly offline (leaving t2.exit).
        const exitedSock = posix.join(ptyDir, 't2.sock');
        const exitedHolder = await spawnHolderV1(holderBin, {
          sockPath: exitedSock,
          argv: ['/bin/sh', '-c', 'exit 0'],
          cols: 80,
          rows: 24,
          cwd: dirs.home,
          terminal: true,
          exitGraceMs: 50,
        });
        const exitedPid = exitedHolder.info.pid;
        exitedHolder.disconnect();
        await until(() => existsSync(`${ptyDir}/t2.exit`) && !existsSync(exitedSock), 'gen-2 t2.exit commit', 5000);

        const st = TermcoreStore.open(dbPath);
        st.ensureNextAddressAbove('t2');
        st.upsertTerminal(
          newPersistedTerminal('t1', {
            name: 'gen2-term',
            sock_path: holderSock,
            argv: ['/bin/sh'],
            cwd: dirs.home,
            cols: 80,
            rows: 24,
            pid: shellPid,
            keep: true,
          }),
        );
        st.upsertTerminal(
          newPersistedTerminal('t2', {
            name: 'gen2-exited',
            sock_path: exitedSock,
            argv: ['/bin/sh', '-c', 'exit 0'],
            cwd: dirs.home,
            cols: 80,
            rows: 24,
            pid: exitedPid,
            keep: true,
          }),
        );
        st.close();

        await daemon.start();
        const viewer = await daemon.dial();
        const rec = await viewer.call<Terminal>('terminal.get', { terminal: 'gen2-term' });
        expect(rec.address).toBe('t1');
        expect(rec.pid).toBe(shellPid);
        expect(rec.state).toBe('live');
        expect((await viewer.call<{ text: string }>('terminal.read', { terminal: 't1' })).text).toContain('GEN2_SURVIVES_3GEN');
        const rec2 = await viewer.call<Terminal>('terminal.get', { terminal: 't2' });
        expect([rec2.state, rec2.reason, rec2.exit_code]).toEqual(['finished', 'exited', 0]);

        await daemon.detach();
        expect(() => process.kill(shellPid, 0)).not.toThrow();

        const rollbackClient = await attachHolderV1(holderSock, { timeoutMs: 2000 });
        try {
          expect(rollbackClient.info.v).toBe(1);
          expect(rollbackClient.info.pid).toBe(shellPid);
          let replayed = '';
          rollbackClient.onData((chunk) => (replayed += Buffer.from(chunk).toString('utf8')));
          await rollbackClient.replay(0n);
          expect(replayed).toContain('GEN2_SURVIVES_3GEN');
          await rollbackClient.stop();
        } finally {
          rollbackClient.disconnect();
        }
        expect(existsSync(holderSock)).toBe(false);
      } finally {
        await daemon.stop().catch(() => {});
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    HOLDER_BUILD_TIMEOUT_MS + 45_000,
  );

test('a delegated legacy stop refuses an unknown owner', async () => {
  const core = isolatedCore();
  const sockets = new Set<import('node:net').Socket>();
  const { server } = await listenUnix(core.socket, (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.write('not-json\n');
    s.end();
  });
  try {
    expect(await core.internal.hasHolders()).toBe(false);
    const rep = await callHC(core, { op: Op.HC, action: 'stop' });
    expect(rep.ok).toBe(false);
    expect(rep.code).toBe(HCCode.StopFailed);
    expect(rep.error).toMatch(/changed/);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(core.socket, { force: true });
  }
});

test('TermcoreFiles rejects symlinks and empty explicit binaries to match Rust O_NOFOLLOW', async () => {
  const dir = tempDir('/tmp/hct-bin-');
  const dirs = dirsOf(join(dir, '.state'));
  makeDirs(dirs);
  const realBin = join(dir, 'real-bin');
  const linkBin = join(dir, 'link-bin');
  const emptyBin = join(dir, 'empty-bin');
  const nonExecBin = join(dir, 'nonexec-bin');
  writeFileSync(realBin, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  symlinkSync(realBin, linkBin);
  writeFileSync(emptyBin, '', { mode: 0o700 });
  writeFileSync(nonExecBin, '#!/bin/sh\nexit 0\n', { mode: 0o600 });

  expect(await new TermcoreFiles({ dirs, holderBin: realBin, coreBin: realBin }).available()).toBe(true);
  expect(await new TermcoreFiles({ dirs, holderBin: linkBin, coreBin: realBin }).binary()).toBeNull();
  expect(await new TermcoreFiles({ dirs, holderBin: realBin, coreBin: linkBin }).coreBinary()).toBeNull();
  expect(await new TermcoreFiles({ dirs, holderBin: emptyBin, coreBin: realBin }).binary()).toBeNull();
  expect(await new TermcoreFiles({ dirs, holderBin: nonExecBin, coreBin: realBin }).binary()).toBeNull();
});

test('serveHC serializes delegated legacy mutations under run/termcore.lock while status does not block', async () => {
  const dirs = dirsOf(join(tempDir('/tmp/hct-lock-'), '.state'));
  makeDirs(dirs);
  const core = new TerminalCore('it', dirs, { ptyHolderBin: process.execPath, termcoreBin: process.execPath });
  const lockPath = join(dirs.run, 'termcore.lock');
  const fd = openSync(lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  expect(tryLock(fd, 'exclusive')).toBe(true);
  let closed = false;
  try {
    // Passive status must not block on termcore.lock.
    const statusRep = await callHC(core, { op: Op.HC, action: 'status' });
    expect(statusRep.ok).toBe(true);

    // Mutating stop blocks on termcore.lock until its abort signal fires.
    await expect(callHC(core, { op: Op.HC, action: 'stop' }, AbortSignal.timeout(120))).rejects.toThrow();

    // Once termcore.lock is released, stop acquires it, executes, and releases it again.
    closeSync(fd);
    closed = true;
    const stopRep = await callHC(core, { op: Op.HC, action: 'stop' });
    expect(stopRep.ok).toBe(false);
    expect(stopRep.code).toBe(HCCode.StopFailed);

    const checkFd = openSync(lockPath, constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
      expect(tryLock(checkFd, 'exclusive')).toBe(true);
    } finally {
      closeSync(checkFd);
    }
  } finally {
    if (!closed) closeSync(fd);
  }
});

test('migrateTerminalCore rejects orphan sockets in run/pty-exec and ignores non-socket .sock files', async () => {
  const layout = { version: 2, workspaces: [{ id: 'w', tabs: [{ root: { terminal: 't10' } }] }] };
  const fx = await setupLegacyMigration(layout);
  mkdirSync(fx.core.internal.ptyDir, { recursive: true, mode: 0o700 });
  mkdirSync(fx.core.internal.execDir, { recursive: true, mode: 0o700 });
  // A regular file named *.sock must not be misclassified as a live holder socket.
  writeFileSync(join(fx.core.internal.ptyDir, 'stale.sock'), 'not-a-socket');
  const execSock = join(fx.core.internal.execDir, 'e1.sock');
  const { server } = await listenUnix(execSock, (s) => s.destroy());
  let stopCalls = 0;
  try {
    await expect(
      fx.migrate({
        async stopLegacy() {
          stopCalls++;
        },
      }),
    ).rejects.toThrow('existing terminal holders');
    expect(stopCalls).toBe(0);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(execSock, { force: true });
    fx.old.close();
  }
});
