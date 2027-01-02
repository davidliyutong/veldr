// Preparing code-server on a machine through its agent: the install modes,
// uploads, extensions installed once, readiness per agent session, and a
// forgotten machine.
import { afterEach, expect, test } from 'bun:test';
import { extended } from '../../../../backend/shared/testdata/extended.ts';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { BRIDGE_EXT, SLUG } from '../../../../backend/shared/lib/brand.ts';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { Op } from '../../../../backend/shared/proto/agentproto/index.ts';
import { Settings } from '../../../../backend/kernel/config/settings/index.ts';
import type { Machine } from '../../../../backend/kernel/machines/machine.ts';
import { agentDialer, localSpec, running, testMachines, waitFor } from '../../../../backend/kernel/testing.ts';
import { machineOf, rig } from '../../../../backend/machine/testing.ts';
import { Artifacts, tarballFile, type CodeServerPinResolution } from '../artifacts.ts';
import { vscodeMachine } from '../../machine/index.ts';
import { layoutOf, releaseDir } from '../../machine/layout.ts';
import { alive } from '../../machine/process.ts';
import { CodeServers, Phase } from '../provision.ts';
import { INSTALL, Install, PATH, settings } from '../settings.ts';
import { agentState, codeServerAgent, type AgentState } from '../../tests/fixtures/testdata/hub.ts';
import { DEFAULT_TIMING } from '../timing.ts';
import { vsixContentHash } from '../vsix.ts';

const dirs: string[] = [];
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sha = (b: string) => createHash('sha256').update(b).digest('hex');

/** A connected machine whose agent serves code-server's actions, and
 * CodeServers over a seed directory holding the release. */
async function setup(
  o: {
    install?: { mode: Install; bin: string };
    bridge?: Uint8Array;
    bridgeRead?: () => Promise<Uint8Array | null>;
    extensions?: boolean;
    offline?: boolean;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'vsc-prov-'));
  dirs.push(dir);
  const seed = join(dir, 'seed');
  mkdirSync(seed);
  const file = tarballFile('9.9.9', 'linux-amd64');
  writeFileSync(join(seed, file), 'release');
  writeFileSync(join(seed, `${file}.sha256`), `${sha('release')}  ${file}\n`);
  writeFileSync(join(seed, 'pub.ext-1.0.0.vsix'), 'vsix');
  const agent: AgentState = agentState();
  const dial = agentDialer({ serve: codeServerAgent(agent) });
  const machines = testMachines([localSpec()], { dial });
  stops.push(running(machines));
  const m = machines.get('local')!;
  await waitFor('ready', () => m.ready);
  const logs: string[] = [];
  const artifacts = new Artifacts({
    logger: discard,
    version: '9.9.9',
    seedDirs: [seed],
    cacheDir: join(dir, 'cache'),
    offline: o.offline ?? true,
    extensions: o.extensions ? [{ id: 'pub.ext', version: '1.0.0' }] : [],
  });
  const cs = new CodeServers({
    artifacts,
    logger: (l) => void logs.push(l),
    timing: DEFAULT_TIMING,
    install: () => o.install ?? { mode: Install.Push, bin: '' },
    bridgeVSIX: o.bridgeRead ?? (o.bridge ? async () => o.bridge! : undefined),
  });
  return { m, machines, agent, cs, logs, artifacts, dial };
}

const actions = (a: AgentState) => a.headers.map((h) => (h.bin ? `${h.action}:${h.bin}` : h.action));

test('push: the hub uploads the release, the bridge and the extensions once', async () => {
  const bridge = new Uint8Array(Buffer.from('bridge vsix'));
  const { m, agent, cs } = await setup({ bridge, extensions: true });
  expect(cs.status(m)).toEqual({ phase: Phase.Idle, ready: false });
  await cs.ensure(m, AbortSignal.timeout(5000));
  expect(cs.status(m)).toEqual({ phase: Phase.Ready, ready: true });
  expect(cs.ready(m)).toBe(true);
  expect(cs.running()).toEqual(['local']);
  expect(agent.uploads.get('install')?.toString()).toBe('release');
  // The machine checks the upload against the digest the hub verified it by.
  expect(agent.headers.find((h) => h.action === 'install')!.digest).toBe(sha('release'));
  expect(agent.uploads.get(`${BRIDGE_EXT}.vsix`)?.toString()).toBe('bridge vsix');
  expect(agent.uploads.get('pub.ext-1.0.0.vsix')?.toString()).toBe('vsix');
  expect([...agent.markers].sort()).toEqual([`.${BRIDGE_EXT}-${await vsixContentHash(bridge)}`, `.${SLUG}-ext-pub.ext-1.0.0`].sort());
  expect(actions(agent)).toEqual(['status', 'install', 'marker', 'install-ext', 'marker', 'marker', 'install-ext', 'marker', 'start']);
  expect(agent.headers.every((h) => h.version === '9.9.9')).toBe(true);
  // Ready: nothing more.
  await cs.ensure(m, AbortSignal.timeout(5000));
  expect(agent.headers.length).toBe(9);
  // Prepared again (invalidated): installed, the markers hold.
  cs.invalidate(m.id);
  expect(cs.ready(m)).toBe(false);
  agent.headers.length = 0;
  await cs.ensure(m, AbortSignal.timeout(5000));
  expect(actions(agent)).toEqual(['status', 'marker', 'marker', 'start']);
});

