import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { MessageChannel, type MessagePort } from 'node:worker_threads';
import { nativeDevFile } from '../../backend/shared/lib/nativefile';
import { resolveNativeAddonSync } from '../../backend/shared/native/index';
import type { HubStart, ToHub } from '../../backend/hosts/desktop/control';
import { muxChild } from '../../backend/hosts/desktop/mux';
import {
  batchedElectronPort,
  nodePort,
  serveHublinkChannel as serveChannel,
  serveHublinkRequest as serveRequest,
  type Channel as HubChannel,
  type ElectronPort,
  type NodePort,
  type Port,
} from '../../backend/shared/proto/hublink/bridge';
import { SLUG } from '../../backend/shared/lib/brand';
import {
  channelHead,
  ENV_PREFIX,
  HubHost,
  hubEnv,
  hubInstance,
  hubSpawnSpec,
  DesktopError,
  isChannelId,
  nodeInstance,
  stdioChild,
  userHome,
  verifyKey,
  type HubChild,
  type HubSpawner,
} from './hub';
import { extended } from './extended';
import { APP_HOST, APP_ORIGIN } from './origin';

test('development is isolated; packaged mode has its own instance', () => {
  assert.equal(hubInstance(false, 'e3'), 'desktop');
  assert.equal(hubInstance(true, undefined), 'dev');
  assert.equal(hubInstance(true, '1'), 'dev');
  assert.equal(hubInstance(true, 'e3'), 'e3');
  for (const bad of ['E3', '-x', 'a b', '../x', 'x'.repeat(33), 'desktop'])
    assert.throws(
      () => hubInstance(true, bad),
      (e: unknown) => e instanceof DesktopError && e.key === 'desktop.badInstance',
    );
  // The app's machines are the default instance's, shared with a server's
  // hubs; a development instance keeps its own.
  assert.equal(nodeInstance('desktop'), '');
  assert.equal(nodeInstance('dev'), 'dev');
});

test('userHome honors absolute $HOME (%USERPROFILE% on Windows) and falls back otherwise', () => {
  for (const p of ['darwin', 'linux'] as const) {
    assert.equal(userHome({ HOME: '/tmp/isolated' }, '/Users/real', p), '/tmp/isolated');
    assert.equal(userHome({ HOME: '' }, '/Users/real', p), '/Users/real');
    assert.equal(userHome({ HOME: 'relative/home' }, '/Users/real', p), '/Users/real');
    assert.equal(userHome({}, '/Users/real', p), '/Users/real');
  }
  assert.equal(userHome({ USERPROFILE: 'C:\\Users\\isolated' }, 'C:\\Users\\real', 'win32'), 'C:\\Users\\isolated');
  assert.equal(userHome({ USERPROFILE: 'relative' }, 'C:\\Users\\real', 'win32'), 'C:\\Users\\real');
  assert.equal(userHome({ HOME: '/tmp/ignored' }, 'C:\\Users\\real', 'win32'), 'C:\\Users\\real');
});

test('PATH gains the usual installations on macOS and Linux; Windows keeps its own; foreign Bun vars are stripped', () => {
  for (const p of ['darwin', 'linux'] as const) {
    assert.ok(hubEnv({ PATH: '/custom/bin' }, '/home/test', p).PATH?.startsWith('/custom/bin'));
    assert.ok(hubEnv({ PATH: '/custom/bin' }, '/home/test', p).PATH?.includes('/home/test/.local/bin'));
    assert.ok(hubEnv({}, '/Users/test', p).PATH?.includes('/opt/homebrew/bin'));
  }
  const env = { Path: 'C:\\Windows\\System32' };
  assert.deepEqual(hubEnv(env, 'C:\\Users\\test', 'win32'), env);
  // Nothing that switches the proxy on for every program the hub starts
  // (the hub sets its own, backend/shared/lib/proxy.ts), and no Bun CLI /
  // preload / inspector / config variables inherited from the parent shell.
  for (const p of ['darwin', 'linux', 'win32'] as const) {
    const out = hubEnv(
      {
        HTTPS_PROXY: 'http://proxy:3128',
        BUN_BE_BUN: '1',
        BUN_OPTIONS: '--preload=/tmp/evil.js',
        BUN_INSPECT: 'ws://127.0.0.1:6499/',
        BUN_INSPECT_PRELOAD: '/tmp/ preload.js',
        BUN_CONFIG_VERBOSE_FETCH: 'curl',
      },
      '/home/test',
      p,
    );
    assert.equal(out.NODE_USE_ENV_PROXY, undefined);
    assert.equal(out.HTTPS_PROXY, 'http://proxy:3128');
    assert.equal(out.BUN_BE_BUN, undefined);
    assert.equal(out.BUN_OPTIONS, undefined);
    assert.equal(out.BUN_INSPECT, undefined);
    assert.equal(out.BUN_INSPECT_PRELOAD, undefined);
    assert.equal(out.BUN_CONFIG_VERBOSE_FETCH, undefined);
  }
});

test("the app's origin: https under .localhost, named after the product", () => {
  assert.equal(APP_HOST, `${SLUG}.localhost`);
  assert.equal(APP_ORIGIN, `https://${SLUG}.localhost`);
});

test('the key of the system prompts: 32 random bytes as hex, for one launch', () => {
  const key = verifyKey();
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.notEqual(verifyKey(), key);
  assert.equal(
    verifyKey((n) => Buffer.alloc(n, 2)),
    '02'.repeat(32),
  );
});

