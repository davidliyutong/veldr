import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { extendedDescribe } from '../../../../backend/shared/testdata/extended.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { Fail } from '../../../../backend/shared/lib/fail.ts';
import { Reader } from '../../../../backend/shared/lib/streamio.ts';
import { CHAT_HOST_NAME } from '../../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import type { Stream } from '../../../../backend/shared/proto/yamux.ts';
import type { ActionContext, MachineEnv } from '../../../../backend/machine/feature.ts';
import { chatMachine } from '../index.ts';
import { Client, eventually, text } from './host/testing.ts';
import { readActiveSdkPin } from '../sdkstore.ts';
import { fakeSdk } from './testdata/sdk.ts';

setDefaultTimeout(30_000);

const HOST = join(import.meta.dir, '..', '..', 'tests', 'fixtures', 'testdata', 'hostmain.ts');

interface Hidden {
  name: string;
  argv: string[];
  child: ChildProcess;
  exited: Promise<void>;
}

/** A machine whose terminal core runs each hidden terminal as a child of
 * the test, a name to one live terminal at a time. */
class FakeMachine {
  readonly home = mkdtempSync('/tmp/cm');
  readonly run = join(this.home, 'r');
  readonly base = join(this.home, 'b');
  readonly sock = join(this.run, chat.SOCKET_NAME);
  readonly terminals = new Map<string, Hidden>();
  readonly runs: string[][] = [];
  noCore = false;
  /** The variables of the next terminal's program. */
  env: Record<string, string> = {};
  readonly all: Hidden[] = [];

  /** Spawns a hidden host process (extended tests only). */
  spawnHidden?: (argv: string[], env: Record<string, string>) => ChildProcess;

  constructor(spawnHidden?: (argv: string[], env: Record<string, string>) => ChildProcess) {
    this.spawnHidden = spawnHidden;
    mkdirSync(this.run, { mode: 0o700 });
    mkdirSync(this.base, { mode: 0o700 });
  }

