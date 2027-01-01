import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { extendedDescribe } from '../../../../backend/shared/testdata/extended.ts';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchService } from '../../../../backend/machine/service.ts';
import { servePlugin } from '../../../../backend/machine/dispatch.ts';
import { listenUnix } from '../../../../backend/machine/sockets.ts';
import { Reader } from '../../../../backend/shared/lib/streamio.ts';
import { Op, readLine, writeLine } from '../../../../backend/shared/proto/agentproto/index.ts';
import { Session as Yamux, closeStream } from '../../../../backend/shared/proto/yamux.ts';
import { duplexPair } from 'node:stream';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import type { ActionContext, MachineEnv, ServiceGrant } from '../../../../backend/machine/feature.ts';
import { chatProtocol } from '../../protocol.ts';
import { buildChatHostBundle } from '../../../../backend/scripts/chat-host-bundle.ts';
import { ZipFile } from '../../../../backend/shared/testdata/vendor/yazl.ts';
import { cleanStart, runtimeArgv } from '../../shared/runtimecommand.ts';
import { chatMachine, type ChatMachineOptions, type ChatMachineTiming } from '../index.ts';
import { JsRuntimeStore, defaultJsRuntimePin, type JsRuntimeWirePin } from '../jsruntime.ts';
import { Attached, Client, eventually, text } from './host/testing.ts';
import { readActiveSdkPin } from '../sdkstore.ts';
import { fakeSdk } from './testdata/sdk.ts';

setDefaultTimeout(30_000);

const HOST = join(import.meta.dir, '..', '..', 'tests', 'fixtures', 'testdata', 'hostmain.ts');

interface Service {
  argv: string[];
  child: ChildProcess;
  exited: Promise<void>;
}

class FakeMachine {
  readonly home = mkdtempSync('/tmp/cm');
  readonly run = join(this.home, 'r');
  readonly base = join(this.home, 'b');
  readonly sock = join(this.run, chat.SOCKET_NAME);
  readonly runs: string[][] = [];
  /** The variables of the next service. */
  env: Record<string, string> = {};
  readonly all: Service[] = [];

  /** Spawns a detached host process (extended tests only). */
  spawnService?: (argv: string[], env: Record<string, string>) => ChildProcess;

  constructor(spawnService?: (argv: string[], env: Record<string, string>) => ChildProcess) {
    this.spawnService = spawnService;
    mkdirSync(this.run, { mode: 0o700 });
    mkdirSync(this.base, { mode: 0o700 });
  }

  live(): Service | undefined {
    const t = this.all.at(-1);
    return t && t.child.exitCode === null && t.child.signalCode === null ? t : undefined;
  }

  machineEnv(): MachineEnv {
    return {
      instance: '',
      home: this.home,
      base: this.base,
      host: this.base,
      run: this.run,
      logger: () => {},
      expand: (p) => p,
      environ: () => ({}),
      hcSocket: join(this.run, 'hc.sock'),
      coreKind: async () => null,
      sessions: () => [],
      launchService: async (argv, signal) => {
        signal.throwIfAborted();
        this.runs.push(argv);
        const vars = { ...process.env, HOME: this.home, ...this.env } as Record<string, string>;
        const child = this.spawnService ? this.spawnService(argv, vars) : await launchService(argv, this.home, vars, signal);
        const exited = new Promise<void>((r) => child.once('exit', () => r()));
        this.all.push({ argv, child, exited });
        return child;
      },
      signal: new AbortController().signal,
    } as MachineEnv;
  }

  async cleanup(): Promise<void> {
    for (const t of this.all) {
      try {
        process.kill(-t.child.pid!, 'SIGKILL');
      } catch {
        // gone
      }
      await t.exited;
    }
    rmSync(this.home, { recursive: true, force: true });
  }
}

let machines: FakeMachine[] = [];
afterEach(async () => {
  for (const m of machines) await m.cleanup();
  machines = [];
});

// A directly attached client may take the full flush interval to disconnect.
// Allow the fixture's shutdown deadline to elapse before judging its exit.
const timing = { startMs: 4000, pollMs: 20, stopGraceMs: 4500, goneMs: 20 } satisfies Partial<ChatMachineTiming>;

/** Follow the service grant on a fresh socket, as the node does. */
async function open(
  m: FakeMachine,
  o: {
    start?: boolean;
    version?: string;
    packageVersion?: string;
    timing?: Partial<ChatMachineTiming>;
    served?: ReturnType<ReturnType<typeof chatMachine>['start']>;
  } = {},
) {
  const served =
    o.served ??
    chatMachine({ timing: { ...timing, ...o.timing }, command: () => [process.execPath, HOST], version: o.version ?? 'v1.1.0' }).start({
      ...m.machineEnv(),
      packageVersion: o.packageVersion,
    });
  const grant = await served.actions.open(o.start === undefined ? {} : { start: o.start }, m.machineEnv());
  const c = await Client.dial(join(m.run, grant.socket));
  expect(c.hello?.host.pid).toBe(grant.pid);
  return { c, served, reply: grant.result };
}

async function hostOf(m: FakeMachine, env: Record<string, string> = {}) {
  m.env = env;
  const { c } = await open(m, { version: env.TEST_HOST_VERSION ?? 'v1.1.0' });
  c.close();
  m.env = {};
}

async function waitForReplacement(m: FakeMachine, old: Service) {
  await old.exited;
  await eventually('idle host replaced', async () => {
    const fresh = await open(m, { start: false }).catch(() => undefined);
    if (!fresh) return false;
    fresh.c.close();
    return fresh.c.hello?.host.version === 'v1.1.0';
  });
  expect(m.all).toHaveLength(2);
}