const START: HubStart = {
  instance: 'e2e-x',
  nodeInstance: 'e2e-x',
  localMachineOnly: true,
  origin: APP_ORIGIN,
  verifyKey: 'k'.repeat(64),
  payload: '/p',
};

type Behavior = 'ready' | 'failed' | 'silent';

/** A utility process in this one: it answers start as told, serves
 * requests and channels with the bridge, exits on stop. */
class FakeChild extends EventEmitter implements HubChild {
  readonly stderr = new EventEmitter() as unknown as NodeJS.ReadableStream;
  readonly got: ToHub[] = [];
  killed = false;
  constructor(
    private readonly behavior: Behavior,
    private readonly answer: (req: Request) => Promise<Response>,
    private readonly stopping: 'exit' | 'stay' = 'exit',
  ) {
    super();
  }
  postMessage(m: ToHub, transfer: unknown[] = []): void {
    this.got.push(m);
    const port = transfer[0] as MessagePort | undefined;
    setImmediate(() => {
      if (m.t === 'start') {
        (this.stderr as unknown as EventEmitter).emit('data', Buffer.from('hub: starting\n'));
        if (this.behavior === 'ready') this.emit('message', { t: 'ready' });
        if (this.behavior === 'failed') {
          // As the utility process does: it says why, then exits.
          this.emit('message', { t: 'failed', message: 'no payloads' });
          setImmediate(() => this.exit(1));
        }
      } else if (m.t === 'request' && port) void serveRequest(nodePort(port), m.head, this.answer);
      else if (m.t === 'channel' && port)
        void serveChannel(nodePort(port), m.head, async (_req, upgrade) => upgrade((ch) => ({ message: (d) => ch.send(d) })));
      else if (m.t === 'stop' && this.stopping === 'exit') this.exit(0);
    });
  }
  exit(code: number): void {
    this.emit('exit', code);
  }
  kill(): boolean {
    this.killed = true;
    setImmediate(() => this.exit(-1));
    return true;
  }
}

function spawner(
  behaviors: Behavior[],
  answer = async (req: Request) => Response.json({ url: req.url, host: req.headers.get('host') }),
  stopping: 'exit' | 'stay' = 'exit',
) {
  const children: FakeChild[] = [];
  const s: HubSpawner = {
    fork() {
      const child = new FakeChild(behaviors[Math.min(children.length, behaviors.length - 1)], answer, stopping);
      children.push(child);
      return child;
    },
    pair() {
      const { port1, port2 } = new MessageChannel();
      // Ports left open do not keep the test's process alive.
      port1.unref();
      port2.unref();
      return [port1, port2];
    },
    port: (end) => nodePort(end as NodePort),
  };
  return { s, children };
}

test('the hub starts with what the main process holds for it, and answers the shell’s own requests', async () => {
  const { s, children } = spawner(['ready']);
  const logged: string[] = [];
  const host = new HubHost({ spawner: s, start: START, lost: () => assert.fail('lost'), log: (t) => logged.push(t) });
  await host.start();
  assert.deepEqual(children[0].got[0], { t: 'start', start: START });
  const res = await host.fetch('/api/backend/settings');
  assert.deepEqual(await res.json(), { url: `${APP_ORIGIN}/api/backend/settings`, host: APP_HOST });
  assert.match(host.diagnostics, /hub: starting/);
  assert.deepEqual(logged, ['hub: starting\n']);
  await host.stop();
});

test('only the current pause can restart the workspace, once and without replacing the hub', async () => {
  const { s, children } = spawner(['ready']);
  const actions: Array<(() => void) | undefined> = [];
  const host = new HubHost({
    spawner: s,
    start: START,
    lost: () => assert.fail('lost'),
    workspaceChanged: (retry) => actions.push(retry),
  });
  await host.start();
  const child = children[0];
  child.emit('message', { t: 'workspacePaused', generation: 3 });
  const stale = host.retryWorkspace;
  assert.ok(stale);
  child.emit('message', { t: 'ready' });
  assert.equal(host.retryWorkspace, undefined);
  child.emit('message', { t: 'workspacePaused', generation: 4 });
  const restart = actions.at(-1);
  assert.ok(restart);
  stale();
  restart();
  restart();
  assert.deepEqual(actions, [stale, undefined, restart, undefined]);
  assert.deepEqual(child.got.slice(1), [{ t: 'restartWorkspace', generation: 4 }]);
  assert.equal(children.length, 1);
  await host.stop();
});

test("a window's request reaches the hub with the origin of the page that made it as its Origin, in place of its own", async () => {
  const { s } = spawner(['ready'], async (req) => Response.json({ origin: req.headers.get('origin') }));
  const host = new HubHost({ spawner: s, start: START, lost: () => assert.fail('lost') });
  await host.start();
  const origin = async (made: string | undefined, header?: string) =>
    (
      (await (await host.request(new Request(`${APP_ORIGIN}/api/config`, { headers: header ? { Origin: header } : {} }), made)).json()) as {
        origin: string | null;
      }
    ).origin;
  assert.equal(await origin(APP_ORIGIN), APP_ORIGIN);
  // A sandboxed frame's, another site's: the guard refuses them.
  assert.equal(await origin('null'), 'null');
  assert.equal(await origin('https://example.com', APP_ORIGIN), 'https://example.com');
  // One the browser or the shell started carries none.
  assert.equal(await origin(undefined, 'https://example.com'), null);
  assert.equal(((await (await host.fetch('/api/config')).json()) as { origin: string | null }).origin, null);
  await host.stop();
});