test('callers share a preparation', async () => {
  const { m, agent, cs } = await setup();
  await Promise.all([
    cs.ensure(m, AbortSignal.timeout(5000)),
    cs.ensure(m, AbortSignal.timeout(5000)),
    cs.ensure(m, AbortSignal.timeout(5000)),
  ]);
  expect(actions(agent).filter((a) => a === 'start')).toEqual(['start']);
});

test('existing: the machine own code-server, else a release', async () => {
  const own = await setup({ install: { mode: Install.Existing, bin: '/opt/cs/bin/code-server' } });
  own.agent.existing = true;
  await own.cs.ensure(own.m, AbortSignal.timeout(5000));
  expect(actions(own.agent)).toEqual(['status:/opt/cs/bin/code-server', 'start:/opt/cs/bin/code-server']);

  const none = await setup({ install: { mode: Install.Existing, bin: 'auto' } });
  // A seed without a digest is used unverified: the machine checks the
  // upload against the hub's own hash of it.
  rmSync(join(none.artifacts.seedDirs[0], `${tarballFile('9.9.9', 'linux-amd64')}.sha256`));
  await none.cs.ensure(none.m, AbortSignal.timeout(5000));
  expect(actions(none.agent)).toEqual(['status:auto', 'status', 'install', 'start']);
  expect(none.agent.headers.find((h) => h.action === 'install')!.digest).toBe(sha('release'));
  expect(none.logs.some((l) => l.includes('installing a release instead'))).toBe(true);
});

test('download: the machine fetches it, verified; the hub uploads when it cannot', async () => {
  const { m, agent, cs } = await setup({ install: { mode: Install.Download, bin: '' }, offline: false });
  await cs.ensure(m, AbortSignal.timeout(5000));
  const dl = agent.headers.find((h) => h.action === 'download')!;
  expect(dl.url).toBe('https://github.com/coder/code-server/releases/download/v9.9.9/code-server-9.9.9-linux-amd64.tar.gz');
  expect(dl.digest).toBe(sha('release'));
  expect(agent.uploads.has('install')).toBe(false);

  // A digest the hub does not know is recorded on first use.
  const other = await setup({ install: { mode: Install.Download, bin: '' }, offline: false });
  rmSync(join(other.artifacts.seedDirs[0], `${tarballFile('9.9.9', 'linux-amd64')}.sha256`));
  other.agent.downloadDigest = 'd'.repeat(64);
  await other.cs.ensure(other.m, AbortSignal.timeout(5000));
  expect(other.agent.headers.find((h) => h.action === 'download')!.digest).toBe('');
  expect(await other.artifacts.knownDigest(tarballFile('9.9.9', 'linux-amd64'))).toBe('d'.repeat(64));

  const failing = await setup({ install: { mode: Install.Download, bin: '' }, offline: false });
  failing.agent.downloadFails = true;
  await failing.cs.ensure(failing.m, AbortSignal.timeout(5000));
  expect(actions(failing.agent)).toEqual(['status', 'download', 'install', 'start']);
});

test('a failure is the status error', async () => {
  // Offline and not seeded.
  const empty = await setup();
  rmSync(empty.artifacts.seedDirs[0], { recursive: true });
  await expect(empty.cs.ensure(empty.m, AbortSignal.timeout(5000))).rejects.toThrow('artifact not available offline');
  const st = empty.cs.status(empty.m);
  expect([st.phase, st.ready, st.error?.startsWith('code-server linux-amd64: artifact not available offline: put')]).toEqual([
    Phase.Error,
    false,
    true,
  ]);
});

