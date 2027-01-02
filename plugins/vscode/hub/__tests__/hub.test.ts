// The feature's routes: its switch, guards,
// work ending with a switch, the install mode, bridge commands and idle
// code-servers.
import { afterEach, expect, test } from 'bun:test';
import { connect } from 'node:net';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { HIGH_WATER, relay } from '../relay.ts';
import { extended } from '../../../../backend/shared/testdata/extended.ts';
import { restartRequest } from '../../../../packages/hub-contract/src/plugins.ts';
import { Reader } from '../../../../backend/shared/lib/streamio.ts';
import { Op } from '../../../../backend/shared/proto/agentproto/index.ts';
import { checkGuarded, sleep, waitFor, type TestHub } from '../../../../backend/kernel/testing.ts';
import { INSTALL, PATH } from '../settings.ts';
import { fakeCodeServer, vscodeHub, type VSCodeHub, type VSCodeHubOptions } from '../../tests/fixtures/testdata/hub.ts';

const hubs: VSCodeHub[] = [];
afterEach(async () => {
  for (const c of hubs.splice(0)) await c.stop();
});
const newHub = async (o: VSCodeHubOptions = {}) => {
  const vc = await vscodeHub(o);
  hubs.push(vc);
  return vc;
};

const errorOf = async (res: Response) => ((await res.clone().json()) as { error: string }).error;

/** Waits until code-server is ready on the local machine. */
async function ready(vc: VSCodeHub): Promise<void> {
  expect((await vc.request('POST', '/api/m/local/code/start')).status).toBe(202);
  await waitFor('ready', () => vc.agent.headers.some((h) => h.action === 'start'));
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const s = (await (await vc.request('GET', '/api/m/local/code/status')).json()) as { ready: boolean };
    if (s.ready) return;
    await new Promise((r) => setTimeout(r, 0));
  }
  throw new Error('not ready');
}

test('routes follow the plugins.vscode.enabled switch', async () => {
  const vc = await newHub({ enabled: false });
  const paths: Array<[string, string]> = [
    ['GET', '/api/m/nope/code/status'],
    ['POST', '/api/m/nope/code/start'],
    ['POST', '/api/m/nope/code/stop'],
    ['POST', '/api/m/nope/bridge'],
    ['GET', '/m/nope/code/'],
    ['GET', '/m/nope/code'],
  ];
  const check = async (on: boolean) => {
    for (const [method, path] of paths) {
      const res = await vc.request(method, path, { body: method === 'POST' ? '{}' : undefined });
      expect(res.status === 404 && (await errorOf(res)) === 'plugin_disabled', `${method} ${path}`).toBe(!on);
    }
  };
  await check(false);
  expect(await errorOf(await vc.request('POST', '/api/m/local/code/stop'))).toBe('plugin_disabled');
  expect(vc.agent.headers).toHaveLength(0);
  expect(vc.audit.records().filter((r) => r.event === 'code_server.stop')).toHaveLength(0);
  await vc.enable(true);
  await check(true);
  await vc.enable(false);
  await check(false);
});

test('guards', async () => {
  const rw = await newHub();
  const asTestHub = (vc: VSCodeHub) =>
    ({
      hub: vc.hub,
      subjects: new Set(['vscode']),
      request: (method: string, path: string, o: { origin?: string; body?: string } = {}) =>
        vc.request(method, path, { body: o.body, headers: o.origin ? { Origin: o.origin } : {} }),
    }) as unknown as TestHub;
  const { problems, checked } = await checkGuarded(asTestHub(rw), { machine: 'local' });
  expect(problems).toEqual([]);
  expect(checked.sort()).toEqual([
    'ALL /m/:id/code',
    'ALL /m/:id/code/*',
    'POST /api/m/:id/bridge',
    'POST /api/m/:id/code/start',
    'POST /api/m/:id/code/stop',
  ]);
  expect((await rw.request('GET', '/api/m/local/code/status')).status).toBe(200);
  const stop = await rw.request('POST', '/api/m/local/code/stop');
  expect([stop.status, await stop.json()]).toEqual([200, { ok: true }]);
  expect(rw.audit.records().find((r) => r.event === 'code_server.stop')).toMatchObject({ machine: 'local', status: 200 });
});