test('a hub that cannot start fails the start, and is not started again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const failed = spawner(['failed']);
  const host = new HubHost({ spawner: failed.s, start: START, lost: () => {} });
  await assert.rejects(
    host.start(),
    (e: unknown) => e instanceof DesktopError && e.key === 'desktop.hubFailed' && e.detail === 'no payloads',
  );
  // Stopping a hub that is gone ends at once.
  await host.stop();
  const silent = spawner(['silent']);
  const slow = new HubHost({ spawner: silent.s, start: START, lost: () => {}, startMs: 30 });
  const starting = slow.start();
  let uiSettled = false;
  const uiReq = slow.fetch('/api/ui/settings').then((res) => {
    uiSettled = true;
    return res;
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(uiSettled, false, 'uiPath request waits on the initial boot gate');
  t.mock.timers.tick(30);
  await assert.rejects(starting, (e: unknown) => e instanceof DesktopError && e.key === 'desktop.hubTimeout');
  assert.equal((await uiReq).status, 503);
  t.mock.timers.tick(500);
  await new Promise((r) => setImmediate(r));
  assert.equal(silent.children[0].killed, true);
  assert.equal(silent.children.length, 1);
});

test('uiPath requests and channels wait during initial boot and succeed on ready, but fail immediately on recovery or replacement', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { s, children } = spawner(['silent'], undefined, 'stay');
  const host = new HubHost({ spawner: s, start: START, lost: () => assert.fail('lost'), maxRestarts: 3, restartWindowMs: 60_000 });

  // 1. Initial boot: both HTTP (/api/ui/settings) and WS (/api/ui/ws) wait on the
  //    initial boot gate and succeed as soon as the first hub emits ready.
  const starting = host.start();
  let settingsSettled = false;
  const initialSettings = host.fetch('/api/ui/settings').then((res) => {
    settingsSettled = true;
    return res;
  });
  const initialWsOpen = Promise.withResolvers<string>();
  const initialWsClosed = Promise.withResolvers<void>();
  let wsOpened = false;
  let wsClosed = false;
  const ws = host.channel('/api/ui/ws', {
    open: () => {
      wsOpened = true;
      ws.send('hello');
    },
    message: (d) => initialWsOpen.resolve(String(d)),
    close: () => {
      wsClosed = true;
      initialWsClosed.resolve();
    },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(settingsSettled, false);
  assert.equal(wsOpened, false);
  assert.equal(wsClosed, false);

  children[0].emit('message', { t: 'ready' });
  await starting;
  const settingsRes = await initialSettings;
  assert.equal(settingsRes.status, 200);
  assert.deepEqual(await settingsRes.json(), { url: `${APP_ORIGIN}/api/ui/settings`, host: APP_HOST });
  assert.equal(await initialWsOpen.promise, 'hello');
  ws.close();
  await initialWsClosed.promise;

  const expectUiRejected = async (label: string) => {
    assert.equal((await host.fetch('/api/ui/settings')).status, 503, `${label}: /api/ui/settings`);
    const closed = Promise.withResolvers<string>();
    host.channel('/api/ui/ws', {
      open: () => closed.reject(new Error(`${label}: /api/ui/ws opened unexpectedly`)),
      message: () => {},
      close: () => closed.resolve('closed'),
    });
    assert.equal(await closed.promise, 'closed', `${label}: /api/ui/ws`);
    // Let the peer MessagePort close event clear refuseChannel's close-wait timer
    // while this test's mock timers are still active.
    await new Promise((r) => setImmediate(r));
  };

  // 2. Crash recovery: uiPath rejects immediately during both backoff and recovery boot,
  //    while non-uiPath requests still wait for the recovered hub.
  children[0].exit(9);
  await expectUiRejected('recovery backoff');
  t.mock.timers.tick(500);
  assert.equal(children.length, 2, 'recovery child forked and currently booting');
  await expectUiRejected('recovery booting');

  const apiDuringRecovery = host.fetch('/api/machines');
  children[1].emit('message', { t: 'ready' });
  assert.equal((await apiDuringRecovery).status, 200);

  // 3. Development replacement: uiPath rejects immediately while stopping the old child
  //    (replacing) and while booting the replacement child (development).
  const restarting = host.restart();
  await expectUiRejected('development replacing');
  children[1].exit(0);
  assert.equal(children.length, 3, 'replacement child forked and currently booting');
  await expectUiRejected('development booting');

  children[2].emit('message', { t: 'ready' });
  await restarting;
  assert.equal((await host.fetch('/api/ui/settings')).status, 200);

  const stopping = host.stop(30);
  t.mock.timers.tick(30);
  await stopping;
});

test('a crash restarts the hub, the requests meanwhile wait for it; crashing on and on gives up', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { s, children } = spawner(['ready']);
  let now = 0;
  const lost: DesktopError[] = [];
  const host = new HubHost({ spawner: s, start: START, lost: (e) => lost.push(e), maxRestarts: 2, restartWindowMs: 1000, now: () => now });
  await host.start();
  children[0].exit(9);
  assert.equal((await host.fetch('/api/ui/keybindings')).status, 503);
  const failed = Promise.withResolvers<string>();
  host.channel('/api/ui/ws', {
    open: () => failed.reject(new Error('opened across a restart')),
    message: () => {},
    close: () => failed.resolve('closed'),
  });
  assert.equal(await failed.promise, 'closed');
  const req1 = host.fetch('/x');
  t.mock.timers.tick(500);
  const res = await req1;
  assert.equal(res.status, 200);
  assert.equal(children.length, 2);
  assert.deepEqual(children[1].got[0], { t: 'start', start: START });
  children[1].exit(9);
  const req2 = host.fetch('/x');
  t.mock.timers.tick(500);
  await req2;
  children[2].exit(9);
  assert.equal(lost.length, 1);
  assert.equal(lost[0].key, 'desktop.hubLost');
  assert.equal((await host.fetch('/x')).status, 503);
  await host.stop();
  // Crashes far apart are each restarted.
  const again = spawner(['ready']);
  const lasting = new HubHost({
    spawner: again.s,
    start: START,
    lost: () => assert.fail('lost'),
    maxRestarts: 1,
    restartWindowMs: 1000,
    now: () => now,
  });
  await lasting.start();
  for (let i = 0; i < 4; i++) {
    now += 2000;
    again.children.at(-1)!.exit(1);
    const req = lasting.fetch('/x');
    t.mock.timers.tick(500);
    assert.equal((await req).status, 200);
  }
  await lasting.stop();
});

test('channels: a frame’s end goes to the hub once it serves; the shell’s own', async () => {
  const { s, children } = spawner(['ready']);
  const host = new HubHost({ spawner: s, start: START, lost: () => {} });
  await host.start();
  const got: unknown[] = [];
  const { promise: gotMessage, resolve: resolveGot } = Promise.withResolvers<void>();
  const ch = host.channel('/ws', {
    open: () => ch.send('ping'),
    message: (d) => {
      got.push(d);
      resolveGot();
    },
  });
  await gotMessage;
  assert.deepEqual(got, ['ping']);
  const sent = children[0].got.find((m) => m.t === 'channel');
  assert.deepEqual(sent, {
    t: 'channel',
    head: {
      url: `${APP_ORIGIN}/ws`,
      headers: [
        ['host', APP_HOST],
        ['upgrade', 'websocket'],
        ['connection', 'Upgrade'],
      ],
    },
  });
  ch.close();
  await host.stop();
  // A stopped hub refuses the frame's channel on its end.
  const { port1, port2 } = new MessageChannel();
  port1.unref();
  port2.unref();
  const closed = new Promise((r) => port2.once('message', r));
  await host.connect({ url: `${APP_ORIGIN}/ws`, headers: [] }, port1);
  assert.deepEqual(await closed, { t: 'close', code: 1006, reason: 'the hub is not running' });
  port2.close();
});

test('stop asks the hub to stop; one that stays is killed after the deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const graceful = spawner(['ready']);
  const a = new HubHost({ spawner: graceful.s, start: START, lost: () => {} });
  await a.start();
  await a.stop();
  assert.equal(graceful.children[0].got.at(-1)?.t, 'stop');
  assert.equal(graceful.children[0].killed, false);
  assert.equal(a.stop(), a.stop());
  const stuck = spawner(['ready'], undefined, 'stay');
  const b = new HubHost({ spawner: stuck.s, start: START, lost: () => assert.fail('a stop is no crash') });
  await b.start();
  const stopping = b.stop(30);
  t.mock.timers.tick(30);
  await stopping;
  assert.equal(stuck.children[0].killed, true);
  assert.equal(stuck.children.length, 1);
});

