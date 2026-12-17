import { expect, test } from 'bun:test';
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { dirsOf, makeDirs } from '#shared/host/hostdirs.ts';
import { Fail } from '#shared/lib/fail.ts';
import { Reader } from '#shared/lib/streamio.ts';
import { HCCode, Op, readLine, type CoreInventory, type Header, type Reply } from '#shared/proto/agentproto/index.ts';
import type { Hello } from '#shared/proto/hc/index.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { TerminalCore } from './core.ts';
import { serveHC } from './coreop.ts';
import {
  abortCoreMigration,
  beginCoreMigration,
  completeCoreMigration,
  decideCoreStart,
  observeTakeoverState,
  probeCoreTakeover,
  recordVerifiedMigration,
  socketIdentity,
  verifyReconnectContinuity,
  type CoreTakeoverState,
  type ReconnectContinuitySnapshot,
} from './coretakeover.ts';
import { dialWithHello } from './hidden.ts';
import { dialUnix, listenUnix } from './sockets.ts';
import { startToken } from './sys/proc.ts';
import { FakeCore, type FakeTerminal } from './testdata/fakehc.ts';

function isolatedCore(opts: ConstructorParameters<typeof TerminalCore>[2] = {}) {
  const dirs = dirsOf(join(tempDir('/tmp/hcto-'), '.state'));
  makeDirs(dirs);
  return new TerminalCore('it', dirs, { ptyHolderBin: process.execPath, ...opts });
}

async function callServeHC(core: TerminalCore, header: Header): Promise<Reply> {
  const [serverEnd, clientEnd] = duplexPair();
  const clientReader = new Reader(clientEnd);
  const serving = serveHC({ stream: serverEnd, reader: new Reader(serverEnd) }, header, core, AbortSignal.timeout(5000));
  const reply = await readLine<Reply>(clientReader);
  await serving;
  serverEnd.destroy();
  clientEnd.destroy();
  return reply;
}

const legacyHello: Hello = {
  generation: 1,
  version: '0.9.0',
  framed: true,
  core: { id: 'legacy-1', name: 's' },
  methods: [],
  features: [],
};

const internalHello: Hello = {
  generation: 1,
  version: 'internal-1.0.0',
  framed: true,
  core: { id: 'internal-1', name: 's' },
  methods: [],
  features: ['internal'],
};

const drainedInventory: CoreInventory = {
  instance: 'it',
  host: 'h1',
  state: 'legacy-empty',
  live: 0,
  chatHosts: 0,
  layoutVersion: 3,
};

const occupiedInventory: CoreInventory = {
  instance: 'it',
  host: 'h1',
  state: 'legacy-occupied',
  live: 1,
  chatHosts: 0,
  layoutVersion: 3,
};

test('observeTakeoverState classifies absent, occupied, internal and legacy observations', () => {
  expect(observeTakeoverState({ kind: 'absent', hasHolders: true })).toEqual({ phase: 'absent', hasHolders: true });
  expect(observeTakeoverState({ kind: 'occupied-unknown', socketId: '1/2/3', reason: 'socket-changed' })).toEqual({
    phase: 'occupied-unknown',
    socketId: '1/2/3',
    reason: 'socket-changed',
  });
  expect(
    observeTakeoverState({
      kind: 'hello',
      hello: internalHello,
      socketId: '1/2/3',
      pid: 4242,
      startToken: 'tok-1',
      hostedHere: true,
    }),
  ).toEqual({
    phase: 'adopted-internal',
    coreId: 'internal-1',
    version: 'internal-1.0.0',
    socketId: '1/2/3',
    hostedHere: true,
  });
  expect(
    observeTakeoverState({
      kind: 'hello',
      hello: legacyHello,
      socketId: '1/2/3',
      pid: 4242,
      startToken: 'tok-1',
      hostedHere: false,
      occupancy: drainedInventory,
    }),
  ).toEqual({
    phase: 'adopted-legacy',
    coreId: 'legacy-1',
    version: '0.9.0',
    pid: 4242,
    startToken: 'tok-1',
    socketId: '1/2/3',
    occupancy: drainedInventory,
  });
  // Missing core id or invalid legacy PID collapses to occupied-unknown.
  expect(
    observeTakeoverState({
      kind: 'hello',
      hello: { ...legacyHello, core: { id: '', name: 's' } },
      socketId: '1/2/3',
      pid: 4242,
      startToken: null,
      hostedHere: false,
    }),
  ).toEqual({ phase: 'occupied-unknown', socketId: '1/2/3', reason: 'inconclusive-handshake' });
  expect(
    observeTakeoverState({
      kind: 'hello',
      hello: legacyHello,
      socketId: '1/2/3',
      pid: 1,
      startToken: null,
      hostedHere: false,
    }),
  ).toEqual({ phase: 'occupied-unknown', socketId: '1/2/3', reason: 'inconclusive-handshake' });
});