// Turning plugins.vscode.enabled off ends open WebSockets and rejects new requests.
test('turning the switch off ends WebSockets and requests', async () => {
  const vc = await newHub();
  await ready(vc);
  const desktop = await vc.websocket('/m/local/code/stable', { desktop: true });
  await waitFor('open', () => vc.cs.sockets.size === 1);
  await vc.enable(false);
  await waitFor('closed', () => desktop.closed() !== null);
  expect(desktop.closed()).toEqual({ code: 1001, reason: 'VS Code turned off' });
  await waitFor('code-server closed', () => vc.cs.sockets.size === 0);
  expect(await errorOf(await vc.request('GET', '/m/local/code/x', { desktop: true }))).toBe('plugin_disabled');
  expect(vc.agent.headers.at(-1)?.action).toBe('release');
  await vc.enable(true);
  await ready(vc);
  expect(await (await vc.request('GET', '/m/local/code/x', { desktop: true })).text()).toBe('ok');
});

// Proxied requests and bridge commands in flight end immediately when the switch turns off.
test('turning the switch off ends requests and bridge commands in flight', async () => {
  const vc = await newHub();
  await ready(vc);
  const w = await vc.agents[0].open({ op: Op.Bridge });
  const r = new Reader(w.stream);
  expect(JSON.parse(await r.line(1 << 20))).toEqual({ ok: true });
  w.stream.write(JSON.stringify({ type: 'hello', id: 'w1', folders: ['/srv'] }) + '\n');
  const held = vc.request('GET', '/m/local/code/hold', { desktop: true });
  const command = vc.request('POST', '/api/m/local/bridge', {
    desktop: true,
    body: JSON.stringify({ cmd: 'openFile', path: '/srv/a', folder: '/srv' }),
  });
  expect(JSON.parse(await r.line(1 << 20))).toMatchObject({ cmd: 'openFile', type: 'command' }); // never acknowledged
  await waitFor('held', () => vc.cs.requests.filter((q) => q.path === '/hold').length === 1);
  const started = Date.now();
  await vc.enable(false);
  const [h, c] = await Promise.all([held, command]);
  expect([h.status, await errorOf(h)]).toEqual([502, 'code_server_unavailable']);
  expect([c.status, await errorOf(c)]).toEqual([503, 'plugin_unavailable']);
  expect(Date.now() - started).toBeLessThan(5000);
  w.stream.end();
});

// Preparing code-server ends when the switch turns off.
test('preparations end when the switch turns off', async () => {
  const vc = await newHub();
  let release!: () => void;
  vc.agent.hold = new Promise<void>((r) => (release = r));
  expect((await vc.request('POST', '/api/m/local/code/start', { desktop: true })).status).toBe(202);
  await waitFor('starting', () => vc.agent.headers.some((h) => h.action === 'start'));
  try {
    await vc.enable(false);
    expect(vc.agent.headers.map((h) => h.action).slice(-2)).toEqual(['start', 'release']);
    await vc.enable(true);
    const status = await vc.request('GET', '/api/m/local/code/status');
    expect(await status.json()).toMatchObject({ ready: false });
  } finally {
    release();
  }
  await ready(vc);
});