describe('the chat feature on a machine', () => {
  test('open without start when no host serves; no terminal core', async () => {
    const m = new FakeMachine();
    machines.push(m);
    await expect(open(m, { start: false })).rejects.toMatchObject({ code: 'not_running' });
    expect(m.runs).toHaveLength(0);
  });

  test('sdk action returns version, rejects invalid pins, and distinguishes pins differing only in files/entry/file/name', async () => {
    const m = new FakeMachine();
    machines.push(m);
    const f = await fakeSdk(m.home);
    const side = chatMachine({ timing, sdkPin: f.pin });
    const served = side.start(m.machineEnv());
    const ctx = { ...m.machineEnv(), client: 'hub-1', signal: new AbortController().signal } as ActionContext;

    // Default pin reports its version.
    expect(await served.actions.sdk({}, ctx)).toEqual({ installed: false, version: f.pin.version });

    // Invalid pin (bad name or empty files) is rejected with 400 bad_request.
    await expect(served.actions.sdk({ pin: { ...f.pin, name: '../bad' } as never }, ctx)).rejects.toMatchObject({
      code: 'bad_request',
      status: 400,
    });
    await expect(served.actions.sdk({ pin: { ...f.pin, files: [] } as never }, ctx)).rejects.toMatchObject({
      code: 'bad_request',
      status: 400,
    });

    // Pin with same version/integrity/entrySha256 but different entry does NOT match default store.
    const altEntryPin = { ...f.pin, entry: 'other.mjs', files: [...f.pin.files] };
    expect(await served.actions.sdk({ pin: altEntryPin }, ctx)).toEqual({ installed: false, version: f.pin.version });

    // Installing f.pin makes default installed, while altEntryPin (different entry) is still NOT installed.
    const { SdkStore } = await import('../sdkstore.ts');
    await new SdkStore({ base: m.base, logger: () => {}, pin: f.pin }).receive(
      (async function* () {
        yield f.bytes;
      })(),
    );
    expect(await served.actions.sdk({ pin: { ...f.pin, files: [...f.pin.files] } }, ctx)).toEqual({
      installed: true,
      version: f.pin.version,
    });
    expect(await served.actions.sdk({ pin: altEntryPin }, ctx)).toEqual({ installed: false, version: f.pin.version });

    // Pin differing only in files writes active pin instead of collapsing into defaultPin.
    const altFilesPin = { ...f.pin, files: ['package.json', 'sdk.mjs'] };
    expect(await served.actions.sdk({ pin: altFilesPin }, ctx)).toEqual({ installed: true, version: f.pin.version });
    expect((await readActiveSdkPin(m.base))?.files).toEqual(['package.json', 'sdk.mjs']);
  });

  test('deferred upgrade deduplicates activators via chat.defer.lock and marks unconfirmed/non-deferred older grants uncacheable', async () => {
    const m = new FakeMachine();
    machines.push(m);
    const openSockets = new Set<import('node:net').Socket>();
    let proto = 99;
    let pluginVersion = '1.0.0';
    let shutdownReply: chat.Response = { error: { code: chat.Code.Busy, message: 'busy' } };
    const { server } = await listenUnix(m.sock, async (s) => {
      openSockets.add(s);
      s.on('close', () => openSockets.delete(s));
      s.on('error', () => {});
      s.write(chat.line({ host: { proto, version: 'v1.0.0', pluginVersion, pid: process.pid } }));
      const line = await chat.readLine(new Reader(s)).catch(() => undefined);
      if (!line) return;
      const req = JSON.parse(line.toString('utf8')) as { op?: string };
      if (req.op === chat.Op.Shutdown) {
        s.end(chat.line(shutdownReply));
      } else if (req.op === chat.Op.Watch) {
        s.write(chat.line({ ok: true, states: [{ id: 'c1', state: chat.State.Working }] }));
      }
    });
    const mkServed = () =>
      chatMachine({ timing, version: 'v1.0.0', command: () => [process.execPath, HOST] }).start({
        ...m.machineEnv(),
        packageVersion: '1.1.0',
      });
    try {
      // 1. Incompatible busy older host: only the first activator holds chat.defer.lock
      //    and stays resident (canSuspend() === false); concurrent retries exit immediately.
      const s1 = mkServed();
      const s2 = mkServed();
      const s3 = mkServed();
      try {
        await expect(s1.actions.open({ start: true }, m.machineEnv())).rejects.toMatchObject({ code: 'upgrading' });
        expect(await s1.canSuspend?.()).toBe(false);
        await expect(s2.actions.open({ start: true }, m.machineEnv())).rejects.toMatchObject({ code: 'upgrading' });
        expect(await s2.canSuspend?.()).toBe(true);
        await expect(s3.actions.open({ start: true }, m.machineEnv())).rejects.toMatchObject({ code: 'upgrading' });
        expect(await s3.canSuspend?.()).toBe(true);
      } finally {
        await s2.close?.();
        await s3.close?.();
        await s1.close?.();
      }

      // 2. Compatible busy older host: first activator wins chat.defer.lock (cacheable default);
      //    second activator loses the lock and marks its grant cacheable: false.
      proto = chat.PROTO;
      pluginVersion = '1.2.0';
      const newer = mkServed();
      try {
        await newer.actions.open({ start: true }, m.machineEnv());
        expect(await newer.canSuspend?.()).toBe(true);
      } finally {
        await newer.close?.();
      }
      pluginVersion = '1.0.0';
      const c1 = mkServed();
      const c2 = mkServed();
      try {
        const g1 = await c1.actions.open({ start: true }, m.machineEnv());
        expect(g1.cacheable).toBeUndefined();
        expect(await c1.canSuspend?.()).toBe(false);

        const g2 = await c2.actions.open({ start: true }, m.machineEnv());
        expect(g2.cacheable).toBe(false);
        expect(await c2.canSuspend?.()).toBe(true);
      } finally {
        await c2.close?.();
        await c1.close?.();
      }

      // 3. Compatible older host whose shutdown returns 'unconfirmed': never deferred,
      //    grant has cacheable: false, and servePlugin forwards cacheable: false to host.grant.
      shutdownReply = { error: { code: 'bad_request', message: 'unconfirmed' } };
      const u = mkServed();
      const grants: Array<Omit<ServiceGrant, 'result'>> = [];
      const [a, b] = duplexPair();
      const cli = new Yamux(a, true);
      const srv = new Yamux(b, false);
      try {
        const task = (async () => {
          const st = await srv.accept();
          const reader = new Reader(st);
          const header = await readLine<import('../../../../backend/shared/proto/agentproto/index.ts').Header>(reader);
          await servePlugin(
            { stream: st, reader },
            header,
            new Map([[chatProtocol.id, { protocol: chatProtocol, served: u }]]),
            (signal) => ({ ...m.machineEnv(), signal }),
            AbortSignal.timeout(5000),
            () => {},
            {
              grant: async (peer) => {
                grants.push(peer);
              },
            },
          );
        })();
        const st = await cli.open();
        const reader = new Reader(st);
        await writeLine(st, { op: Op.Plugin, plugin: chatProtocol.id, action: 'open', transfer: 'service', service_start: true });
        const rep = await readLine<{ ok: boolean }>(reader);
        reader.release();
        closeStream(st);
        await task;
        expect(rep.ok).toBe(true);
        expect(grants).toHaveLength(1);
        expect(grants[0]!.cacheable).toBe(false);
        expect(await u.canSuspend?.()).toBe(true);
      } finally {
        cli.close();
        srv.close();
        await u.close?.();
      }
    } finally {
      for (const s of openSockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  test.skipIf(process.platform === 'win32')(
    'Tier 1 trial failure sets needsRuntime when Tier 2 is absent, skips when Tier 2 is installed, and Tier 2 failure/quarantine never sets needsRuntime',
    async () => {
      const makePin = async (ver: string) => {
        const zip = await new Promise<Buffer>((resolve, reject) => {
          const zf = new ZipFile();
          const out: Buffer[] = [];
          zf.outputStream.on('data', (b: Buffer) => out.push(b));
          zf.outputStream.on('error', reject);
          zf.outputStream.on('end', () => resolve(Buffer.concat(out)));
          zf.addBuffer(Buffer.from(`#!/bin/sh\necho ${ver}\n`, 'utf8'), 'bun-x/bun', { mode: 0o100755 });
          zf.end();
        });
        const pin: JsRuntimeWirePin = {
          ...defaultJsRuntimePin()!,
          version: ver,
          file: `bun-${ver}.zip`,
          sha256: createHash('sha256').update(zip).digest('hex'),
          sizeBytes: zip.byteLength,
        };
        return { zip, pin };
      };

      // Starts an in-process mock chat host when builtinCommand runs, and fails
      // immediately when an external/managed runtime trial runs.
      const runScenario = async (opts: {
        probeRuntime: ChatMachineOptions['probeRuntime'];
        runtimePin: JsRuntimeWirePin | null;
        installManaged?: Buffer;
      }) => {
        const m = new FakeMachine();
        machines.push(m);
        const bundlePath = join(m.base, 'chat-host.mjs');
        writeFileSync(bundlePath, 'export {};\n', { mode: 0o600 });
        if (opts.installManaged && opts.runtimePin) {
          const store = new JsRuntimeStore({
            base: m.base,
            logger: () => {},
            pin: opts.runtimePin,
            verifyExecutable: async () => {},
          });
          await store.receive(
            (async function* () {
              yield opts.installManaged!;
            })(),
          );
        }

        const logs: string[] = [];
        const launched: string[][] = [];
        let server: import('node:net').Server | undefined;
        const openSockets = new Set<import('node:net').Socket>();
        const stopServer = async () => {
          for (const s of openSockets) s.destroy();
          openSockets.clear();
          if (server) {
            const cur = server;
            server = undefined;
            await new Promise<void>((r) => cur.close(() => r()));
          }
          rmSync(m.sock, { force: true });
        };

        const env: MachineEnv = {
          ...m.machineEnv(),
          logger: (line) => logs.push(line),
          launchService: async (argv, signal) => {
            signal.throwIfAborted();
            launched.push(argv);
            if (argv.includes('--holder-sha256')) {
              throw new Error('simulated runtime trial failure');
            }
            const listened = await listenUnix(m.sock, (s) => {
              openSockets.add(s);
              s.on('close', () => openSockets.delete(s));
              s.on('error', () => {});
              s.write(
                chat.line({
                  host: { proto: chat.PROTO, version: 'v1.1.0', pid: process.pid, modes: [...chat.MODES] },
                  runtime: { kind: 'builtin', version: process.versions.bun ?? '' },
                }),
              );
            });
            server = listened.server;
            return { pid: process.pid, exitCode: null, signalCode: null, once: () => {}, kill: () => {} } as unknown as ChildProcess;
          },
        };

        const served = chatMachine({
          timing,
          version: 'v1.1.0',
          command: () => ['/mock/veldr'],
          stageBundle: async () => bundlePath,
          probeRuntime: opts.probeRuntime,
          runtimePin: opts.runtimePin,
          verifyRuntimeExecutable: async () => {},
        }).start(env);

        return { m, env, served, logs, launched, stopServer };
      };

      // 1. Tier 1 fails readiness trial with NO Tier 2 installed -> needsRuntime=true on first open!
      const { pin: pin1 } = await makePin('1.9.1');
      const s1 = await runScenario({
        probeRuntime: async () => ({ kind: 'node', bin: '/broken/node', version: '22.14.0', source: 'path' }),
        runtimePin: pin1,
      });
      try {
        const g1 = await s1.served.actions.open({ start: true }, s1.env);
        expect(g1.result).toEqual({ needsRuntime: true });
        expect(s1.logs).toContain('chat: runtime tier=1 source=system kind=node version=22.14.0 bin=/broken/node');
        expect(s1.logs).toContain('chat: runtime tier=3 source=builtin kind=builtin reason=trial_failed');
      } finally {
        await s1.served.close?.();
        await s1.stopServer();
      }

      // 2. Tier 1 fails readiness trial when a healthy Tier 2 IS already installed -> needsRuntime=false!
      const { zip: zip2, pin: pin2 } = await makePin('1.9.2');
      const s2 = await runScenario({
        probeRuntime: async () => ({ kind: 'node', bin: '/broken/node', version: '22.14.0', source: 'env' }),
        runtimePin: pin2,
        installManaged: zip2,
      });
      try {
        const g2 = await s2.served.actions.open({ start: true }, s2.env);
        expect(g2.result).toEqual({ needsRuntime: false });
        expect(s2.logs).toContain('chat: runtime tier=1 source=env kind=node version=22.14.0 bin=/broken/node');
        expect(s2.logs).toContain('chat: runtime tier=3 source=builtin kind=builtin reason=trial_failed');
      } finally {
        await s2.served.close?.();
        await s2.stopServer();
      }

      // 3. Tier 2 managed runtime itself fails trial -> quarantined, needsRuntime=false on BOTH first and subsequent starts!
      const { zip: zip3, pin: pin3 } = await makePin('1.9.3');
      const s3 = await runScenario({
        probeRuntime: async () => null,
        runtimePin: pin3,
        installManaged: zip3,
      });
      try {
        const first = await s3.served.actions.open({ start: true }, s3.env);
        expect(first.result).toEqual({ needsRuntime: false });
        expect(s3.logs.some((l) => l.startsWith('chat: runtime tier=2 source=managed kind=bun version=1.9.3 bin='))).toBe(true);
        expect(s3.logs).toContain('chat: runtime tier=3 source=builtin kind=builtin reason=trial_failed');

        // Restart host while Tier 2 stays quarantined -> chooses Tier 3 reason=quarantined, still needsRuntime=false.
        await s3.stopServer();
        s3.logs.length = 0;
        const second = await s3.served.actions.open({ start: true }, s3.env);
        expect(second.result).toEqual({ needsRuntime: false });
        expect(s3.logs).toContain('chat: runtime tier=3 source=builtin kind=builtin reason=quarantined');
      } finally {
        await s3.served.close?.();
        await s3.stopServer();
      }
    },
  );
});

extendedDescribe('the chat feature on a machine (host subprocess lifecycle)', () => {
  test("open starts a host without starting a terminal core and carries the host's protocol", async () => {
    const m = new FakeMachine();
    machines.push(m);
    const { c } = await open(m);
    expect(c.hello?.host.proto).toBe(chat.PROTO);
    const asked = m.runs.length;
    expect(m.all).toHaveLength(1);
    expect(m.runs[0]!.slice(2)).toEqual(['chat-host', '--base', m.base, '--run', m.run, '--host', m.base]);
    expect(existsSync(m.machineEnv().hcSocket)).toBe(false);
    await c.send({ op: chat.Op.Chats });
    expect(await c.next()).toEqual({ ok: true, chats: [] });
    // A second open finds the host that serves.
    const again = await open(m);
    expect(again.c.hello?.host.pid).toBe(c.hello?.host.pid);
    expect(m.runs).toHaveLength(asked);
    // A watch carries what follows its answer.
    await again.c.send({ op: chat.Op.Watch });
    expect(await again.c.next()).toEqual({ ok: true, states: [] });
    c.close();
    again.c.close();
  });

  test('a newer Chat package on the same node replaces an idle host only on active demand', async () => {
    const m = new FakeMachine();
    machines.push(m);
    m.env = { TEST_HOST_VERSION: 'v1.1.0' };
    const first = await open(m, { packageVersion: '1.0.0' });
    const pid = first.c.hello!.host.pid;
    first.c.close();
    const passive = await open(m, { start: false, packageVersion: '1.1.0' });
    expect(passive.c.hello!.host.pid).toBe(pid);
    passive.c.close();
    const second = await open(m, { packageVersion: '1.1.0' });
    expect(second.c.hello!.host.pid).not.toBe(pid);
    expect(second.c.hello!.host.pluginVersion).toBe('1.1.0');
    second.c.close();
    const older = await open(m, { packageVersion: '1.0.0' });
    expect(older.c.hello!.host.pid).toBe(second.c.hello!.host.pid);
    older.c.close();
  });

  test('a host of the same build is kept, a newer one never replaced', async () => {
    const m = new FakeMachine();
    machines.push(m);
    await hostOf(m, { TEST_HOST_VERSION: 'v2.0.0' });
    const first = m.live()!.child.pid;
    const { c } = await open(m, { version: 'v1.1.0' });
    expect(c.hello?.host.version).toBe('v2.0.0');
    expect(c.hello?.host.pid).toBe(first!);
    c.close();
  });

  test("an older build's host makes way when idle; one with a chat at work is used as it is", async () => {
    const m = new FakeMachine();
    machines.push(m);
    await hostOf(m, { TEST_HOST_VERSION: 'v1.0.0' });
    const old = m.live()!;
    // A chat that works keeps it.
    const n = await open(m, { version: 'v1.0.0' });
    await n.c.send({ op: chat.Op.New, kind: 'fake', cwd: m.home });
    const created = (await n.c.next()) as chat.Response;
    expect(created.ok).toBe(true);
    const a = await open(m, { version: 'v1.0.0' });
    await a.c.send({ op: chat.Op.Attach, chat: created.chat!.id });
    await a.c.next();
    await eventually('idle', async () => {
      const s = await open(m, { start: false });
      await s.c.send({ op: chat.Op.Chats });
      const r = (await s.c.next()) as chat.Response;
      s.c.close();
      return r.chats?.[0]?.state === 'idle';
    });
    await a.c.send({ op: 'prompt', id: 'p', content: text('work') });
    const busy = await open(m, { version: 'v1.1.0' });
    expect(busy.c.hello?.host.version).toBe('v1.0.0');
    busy.c.close();
    await expect(busy.served.actions.restart({}, { ...m.machineEnv(), client: 'other' } as ActionContext)).rejects.toMatchObject({
      code: 'busy',
    });
    expect(m.live()).toBe(old);
    // No housekeeping tick or new start request. The watch must bridge
    // the gap even if cancellation wins the race with its initial snapshot.
    m.env = { TEST_HOST_VERSION: 'v1.1.0' };
    await a.c.send({ op: 'cancel', id: 'x' });
    await waitForReplacement(m, old);
    a.c.close();
    n.c.close();
  });

  test('deferred upgrade catches up mid-turn disconnects, cancels takeover on re-busy, and preserves session identity and exact-once history', async () => {
    const m = new FakeMachine();
    machines.push(m);
    const idleGraceMs = 450;
    let shutdownAttempts = 0;
    let clockNow = 0;
    let nextTimerId = 1;
    const idleTimers = new Map<number, { at: number; fn: () => void }>();
    const idleScheduler = {
      setTimeout: (fn: () => void, ms: number) => {
        const id = nextTimerId++;
        idleTimers.set(id, { at: clockNow + ms, fn });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (id: ReturnType<typeof setTimeout> | undefined) => {
        if (id !== undefined) idleTimers.delete(id as unknown as number);
      },
    };
    const advanceIdleClock = (ms: number) => {
      clockNow += ms;
      for (;;) {
        let due: [number, { at: number; fn: () => void }] | undefined;
        for (const entry of idleTimers) {
          if (entry[1].at <= clockNow && (!due || entry[1].at < due[1].at)) due = entry;
        }
        if (!due) break;
        idleTimers.delete(due[0]);
        due[1].fn();
      }
    };
    const attach = async (c: Client, chatId: string, from = 0): Promise<Attached> => {
      await c.send({ op: chat.Op.Attach, chat: chatId, from });
      const head = (await c.next()) as chat.Response;
      expect(head.ok).toBe(true);
      return new Attached(c, head);
    };
    const collectUntil = async (att: Attached, pred: (ev: chat.Event) => boolean, what: string): Promise<chat.Event[]> => {
      const out: chat.Event[] = [];
      const deadline = Date.now() + 10_000;
      for (;;) {
        const ev = await att.event(Math.max(deadline - Date.now(), 1)).catch(() => {
          throw new Error(`no ${what}`);
        });
        out.push(ev);
        if (pred(ev)) return out;
      }
    };
    const replyTexts = (evs: chat.Event[]) =>
      evs
        .filter(
          (e) =>
            e.t === chat.EventType.Update && (e.update as { sessionUpdate?: string } | undefined)?.sessionUpdate === 'agent_message_chunk',
        )
        .map((e) => (e.update as { content?: { text?: string } } | undefined)?.content?.text ?? '');
    const userTexts = (evs: chat.Event[]) =>
      evs
        .filter((e) => e.t === chat.EventType.User)
        .map((e) => (e.content as Array<{ type?: string; text?: string }> | undefined)?.find((b) => b.type === 'text')?.text ?? '');

    // 1. Start older host v1.0.0 with scripted deterministic turns, create a chat and record initial chat.id + sessionId.
    await hostOf(m, { TEST_HOST_VERSION: 'v1.0.0', TEST_HOST_SCRIPTED: '1' });
    const old = m.live()!;
    const oldPid = old.child.pid!;
    // Any replacement spawned by v1.1.0 will start with v1.1.0 + scripted mode.
    m.env = { TEST_HOST_VERSION: 'v1.1.0', TEST_HOST_SCRIPTED: '1' };

    const creator = await open(m, { version: 'v1.0.0' });
    await creator.c.send({ op: chat.Op.New, kind: 'fake', cwd: m.home });
    const created = (await creator.c.next()) as chat.Response;
    expect(created.ok).toBe(true);
    const chatId = created.chat!.id;
    creator.c.close();

    let initialSessionId = '';
    await eventually('chat idle with sessionId', async () => {
      const s = await open(m, { start: false });
      await s.c.send({ op: chat.Op.Chats });
      const r = (await s.c.next()) as chat.Response;
      s.c.close();
      const row = r.chats?.find((x) => x.id === chatId);
      if (row?.state === chat.State.Idle && row.sessionId) {
        initialSessionId = row.sessionId;
        return true;
      }
      return false;
    });
    expect(initialSessionId).toBeTruthy();

    // 2. Attach on v1.0.0 and start gated busy turn 1.
    const gate1 = join(m.home, 'gate1');
    const gate2 = join(m.home, 'gate2');
    const aOpen = await open(m, { version: 'v1.0.0' });
    const a = await attach(aOpen.c, chatId, 0);
    expect(a.head.chat?.id).toBe(chatId);
    expect(a.head.chat?.sessionId).toBe(initialSessionId);
    expect(await a.command({ op: chat.CommandOp.Prompt, content: text(`gate:${gate1}:turn-1`) })).toBeUndefined();
    const turn1StartEvs = await collectUntil(a, (ev) => ev.t === chat.EventType.State && ev.state === chat.State.Working, 'turn 1 working');
    const lastSeq1 = turn1StartEvs.at(-1)!.seq!;
    expect(lastSeq1).toBeGreaterThan(0);

    // 3. While busy, open from newer node v1.1.0 -> older host refuses replacement, stays alive, deferred watch arms.
    const node = chatMachine({
      timing: { ...timing, idleGraceMs },
      command: () => [process.execPath, HOST],
      version: 'v1.1.0',
      idleScheduler,
      onDeferredShutdown: () => {
        shutdownAttempts++;
      },
    }).start(m.machineEnv());
    const probe = await open(m, { served: node });
    expect(probe.c.hello?.host.version).toBe('v1.0.0');
    expect(probe.c.hello?.host.pid).toBe(oldPid);
    probe.c.close();
    expect(m.live()).toBe(old);
    expect(m.all).toHaveLength(1);

    // Ensure watchIdle is actively subscribed to the older host before turn 1 completes.
    await eventually('deferred watch attached', async () => {
      const s = await open(m, { start: false });
      await s.c.send({ op: chat.Op.HostStatus });
      const r = (await s.c.next()) as chat.Response;
      s.c.close();
      return (r.hostStatus?.watchers ?? 0) >= 1;
    });

    // 4. Disconnect client mid-turn, complete turn 1 while disconnected, then reconnect with Attach(from: lastSeq1) to catch up.
    a.close();
    writeFileSync(gate1, 'go');
    await eventually('turn 1 stored while disconnected', async () => {
      const s = await open(m, { start: false });
      await s.c.send({ op: chat.Op.Chats });
      const r = (await s.c.next()) as chat.Response;
      s.c.close();
      const row = r.chats?.find((x) => x.id === chatId);
      return row?.state === chat.State.Idle && (row.seq ?? 0) > lastSeq1;
    });

    const bOpen = await open(m, { served: node });
    expect(bOpen.c.hello?.host.version).toBe('v1.0.0');
    expect(bOpen.c.hello?.host.pid).toBe(oldPid);
    const b = await attach(bOpen.c, chatId, lastSeq1);
    expect(b.head.chat?.id).toBe(chatId);
    expect(b.head.chat?.sessionId).toBe(initialSessionId);
    const caughtUp = await collectUntil(b, (ev) => ev.t === chat.EventType.State && ev.state === chat.State.Idle, 'turn 1 catch-up idle');
    expect(caughtUp.map((e) => e.seq)).toEqual(Array.from({ length: caughtUp.length }, (_, i) => lastSeq1 + 1 + i));
    expect(replyTexts(caughtUp)).toEqual(['Reply: turn-1']);
    expect(caughtUp.some((e) => e.t === chat.EventType.Turn && e.state === chat.TurnState.End)).toBe(true);

    // 5. Re-busy before idleGraceMs elapses: start turn 2 immediately -> takeover timer must be cancelled.
    await eventually('idle grace timer armed after turn 1', () => idleTimers.size === 1);
    expect(await b.command({ op: chat.CommandOp.Prompt, content: text(`gate:${gate2}:turn-2`) })).toBeUndefined();
    await collectUntil(b, (ev) => ev.t === chat.EventType.State && ev.state === chat.State.Working, 'turn 2 working');
    await eventually('idle grace timer cancelled on re-busy', () => idleTimers.size === 0);
    advanceIdleClock(idleGraceMs + 250);
    await Promise.resolve();
    expect(shutdownAttempts).toBe(0);
    expect(m.live()).toBe(old);
    expect(old.child.exitCode).toBeNull();
    expect(m.all).toHaveLength(1);
    await expect(node.actions.restart({}, { ...m.machineEnv(), client: 'rebusy' } as ActionContext)).rejects.toMatchObject({
      code: 'busy',
    });

    // 6. Complete turn 2 on the old host, then let it stay truly idle -> deferred takeover replaces it with v1.1.0.
    writeFileSync(gate2, 'go');
    const turn2Evs = await collectUntil(b, (ev) => ev.t === chat.EventType.State && ev.state === chat.State.Idle, 'turn 2 idle');
    expect(replyTexts(turn2Evs)).toEqual(['Reply: turn-2']);
    const lastSeq2 = turn2Evs.at(-1)!.seq!;
    b.close();

    await eventually('idle grace timer armed after turn 2', () => idleTimers.size === 1);
    advanceIdleClock(idleGraceMs);
    await waitForReplacement(m, old);
    expect(shutdownAttempts).toBe(1);

    // 7. Attach on the new v1.1.0 host, verify chat.id + sessionId unchanged, run turn 3, and verify full journal history.
    const cOpen = await open(m, { served: node });
    expect(cOpen.c.hello?.host.version).toBe('v1.1.0');
    expect(cOpen.c.hello?.host.pid).not.toBe(oldPid);
    const c = await attach(cOpen.c, chatId, lastSeq2);
    expect(c.head.chat?.id).toBe(chatId);
    expect(c.head.chat?.sessionId).toBe(initialSessionId);
    if (c.head.chat!.seq > lastSeq2) {
      const postUpgrade = await collectUntil(c, (ev) => (ev.seq ?? 0) >= c.head.chat!.seq, 'post-upgrade catch-up');
      expect(postUpgrade.map((e) => e.seq)).toEqual(Array.from({ length: postUpgrade.length }, (_, i) => lastSeq2 + 1 + i));
    }

    expect(await c.command({ op: chat.CommandOp.Prompt, content: text('reply:turn-3') })).toBeUndefined();
    let sawTurn3End = false;
    const turn3Evs = await collectUntil(
      c,
      (ev) => {
        if (ev.t === chat.EventType.Turn && ev.state === chat.TurnState.End) sawTurn3End = true;
        return sawTurn3End && ev.t === chat.EventType.State && ev.state === chat.State.Idle;
      },
      'turn 3 idle',
    );
    expect(replyTexts(turn3Evs)).toEqual(['Reply: turn-3']);
    c.close();

    // Full history replay from seq 0: turns 1, 2, 3 each appear once, contiguous seq, preserved sessionId.
    const fullOpen = await open(m, { start: false });
    expect(fullOpen.c.hello?.host.version).toBe('v1.1.0');
    const full = await attach(fullOpen.c, chatId, 0);
    expect(full.head.chat?.id).toBe(chatId);
    expect(full.head.chat?.sessionId).toBe(initialSessionId);
    const allEvs = await collectUntil(full, (ev) => (ev.seq ?? 0) >= full.head.chat!.seq, 'full history replay');
    expect(allEvs.map((e) => e.seq)).toEqual(Array.from({ length: allEvs.length }, (_, i) => i + 1));
    expect(userTexts(allEvs)).toEqual([`gate:${gate1}:turn-1`, `gate:${gate2}:turn-2`, 'reply:turn-3']);
    expect(replyTexts(allEvs)).toEqual(['Reply: turn-1', 'Reply: turn-2', 'Reply: turn-3']);
    full.close();
  });

  test('a busy refusal after an idle snapshot is retried without a second state change', async () => {
    const m = new FakeMachine();
    machines.push(m);
    await hostOf(m, { TEST_HOST_VERSION: 'v1.0.0', TEST_HOST_PROTO: String(chat.PROTO), TEST_HOST_BUSY: '2' });
    const old = m.live()!;
    m.env = { TEST_HOST_VERSION: 'v1.1.0' };
    const { c } = await open(m);
    expect(c.hello?.host.pid).toBe(old.child.pid!);
    c.close();
    await waitForReplacement(m, old);
  });

  test('the node finishes an accepted automatic replacement after the requesting session disconnects', async () => {
    const m = new FakeMachine();
    machines.push(m);
    await hostOf(m, { TEST_HOST_VERSION: 'v1.0.0' });
    const version = 'v1.1.0';
    m.env = { TEST_HOST_VERSION: version };
    const ctl = new AbortController();
    const env = m.machineEnv();
    const node = chatMachine({ timing, version, command: () => [process.execPath, HOST] }).start({
      ...env,
      launchService: async (argv, signal) => {
        ctl.abort();
        signal?.throwIfAborted();
        return env.launchService(argv, signal);
      },
    });
    await node.actions.open({}, { ...env, signal: ctl.signal });
    expect(ctl.signal.aborted).toBe(true);
    const observer = await open(m, { start: false });
    expect(observer.c.hello?.host.version).toBe(version);
    observer.c.close();
    expect(m.all).toHaveLength(2);
  });

  test('another node cannot start a different build while the replacement is in progress', async () => {
    const m = new FakeMachine();
    machines.push(m);
    await hostOf(m, { TEST_HOST_VERSION: 'v1.0.0' });
    const env = m.machineEnv();
    const version = 'v3.0.0';
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const node = chatMachine({ timing, version, command: () => [process.execPath, HOST] }).start({
      ...env,
      launchService: async (argv, signal) => {
        entered.resolve();
        await release.promise;
        m.env = { TEST_HOST_VERSION: version };
        return env.launchService(argv, signal);
      },
    });
    const restart = node.actions.restart({}, { ...env, client: 'first' } as ActionContext);
    await Promise.race([entered.promise, restart]);
    const otherEnv = m.machineEnv();
    const other = chatMachine({ timing, version: 'v2.0.0', command: () => [process.execPath, HOST] }).start(otherEnv);
    try {
      await expect(other.actions.restart({}, { ...otherEnv, client: 'second' } as ActionContext)).rejects.toMatchObject({
        code: 'upgrading',
      });
      await expect(open(m, { start: false })).rejects.toMatchObject({ code: 'not_running' });
    } finally {
      release.resolve();
      await restart;
    }
    const observer = await open(m, { version: 'v2.0.0' });
    expect(observer.c.hello?.host.version).toBe(version);
    observer.c.close();
    expect(m.all).toHaveLength(2);
  });

  test('two node generations opening one idle older host converge on one replacement', async () => {
    const m = new FakeMachine();
    machines.push(m);
    await hostOf(m, { TEST_HOST_VERSION: 'v1.0.0' });
    const version = 'v1.1.0';
    m.env = { TEST_HOST_VERSION: version };
    const [a, b] = await Promise.all([open(m, { version }), open(m, { version })]);
    try {
      expect(a.c.hello?.host.version).toBe(version);
      expect(b.c.hello?.host.pid).toBe(a.c.hello!.host.pid);
      expect(m.all).toHaveLength(2);
    } finally {
      a.c.close();
      b.c.close();
    }
  });

  test('automatic recovery refuses to claim an unexpected replacement version', async () => {
    const m = new FakeMachine();
    machines.push(m);
    await hostOf(m, { TEST_HOST_VERSION: 'v1.0.0' });
    m.env = { TEST_HOST_VERSION: 'dev' };
    await expect(open(m, { version: 'v1.1.0' })).rejects.toMatchObject({ code: 'upgrading' });
    const passive = await open(m, { start: false });
    expect(passive.c.hello?.host.version).toBe('dev');
    passive.c.close();
    expect(m.all).toHaveLength(2);
  });

  test('concurrent restarts share an idle replacement and confirm its hello before success', async () => {
    const m = new FakeMachine();
    machines.push(m);
    const version = 'v1.1.0';
    await hostOf(m, { TEST_HOST_VERSION: 'v1.0.0' });
    const old = m.live()!;
    m.env = { TEST_HOST_VERSION: version };
    const node = chatMachine({ timing, command: () => [process.execPath, HOST], version }).start(m.machineEnv());
    const restart = (client: string) => node.actions.restart({}, { ...m.machineEnv(), client } as ActionContext);
    const result = await Promise.all([restart('a'), restart('b')]);
    expect(result).toEqual([
      { version, modes: [...chat.MODES] },
      { version, modes: [...chat.MODES] },
    ]);
    expect(m.all).toHaveLength(2);
    expect(m.live()!.child.pid).not.toBe(old.child.pid);
    expect(old.child.exitCode).not.toBeNull();
  });

  test('restart refuses a downgrade and an unexpected replacement build', async () => {
    const m = new FakeMachine();
    machines.push(m);
    await hostOf(m, { TEST_HOST_VERSION: 'v2.0.0' });
    const restart = (version: string) =>
      chatMachine({ timing, command: () => [process.execPath, HOST], version })
        .start(m.machineEnv())
        .actions.restart({}, { ...m.machineEnv(), client: 'a' } as ActionContext);
    await expect(restart('v1.0.0')).rejects.toMatchObject({ code: 'upgrading' });
    expect(m.all).toHaveLength(1);
    expect(m.live()).toBeDefined();
    m.env = { TEST_HOST_VERSION: 'v2.1.0' };
    await expect(restart('v2.0.0')).rejects.toMatchObject({ code: 'upgrading' });
    expect(m.all).toHaveLength(2);
  });

  test('a shutdown acknowledgement cannot replace observing process exit', async () => {
    const m = new FakeMachine();
    machines.push(m);
    const version = 'v1.0.0';
    await hostOf(m, { TEST_HOST_VERSION: version, TEST_HOST_PROTO: String(chat.PROTO), TEST_HOST_STAY: '1' });
    const old = m.live()!;
    const node = chatMachine({ timing: { ...timing, stopGraceMs: 80 }, command: () => [process.execPath, HOST], version }).start(
      m.machineEnv(),
    );
    await expect(node.actions.restart({}, { ...m.machineEnv(), client: 'a' } as ActionContext)).rejects.toMatchObject({
      code: 'upgrading',
    });
    expect(m.live()).toBe(old);
    expect(m.all).toHaveLength(1);
  });

  test('losing both the shutdown reply and the socket does not authorize a fresh start', async () => {
    const m = new FakeMachine();
    machines.push(m);
    await hostOf(m, { TEST_HOST_VERSION: 'v1.0.0', TEST_HOST_PROTO: String(chat.PROTO), TEST_HOST_LOST: '1' });
    const runs = m.runs.length;
    await expect(open(m)).rejects.toMatchObject({ code: 'upgrading' });
    expect(m.runs).toHaveLength(runs);
  });

  test('an idle host of an older dirty build at the same commit makes way for a newer dirty build', async () => {
    const m = new FakeMachine();
    machines.push(m);
    const vOld = 'v0.5.0-219-gb30fecf-dirty.1795770000';
    const vNew = 'v0.5.0-219-gb30fecf-dirty.1795784576';
    await hostOf(m, { TEST_HOST_VERSION: vOld });
    const old = m.live()!;
    // An even older dirty build never downgrades it.
    const older = await open(m, { version: 'v0.5.0-219-gb30fecf-dirty.1795760000' });
    expect(older.c.hello?.host.version).toBe(vOld);
    expect(older.c.hello?.host.pid).toBe(old.child.pid!);
    older.c.close();
    // A newer dirty build at the same commit replaces the idle host.
    m.env = { TEST_HOST_VERSION: vNew };
    const fresh = await open(m, { version: vNew });
    expect(fresh.c.hello?.host.version).toBe(vNew);
    expect(fresh.c.hello?.host.pid).not.toBe(old.child.pid!);
    await old.exited;
    fresh.c.close();
  });

  test('a host of another protocol that does not make way: upgrading', async () => {
    const m = new FakeMachine();
    machines.push(m);
    m.env = { TEST_HOST_PROTO: '3', TEST_HOST_VERSION: 'v1.0.0' };
    await expect(open(m, { version: 'v1.0.0' })).rejects.toMatchObject({ code: 'upgrading' });
    await expect(open(m, { version: 'v1.1.0' })).rejects.toMatchObject({ code: 'upgrading' });
    await expect(open(m, { start: false })).rejects.toMatchObject({ code: 'upgrading' });
  });

  test('a stuck startup child is reaped before retry', async () => {
    const m = new FakeMachine();
    machines.push(m);
    m.env = { TEST_HOST_SILENT: '1' };
    const p = open(m, { timing: { startMs: 500, stopGraceMs: 200 } });
    await eventually('the silent service', () => !!m.live());
    const stuck = m.live()!;
    m.env = {};
    const { c } = await p;
    await stuck.exited;
    expect(c.hello?.host.proto).toBe(chat.PROTO);
    expect(m.runs.length).toBeGreaterThan(1);
    c.close();
  });
});

/** A machine whose home would take over a bun started there: a bunfig.toml
 * whose preload leaves OWNED, and a .env. */
function trappedMachine(): FakeMachine {
  const m = new FakeMachine((argv, env) => spawn(argv[0]!, argv.slice(1), { env, cwd: env.HOME, stdio: 'ignore', detached: true }));
  machines.push(m);
  writeFileSync(join(m.home, 'bunfig.toml'), 'preload = ["./preload.js"]\n');
  writeFileSync(
    join(m.home, 'preload.js'),
    `require('node:fs').writeFileSync(${JSON.stringify(join(m.home, 'OWNED'))}, String(process.env.FROM_DOTENV));`,
  );
  writeFileSync(join(m.home, '.env'), 'FROM_DOTENV=1\n');
  return m;
}

const commandOf = (pid: number) => execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });

async function endHost(m: FakeMachine) {
  const t = m.live()!;
  process.kill(-t.child.pid!, 'SIGKILL');
  await t.exited;
}

extendedDescribe('the runtime of the chat host', () => {
  const BUILTIN = 'v1.0.0-builtin';
  const STANDALONE = 'v1.0.0-standalone';
  let bundle: Promise<Buffer> | undefined;

  async function serve(m: FakeMachine, o: ChatMachineOptions, environ: Record<string, string> = {}) {
    const file = join(m.base, 'chat-host.mjs');
    writeFileSync(file, await (bundle ??= buildChatHostBundle({ version: STANDALONE })), { mode: 0o600 });
    m.env = { TEST_HOST_VERSION: BUILTIN, NODE_OPTIONS: '--require /nowhere.cjs', BUN_OPTIONS: '--preload /nowhere.js' };
    const env = m.machineEnv();
    return chatMachine({
      timing,
      command: () => cleanStart(runtimeArgv('bun', process.execPath, HOST)),
      stageBundle: async () => file,
      ...o,
    }).start({
      ...env,
      environ: () => environ,
    });
  }

  for (const kind of ['node', 'bun'] as const) {
    const bin = kind === 'bun' ? process.execPath : Bun.which('node');
    test.skipIf(!bin)(`an installed ${kind} runs it, as its own directory and variables would not have it`, async () => {
      const m = trappedMachine();
      const path = join(m.home, 'bin');
      mkdirSync(path);
      symlinkSync(bin!, join(path, kind));
      const served = await serve(m, {}, { PATH: path });
      const { c, reply } = await open(m, { served });
      expect(reply).toEqual({ needsRuntime: false });
      expect(c.hello?.host.version).toBe(STANDALONE);
      expect(commandOf(c.hello!.host.pid)).toStartWith(join(path, kind));
      expect(existsSync(join(m.home, 'OWNED'))).toBe(false);
      c.close();
    });
  }

  test('without a runtime the built-in host serves at once, and the managed one the next start, which it keeps from expiry', async () => {
    const m = trappedMachine();
    const bin = readFileSync(process.execPath);
    const zip = await new Promise<Buffer>((resolve, reject) => {
      const zf = new ZipFile();
      const out: Buffer[] = [];
      zf.outputStream.on('data', (b: Buffer) => out.push(b));
      zf.outputStream.on('error', reject);
      zf.outputStream.on('end', () => resolve(Buffer.concat(out)));
      zf.addBuffer(bin, 'bun-x/bun', { mode: 0o100755 });
      zf.end();
    });
    const pin: JsRuntimeWirePin = {
      ...defaultJsRuntimePin()!,
      version: Bun.version,
      file: 'bun-x.zip',
      sha256: createHash('sha256').update(zip).digest('hex'),
      sizeBytes: zip.byteLength,
    };
    const served = await serve(m, { runtimePin: pin, probeRuntime: async () => null });
    const first = await open(m, { served });
    expect(first.c.hello?.host.version).toBe(BUILTIN);
    expect(first.reply).toEqual({ needsRuntime: true });
    first.c.close();
    // Told once: the host that serves stays.
    const again = await open(m, { served });
    expect(again.reply).toEqual({ needsRuntime: false });
    again.c.close();

    const store = new JsRuntimeStore({ base: m.base, logger: () => {}, pin });
    await store.receive(
      (async function* () {
        yield zip;
      })(),
    );
    await endHost(m);
    const old = new Date(Date.now() - 30 * 24 * 60 * 60_000);
    const next = await open(m, { served });
    expect(next.c.hello?.host.version).toBe(STANDALONE);
    expect(commandOf(next.c.hello!.host.pid)).toStartWith(store.bin);
    // The host itself counts its runtime as used: started without the node.
    await endHost(m);
    utimesSync(store.dir, old, old);
    const { argv } = m.all.at(-1)!;
    await m.machineEnv().launchService(argv, new AbortController().signal);
    await eventually('the runtime counts as used', () => statSync(store.dir).mtimeMs > old.getTime());
    next.c.close();
  }, 60_000);

  test('a runtime no host starts with gives way to the built-in host, and is left out for the next starts', async () => {
    const m = trappedMachine();
    const options: ChatMachineOptions = {
      probeRuntime: async () => ({ kind: 'node', bin: '/usr/bin/false', version: '24.0.0', source: 'path' }),
      runtimePin: null,
    };
    const served = await serve(m, options);
    const tried = () => m.all.filter((t) => t.argv.includes('/usr/bin/false')).length;
    const { c, reply } = await open(m, { served });
    expect(c.hello?.host.version).toBe(BUILTIN);
    expect(reply).toEqual({ needsRuntime: true });
    c.close();
    const before = tried();
    expect(before).toBeGreaterThan(0);
    await endHost(m);
    await served.close?.();
    const next = await open(m, { served: await serve(m, options) });
    expect(next.c.hello?.host.version).toBe(BUILTIN);
    expect(next.reply).toEqual({ needsRuntime: true });
    expect(tried()).toBe(before);
    next.c.close();
  });

  test("bun runs collab-mcp in an agent's project without the project's code", async () => {
    const m = trappedMachine();
    const script = join(m.base, 'chat-host.mjs');
    writeFileSync(script, await (bundle ??= buildChatHostBundle({ version: STANDALONE })));
    const [file, ...args] = runtimeArgv(
      'bun',
      process.execPath,
      script,
      'collab-mcp',
      '--session',
      's',
      '--socket',
      join(m.run, 'none.sock'),
    );
    const child = spawn(file!, args, { cwd: m.home, stdio: 'ignore' });
    expect(await new Promise((r) => child.once('exit', r))).toBe(0);
    expect(existsSync(join(m.home, 'OWNED'))).toBe(false);
  });
});