test('migration state transitions enforce invariants and reject illegal transitions', () => {
  const drainedLegacy: CoreTakeoverState = {
    phase: 'adopted-legacy',
    coreId: 'legacy-1',
    version: '0.9.0',
    pid: 5555,
    startToken: 'boot:100',
    socketId: '1/2/3',
    occupancy: drainedInventory,
  };

  // Happy path: adopted-legacy (drained) -> migrating -> verified -> migrated.
  const migrating = beginCoreMigration(drainedLegacy, 'a'.repeat(64));
  expect(migrating).toEqual({
    phase: 'migrating',
    from: { coreId: 'legacy-1', version: '0.9.0', pid: 5555, startToken: 'boot:100', socketId: '1/2/3' },
    snapshotHash: 'a'.repeat(64),
    verified: false,
  });
  expect(() => completeCoreMigration(migrating)).toThrow('unverified');

  const verified = recordVerifiedMigration(migrating, 42);
  expect(verified).toEqual({ ...migrating, addressFloor: 42, verified: true });

  const migrated = completeCoreMigration(verified);
  expect(migrated).toEqual({ phase: 'migrated', snapshotHash: 'a'.repeat(64), addressFloor: 42 });

  // Abort path retains the original adopted legacy core (with occupancy cleared).
  const aborted = abortCoreMigration(migrating);
  expect(aborted).toEqual({
    phase: 'adopted-legacy',
    coreId: 'legacy-1',
    version: '0.9.0',
    pid: 5555,
    startToken: 'boot:100',
    socketId: '1/2/3',
  });
  // Re-migrating without re-observing drained occupancy is rejected.
  expect(() => beginCoreMigration(aborted, 'b'.repeat(64))).toThrow('not drained');

  // Illegal beginCoreMigration inputs.
  expect(() => beginCoreMigration({ ...drainedLegacy, occupancy: occupiedInventory }, 'a'.repeat(64))).toThrow('not drained');
  expect(() =>
    beginCoreMigration(
      { ...drainedLegacy, occupancy: { instance: 'it', host: 'h1', state: 'unknown', reason: 'incomplete' } },
      'a'.repeat(64),
    ),
  ).toThrow('not drained');
  expect(() => beginCoreMigration(drainedLegacy, '')).toThrow('snapshot hash');
  expect(() => beginCoreMigration({ phase: 'absent', hasHolders: false }, 'a'.repeat(64))).toThrow('phase absent');
  expect(() =>
    beginCoreMigration({ phase: 'occupied-unknown', socketId: '1/2/3', reason: 'inconclusive-handshake' }, 'a'.repeat(64)),
  ).toThrow('phase occupied-unknown');
  expect(() =>
    beginCoreMigration(
      { phase: 'adopted-internal', coreId: 'i1', version: 'internal-1', socketId: '1/2/3', hostedHere: true },
      'a'.repeat(64),
    ),
  ).toThrow('phase adopted-internal');
  expect(() => beginCoreMigration(migrating, 'a'.repeat(64))).toThrow('phase migrating');
  expect(() => beginCoreMigration(migrated, 'a'.repeat(64))).toThrow('phase migrated');

  // Illegal record/complete/abort inputs.
  expect(() => recordVerifiedMigration(drainedLegacy, 1)).toThrow('phase adopted-legacy');
  expect(() => recordVerifiedMigration(migrating, -1)).toThrow('address floor');
  expect(() => completeCoreMigration(drainedLegacy)).toThrow('phase adopted-legacy');
  expect(() => abortCoreMigration(drainedLegacy)).toThrow('phase adopted-legacy');
  expect(() => abortCoreMigration(migrated)).toThrow('phase migrated');
});