test("a frame's channel: of the app's origin, a path of it, WebSocket subprotocols", () => {
  assert.deepEqual(channelHead(APP_ORIGIN, '/m/local/code/x?t=1', ['a', 'b']), {
    url: `${APP_ORIGIN}/m/local/code/x?t=1`,
    headers: [
      ['host', APP_HOST],
      ['origin', APP_ORIGIN],
      ['upgrade', 'websocket'],
      ['connection', 'Upgrade'],
      ['sec-websocket-protocol', 'a, b'],
    ],
  });
  for (const origin of [undefined, 'https://example.com', 'null', `http://${APP_HOST}`])
    assert.equal(channelHead(origin, '/ws', []), undefined);
  for (const path of ['ws', '//evil.example/ws', 'https://evil.example/', 3, '/x'.repeat(5000)])
    assert.equal(channelHead(APP_ORIGIN, path, []), undefined, String(path));
  for (const protocols of [undefined, 'a', ['a b'], [1], Array(17).fill('a')])
    assert.equal(channelHead(APP_ORIGIN, '/ws', protocols), undefined);
  assert.ok(isChannelId('0123456789abcdef0123456789abcdef'));
  for (const id of ['', 'short', 'has space here', 3, 'x'.repeat(65)]) assert.equal(isChannelId(id), false);
});