// Ready on the agent session it was prepared on only: after a reconnect,
// code-server is checked again.
test('readiness follows the agent session', async () => {
  const { m, cs, dial } = await setup();
  await cs.ensure(m, AbortSignal.timeout(5000));
  expect(cs.ready(m)).toBe(true);
  dial.agents[0].kill();
  await waitFor('reconnected', () => dial.agents.length === 2 && m.ready);
  expect(cs.ready(m)).toBe(false);
  expect(cs.status(m).ready).toBe(false);
});

test('a refused stop leaves the process tracked for idle release', async () => {
  const { m, agent, cs } = await setup();
  const signal = AbortSignal.timeout(5000);
  await cs.ensure(m, signal);
  agent.stopFails = true;
  await expect(cs.stop(m, signal)).rejects.toThrow('stop failed');
  expect(cs.running()).toEqual([m.id]);
  expect(cs.status(m)).toMatchObject({ ready: false, phase: Phase.Error, error: 'stop failed' });
  agent.stopFails = false;
  await cs.release(m, signal);
  expect(cs.running()).toEqual([]);
});

test('stop and release', async () => {
  const { m, agent, cs } = await setup();
  await cs.ensure(m, AbortSignal.timeout(5000));
  await cs.stop(m, AbortSignal.timeout(5000));
  expect(cs.status(m)).toEqual({ phase: Phase.Idle, ready: false });
  await cs.ensure(m, AbortSignal.timeout(5000));
  await cs.release(m, AbortSignal.timeout(5000));
  expect(actions(agent).slice(-1)).toEqual(['release']);
  expect(cs.running()).toEqual([]);
});

// A removed machine's state is dropped, and a preparation still running for
// it changes nothing.
test('a late preparation cannot change a replacement with the same machine id', async () => {
  let reached!: () => void, resume!: () => void;
  const paused = new Promise<void>((r) => (reached = r));
  const wait = new Promise<void>((r) => (resume = r));
  let first = true;
  const { m, agent, cs } = await setup({
    bridgeRead: async () => {
      if (first) {
        first = false;
        reached();
        await wait;
      }
      return null;
    },
  });
  const signal = AbortSignal.timeout(5000);
  const old = cs.ensure(m, signal);
  await paused;
  cs.forget(m.id);
  await cs.ensure(m, signal);
  resume();
  await expect(old).rejects.toMatchObject({ name: 'AbortError' });
  expect(cs.status(m)).toEqual({ phase: Phase.Ready, ready: true });
  expect(actions(agent).filter((action) => action === 'start')).toHaveLength(1);
});

test('forget', async () => {
  const { m, cs, agent } = await setup();
  const ensuring = cs.ensure(m, AbortSignal.timeout(5000));
  const queued = cs.stop(m, AbortSignal.timeout(5000));
  cs.forget(m.id);
  expect(cs.status(m)).toEqual({ phase: Phase.Idle, ready: false });
  const retired = await Promise.allSettled([ensuring, queued]);
  expect(retired.map((x) => x.status)).toEqual(['rejected', 'rejected']);
  expect(actions(agent)).toEqual([]);
  expect(cs.running()).toEqual([]);
  await cs.ensure(m, AbortSignal.timeout(5000));
  expect(cs.ready(m)).toBe(true);
});

// The feature's settings: how machines get code-server (push by default)
// and an existing one's path, also per machine.
test('settings as registered', () => {
  const s = new Settings('', { modules: [settings] });
  expect([s.string(INSTALL), s.string(PATH)]).toEqual(['push', '']);
  s.set(PATH, '', '~/bin/code-server');
  s.set(PATH, 'm1', '/opt/cs/bin/code-server');
  expect([s.string(PATH, 'm1'), s.string(PATH, 'm2')]).toEqual(['/opt/cs/bin/code-server', '~/bin/code-server']);
  expect(() => s.set(PATH, '', 'bin/code-server')).toThrow();
  expect(() => s.set(INSTALL, '', 'other')).toThrow();
});