test('a restart releases the original socket before publishing a cold proxy, as does shutdown before the node disconnects', async () => {
  const vc = await vscodeHub();
  const runtime = vc.hub.plugins;
  const ack = Promise.withResolvers<void>();
  try {
    await ready(vc);
    const peer = vc.machines.get('local')!.live();
    const channel = await vc.websocket('/m/local/code/stable', { desktop: true });
    await waitFor('open', () => vc.cs.sockets.size === 1);
    vc.agent.releaseHold = ack.promise;
    expect(runtime.restart(restartRequest(runtime.document()))).toHaveProperty('restart');
    await waitFor('node received release', () => vc.agent.headers.at(-1)?.action === 'release');
    expect(channel.closed()?.code).toBe(1001);
    expect(runtime.document().restart?.phase).toBe('retiring');
    expect(await errorOf(await vc.request('GET', '/api/m/local/code/status'))).toBe('plugin_unavailable');
    ack.resolve();
    await runtime.idle();
    expect(runtime.document().hubRestartRequired).toBe(false);
    expect(vc.machines.get('local')!.live()).toBe(peer);
    expect(await (await vc.request('GET', '/api/m/local/code/status')).json()).toEqual({ phase: 'idle', ready: false });
    await ready(vc);
  } finally {
    ack.resolve();
    await vc.stop();
  }
  expect(vc.agent.headers.map((h) => h.action).filter((a) => a === 'release' || a === 'start')).toEqual([
    'start',
    'release',
    'start',
    'release',
  ]);
});

async function releaseFailure(timeout: boolean) {
  const vc = await newHub({ timing: { stopMs: timeout ? 50 : 5000 } });
  const runtime = vc.hub.plugins;
  const notices: unknown[] = [];
  const page = vc.hub.pages.connect(
    { send: (d) => void notices.push(JSON.parse(String(d))), buffered: 0, close() {} },
    { client: 'desktop', who: {} },
  );
  const ack = Promise.withResolvers<void>();
  try {
    await ready(vc);
    if (timeout) vc.agent.releaseHold = ack.promise;
    else vc.agent.stopFails = true;
    await vc.enable(false);
    expect(vc.agent.headers.at(-1)?.action).toBe('release');
    expect(runtime.document().hubRestartRequired).toBe(true);
    ack.resolve();
    await vc.enable(true);
    expect(runtime.document().plugins.find((p) => p.id === 'vscode')!.state).toEqual({ kind: 'blocked', by: 'hubRestart' });
    expect(await errorOf(await vc.request('POST', '/api/m/local/code/start'))).toBe('plugin_unavailable');
    expect(notices).not.toContainEqual(expect.objectContaining({ plugin: 'vscode', data: expect.objectContaining({ state: 'stopped' }) }));
  } finally {
    ack.resolve();
    await page.close?.(1000, '');
  }
}
test('a refused release prevents reuse for the rest of this boot', () => releaseFailure(false));
extended('a release timeout blocks reuse even if the acknowledgement arrives later', () => releaseFailure(true));

test('the install mode is the machine setting', async () => {
  const vc = await newHub();
  vc.agent.existing = true;
  vc.settings.set(INSTALL, 'local', 'existing');
  await ready(vc);
  expect(vc.agent.headers.map((h) => [h.action, h.bin])).toEqual([
    ['status', 'auto'],
    ['start', 'auto'],
  ]);
  vc.settings.set(PATH, '', '~/bin/code-server');
  await vc.request('POST', '/api/m/local/code/stop');
  vc.agent.headers.length = 0;
  await ready(vc);
  expect(vc.agent.headers[0]).toMatchObject({ action: 'status', bin: '~/bin/code-server' });
});