test('stdioChild triggers hub recovery when stdout closes while the child process is still alive', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { promise: hangArrived, resolve: resolveHangArrived } = Promise.withResolvers<void>();

  class FakeProc extends EventEmitter {
    readonly stdin = new PassThrough();
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    exitCode: number | null = null;
    signalCode: NodeJS.Signals | null = null;
    readonly pid: number;
    killedWith?: string;
    constructor(pid: number) {
      super();
      this.pid = pid;
      const side = muxChild(this.stdin, this.stdout);
      side.on('message', (e) => {
        const m = e.data as ToHub;
        const p = e.ports[0] as Port | undefined;
        if (m.t === 'start') side.postMessage({ t: 'ready' });
        else if (m.t === 'request' && p) {
          if (m.head.url.endsWith('/hang')) {
            resolveHangArrived();
            return; // stays in-flight until stdout breaks
          }
          void serveRequest(p, m.head, async () => Response.json({ pid: this.pid }));
        } else if (m.t === 'stop') {
          this.stdout.end();
          setImmediate(() => {
            this.exitCode = 0;
            this.emit('close', 0, null);
          });
        }
      });
    }
    kill(signal = 'SIGTERM'): boolean {
      this.killedWith = signal;
      this.signalCode = signal as NodeJS.Signals;
      setImmediate(() => this.emit('close', null, signal));
      return true;
    }
  }

  const procs: FakeProc[] = [];
  const s: HubSpawner = {
    fork() {
      const p = new FakeProc(1000 + procs.length);
      procs.push(p);
      return stdioChild(p as unknown as ChildProcess, (end) => nodePort(end as NodePort));
    },
    pair() {
      const { port1, port2 } = new MessageChannel();
      port1.unref();
      port2.unref();
      return [port1, port2];
    },
    port: (end) => nodePort(end as NodePort),
  };

  const host = new HubHost({ spawner: s, start: START, lost: () => assert.fail('lost') });
  await host.start();
  assert.deepEqual(await (await host.fetch('/ok')).json(), { pid: 1000 });

  // Start an in-flight request, then close stdout WITHOUT exiting the child:
  // the hanging request resolves 502 instead of hanging, the orphaned child
  // is killed, and HubHost restarts onto pid 1001.
  const hanging = host.fetch('/hang');
  await hangArrived;
  procs[0]!.stdout.end();
  assert.equal((await hanging).status, 502);
  assert.equal(procs[0]!.killedWith, 'SIGKILL');

  const recoveredReq = host.fetch('/ok');
  t.mock.timers.tick(500);
  const recovered = await recoveredReq;
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { pid: 1001 });

  // Graceful stop lets stdout close without SIGKILLing the stopping child.
  await host.stop();
  assert.equal(procs[1]!.killedWith, undefined);
});

test('HubHost.restart stops the old child before spawning a new one, skips crash budget, and recovers from failed dev boots', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events: string[] = [];
  let seq = 0;
  let nextBehavior: Behavior = 'ready';
  const children: FakeChild[] = [];
  const s: HubSpawner = {
    fork() {
      const id = ++seq;
      events.push(`fork:${id}`);
      const child = new FakeChild(nextBehavior, async () => Response.json({ id }));
      child.on('exit', () => events.push(`exit:${id}`));
      children.push(child);
      return child;
    },
    pair() {
      const { port1, port2 } = new MessageChannel();
      port1.unref();
      port2.unref();
      return [port1, port2];
    },
    port: (end) => nodePort(end as NodePort),
  };

  let lostCalled = 0;
  const host = new HubHost({ spawner: s, start: START, lost: () => lostCalled++, maxRestarts: 1, restartWindowMs: 60_000 });
  await host.start();
  assert.deepEqual(await (await host.fetch('/id')).json(), { id: 1 });

  // Multiple deliberate restarts never trip maxRestarts and always stop the old child before forking the replacement.
  for (let i = 2; i <= 4; i++) {
    const restarting = host.restart();
    const pendingReq = host.fetch('/id');
    await restarting;
    assert.deepEqual(await (await pendingReq).json(), { id: i });
  }
  assert.equal(lostCalled, 0);
  // Every fork after #1 occurs strictly after the previous child exited (hub lock handoff).
  assert.ok(events.indexOf('exit:1') < events.indexOf('fork:2'), events.join(', '));
  assert.ok(events.indexOf('exit:2') < events.indexOf('fork:3'), events.join(', '));
  assert.ok(events.indexOf('exit:3') < events.indexOf('fork:4'), events.join(', '));

  let staleCalls = 0;
  const unsubscribe = host.onRpc(() => staleCalls++);
  children[0].emit('message', { t: 'rpc', req: {} });
  children[0].exit(1);
  assert.equal(staleCalls, 0);
  unsubscribe();

  // A syntax-error boot failure during restart rejects restart() without calling lost(), and a subsequent restart recovers.
  nextBehavior = 'failed';
  await assert.rejects(host.restart(), (e: unknown) => e instanceof DesktopError && e.key === 'desktop.hubFailed');
  assert.equal(lostCalled, 0);
  assert.equal((await host.fetch('/id')).status, 503);

  nextBehavior = 'ready';
  await host.restart();
  assert.deepEqual(await (await host.fetch('/id')).json(), { id: 6 });
  assert.equal(lostCalled, 0);

  // A runtime crash AFTER a successful restart still triggers normal crash recovery.
  children.at(-1)!.exit(9);
  const afterCrash = host.fetch('/id');
  t.mock.timers.tick(500);
  assert.deepEqual(await (await afterCrash).json(), { id: 7 });

  // Calling stop() while restart() is stopping the old child cancels the restart without spawning another child.
  const old = children.at(-1)!;
  const beforeStopCount = children.length;
  const abortedRestart = host.restart();
  await host.stop();
  await assert.rejects(abortedRestart, (e: unknown) => e instanceof DesktopError && e.key === 'desktop.hubLost');
  assert.equal(children.length, beforeStopCount);
  assert.equal(old.got.filter((m) => m.t === 'stop').length, 1);
});