test('managed version switch stops old version before starting new one and keeps machine tracked until released', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vsc-switch-'));
  dirs.push(dir);
  const seed = join(dir, 'seed');
  mkdirSync(seed);
  for (const [v, body] of [
    ['9.9.9', 'release-v1'],
    ['9.10.0', 'release-v2'],
  ] as const) {
    const file = tarballFile(v, 'linux-amd64');
    writeFileSync(join(seed, file), body);
    writeFileSync(join(seed, `${file}.sha256`), `${sha(body)}  ${file}\n`);
  }
  let pin: CodeServerPinResolution = { version: '9.9.9', sha256: {}, source: 'override' };
  const agent = agentState();
  const dial = agentDialer({ serve: codeServerAgent(agent) });
  const machines = testMachines([localSpec()], { dial });
  stops.push(running(machines));
  const m = machines.get('local')!;
  await waitFor('ready', () => m.ready);

  const artifacts = new Artifacts({
    logger: discard,
    resolvePin: () => pin,
    seedDirs: [seed],
    cacheDir: join(dir, 'cache'),
    offline: true,
    extensions: [],
  });
  const cs = new CodeServers({
    artifacts,
    logger: discard,
    timing: DEFAULT_TIMING,
    install: () => ({ mode: Install.Push, bin: '' }),
  });

  await cs.ensure(m, AbortSignal.timeout(5000));
  expect(cs.ready(m)).toBe(true);
  expect(cs.running()).toEqual(['local']);

  // Override to 9.10.0: invalidate marks ready=false, but keeps machine in running() so idle release still cleans it up.
  pin = { version: '9.10.0', sha256: {}, source: 'override' };
  expect(cs.invalidateOnVersionChange()).toEqual(['local']);
  expect(cs.ready(m)).toBe(false);
  expect(cs.running()).toEqual(['local']);

  // Preparing 9.10.0 explicitly sends stop before start (so even older nodes restart onto 9.10.0).
  agent.installed = false;
  agent.headers.length = 0;
  await cs.ensure(m, AbortSignal.timeout(5000));
  expect(actions(agent)).toEqual(['status', 'install', 'stop', 'start']);
  expect(agent.headers.every((h) => h.version === '9.10.0')).toBe(true);
  expect(cs.ready(m)).toBe(true);
  expect(cs.running()).toEqual(['local']);
});

test('ensure snapshots code-server pin once across concurrent pin changes mid-download', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vsc-snap-'));
  dirs.push(dir);
  const v1Body = 'tarball-v1';
  const v2Body = 'tarball-v2';
  const v1File = tarballFile('9.9.9', 'linux-amd64');
  const v2File = tarballFile('9.10.0', 'linux-amd64');
  let pin: CodeServerPinResolution = {
    version: '9.9.9',
    sha256: {},
    fallbackSha256: sha(v1Body),
    source: 'override',
  };
  const v1Started = Promise.withResolvers<void>();
  const releaseV1 = Promise.withResolvers<Response>();
  const requestedURLs: string[] = [];

  const agent = agentState();
  const dial = agentDialer({ serve: codeServerAgent(agent) });
  const machines = testMachines([localSpec()], { dial });
  stops.push(running(machines));
  const m = machines.get('local')!;
  await waitFor('ready', () => m.ready);

  const artifacts = new Artifacts({
    logger: discard,
    resolvePin: () => pin,
    tarballURL: 'https://mirror.example/v{version}/{file}',
    cacheDir: join(dir, 'cache'),
    offline: false,
    extensions: [],
    fetch: Object.assign(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requestedURLs.push(url);
      if (url.endsWith(v1File)) {
        v1Started.resolve();
        return releaseV1.promise;
      }
      if (url.endsWith(v2File)) return new Response(v2Body);
      return new Response('missing', { status: 404 });
    }, fetch),
  });
  const cs = new CodeServers({
    artifacts,
    logger: discard,
    timing: DEFAULT_TIMING,
    install: () => ({ mode: Install.Push, bin: '' }),
  });

  const first = cs.ensure(m, AbortSignal.timeout(5000));
  await v1Started.promise;
  // Flip pin mid-download to 9.10.0 with a different digest.
  pin = {
    version: '9.10.0',
    sha256: {},
    fallbackSha256: sha(v2Body),
    source: 'override',
  };
  releaseV1.resolve(new Response(v1Body));
  await first;

  // The in-flight ensure used v1 consistently: v1 URL, v1 digest, v1 version on upload & start.
  expect(requestedURLs).toEqual([`https://mirror.example/v9.9.9/${v1File}`]);
  expect(agent.uploads.get('install')?.toString()).toBe(v1Body);
  expect(agent.headers.find((h) => h.action === 'install')).toMatchObject({ version: '9.9.9', digest: sha(v1Body) });
  expect(agent.headers.find((h) => h.action === 'start')).toMatchObject({ version: '9.9.9' });
  // Because the active pin moved to 9.10.0, ready() is false while running() still tracks the v1 process.
  expect(cs.ready(m)).toBe(false);
  expect(cs.running()).toEqual(['local']);

  // Next ensure switches cleanly to v2, stopping v1 first.
  agent.installed = false;
  agent.headers.length = 0;
  await cs.ensure(m, AbortSignal.timeout(5000));
  expect(requestedURLs).toEqual([`https://mirror.example/v9.9.9/${v1File}`, `https://mirror.example/v9.10.0/${v2File}`]);
  expect(agent.uploads.get('install')?.toString()).toBe(v2Body);
  expect(actions(agent)).toEqual(['status', 'install', 'stop', 'start']);
  expect(agent.headers.every((h) => h.version === '9.10.0')).toBe(true);
  expect(agent.headers.find((h) => h.action === 'install')?.digest).toBe(sha(v2Body));
  expect(cs.ready(m)).toBe(true);
});

