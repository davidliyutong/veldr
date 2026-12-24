import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { closeSync, existsSync, mkdirSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join, posix } from 'node:path';
import { dirsFor, dirsOf, makeDirs } from '#shared/host/hostdirs.ts';
import { env as brandEnv } from '#shared/lib/brand.ts';
import {
  CHAT_HOST_NAME,
  HIDDEN_LABEL,
  HIDDEN_CHAT_HOST,
  NodeOp,
  Op,
  readLine,
  writeLine,
  type Header,
  type NodeInfo,
  type Reply,
} from '#shared/proto/agentproto/index.ts';
import { Conn, type Terminal } from '#shared/proto/hc/index.ts';
import { discard } from '#shared/lib/log.ts';
import { Reader } from '#shared/lib/streamio.ts';
import { Session as Yamux, closeStream } from '#shared/proto/yamux.ts';
import { Session as NodeSession } from '#kernel/machines/transport/session.ts';
import { duplexPair } from 'node:stream';
import { dialNodeSocket, nodeSocket } from '#shared/host/nodedial.ts';
import { extended } from '#shared/testdata/extended.ts';
import { HOLDER_BUILD_TIMEOUT_MS, testHolder, testTermcore } from '#shared/testdata/ptyHolder.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { TerminalCore } from './core.ts';
import { serveHC } from './coreop.ts';
import { holdNodeLease, withDrainedNodes } from './corelease.ts';
import { confirmExit, migrateTerminalCore, type MigrateHooks, type MigrateOptions } from './coremigration.ts';
import { runNode } from './node.ts';
import { startToken } from './sys/proc.ts';
import { InternalCore } from './termcore/backend.ts';
import { newPersistedTerminal, TermcoreStore, termcoreDbPath } from './termcore/store.ts';
import { attachHolderV1, spawnHolderV1 } from './termcore/testdata/holderV1.ts';
import { FakeCore } from './testdata/fakehc.ts';
import { dialUnix, listenUnix } from './sockets.ts';
import { until, withHome } from './testing.ts';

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

test('an accepting core with an invalid hello still owns its socket', async () => {
  const core = isolatedCore();
  const original = await listenUnix(core.socket, (c) => c.end('invalid\n'));
  try {
    expect(await core.hello()).toBeNull();
    await expect(core.internal.start()).rejects.toThrow();
    expect(lstatSync(core.socket, { bigint: true }).ino).toBe(original.ino);
    (await dialUnix(core.socket)).destroy();
  } finally {
    original.server.close();
    await core.close();
  }
});

test('an unexpected object at the core path survives a start', async () => {
  const core = isolatedCore();
  writeFileSync(core.socket, 'unowned');
  try {
    await expect(core.internal.start()).rejects.toThrow();
    expect(readFileSync(core.socket, 'utf8')).toBe('unowned');
  } finally {
    await core.close();
  }
});