test('decideCoreStart adopts running cores, refuses occupied/migrating, and only starts from absent or migrated', () => {
  const caps = { internalEmbedded: true, internalAvailable: true };

  // Adopted legacy: always adopts herdr-core (never starts internal in parallel); refuses when allowAdopt=false.
  const legacy: CoreTakeoverState = {
    phase: 'adopted-legacy',
    coreId: 'legacy-1',
    version: '0.9.0',
    pid: 5555,
    startToken: 'boot:100',
    socketId: '1/2/3',
  };
  for (const pref of ['auto', 'internal', 'herdr-core'] as const) {
    expect(decideCoreStart(legacy, pref, caps)).toEqual({ action: 'adopt', kind: 'herdr-core' });
    expect(decideCoreStart(legacy, pref, { ...caps, allowAdopt: false })).toEqual({
      action: 'refuse-occupied',
      reason: 'adopted-legacy',
    });
  }

  // Adopted internal: adopts internal; refuses when allowAdopt=false.
  const internal: CoreTakeoverState = {
    phase: 'adopted-internal',
    coreId: 'int-1',
    version: 'internal-1.0.0',
    socketId: '1/2/3',
    hostedHere: false,
  };
  for (const pref of ['auto', 'internal', 'herdr-core'] as const) {
    expect(decideCoreStart(internal, pref, caps)).toEqual({ action: 'adopt', kind: 'internal' });
    expect(decideCoreStart(internal, pref, { ...caps, allowAdopt: false })).toEqual({
      action: 'refuse-occupied',
      reason: 'adopted-internal',
    });
  }

  // Occupied-unknown & migrating always refuse.
  expect(decideCoreStart({ phase: 'occupied-unknown', socketId: '1/2/3', reason: 'inconclusive-handshake' }, 'internal', caps)).toEqual({
    action: 'refuse-occupied',
    reason: 'inconclusive-handshake',
  });
  expect(
    decideCoreStart(
      {
        phase: 'migrating',
        from: { coreId: 'legacy-1', version: '0.9.0', pid: 5555, startToken: null, socketId: '1/2/3' },
        snapshotHash: 'a'.repeat(64),
        verified: false,
      },
      'internal',
      caps,
    ),
  ).toEqual({ action: 'refuse-occupied', reason: 'migration-in-progress' });

  // Absent & migrated are the only phases that authorize a start.
  expect(
    decideCoreStart({ phase: 'migrated', snapshotHash: 'a'.repeat(64), addressFloor: 10 }, 'herdr-core', {
      internalEmbedded: false,
      internalAvailable: false,
    }),
  ).toEqual({
    action: 'start',
    kind: 'internal',
  });
  expect(
    decideCoreStart({ phase: 'absent', hasHolders: true }, 'herdr-core', { internalEmbedded: false, internalAvailable: false }),
  ).toEqual({
    action: 'start',
    kind: 'internal',
  });
  expect(
    decideCoreStart({ phase: 'absent', hasHolders: false }, 'herdr-core', { internalEmbedded: true, internalAvailable: true }),
  ).toEqual({
    action: 'start',
    kind: 'internal',
  });
  expect(
    decideCoreStart({ phase: 'absent', hasHolders: false }, 'herdr-core', { internalEmbedded: false, internalAvailable: true }),
  ).toEqual({
    action: 'start',
    kind: 'herdr-core',
  });
  expect(decideCoreStart({ phase: 'absent', hasHolders: false }, 'auto', { internalEmbedded: false, internalAvailable: true })).toEqual({
    action: 'start',
    kind: 'internal',
  });
  expect(decideCoreStart({ phase: 'absent', hasHolders: false }, 'auto', { internalEmbedded: false, internalAvailable: false })).toEqual({
    action: 'start',
    kind: 'herdr-core',
  });
});