test('HubHost.restart cancels a pending crash-backoff retry without forking a duplicate child', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let seq = 0;
  const children: FakeChild[] = [];
  const s: HubSpawner = {
    fork() {
      const id = ++seq;
      const child = new FakeChild('ready', async () => Response.json({ id }));
      children.push(child);
      return child;
    },
    pair() {
      const { port1, port2 } = new MessageChannel();
      port1.unref();
      port2.unref();
      return [port1, port2];
    },
    port: (end) => nodePort(end as NodePort),
  };

  const host = new HubHost({ spawner: s, start: START, lost: () => assert.fail('lost'), maxRestarts: 3, restartWindowMs: 60_000 });
  await host.start();
  assert.equal(children.length, 1);

  // Crash schedules a backoff timer (~80-120 ms). Trigger restart() immediately while that timer is pending.
  children[0].exit(9);
  const waitingReq = host.fetch('/id');
  await host.restart();
  // Advance past any cancelled backoff window to prove the old timer never misfires.
  t.mock.timers.tick(5_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(children.length, 2, 'only one replacement child should be forked');
  assert.deepEqual(await (await waitingReq).json(), { id: 2 });
  assert.deepEqual(await (await host.fetch('/id')).json(), { id: 2 });

  await host.stop();
});

test('resolveNativeAddonSync follows ENV -> hub sibling -> dev dist/native priority for Electron Main', () => {
  const nativeEnvKey = `${ENV_PREFIX}NATIVE_ADDON`;
  const envPath = `/custom/${SLUG}-native.node`;
  const macHubBin = `/Applications/App.app/Contents/Helpers/${SLUG}`;
  const macSibling = `/Applications/App.app/Contents/Helpers/${SLUG}-native.node`;
  const devDir = '/repo/dist/native';
  const devPath = '/repo/dist/native/native-darwin-arm64.node';

  // 1. Explicit env var wins when set.
  assert.equal(
    resolveNativeAddonSync({
      env: { [nativeEnvKey]: `  ${envPath}  ` },
      hubBin: macHubBin,
      devDir,
      standalone: false,
      platform: 'darwin',
      arch: 'arm64',
      exists: (p) => p === envPath || p === macSibling || p === devPath,
    })?.path,
    envPath,
  );

  // 2. Blank env var falls through to bundled sibling next to hub executable.
  assert.equal(
    resolveNativeAddonSync({
      env: { [nativeEnvKey]: '   ' },
      hubBin: macHubBin,
      devDir,
      standalone: false,
      platform: 'darwin',
      arch: 'arm64',
      exists: (p) => p === macSibling || p === devPath,
    })?.path,
    macSibling,
  );
  assert.equal(
    resolveNativeAddonSync({
      env: { [nativeEnvKey]: '/untrusted/addon.node' },
      hubBin: `/opt/app/resources/bin/${SLUG}`,
      devDir: null,
      standalone: true,
      platform: 'linux',
      isMusl: false,
      exists: (p) => p === `/opt/app/resources/bin/${SLUG}-native.node`,
    })?.path,
    `/opt/app/resources/bin/${SLUG}-native.node`,
  );

  // 3. Windows uses win32 path semantics with .node extension.
  const winHubBin = `C:\\Program Files\\App\\resources\\bin\\${SLUG}.exe`;
  const winSibling = `C:\\Program Files\\App\\resources\\bin\\${SLUG}-native.node`;
  const winDevDir = 'C:\\repo\\dist\\native';
  const winDev = 'C:\\repo\\dist\\native\\native-windows-amd64.node';
  assert.equal(
    resolveNativeAddonSync({
      env: {},
      hubBin: winHubBin,
      devDir: null,
      standalone: true,
      platform: 'win32',
      arch: 'x64',
      exists: (p) => p === winSibling,
    })?.path,
    winSibling,
  );
  assert.equal(
    resolveNativeAddonSync({
      env: {},
      hubBin: winHubBin,
      devDir: winDevDir,
      standalone: false,
      platform: 'win32',
      arch: 'x64',
      exists: (p) => p === winDev,
    })?.path,
    winDev,
  );

  // 4. Dev fallback is used when unpackaged, but skipped when packaged.
  assert.equal(
    resolveNativeAddonSync({
      env: {},
      hubBin: macHubBin,
      devDir,
      standalone: false,
      platform: 'darwin',
      arch: 'arm64',
      exists: (p) => p === devPath,
    })?.path,
    devPath,
  );
  assert.equal(
    resolveNativeAddonSync({
      env: {},
      hubBin: macHubBin,
      devDir: null,
      standalone: true,
      platform: 'darwin',
      arch: 'arm64',
      exists: (p) => p === devPath,
    }),
    null,
  );

  // 5. Returns null cleanly when absent everywhere.
  assert.equal(
    resolveNativeAddonSync({
      env: {},
      hubBin: macHubBin,
      devDir,
      standalone: false,
      platform: 'darwin',
      arch: 'arm64',
      exists: () => false,
    }),
    null,
  );
});