test('bridge commands', async () => {
  const vc = await newHub({ timing: { bridgeWindowMs: 80, bridgeGraceMs: 20, bridgePollMs: 5 } });
  // No window: code-server is prepared, then the command fails.
  const none = await vc.request('POST', '/api/m/local/bridge', { body: JSON.stringify({ cmd: 'gitGraph', repo: '/srv', folder: '/srv' }) });
  expect([none.status, await errorOf(none)]).toEqual([503, 'no_window']);
  expect(vc.agent.headers.some((h) => h.action === 'start')).toBe(true);
  // A window of the folder takes it.
  const w = await vc.agents[0].open({ op: Op.Bridge });
  const r = new Reader(w.stream);
  expect(JSON.parse(await r.line(1 << 20))).toEqual({ ok: true });
  w.stream.write(JSON.stringify({ type: 'hello', id: 'w1', folders: ['/srv'] }) + '\n');
  const answer = vc.request('POST', '/api/m/local/bridge', {
    body: JSON.stringify({ cmd: 'openFile', path: '/srv/a', folder: '/srv', window: '', fresh: false }),
  });
  const cmd = JSON.parse(await r.line(1 << 20)) as Record<string, unknown>;
  expect(cmd).toEqual({ cmd: 'openFile', path: '/srv/a', type: 'command', id: cmd.id });
  w.stream.write(JSON.stringify({ type: 'ack', id: cmd.id, ok: true }) + '\n');
  const res = await answer;
  expect([res.status, await res.json()]).toEqual([200, { ok: true, window: 'w1' }]);
  const records = vc.audit.records().filter((r) => r.event === 'bridge.command');
  expect(records.map((r) => [r.cmd, r.folder, r.status, r.error])).toEqual([
    ['gitGraph', '/srv', 503, 'no_window'],
    ['openFile', '/srv', 200, undefined],
  ]);
  const bad = await vc.request('POST', '/api/m/local/bridge', { body: '[1]' });
  expect([bad.status, await errorOf(bad)]).toEqual([400, 'bad_request']);
  w.stream.end();
});

test('POST /bridge abort or timeout ends only the HTTP wait while shared prepare(m) finishes, and replacement Machine starts fresh', async () => {
  const vc = await newHub({ timing: { bridgeCommandMs: 80, bridgeWindowMs: 25, bridgeGraceMs: 10, bridgePollMs: 5 } });
  const hold1 = Promise.withResolvers<void>();
  vc.agent.hold = hold1.promise;

  // Concurrent /code/start and /bridge deduplicate onto one prepare(m).
  const startRes = await vc.request('POST', '/api/m/local/code/start');
  expect(startRes.status).toBe(202);
  await waitFor('first start reached agent', () => vc.agent.headers.filter((h) => h.action === 'start').length === 1);

  const clientAbort = new AbortController();
  const abortedBridge = vc.request('POST', '/api/m/local/bridge', {
    body: JSON.stringify({ cmd: 'openFile', path: '/srv/a', folder: '/srv' }),
    signal: clientAbort.signal,
  });
  const timedOutBridge = vc.request('POST', '/api/m/local/bridge', {
    body: JSON.stringify({ cmd: 'openFile', path: '/srv/b', folder: '/srv' }),
  });

  // Abort one caller and let the other hit bridgeCommandMs timeout.
  clientAbort.abort(new Error('client disconnected'));
  const [abortedRes, timedOutRes] = await Promise.all([abortedBridge, timedOutBridge]);
  expect([abortedRes.status, await errorOf(abortedRes)]).toEqual([503, 'code_server_unavailable']);
  expect([timedOutRes.status, await errorOf(timedOutRes)]).toEqual([504, 'timeout']);

  // Still only one start RPC, and releasing hold completes preparation cleanly to ready: true.
  expect(vc.agent.headers.filter((h) => h.action === 'start')).toHaveLength(1);
  hold1.resolve();
  await waitFor('code-server ready after bridge abort/timeout', async () => {
    const s = (await (await vc.request('GET', '/api/m/local/code/status')).json()) as { ready: boolean };
    return s.ready;
  });

  // Replacement Machine instance with the same id does not reuse the retired Machine's prepare promise.
  await vc.machines.add({ id: 'box', label: 'box', target: 'box' });
  await waitFor('box ready', () => vc.machines.get('box')?.ready === true);
  const holdBox1 = Promise.withResolvers<void>();
  vc.agent.hold = holdBox1.promise;
  expect((await vc.request('POST', '/api/m/box/code/start')).status).toBe(202);
  await waitFor('box1 start', () => vc.agent.headers.filter((h) => h.action === 'start').length === 2);

  const removing = vc.machines.remove('box');
  holdBox1.resolve();
  await removing;

  const holdBox2 = Promise.withResolvers<void>();
  vc.agent.hold = holdBox2.promise;
  await vc.machines.add({ id: 'box', label: 'box', target: 'box' });
  await waitFor('box2 ready', () => vc.machines.get('box')?.ready === true);
  const bridgeBox2 = vc.request('POST', '/api/m/box/bridge', {
    body: JSON.stringify({ cmd: 'gitGraph', repo: '/srv', folder: '/srv' }),
  });
  await waitFor('box2 fresh start', () => vc.agent.headers.filter((h) => h.action === 'start').length === 3);
  holdBox2.resolve();
  const box2Res = await bridgeBox2;
  // Preparation completed on box2 before bridge.command timed out with no_window.
  expect([box2Res.status, await errorOf(box2Res)]).toEqual([503, 'no_window']);
});