extended.skipIf(process.platform === 'win32')(
  'live managed code-server version switch against vscodeMachine replaces running process',
  async () => {
    const rr = await rig({
      features: [vscodeMachine({ socketWatchMs: 50, timing: { termMs: 2000 } })],
    });
    const l = layoutOf({ home: rr.home, run: rr.dirs.run, host: rr.dirs.host });
    const readPid = (): { pid: number; owner: number; version: string } | null => {
      try {
        return JSON.parse(readFileSync(l.pidFile, 'utf8'));
      } catch {
        return null;
      }
    };
    stops.push(async () => {
      const p = readPid();
      await rr.close();
      if (p && alive(p.pid)) {
        try {
          process.kill(-p.pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    });

    const record = realpathSync(mkdtempSync('/tmp/vsc-live-'));
    dirs.push(record);
    const fake = posix.join(import.meta.dir, '..', '..', 'tests', 'fixtures', 'testdata', 'fakecs.ts');
    const installFakeRelease = (ver: string) => {
      const binDir = posix.join(releaseDir(l, ver), 'bin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(posix.join(binDir, 'code-server'), `#!/bin/sh\nexec '${process.execPath}' '${fake}' '${record}' "$@"\n`, {
        mode: 0o755,
      });
    };
    installFakeRelease('9.9.9');
    installFakeRelease('9.10.0');

    let pin: CodeServerPinResolution = { version: '9.9.9', sha256: {}, source: 'override' };
    const artifacts = new Artifacts({
      logger: discard,
      resolvePin: () => pin,
      cacheDir: join(record, 'cache'),
      offline: true,
      extensions: [],
    });
    const cs = new CodeServers({
      artifacts,
      logger: discard,
      timing: DEFAULT_TIMING,
      install: () => ({ mode: Install.Push, bin: '' }),
    });
    const info = { os: process.platform === 'darwin' ? 'darwin' : 'linux', arch: process.arch === 'arm64' ? 'arm64' : 'amd64' };
    const m = Object.assign(machineOf(rr.session), {
      id: 'local',
      label: 'local',
      connected: true,
      live: () => rr.session,
      state: () => ({ info }),
    }) as unknown as Machine;

    // 1. Start managed 9.9.9 via CodeServers.
    await cs.ensure(m, AbortSignal.timeout(15_000));
    const p1 = readPid()!;
    expect(p1).toMatchObject({ version: '9.9.9' });
    expect(alive(p1.pid)).toBe(true);

    // 2. Override pin to 9.10.0 -> CodeServers switches live process to 9.10.0.
    pin = { version: '9.10.0', sha256: {}, source: 'override' };
    cs.invalidateOnVersionChange();
    expect(cs.running()).toEqual(['local']);
    await cs.ensure(m, AbortSignal.timeout(15_000));
    const p2 = readPid()!;
    expect(p2).toMatchObject({ version: '9.10.0' });
    expect(p2.pid).not.toBe(p1.pid);
    expect(alive(p1.pid)).toBe(false);
    expect(alive(p2.pid)).toBe(true);

    // 3. Direct CodeServer.start with a different managed version (no prior stop) also replaces it.
    await rr.session.request({ op: Op.CodeServer, action: 'start', version: '9.9.9' }, { timeoutMs: 15_000 });
    const p3 = readPid()!;
    expect(p3).toMatchObject({ version: '9.9.9' });
    expect(p3.pid).not.toBe(p2.pid);
    expect(alive(p2.pid)).toBe(false);
    expect(alive(p3.pid)).toBe(true);

    // 4. Direct start for an uninstalled version fails without killing the running server.
    await expect(rr.session.request({ op: Op.CodeServer, action: 'start', version: '9.99.0' }, { timeoutMs: 10_000 })).rejects.toThrow(
      'code-server is not installed',
    );
    expect(alive(p3.pid)).toBe(true);
    expect(existsSync(l.pidFile)).toBe(true);
  },
  30_000,
);