test('resolveNativeAddonSync checks real regular files on disk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-native-bin-'));
  try {
    const binName = nativeDevFile('native');
    const nativeDir = join(dir, 'dist', 'native');
    mkdirSync(nativeDir, { recursive: true });
    assert.equal(
      resolveNativeAddonSync({
        env: {},
        execPath: join(dir, 'missing-exe'),
        resourcesPath: null,
        devDir: nativeDir,
        standalone: false,
      }),
      null,
    );

    const nativePath = join(nativeDir, binName);
    writeFileSync(nativePath, 'placeholder');
    const resolved = resolveNativeAddonSync({
      env: {},
      execPath: join(dir, 'missing-exe'),
      resourcesPath: null,
      devDir: nativeDir,
      standalone: false,
    });
    assert.equal(resolved?.path, nativePath);

    const host = new HubHost({ spawner: spawner(['ready']).s, start: START, lost: () => assert.fail('lost') });
    await host.start();
    await host.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hubSpawnSpec passes through on macOS/Windows and wraps in bash fd-closer on Linux', () => {
  assert.deepEqual(hubSpawnSpec('/opt/hub-bin', ['desktop', '--flag'], 'darwin'), {
    command: '/opt/hub-bin',
    args: ['desktop', '--flag'],
  });
  assert.deepEqual(hubSpawnSpec('C:\\hub.exe', ['desktop'], 'win32'), {
    command: 'C:\\hub.exe',
    args: ['desktop'],
  });

  const linux = hubSpawnSpec('/opt/hub-bin', ['desktop', 'arg with space $HOME'], 'linux', (p) => p === '/bin/bash');
  assert.equal(linux.command, '/bin/bash');
  assert.equal(linux.args[0], '-c');
  assert.equal(linux.args[2], 'bash');
  assert.deepEqual(linux.args.slice(3), ['/opt/hub-bin', 'desktop', 'arg with space $HOME']);
  assert.deepEqual(
    hubSpawnSpec('/opt/hub-bin', ['desktop'], 'linux', () => false),
    { command: '/opt/hub-bin', args: ['desktop'] },
  );
});

extended('hubSpawnSpec closes inherited fds >= 3 in a real child process on Linux', async (t) => {
  if (process.platform !== 'linux') {
    t.skip('Linux only');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'hub-spawn-fds-'));
  const marker = join(dir, 'leaked-marker');
  writeFileSync(marker, 'secret');
  const fdA = openSync(marker, 'r');
  const fdB = openSync(marker, 'r');
  try {
    const probe = 'for f in /proc/self/fd/*; do readlink "$f" 2>/dev/null || :; done; printf "ARG=%s\\n" "$1"';
    const spec = hubSpawnSpec('/bin/sh', ['-c', probe, 'probe', 'keep $HOME literal'], 'linux');
    // Pass marker on both a low fd (3) and a high fd (15, beyond dash's 0-9 limit).
    const stdio: Array<'pipe' | 'ignore' | number> = ['pipe', 'pipe', 'pipe', fdA];
    while (stdio.length < 15) stdio.push('ignore');
    stdio.push(fdB);
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn(spec.command, spec.args, { stdio });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
      child.stderr?.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(`exit ${code}: ${stderr}`))));
    });
    assert.ok(!out.includes('leaked-marker'), `child inherited marker fd:\n${out}`);
    assert.ok(out.includes('ARG=keep $HOME literal'), `argument was mangled:\n${out}`);
  } finally {
    closeSync(fdA);
    closeSync(fdB);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HubHost.request over stdioChild uses direct mux stream with zero MessageChannel pair() allocations', async () => {
  const toChild = new PassThrough();
  const fromChild = new PassThrough();
  const stderr = new PassThrough();
  const ee = new EventEmitter();
  const proc = Object.assign(ee, {
    pid: 4242,
    stdin: toChild,
    stdout: fromChild,
    stderr,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill() {
      this.exitCode = 0;
      ee.emit('close', 0, null);
      return true;
    },
  }) as unknown as ChildProcess;

  const childMux = muxChild(toChild, fromChild);
  childMux.on('message', (e) => {
    const m = e.data as ToHub;
    if (m.t === 'start') {
      childMux.postMessage({ t: 'ready' });
    } else if (m.t === 'request' && e.ports[0]) {
      void serveRequest(e.ports[0], m.head, async (req) => {
        const body = req.body ? await req.arrayBuffer() : new ArrayBuffer(0);
        return Response.json({ method: req.method, path: new URL(req.url).pathname, bytes: body.byteLength });
      });
    } else if (m.t === 'stop') {
      (proc as unknown as { exitCode: number }).exitCode = 0;
      proc.emit('close', 0, null);
    }
  });

  let pairCalls = 0;
  const host = new HubHost({
    spawner: {
      fork: () => stdioChild(proc, (end) => nodePort(end as NodePort)),
      pair() {
        pairCalls++;
        const { port1, port2 } = new MessageChannel();
        port1.unref();
        port2.unref();
        return [port1, port2];
      },
      port: (end) => nodePort(end as NodePort),
    },
    start: START,
    lost: () => assert.fail('lost'),
  });

  await host.start();

  const getRes = await host.fetch('/api/machines');
  assert.equal(getRes.status, 200);
  assert.deepEqual(await getRes.json(), { method: 'GET', path: '/api/machines', bytes: 0 });

  const payload = new Uint8Array(256 << 10).fill(0x5a);
  const uploadStream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(payload);
      c.close();
    },
  });
  const postRes = await host.request(
    new Request(`${APP_ORIGIN}/api/m/local/upload?name=test.bin`, {
      method: 'POST',
      body: uploadStream,
      ...({ duplex: 'half' } as object),
    }),
    APP_ORIGIN,
  );
  assert.equal(postRes.status, 200);
  assert.deepEqual(await postRes.json(), { method: 'POST', path: '/api/m/local/upload', bytes: payload.byteLength });
  assert.equal(pairCalls, 0, 'HubHost.request over stdioChild must not allocate any MessageChannel pair');

  await host.stop();
});