test('probeCoreTakeover is read-only and distinguishes absent, stale, occupied-unknown and foreign peer', async () => {
  const core = isolatedCore();
  // ENOENT -> absent.
  expect(await probeCoreTakeover(core.socket)).toEqual({ phase: 'absent', hasHolders: false });
  expect(existsSync(core.socket)).toBe(false);

  // Refused stale socket -> absent WITHOUT removing the file.
  const stale = await listenUnix(core.socket, (c) => c.destroy());
  await new Promise<void>((resolve) => stale.server.close(() => resolve()));
  const staleIno = lstatSync(core.socket, { bigint: true }).ino;
  expect(await probeCoreTakeover(core.socket, { hasHolders: true })).toEqual({ phase: 'absent', hasHolders: true });
  expect(lstatSync(core.socket, { bigint: true }).ino).toBe(staleIno);

  // Accepting socket with bad hello -> occupied-unknown (inconclusive-handshake); serveHC refuses without touching socket.
  const bad = await listenUnix(core.socket, (c) => {
    c.on('error', () => {});
    c.resume();
    c.end('not-json\n');
  });
  try {
    const probed = await probeCoreTakeover(core.socket);
    expect(probed).toMatchObject({ phase: 'occupied-unknown', reason: 'inconclusive-handshake' });

    const ensured = await callServeHC(core, { op: Op.HC, action: 'ensure', core: 'internal' });
    expect([ensured.ok, ensured.code]).toEqual([false, HCCode.StartFailed]);
    const started = await callServeHC(core, { op: Op.HC, action: 'start', core: 'internal' });
    expect([started.ok, started.code]).toEqual([false, HCCode.StartFailed]);
    const restarted = await callServeHC(core, { op: Op.HC, action: 'restart', core: 'internal' });
    expect([restarted.ok, restarted.code]).toEqual([false, HCCode.StartFailed]);
    expect(core.internal.running).toBe(false);
    expect(lstatSync(core.socket, { bigint: true }).ino).toBe(bad.ino);
    // Foreign UID peer cred -> non-socket-or-foreign.
    const foreign = await probeCoreTakeover(core.socket, {
      peerCred: () => ({ pid: process.pid, uid: process.getuid!() + 1 }),
    });
    expect(foreign).toMatchObject({ phase: 'occupied-unknown', reason: 'non-socket-or-foreign' });
  } finally {
    await new Promise<void>((resolve) => bad.server.close(() => resolve()));
  }

  // Regular file at hc.sock -> non-socket-or-foreign; untouched by serveHC.
  const coreFile = isolatedCore();
  writeFileSync(coreFile.socket, 'foreign-file');
  expect(await probeCoreTakeover(coreFile.socket)).toMatchObject({ phase: 'occupied-unknown', reason: 'non-socket-or-foreign' });
  const refused = await callServeHC(coreFile, { op: Op.HC, action: 'ensure', core: 'internal' });
  expect([refused.ok, refused.code]).toEqual([false, HCCode.StartFailed]);
  expect(readFileSync(coreFile.socket, 'utf8')).toBe('foreign-file');
  await core.close();
  await coreFile.close();
});

test('InternalCore.start and serveHC forbid parallel internal core start alongside a live FakeCore', async () => {
  const core = isolatedCore();
  const legacy = new FakeCore();
  await legacy.listen(core.socket);
  try {
    const beforeStat = lstatSync(core.socket, { bigint: true });
    const state = await core.takeoverState();
    expect(state).toEqual({
      phase: 'adopted-legacy',
      coreId: 'x',
      version: '9.9.9',
      pid: process.pid,
      startToken: startToken(process.pid),
      socketId: socketIdentity(beforeStat),
    });

    // Direct InternalCore.start() must refuse with Fail(HCCode.StartFailed, 409) without touching hc.sock.
    let startErr: unknown;
    try {
      await core.internal.start();
    } catch (e) {
      startErr = e;
    }
    expect(startErr).toBeInstanceOf(Fail);
    expect((startErr as Fail).code).toBe(HCCode.StartFailed);
    expect((startErr as Fail).status).toBe(409);
    expect(core.internal.running).toBe(false);
    expect(lstatSync(core.socket, { bigint: true }).ino).toBe(beforeStat.ino);

    // serveHC ensure/start with core: 'internal' and 'auto' must adopt herdr-core and never start InternalCore.
    for (const pref of ['internal', 'auto'] as const) {
      const ensured = await callServeHC(core, { op: Op.HC, action: 'ensure', core: pref });
      expect(ensured.ok).toBe(true);
      expect(ensured.hc?.kind).toBe('herdr-core');
      expect(ensured.hc?.running).toBe(true);
      expect(ensured.hc_action).toBeUndefined();
      expect(core.internal.running).toBe(false);

      const started = await callServeHC(core, { op: Op.HC, action: 'start', core: pref });
      expect(started.ok).toBe(true);
      expect(started.hc?.kind).toBe('herdr-core');
      expect(core.internal.running).toBe(false);
    }

    // Socket inode and peer are still the original FakeCore.
    expect(lstatSync(core.socket, { bigint: true }).ino).toBe(beforeStat.ino);
    (await dialUnix(core.socket)).destroy();
  } finally {
    legacy.close();
    await core.close();
  }
});