// A code-server without connections or requests for --code-server-idle
// is released; an open WebSocket keeps it.
extended('idle code-servers are released', async () => {
  const vc = await newHub({ idle: 100 });
  await ready(vc);
  const ws = await vc.websocket('/m/local/code/stable');
  await sleep(200);
  expect(vc.agent.headers.some((h) => h.action === 'release')).toBe(false);
  ws.ch!.close(1000, '');
  await waitFor('released', () => vc.audit.records().some((r) => r.event === 'code_server.idle_stop' && r.machine === 'local'), 3000);
  expect(vc.agent.headers.some((h) => h.action === 'release')).toBe(true);
  const s = (await (await vc.request('GET', '/api/m/local/code/status')).json()) as { ready: boolean; phase: string };
  expect([s.ready, s.phase]).toEqual([false, 'idle']);
});

// Changing the pinned code-server version invalidates readiness without
// orphaning the running old code-server from idle release.
test('version override invalidation still releases idle code-server instead of orphaning it', async () => {
  let version = '9.9.9';
  const listeners = new Set<() => void>();
  const vc = await newHub({
    idle: 80,
    resolvePin: () => ({ version, sha256: {}, source: 'override' }),
    onDepsChange: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  });
  await ready(vc);
  const ws = await vc.websocket('/m/local/code/stable');
  // Override version while a WS is still connected, then close the WS.
  version = '9.10.0';
  for (const fn of listeners) fn();
  const st = (await (await vc.request('GET', '/api/m/local/code/status')).json()) as { ready: boolean; phase: string };
  expect(st).toEqual({ phase: 'idle', ready: false });
  ws.ch!.close(1000, '');
  await waitFor(
    'idle release after version override',
    () => vc.audit.records().some((r) => r.event === 'code_server.idle_stop' && r.machine === 'local'),
    2000,
  );
  expect(vc.agent.headers.some((h) => h.action === 'release')).toBe(true);
});

extended('the relay stops reading a backed-up socket until the browser drains', async () => {
  const server = fakeCodeServer(tempDir('vsc-'));
  const sock = connect(server.path);
  const ac = new AbortController();
  const received: string[] = [];
  // One more message will push the browser across the high-water mark.
  let buffered = HIGH_WATER;
  let drain!: () => void;
  try {
    await relay({
      sock,
      path: '/stable',
      headers: {},
      protocols: [],
      compress: false,
      handshakeMs: 5000,
      signal: ac.signal,
      ended() {},
      upgrade: (open) => {
        const channel = open({
          send(data) {
            received.push(String(data));
            buffered += data.length;
          },
          get buffered() {
            return buffered;
          },
          close() {},
        });
        drain = () => channel.drain?.();
        channel.message('first');
        return new Response(null);
      },
    });
    await waitFor('paused after the first echo', () => received.length === 1 && sock.isPaused());
    const ws = [...server.sockets][0]!;
    ws.send('second');
    await waitFor('unread bytes on the paused socket', () => sock.readableLength > 0);
    drain();
    expect(sock.isPaused()).toBe(true);
    expect(received).toEqual(['first']);
    buffered = 0;
    drain();
    await waitFor('the buffered message', () => received.length === 2);
    expect(received).toEqual(['first', 'second']);
  } finally {
    ac.abort();
    sock.destroy();
    server.stop();
  }
});
