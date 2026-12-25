import { expect, test } from 'bun:test';
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { dirsOf, makeDirs } from '#shared/host/hostdirs.ts';
import { Fail } from '#shared/lib/fail.ts';
import { Reader } from '#shared/lib/streamio.ts';
import { HCCode, Op, readLine, type Header, type Reply } from '#shared/proto/agentproto/index.ts';
import type { Hello } from '#shared/proto/hc/index.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { TerminalCore } from './core.ts';
import { serveHC } from './coreop.ts';
import { decideCoreStart, observeTakeoverState, probeCoreTakeover, socketIdentity, type CoreTakeoverState } from './coretakeover.ts';
import { dialWithHello } from './hidden.ts';
import { dialUnix, listenUnix } from './sockets.ts';
import { startToken } from './sys/proc.ts';
import { FakeCore, type FakeTerminal } from './testdata/fakehc.ts';

function isolatedCore(opts: ConstructorParameters<typeof TerminalCore>[2] = {}) {
  const dirs = dirsOf(join(tempDir('/tmp/hcto-'), '.state'));
  makeDirs(dirs);
  return new TerminalCore('it', dirs, { ptyHolderBin: process.execPath, termcoreBin: process.execPath, ...opts });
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
    pid: 4242,
    startToken: 'tok-1',
    socketId: '1/2/3',
    standalone: false,
    hostedHere: true,
  });
  // The standalone daemon names its process, which must be the socket's peer.
  const daemon = { kind: 'hello', socketId: '1/2/3', pid: 4242, startToken: 'tok-1', hostedHere: false } as const;
  expect(observeTakeoverState({ ...daemon, hello: { ...internalHello, termcore: { pid: 4242 } } })).toMatchObject({
    phase: 'adopted-internal',
    standalone: true,
  });
  expect(observeTakeoverState({ ...daemon, hello: { ...internalHello, termcore: { pid: 4243 } } })).toMatchObject({
    phase: 'occupied-unknown',
    reason: 'inconclusive-handshake',
  });
  expect(
    observeTakeoverState({
      kind: 'hello',
      hello: legacyHello,
      socketId: '1/2/3',
      pid: 4242,
      startToken: 'tok-1',
      hostedHere: false,
    }),
  ).toEqual({
    phase: 'adopted-legacy',
    coreId: 'legacy-1',
    version: '0.9.0',
    pid: 4242,
    startToken: 'tok-1',
    socketId: '1/2/3',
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

test('decideCoreStart adopts running cores, refuses occupied-unknown, and only starts from absent', () => {
  const caps = { internalEmbedded: true, internalAvailable: true };

  // Adopted legacy: always adopts herdr-core (never starts internal in parallel).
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
  }

  // Adopted internal: adopts internal.
  const internal: CoreTakeoverState = {
    phase: 'adopted-internal',
    coreId: 'int-1',
    version: 'internal-1.0.0',
    pid: 4242,
    startToken: 'tok-1',
    socketId: '1/2/3',
    standalone: true,
    hostedHere: false,
  };
  for (const pref of ['auto', 'internal', 'herdr-core'] as const) {
    expect(decideCoreStart(internal, pref, caps)).toEqual({ action: 'adopt', kind: 'internal' });
  }

  // Occupied-unknown always refuses.
  expect(decideCoreStart({ phase: 'occupied-unknown', socketId: '1/2/3', reason: 'inconclusive-handshake' }, 'internal', caps)).toEqual({
    action: 'refuse-occupied',
    reason: 'inconclusive-handshake',
  });

  // Absent is the only phase that authorizes a start.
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
  core.release();
  coreFile.release();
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
    core.release();
  }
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
    const capture = async () => {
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
    expect(after).toEqual({
      ...before,
      output: 'boot\nstep-1\nstep-2\n',
    });
  } finally {
    legacy.close();
    core.release();
  }
});