  live(name: string): Hidden | undefined {
    const t = this.terminals.get(name);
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
      runHidden: async (name, argv) => {
        if (this.noCore) throw new Fail('no_terminal_core', 503, 'the terminal core is not running');
        this.runs.push(argv);
        if (this.live(name)) return;
        if (!this.spawnHidden) throw new Error('spawnHidden not configured');
        const child = this.spawnHidden(argv, { ...process.env, HOME: this.home, ...this.env } as Record<string, string>);
        const exited = new Promise<void>((r) => child.once('exit', () => r()));
        const t = { name, argv, child, exited };
        this.terminals.set(name, t);
        this.all.push(t);
      },
      killHidden: async (name, _argv, kill) => {
        const t = this.live(name);
        if (!t) return false;
        if (!kill) return true;
        process.kill(-t.child.pid!, 'SIGKILL');
        await t.exited;
        return true;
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

const timing = { startMs: 4000, pollMs: 20, askAgainMs: 100, askMaxMs: 400, stopGraceMs: 2000, goneMs: 20 };

/** Opens a connection to m's chat host as the hub's stream would: the
 * reply, then the host's lines. */
async function open(m: FakeMachine, o: { start?: boolean; version?: string } = {}) {
  const side = chatMachine({ timing, command: () => [process.execPath, HOST], version: o.version ?? 'v1.1.0' });
  const served = side.start(m.machineEnv());
  const [ours, theirs] = duplexPair();
  let reply: unknown = null;
  const ctx = { ...m.machineEnv(), client: 'hub-1', signal: new AbortController().signal } as ActionContext;
  const done = served.actions.open(o.start === undefined ? {} : { start: o.start }, ctx, {
    stream: theirs as unknown as Stream,
    reader: new Reader(theirs),
    reply: async (r) => {
      reply = r ?? 'ok';
    },
  });
  const failed = await Promise.race([
    done.then(
      () => null,
      (e) => e as Fail,
    ),
    eventually('replied', () => reply !== null).then(() => null),
  ]);
  if (failed) {
    ours.destroy();
    throw failed;
  }
  const c = await Client.fromStream(ours);
  return { c, done, served };
}

async function hostOf(m: FakeMachine, env: Record<string, string> = {}) {
  m.env = env;
  const { c } = await open(m, { version: env.TEST_HOST_VERSION ?? 'v1.1.0' });
  c.close();
  m.env = {};
}

async function waitForReplacement(m: FakeMachine, old: Hidden) {
  await eventually('idle host replaced', async () => {
    const fresh = await open(m, { start: false }).catch(() => undefined);
    if (!fresh) return false;
    fresh.c.close();
    return fresh.c.hello?.host.version === 'v1.1.0';
  });
  await old.exited;
  expect(m.all).toHaveLength(2);
}

function spawnHostChild(argv: string[], env: Record<string, string>): ChildProcess {
  return spawn(argv[0]!, argv.slice(1), {
    env,
    stdio: ['ignore', 'ignore', 'ignore'],
    detached: true,
  });
}

describe('the chat feature on a machine', () => {
  test('open without start when no host serves; no terminal core', async () => {
    const m = new FakeMachine();
    machines.push(m);
    await expect(open(m, { start: false })).rejects.toMatchObject({ code: 'not_running' });
    m.noCore = true;
    await expect(open(m)).rejects.toMatchObject({ code: 'no_terminal_core' });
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
});

extendedDescribe('the chat feature on a machine (host subprocess lifecycle)', () => {
  test("open starts a host as a hidden terminal and carries the host's protocol", async () => {
    const m = new FakeMachine(spawnHostChild);
    machines.push(m);
    const { c } = await open(m);
    expect(c.hello?.host.proto).toBe(chat.PROTO);
    // Asked again while the host starts, one terminal of the name.
    const asked = m.runs.length;
    expect(m.all).toHaveLength(1);
    expect(m.runs[0]!.slice(2)).toEqual(['chat-host', '--base', m.base, '--run', m.run]);
    expect(m.terminals.has(CHAT_HOST_NAME)).toBe(true);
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

  test('a host of the same build is kept, a newer one never replaced', async () => {
    const m = new FakeMachine(spawnHostChild);
    machines.push(m);
    await hostOf(m, { TEST_HOST_VERSION: 'v2.0.0' });
    const first = m.live(CHAT_HOST_NAME)!.child.pid;
    const { c } = await open(m, { version: 'v1.1.0' });
    expect(c.hello?.host.version).toBe('v2.0.0');
    expect(c.hello?.host.pid).toBe(first!);
    c.close();
  });

  test("an older build's host makes way when idle; one with a chat at work is used as it is", async () => {
    const m = new FakeMachine(spawnHostChild);
    machines.push(m);
    await hostOf(m, { TEST_HOST_VERSION: 'v1.0.0' });
    const old = m.live(CHAT_HOST_NAME)!;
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
    expect(m.live(CHAT_HOST_NAME)).toBe(old);
    // No housekeeping tick or new start request. The watch must bridge
    // the gap even if cancellation wins the race with its initial snapshot.
    m.env = { TEST_HOST_VERSION: 'v1.1.0' };
    await a.c.send({ op: 'cancel', id: 'x' });
    await waitForReplacement(m, old);
    a.c.close();
    n.c.close();
  });

  test('a busy refusal after an idle snapshot is retried without a second state change', async () => {
    const m = new FakeMachine(spawnHostChild);
    machines.push(m);
    await hostOf(m, { TEST_HOST_VERSION: 'v1.0.0', TEST_HOST_PROTO: String(chat.PROTO), TEST_HOST_BUSY: '2' });
    const old = m.live(CHAT_HOST_NAME)!;
    m.env = { TEST_HOST_VERSION: 'v1.1.0' };
    const { c } = await open(m);
    expect(c.hello?.host.pid).toBe(old.child.pid!);
    c.close();
    await waitForReplacement(m, old);
  });

  test('the node finishes an accepted automatic replacement after the requesting session disconnects', async () => {
    const m = new FakeMachine(spawnHostChild);
    machines.push(m);
    await hostOf(m, { TEST_HOST_VERSION: 'v1.0.0' });
    const version = 'v1.1.0';
    m.env = { TEST_HOST_VERSION: version };
    const ctl = new AbortController();
    const env = m.machineEnv();
    const node = chatMachine({ timing, version, command: () => [process.execPath, HOST] }).start({
      ...env,
      runHidden: async (name, argv, signal) => {
        ctl.abort();
        signal?.throwIfAborted();
        await env.runHidden(name, argv, signal);
      },
    });
    const [ours, theirs] = duplexPair();
    try {
      await node.actions.open({}, { ...env, client: 'disconnected', signal: ctl.signal } as ActionContext, {
        stream: theirs as unknown as Stream,
        reader: new Reader(theirs),
        reply: async () => {
          ctl.signal.throwIfAborted();
        },
      });
      expect(ctl.signal.aborted).toBe(true);
      const observer = await open(m, { start: false });
      expect(observer.c.hello?.host.version).toBe(version);
      observer.c.close();
      expect(m.all).toHaveLength(2);
    } finally {
      ours.destroy();
      theirs.destroy();
    }
  });

  test('another node cannot start a different build while the replacement is in progress', async () => {
    const m = new FakeMachine(spawnHostChild);
    machines.push(m);
    await hostOf(m, { TEST_HOST_VERSION: 'v1.0.0' });
    const env = m.machineEnv();
    const version = 'v3.0.0';
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const node = chatMachine({ timing, version, command: () => [process.execPath, HOST] }).start({
      ...env,
      runHidden: async (name, argv, signal) => {
        entered.resolve();
        await release.promise;
        m.env = { TEST_HOST_VERSION: version };
        await env.runHidden(name, argv, signal);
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
    const m = new FakeMachine(spawnHostChild);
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
    const m = new FakeMachine(spawnHostChild);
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
    const m = new FakeMachine(spawnHostChild);
    machines.push(m);
    const version = 'v1.1.0';
    await hostOf(m, { TEST_HOST_VERSION: 'v1.0.0' });
    const old = m.live(CHAT_HOST_NAME)!;
    m.env = { TEST_HOST_VERSION: version };
    const node = chatMachine({ timing, command: () => [process.execPath, HOST], version }).start(m.machineEnv());
    const restart = (client: string) => node.actions.restart({}, { ...m.machineEnv(), client } as ActionContext);
    const result = await Promise.all([restart('a'), restart('b')]);
    expect(result).toEqual([
      { version, modes: [...chat.MODES] },
      { version, modes: [...chat.MODES] },
    ]);
    expect(m.all).toHaveLength(2);
    expect(m.live(CHAT_HOST_NAME)!.child.pid).not.toBe(old.child.pid);
    expect(old.child.exitCode).not.toBeNull();
  });

  test('restart refuses a downgrade, a missing core and an unexpected replacement build', async () => {
    const m = new FakeMachine(spawnHostChild);
    machines.push(m);
    await hostOf(m, { TEST_HOST_VERSION: 'v2.0.0' });
    const restart = (version: string) =>
      chatMachine({ timing, command: () => [process.execPath, HOST], version })
        .start(m.machineEnv())
        .actions.restart({}, { ...m.machineEnv(), client: 'a' } as ActionContext);
    await expect(restart('v1.0.0')).rejects.toMatchObject({ code: 'upgrading' });
    expect(m.all).toHaveLength(1);
    expect(m.live(CHAT_HOST_NAME)).toBeDefined();
    m.env = { TEST_HOST_VERSION: 'v2.1.0' };
    await expect(restart('v2.0.0')).rejects.toMatchObject({ code: 'upgrading' });
    expect(m.all).toHaveLength(2);
    m.noCore = true;
    await expect(restart('v2.1.0')).rejects.toMatchObject({ code: 'no_terminal_core' });
  });

  test('a shutdown acknowledgement cannot replace observing process exit', async () => {
    const m = new FakeMachine(spawnHostChild);
    machines.push(m);
    const version = 'v1.0.0';
    await hostOf(m, { TEST_HOST_VERSION: version, TEST_HOST_PROTO: String(chat.PROTO), TEST_HOST_STAY: '1' });
    const old = m.live(CHAT_HOST_NAME)!;
    const node = chatMachine({ timing: { ...timing, stopGraceMs: 80 }, command: () => [process.execPath, HOST], version }).start(
      m.machineEnv(),
    );
    await expect(node.actions.restart({}, { ...m.machineEnv(), client: 'a' } as ActionContext)).rejects.toMatchObject({
      code: 'upgrading',
    });
    expect(m.live(CHAT_HOST_NAME)).toBe(old);
    expect(m.all).toHaveLength(1);
  });

  test('losing both the shutdown reply and the socket does not authorize a fresh start', async () => {
    const m = new FakeMachine(spawnHostChild);
    machines.push(m);
    await hostOf(m, { TEST_HOST_VERSION: 'v1.0.0', TEST_HOST_PROTO: String(chat.PROTO), TEST_HOST_LOST: '1' });
    const runs = m.runs.length;
    await expect(open(m)).rejects.toMatchObject({ code: 'upgrading' });
    expect(m.runs).toHaveLength(runs);
  });

  test('an idle host of an older dirty build at the same commit makes way for a newer dirty build', async () => {
    const m = new FakeMachine(spawnHostChild);
    machines.push(m);
    const vOld = 'v0.5.0-219-gb30fecf-dirty.1795770000';
    const vNew = 'v0.5.0-219-gb30fecf-dirty.1795784576';
    await hostOf(m, { TEST_HOST_VERSION: vOld });
    const old = m.live(CHAT_HOST_NAME)!;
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
    const m = new FakeMachine(spawnHostChild);
    machines.push(m);
    m.env = { TEST_HOST_PROTO: '3', TEST_HOST_VERSION: 'v1.0.0' };
    await expect(open(m, { version: 'v1.0.0' })).rejects.toMatchObject({ code: 'upgrading' });
    await expect(open(m, { version: 'v1.1.0' })).rejects.toMatchObject({ code: 'upgrading' });
    await expect(open(m, { start: false })).rejects.toMatchObject({ code: 'upgrading' });
  });

  test("a terminal that holds the host's name and serves nothing is killed, and a host started", async () => {
    const m = new FakeMachine(spawnHostChild);
    machines.push(m);
    m.env = { TEST_HOST_SILENT: '1' };
    const p = open(m);
    await eventually('the silent terminal', () => !!m.live(CHAT_HOST_NAME));
    const stuck = m.live(CHAT_HOST_NAME)!;
    m.env = {};
    const { c } = await p;
    await stuck.exited;
    expect(c.hello?.host.proto).toBe(chat.PROTO);
    expect(m.runs.length).toBeGreaterThan(1);
    c.close();
  });
});