test('verifyReconnectContinuity checks core, socket, address, state, pid, startToken and continuous output', () => {
  const before: ReconnectContinuitySnapshot = {
    coreId: 'core-1',
    socketId: '1/2/3',
    address: 't1',
    pid: 12345,
    startToken: 'boot:123',
    state: 'live',
    output: 'ready\nline-1\n',
  };
  const after: ReconnectContinuitySnapshot = {
    ...before,
    output: 'ready\nline-1\nline-2\n',
  };

  expect(verifyReconnectContinuity(before, after)).toEqual({ ok: true });
  // When both sides lack startToken, verification still succeeds.
  expect(verifyReconnectContinuity({ ...before, startToken: null }, { ...after, startToken: null })).toEqual({ ok: true });

  expect(verifyReconnectContinuity(before, { ...after, coreId: 'core-2' })).toEqual({ ok: false, mismatch: 'core' });
  expect(verifyReconnectContinuity(before, { ...after, socketId: '1/9/3' })).toEqual({ ok: false, mismatch: 'core' });
  expect(verifyReconnectContinuity(before, { ...after, address: 't2' })).toEqual({ ok: false, mismatch: 'address' });
  expect(verifyReconnectContinuity(before, { ...after, state: 'finished' })).toEqual({ ok: false, mismatch: 'state' });
  expect(verifyReconnectContinuity({ ...before, state: 'finished' }, after)).toEqual({ ok: false, mismatch: 'state' });
  expect(verifyReconnectContinuity(before, { ...after, pid: 12346 })).toEqual({ ok: false, mismatch: 'pid' });
  expect(verifyReconnectContinuity(before, { ...after, startToken: 'boot:999' })).toEqual({ ok: false, mismatch: 'start-token' });
  expect(verifyReconnectContinuity(before, { ...after, startToken: null })).toEqual({ ok: false, mismatch: 'start-token' });
  // Unchanged output or lost prior output fails output continuity.
  expect(verifyReconnectContinuity(before, { ...after, output: before.output })).toEqual({ ok: false, mismatch: 'output' });
  expect(verifyReconnectContinuity(before, { ...after, output: 'line-2\n' })).toEqual({ ok: false, mismatch: 'output' });
});

test('reconnect over adopted FakeCore preserves core identity, pid, startToken, address and continuous output', async () => {
  const core = isolatedCore();
  const legacy = new FakeCore();
  const term: FakeTerminal & { pid: number; screen: string } = {
    address: 't1',
    name: 'work',
    state: 'live',
    argv: ['/bin/sh'],
    labels: {},
    pid: process.pid,
    screen: 'boot\nstep-1\n',
  };
  legacy.terminals.set('t1', term);
  await legacy.listen(core.socket);
  try {
    const capture = async (): Promise<ReconnectContinuitySnapshot> => {
      const takeover = await core.takeoverState();
      if (takeover.phase !== 'adopted-legacy') throw new Error(`unexpected phase ${takeover.phase}`);
      const { conn } = await dialWithHello(core.socket);
      try {
        const rec = await conn.call<{ address: string; pid: number; state: string; screen: string }>('terminal.get', { terminal: 't1' });
        return {
          coreId: takeover.coreId,
          socketId: takeover.socketId,
          address: rec.address,
          pid: rec.pid,
          startToken: startToken(rec.pid),
          state: rec.state,
          output: rec.screen,
        };
      } finally {
        conn.close();
      }
    };

    const before = await capture();
    // Simulate a hub reconnect preferring internal core: must adopt legacy core without disruption.
    const ensured = await callServeHC(core, { op: Op.HC, action: 'ensure', core: 'internal' });
    expect([ensured.ok, ensured.hc?.kind, ensured.hc_action]).toEqual([true, 'herdr-core', undefined]);
    expect(core.internal.running).toBe(false);

    // Program continues producing output on the same terminal.
    term.screen += 'step-2\n';
    const after = await capture();
    expect(verifyReconnectContinuity(before, after)).toEqual({ ok: true });
  } finally {
    legacy.close();
    await core.close();
  }
});