test('HubHost.connect with batchedElectronPort streams raw batches over stdioChild while HubHost.channel stays decoded', async () => {
  const toChild = new PassThrough();
  const fromChild = new PassThrough();
  const stderr = new PassThrough();
  const ee = new EventEmitter();
  const proc = Object.assign(ee, {
    pid: 4243,
    stdin: toChild,
    stdout: fromChild,
    stderr,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill() {
      this.exitCode = 0;
      ee.emit('close', 0, null);
      return true;
    },
  }) as unknown as ChildProcess;

  let rendererHubChannel: HubChannel | undefined;
  const rendererDrained = Promise.withResolvers<void>();
  const childMux = muxChild(toChild, fromChild);
  childMux.on('message', (e) => {
    const m = e.data as ToHub;
    if (m.t === 'start') {
      childMux.postMessage({ t: 'ready' });
    } else if (m.t === 'channel' && e.ports[0]) {
      const pathname = new URL(m.head.url).pathname;
      void serveChannel(e.ports[0], m.head, async (_req, upgrade) =>
        upgrade((ch) => {
          if (pathname === '/renderer') {
            rendererHubChannel = ch;
            ch.send('你好🚀');
            ch.send(new Uint8Array([1, 2, 3]));
          } else {
            ch.send('shell-plain');
          }
          return {
            message(d) {
              ch.send(d);
            },
            drain() {
              if (pathname === '/renderer' && ch.buffered === 0) rendererDrained.resolve();
            },
          };
        }),
      );
    } else if (m.t === 'stop') {
      (proc as unknown as { exitCode: number }).exitCode = 0;
      proc.emit('close', 0, null);
    }
  });

  let pairCalls = 0;
  const host = new HubHost({
    spawner: {
      fork: () => stdioChild(proc, (end) => nodePort(end as NodePort)),
      pair() {
        pairCalls++;
        const { port1, port2 } = new MessageChannel();
        port1.unref();
        port2.unref();
        return [port1, port2];
      },
      port: (end) => nodePort(end as NodePort),
    },
    start: START,
    lost: () => assert.fail('lost'),
  });

  await host.start();

  // 1. Renderer channel via batchedElectronPort uses child.openChannel directly (0 pairCalls)
  //    and delivers raw-packed frames without Main decoding.
  const { port1, port2 } = new MessageChannel();
  port1.unref();
  port2.unref();
  const electronEnd: ElectronPort = {
    on(event: 'message' | 'close', fn: ((e: { data: unknown }) => void) | (() => void)) {
      if (event === 'message') port1.on('message', (data) => (fn as (e: { data: unknown }) => void)({ data }));
      else port1.on('close', fn as () => void);
    },
    start() {},
    close() {
      port1.close();
    },
    postMessage(msg: unknown) {
      port1.postMessage(msg);
    },
  };
  const rawMessages: unknown[] = [];
  const gotRenderer = Promise.withResolvers<void>();
  port2.on('message', (data) => {
    rawMessages.push(data);
    gotRenderer.resolve();
  });

  await host.connect({ url: `${APP_ORIGIN}/renderer`, headers: [] }, batchedElectronPort(electronEnd));
  assert.equal(pairCalls, 0, 'batched renderer channel must not allocate spawner.pair()');
  await gotRenderer.promise;

  // Verify the initial open + multibyte text + binary frames arrived coalesced in { t: 'raw', b }.
  const first = rawMessages[0] as { t?: string; b?: Uint8Array };
  assert.equal(first?.t, 'raw');
  assert.ok(first.b instanceof Uint8Array);
  const view = new DataView(first.b.buffer, first.b.byteOffset, first.b.byteLength);
  const dec = new TextDecoder('utf-8', { ignoreBOM: true });
  const unpacked: Array<{ aux: number; payload: Uint8Array }> = [];
  for (let off = 0; off + 5 <= first.b.byteLength;) {
    const aux = first.b[off]!;
    const len = view.getUint32(off + 1, true);
    off += 5;
    unpacked.push({ aux, payload: first.b.subarray(off, off + len) });
    off += len;
  }
  assert.equal(unpacked.length, 3);
  assert.deepEqual(JSON.parse(dec.decode(unpacked[0]!.payload)), { t: 'open', protocol: '' });
  assert.equal(dec.decode(unpacked[1]!.payload), '你好🚀');
  assert.deepEqual([...unpacked[2]!.payload], [1, 2, 3]);

  // UTF-16 str.length ('你好🚀'.length === 4) + 3 binary bytes = 7 -> ack drains hub buffered to 0!
  assert.equal(rendererHubChannel!.buffered, 7);
  port2.postMessage({ t: 'ack', n: 7 });
  await rendererDrained.promise;
  assert.equal(rendererHubChannel!.buffered, 0);
  port2.close();

  // 2. Shell's own HubHost.channel STILL receives plain decoded messages (never { t: 'raw', b }).
  const shellMessages: Array<string | Uint8Array> = [];
  const gotShell = Promise.withResolvers<void>();
  const shellCh = host.channel('/shell', {
    message(d) {
      shellMessages.push(d);
      gotShell.resolve();
    },
  });
  await gotShell.promise;
  assert.deepEqual(shellMessages, ['shell-plain']);
  shellCh.close();

  await host.stop();
});