extended(
  'an abandoned socket is recoverable and a late publisher cannot replace a live socket',
  async () => {
    const tmp = mkdtempSync('/tmp/hct-rec-');
    try {
      const dirs = dirsOf(join(tmp, '.state'));
      makeDirs(dirs);
      const core = new TerminalCore('it', dirs, {
        ptyHolderBin: testHolder(tmp),
        termcoreBin: testTermcore(tmp),
      });
      const leftover = await listenUnix(core.socket, (c) => c.destroy());
      await new Promise<void>((resolve) => leftover.server.close(() => resolve()));
      try {
        await core.internal.start();
        const ino = lstatSync(core.socket, { bigint: true }).ino;
        await expect(listenUnix(core.socket, (c) => c.destroy(), 'exclusive')).rejects.toThrow();
        expect(lstatSync(core.socket, { bigint: true }).ino).toBe(ino);
        expect(await core.hello()).toBeTruthy();
        await core.internal.restart();
        expect(await core.hello()).toBeTruthy();
      } finally {
        await core.internal.stop();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
  HOLDER_BUILD_TIMEOUT_MS + 30_000,
);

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
    '3-generation handover: Gen-2 v1 holder + DB adoption, Gen-3 same-version zero-disconnect reuse, Gen-3 upgrade, and v1 rollback safety',
    async () => {
      const tmp = mkdtempSync('/tmp/hct-3g-');
      const dirs = dirsOf(join(tmp, '.state'));
      makeDirs(dirs);
      const holderBin = testHolder(tmp);
      const coreBin = testTermcore(tmp);
      const sock = join(dirs.run, 'hc.sock');
      const dbPath = termcoreDbPath(dirs.base);

      const callHC = async (tc: TerminalCore, header: Header): Promise<Reply> => {
        const [a, b] = duplexPair();
        const cli = new Yamux(a, true);
        const srv = new Yamux(b, false);
        const task = (async () => {
          const st = await srv.accept();
          const reader = new Reader(st);
          const h = await readLine<Header>(reader);
          await serveHC({ stream: st, reader }, h, tc, AbortSignal.timeout(10_000));
          reader.release();
          closeStream(st);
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
        } finally {
          cli.close();
          srv.close();
        }
      };

      const dial = async () => {
        const s = connect(sock);
        s.on('error', () => {});
        await new Promise<void>((res, rej) => {
          s.once('connect', res);
          s.once('error', rej);
        });
        return (await Conn.dial(s, AbortSignal.timeout(5000))).conn;
      };

      let finalCore: InternalCore | undefined;
      try {
        // --- Generation 2 -> Generation 3 takeover ---
        // Install a distinct pre-existing v1 pty-holder executable at <hostDir>/pty-holder
        // plus a running v1 holder, an offline .exit record, and a v1 termcore-<hostid>.db
        // (with NO termcore.meta, as left after old TS InternalCoreServer detached).
        const installedHolder = join(dirs.host, 'pty-holder');
        const holderBytes = readFileSync(holderBin);
        writeFileSync(installedHolder, `#!/bin/sh\nexec '${holderBin}' "$@"\n`, { mode: 0o700 });
        const oldHolderIno = statSync(installedHolder).ino;

        const ptyDir = join(dirs.run, 'pty');
        mkdirSync(ptyDir, { recursive: true, mode: 0o700 });
        const holderSock = posix.join(ptyDir, 't1.sock');
        const gen2Holder = await spawnHolderV1(installedHolder, {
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
        const exitedHolder = await spawnHolderV1(installedHolder, {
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

        // Packaged Gen-3 node carries updated pty-holder & termcore bytes; ensure atomic rename
        // genuinely replaces <hostDir>/pty-holder with a new inode (preserving macOS FDA path
        // while the live Gen-2 holder keeps running) and Zig termcore adopts both t1 & t2.exit.
        const coreBytes = readFileSync(coreBin);
        const gen3NodeA = new TerminalCore('it', dirs, {
          env: {},
          carryPtyHolder: () => ({ digest: createHash('sha256').update(holderBytes).digest('hex'), gz: gzipSync(holderBytes) }),
          carryTermcore: () => ({ digest: createHash('sha256').update(coreBytes).digest('hex'), gz: gzipSync(coreBytes) }),
        });
        finalCore = gen3NodeA.internal;
        const started = await callHC(gen3NodeA, { op: Op.HC, action: 'ensure' });
        expect([started.ok, started.hc?.kind, started.hc_action]).toEqual([true, 'internal', 'start']);
        expect(existsSync(gen3NodeA.internal.holder.path)).toBe(true);
        expect(statSync(gen3NodeA.internal.holder.path).ino).not.toBe(oldHolderIno);
        const gen3Pid1 = gen3NodeA.internal.pid!;
        expect(gen3Pid1).toBeGreaterThan(1);
        const sockIno1 = lstatSync(sock, { bigint: true }).ino;

        // Adopted Gen-2 terminals: t1 keeps exact original PID & replay, t2 recovered from .exit as finished/exited.
        const viewer = await dial();
        const rec = await viewer.call<Terminal>('terminal.get', { terminal: 'gen2-term' });
        expect(rec.address).toBe('t1');
        expect(rec.pid).toBe(shellPid);
        expect(rec.state).toBe('live');
        expect((await viewer.call<{ text: string }>('terminal.read', { terminal: 't1' })).text).toContain('GEN2_SURVIVES_3GEN');
        const rec2 = await viewer.call<Terminal>('terminal.get', { terminal: 't2' });
        expect([rec2.state, rec2.reason, rec2.exit_code]).toEqual(['finished', 'exited', 0]);

        // --- Generation 3 same-version handover: ZERO client disconnect! ---
        const gen3NodeB = new TerminalCore('it', dirs, {
          env: {},
          carryPtyHolder: () => ({ digest: createHash('sha256').update(holderBytes).digest('hex'), gz: gzipSync(holderBytes) }),
          carryTermcore: () => ({ digest: createHash('sha256').update(coreBytes).digest('hex'), gz: gzipSync(coreBytes) }),
        });
        const reused = await callHC(gen3NodeB, { op: Op.HC, action: 'ensure' });
        expect([reused.ok, reused.hc?.kind, reused.hc_action]).toEqual([true, 'internal', undefined]);
        expect(gen3NodeB.internal.pid).toBe(gen3Pid1);
        expect(lstatSync(sock, { bigint: true }).ino).toBe(sockIno1);
        // Existing viewer connection stayed open with ZERO interruption!
        expect((await viewer.call<Terminal>('terminal.get', { terminal: 't1' })).pid).toBe(shellPid);
        viewer.close();

        // --- Generation 3 cross-version upgrade: clean SIGTERM detach + adopt all holders ---
        const gen3Upgraded = new InternalCore({
          dirs,
          session: gen3NodeA.session,
          socket: sock,
          logger: () => {},
          holderBin,
          coreBin,
          version: 'internal-next-9.9.9',
        });
        finalCore = gen3Upgraded;
        const takeoverBeforeUpgrade = await gen3NodeA.takeoverState();
        const upgradeAction = await gen3Upgraded.ensureRunning(takeoverBeforeUpgrade, false);
        expect(upgradeAction).toBe('restart');
        expect(gen3Upgraded.pid).not.toBe(gen3Pid1);
        const connUpgraded = await dial();
        try {
          const afterUpgrade = await connUpgraded.call<Terminal>('terminal.get', { terminal: 't1' });
          expect(afterUpgrade.pid).toBe(shellPid);
          expect(afterUpgrade.state).toBe('live');
        } finally {
          connUpgraded.close();
        }

        // --- Rollback safety: Zig termcore detaches cleanly, older v1 client adopts & stops Zig pty-holder ---
        await gen3Upgraded.detach();
        expect(existsSync(sock)).toBe(false);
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
        await finalCore?.stop().catch(() => {});
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    HOLDER_BUILD_TIMEOUT_MS + 30_000,
  );

extended(
  'cross-build runNode takeover detaches standalone termcore before releasing node.lock; stop() rejects occupied-unknown and cleans orphan pty-exec',
  async () => {
    const tmp = mkdtempSync('/tmp/hct-n-');
    const holderBin = testHolder(tmp);
    const coreBin = testTermcore(tmp);
    const holderEnv = brandEnv('PTY_HOLDER_BIN');
    const coreEnv = brandEnv('TERMCORE_BIN');
    const origHolderEnv = process.env[holderEnv];
    const origCoreEnv = process.env[coreEnv];
    process.env[holderEnv] = holderBin;
    process.env[coreEnv] = coreBin;
    try {
      // Part 1: Real cross-build runNode(..., { takeover: true }) handover with live Zig termcore.
      await withHome(async () => {
        const dirs = dirsFor('');
        const nSock = nodeSocket(dirs.run);
        const hcSock = posix.join(dirs.run, 'hc.sock');
        const timing = { idleMs: 300, takeoverWaitMs: 5000, drainMaxMs: 5000, buildCheckMs: 60_000 };
        const ac1 = new AbortController();
        const ac2 = new AbortController();
        const b1: NodeInfo = { build: 'build-old', version: '1.0.0', exe_time: 1, pid: process.pid };
        const b2: NodeInfo = { build: 'build-new', version: '2.0.0', exe_time: 2, pid: process.pid };

        const n1 = runNode({ instance: '', logger: discard, features: [], timing, me: b1, signal: ac1.signal });
        let n2: Promise<void> | undefined;
        let core1Pid = 0;
        try {
          await until(() => existsSync(nSock), 'node 1 socket');
          // Dial node 1 -> Op.HC ensure -> spawn live shell in standalone Zig termcore.
          const d1 = await dialNodeSocket(nSock, { op: NodeOp.Serve });
          const s1 = new NodeSession(d1.conn, () => d1.conn.destroy());
          const r1 = await s1.request({ op: Op.HC, action: 'ensure' });
          expect([r1.ok, r1.hc?.kind, r1.hc_action]).toEqual([true, 'internal', 'start']);
          core1Pid = JSON.parse(readFileSync(posix.join(dirs.run, 'termcore.meta'), 'utf8')).pid;
          expect(core1Pid).toBeGreaterThan(1);

          const hc1Stream = await dialUnix(hcSock);
          let shellPid = 0;
          try {
            const { conn } = await Conn.dial(hc1Stream);
            try {
              const t = await conn.call<Terminal>('terminal.run', { argv: ['/bin/sh'], cwd: process.env.HOME! });
              shellPid = t.pid!;
            } finally {
              conn.close();
            }
          } finally {
            hc1Stream.destroy();
          }
          s1.close();

          // Cross-build node 2 takes over: node 1 MUST detach termcore BEFORE releasing node.lock,
          // so node 2's immediate Op.HC ensure never hits 409 occupied-unknown (inconclusive-handshake).
          n2 = runNode({ instance: '', logger: discard, features: [], timing, me: b2, takeover: true, signal: ac2.signal });
          await until(async () => {
            try {
              const d = await dialNodeSocket(nSock, { op: NodeOp.Serve });
              const build = d.node?.build;
              d.conn.destroy();
              return build === 'build-new';
            } catch {
              return false;
            }
          }, 'node 2 to serve');

          const d2 = await dialNodeSocket(nSock, { op: NodeOp.Serve });
          const s2 = new NodeSession(d2.conn, () => d2.conn.destroy());
          const r2 = await s2.request({ op: Op.HC, action: 'ensure' });
          expect([r2.ok, r2.error, r2.hc?.kind, r2.hc_action]).toEqual([true, undefined, 'internal', 'start']);
          const core2Pid = JSON.parse(readFileSync(posix.join(dirs.run, 'termcore.meta'), 'utf8')).pid;
          expect(core2Pid).not.toBe(core1Pid);

          // Live shell survived cross-build node takeover!
          const hc2Stream = await dialUnix(hcSock);
          try {
            const { conn } = await Conn.dial(hc2Stream);
            try {
              const list = (await conn.call<{ terminals: Terminal[] }>('terminal.list')).terminals;
              expect(list.some((t) => t.pid === shellPid && t.state === 'live')).toBe(true);
            } finally {
              conn.close();
            }
          } finally {
            hc2Stream.destroy();
          }
          const stopped = await s2.request({ op: Op.HC, action: 'stop' });
          expect(stopped.ok).toBe(true);
          s2.close();
        } finally {
          ac1.abort();
          ac2.abort();
          await n1.catch(() => {});
          await n2?.catch(() => {});
        }
      });

      // Part 2: InternalCore.stop() throws 409 on occupied-unknown socket, and TerminalCore.stop()
      // cleans up orphan pty-exec holders even when hc.sock is absent and pty/ is empty.
      const dirs2 = dirsOf(posix.join(tmp, 's2'));
      makeDirs(dirs2);
      const tc2 = new TerminalCore('it', dirs2, { ptyHolderBin: holderBin, termcoreBin: coreBin });
      const badSockets = new Set<import('node:net').Socket>();
      const badServer = (
        await listenUnix(tc2.socket, (s) => {
          badSockets.add(s);
          s.on('close', () => badSockets.delete(s));
          s.write('not-json\n');
          s.end();
        })
      ).server;
      try {
        await expect(tc2.internal.stop()).rejects.toThrow(/occupied/);
      } finally {
        for (const s of badSockets) s.destroy();
        await new Promise<void>((r) => badServer.close(() => r()));
        rmSync(tc2.socket, { force: true });
      }

      mkdirSync(tc2.internal.execDir, { recursive: true, mode: 0o700 });
      const orphanExecSock = posix.join(tc2.internal.execDir, 'orphan.sock');
      const orphanHolder = await spawnHolderV1(holderBin, {
        sockPath: orphanExecSock,
        argv: ['/bin/sleep', '30'],
        cols: 80,
        rows: 24,
        cwd: dirs2.home,
        terminal: false,
      });
      const orphanPid = orphanHolder.info.pid;
      orphanHolder.disconnect();
      expect(await tc2.internal.hasHolders()).toBe(true);
      expect(await tc2.stop()).toBe(true);
      await until(() => !existsSync(orphanExecSock), 'orphan pty-exec socket removed', 5000);
      await until(
        () => {
          try {
            process.kill(orphanPid, 0);
            return false;
          } catch {
            return true;
          }
        },
        'orphan pty-exec child ended',
        5000,
      );
    } finally {
      if (origHolderEnv === undefined) delete process.env[holderEnv];
      else process.env[holderEnv] = origHolderEnv;
      if (origCoreEnv === undefined) delete process.env[coreEnv];
      else process.env[coreEnv] = origCoreEnv;
      rmSync(tmp, { recursive: true, force: true });
    }
  },
  HOLDER_BUILD_TIMEOUT_MS + 30_000,
);
