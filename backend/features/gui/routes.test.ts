import { afterEach, describe, expect, test } from 'bun:test';
import { discard } from '#shared/lib/log.ts';
import { Access, type Grant, type Level } from '#kernel/access/index.ts';
import { channelPair, CloseCode, type ChannelOpen, type Message } from '#kernel/channel.ts';
import { createHub } from '#kernel/hub.ts';
import { Guard } from '#kernel/http/guard.ts';
import type { Machines } from '#kernel/machines/manager.ts';
import {
  agentDialer,
  checkGuarded,
  localSpec,
  memoryAudit,
  running,
  sshSpec,
  TEST_HOST,
  TEST_ORIGIN,
  testMachines,
  testPeer,
  waitFor,
  type RequestOptions,
  type TestHub,
} from '#kernel/testing.ts';
import { terminalsFeature } from '#features/terminals/hub.ts';
import { guiFeature, type GUIOptions } from './hub.ts';
import type { Shells } from './enable.ts';
import { FakeDisplay, testSettings } from './testing.ts';

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const s of stops.splice(0).reverse()) await s();
});

/** A hub with program windows (and terminals, wired as the host does)
 * over machines (local and m1 by default, not connected). */
function guiHub(o: { level?: Level; grants?: readonly Grant[]; machines?: Machines; gui?: GUIOptions } = {}) {
  const audit = memoryAudit();
  const settings = testSettings();
  const gui = guiFeature({ timing: { interruptPauseMs: 1, closeGraceMs: 30 }, ...o.gui });
  const terminals = terminalsFeature({ paneEnv: gui.paneEnv, onReady: gui.terminalReady });
  const machines = o.machines ?? testMachines([localSpec(), sshSpec('m1')]);
  const hub = createHub({
    guard: new Guard(),
    audit: audit.audit,
    access: new Access(o.grants ?? [{ subject: '*', tag: '*', level: o.level ?? 'admin' }]),
    logger: discard,
    machines,
    settings,
    features: [terminals, gui],
  });
  const request = (method: string, path: string, r: RequestOptions = {}) => {
    const host = r.host ?? TEST_HOST;
    const headers = new Headers(r.headers);
    headers.set('Host', host);
    if (r.origin) headers.set('Origin', r.origin);
    return hub.fetch(new Request(`https://${host}${path}`, { method, headers, body: r.body }), testPeer(r));
  };
  const t: TestHub & { mgr: () => NonNullable<ReturnType<typeof gui.manager>>; settings: Record<string, boolean> } = {
    hub: hub,
    settings: {},
    audit,
    request,
    mgr: () => gui.manager()!,
  };
  return { ...t, prefs: settings, machines };
}

/** Opens a browser window's WebSocket: what it gets, and how it closed. */
async function openWindow(t: ReturnType<typeof guiHub>, path: string) {
  const { a, b } = channelPair();
  const got: Message[] = [];
  let closed: [number, string] | undefined;
  b.adopt(() => ({ message: (m) => void got.push(m), close: (code, reason) => void (closed = [code, reason]) }));
  let compress: boolean | undefined;
  const res = await t.request('GET', path, {
    upgrade: (open: ChannelOpen, opts) => {
      compress = opts?.compress;
      a.adopt(open);
      return new Response(null);
    },
  });
  await new Promise((r) => setTimeout(r, 0));
  const events = () => got.filter((m) => typeof m === 'string').map((m) => JSON.parse(m as string) as Record<string, unknown>);
  return { res, got, events, closed: () => closed, compress: () => compress, send: (m: string) => b.send(m), close: () => b.close() };
}

describe('routes', () => {
  // Closing a program window needs the page's own Origin; "null"
  // (sandboxed frames, data: pages) and other sites are refused. It is
  // audited, and refused for a viewer.
  test('close', async () => {
    const t = guiHub();
    for (const [origin, status] of [
      ['null', 403],
      ['https://evil.example', 403],
      ['http://127.0.0.1:7780', 403],
      [TEST_ORIGIN, 204],
    ] as const) {
      const res = await t.request('POST', '/m/m1/gui/7/close', { origin });
      expect([origin, res.status]).toEqual([origin, status]);
    }
    expect(t.audit.records()).toEqual([expect.objectContaining({ event: 'gui.close', machine: 'm1', window: 7 })]);
    expect((await t.request('POST', '/m/nope/gui/7/close')).status).toBe(404);
    const bad = await t.request('POST', '/m/m1/gui/4294967296/close');
    expect([bad.status, ((await bad.json()) as { error: string }).error]).toEqual([400, 'bad_window']);
    const viewer = guiHub({ level: 'view' });
    const res = await viewer.request('POST', '/m/m1/gui/7/close', { origin: TEST_ORIGIN });
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([403, 'forbidden']);
  });

  test('states', async () => {
    const t = guiHub();
    const res = await t.request('GET', '/api/gui');
    expect([res.status, await res.text()]).toEqual([200, '[]']);
    t.mgr().display(t.machines.get('m1')!);
    expect(await (await t.request('GET', '/api/gui')).json()).toEqual([{ m: 'm1', phase: 'starting', windows: [] }]);
  });

  // The routes that change something are refused from other sites and for
  // a viewer.
  test('guards', async () => {
    const { problems, checked } = await checkGuarded(guiHub(), guiHub({ level: 'view' }), { machine: 'm1' });
    expect(problems).toEqual([]);
    expect(checked).toEqual(expect.arrayContaining(['POST /m/:id/gui/:win/close', 'POST /api/m/:id/gui/enable']));
  });

  // Each page starts from every machine's state.
  test('pages', async () => {
    const t = guiHub();
    t.mgr().display(t.machines.get('m1')!);
    const { a, b } = channelPair();
    const got: unknown[] = [];
    a.adopt((ch) => t.hub.pages.connect(ch, { client: 'remote', level: 'admin', who: {} }));
    b.adopt(() => ({ message: (m) => void got.push(JSON.parse(m as string)) }));
    await waitFor('the states', () => got.length > 0);
    expect(got).toEqual([{ t: 'gui', state: { m: 'm1', phase: 'starting', windows: [] } }]);
  });

  // A machine's program windows reach the users who may use them there:
  // the pages' states and GET /api/gui alike; a viewer, which may not use
  // program windows, and a phone, which shows none, get none.
  test("by the pages' grants and device class", async () => {
    const t = guiHub({
      grants: [
        { subject: 'owner', tag: '*', level: 'admin' },
        { subject: 'alice', tag: 'machine:m1', level: 'operate' },
        { subject: 'vic', tag: '*', level: 'view' },
      ],
    });
    t.mgr().display(t.machines.get('m1')!);
    t.mgr().display(t.machines.get('local')!);
    const page = async (user: string, deviceClass: 'desktop' | 'mobile' = 'desktop') => {
      const got: Array<Record<string, unknown>> = [];
      const { a, b } = channelPair();
      const res = await t.request('GET', '/ws', {
        user,
        deviceClass,
        upgrade: (open) => {
          b.adopt(open);
          return new Response(null);
        },
      });
      expect(res.status).toBe(200);
      a.adopt(() => ({ message: (m) => void got.push(JSON.parse(m as string) as Record<string, unknown>) }));
      return () => got.filter((m) => m.t === 'gui').map((m) => (m.state as { m: string }).m);
    };
    const alice = await page('alice');
    const vic = await page('vic');
    const owner = await page('owner');
    const phone = await page('owner', 'mobile');
    await waitFor('the states', () => owner().length === 2);
    expect([alice(), vic(), phone()]).toEqual([['m1'], [], []]);
    const listed = async (user: string) =>
      ((await (await t.request('GET', '/api/gui', { user })).json()) as Array<{ m: string }>).map((s) => s.m);
    expect(await listed('owner')).toEqual(expect.arrayContaining(['m1', 'local']));
    expect((await t.request('GET', '/api/gui', { user: 'alice' })).status).toBe(403);
    expect((await t.request('GET', '/api/gui', { user: 'vic' })).status).toBe(403);
  });
});

describe('browser windows', () => {
  /** A hub whose machine m1 has a display with window 7. */
  async function withWindow(level: Level = 'admin') {
    const disp = new FakeDisplay({});
    const machines = testMachines([sshSpec('m1')], { dial: agentDialer({ serve: disp.serve }) });
    const t = guiHub({ level, machines });
    stops.push(running(t.hub));
    const agent = await disp.attached();
    await agent.event({ ev: 'window', window: { id: 7, title: 'plot', w: 640, h: 480 } });
    await waitFor('the window', () => t.mgr().states()[0]?.windows.length === 1);
    return { t, disp, agent };
  }

  test('a window that does not exist', async () => {
    const t = guiHub();
    const w = await openWindow(t, '/m/m1/gui/7/ws');
    expect(w.res.status).toBe(200);
    expect(w.events()).toEqual([{ ev: 'gone', id: 7 }]);
    expect(w.closed()).toEqual([CloseCode.Normal, 'no such window']);
    expect((await t.request('GET', '/m/m1/gui/7/ws')).status).toBe(426);
    const bad = await t.request('GET', '/m/m1/gui/x/ws');
    expect([bad.status, ((await bad.json()) as { error: string }).error]).toEqual([400, 'bad_window']);
    expect((await t.request('GET', '/m/nope/gui/7/ws')).status).toBe(404);
  });

  // A browser window gets the window and its role, its commands reach
  // the agent as the hub builds them, frames reach it; leaving releases
  // the window. Opening is audited.
  test('viewing and input', async () => {
    const { t, agent } = await withWindow();
    const w = await openWindow(t, '/m/m1/gui/7/ws?video=vp8,avc1,BAD');
    expect(w.compress()).toBe(false);
    expect(w.events()).toEqual([
      { ev: 'window', window: { id: 7, title: 'plot', w: 640, h: 480 } },
      { ev: 'role', control: true },
    ]);
    expect(await agent.command(0)).toEqual({ cmd: 'watch', id: 7, codecs: ['avc1', 'vp8'] });
    expect(t.audit.records().find((r) => r.event === 'gui.open')).toMatchObject({ machine: 'm1', window: 7 });
    await agent.frame({ window: 7, layer: 7, x: 0, y: 0, w: 1, h: 1, enc: 2, seq: 1 });
    await waitFor('the frame', () => w.got.some((m) => typeof m !== 'string'));
    w.send(JSON.stringify({ cmd: 'ack', seq: 1 }));
    w.send(JSON.stringify({ cmd: 'pointer', id: 99, x: 3, y: 4, codecs: ['x'] }));
    w.send('not json');
    expect(await agent.command(1)).toEqual({ cmd: 'ack', id: 7, seq: 1 });
    expect(await agent.command(2)).toEqual({ cmd: 'pointer', id: 7, x: 3, y: 4 });
    w.close();
    expect(await agent.command(3)).toEqual({ cmd: 'release', id: 7 });
    expect(await agent.command(4)).toEqual({ cmd: 'unwatch', id: 7 });
  });

  // Closing the browser window closes the program window after a grace.
  test('closing', async () => {
    const { t, agent } = await withWindow();
    const w = await openWindow(t, '/m/m1/gui/7/ws');
    await agent.command(0);
    expect((await t.request('POST', '/m/m1/gui/7/close', { origin: TEST_ORIGIN })).status).toBe(204);
    w.close();
    expect(await agent.command(3)).toEqual({ cmd: 'close', id: 7 });
  });

  // A viewer's browser window views: no input, no control.
  // Program windows are no operation of a viewer: it is refused a window,
  // and the machine is told nothing.
  test('a viewer', async () => {
    const { t, agent } = await withWindow('view');
    const w = await openWindow(t, '/m/m1/gui/7/ws');
    expect(w.res.status).toBe(403);
    await new Promise((r) => setTimeout(r, 0));
    expect([w.got, agent.commands.length]).toEqual([[], 0]);
    const events = t.audit.records().map((r) => r.event);
    expect([events.includes('denied.access'), events.includes('gui.open')]).toEqual([true, false]);
  });

  // A message over the limit ends the connection.
  test('message too big', async () => {
    const { t, agent } = await withWindow();
    const w = await openWindow(t, '/m/m1/gui/7/ws');
    await agent.command(0);
    w.send('x'.repeat((64 << 10) + 1));
    await waitFor('the close', () => w.closed() !== undefined);
    expect(w.closed()![0]).toBe(CloseCode.TooBig);
    expect(await agent.command(2)).toEqual({ cmd: 'unwatch', id: 7 });
  });
});

describe('overrides and Switch now', () => {
  // Overrides change what a machine's display does for now, audited;
  // anything but the three members, or a GPU that is no UUID, is refused;
  // Switch now needs the display attached; a viewer may do neither.
  test('routes', async () => {
    const disp = new FakeDisplay();
    const machines = testMachines([sshSpec('m1')], { dial: agentDialer({ serve: disp.serve }) });
    const t = guiHub({ machines });
    stops.push(running(t.hub));
    await waitFor('the display', () => t.mgr().states()[0]?.phase === 'ready');
    const post = async (path: string, body?: string) => {
      const res = await t.request('POST', `/api/m/m1/gui/${path}`, { origin: TEST_ORIGIN, body });
      return [res.status, (await res.json()) as Record<string, unknown>] as const;
    };
    const [status, st] = await post('override', '{"noGPU":true,"blockedGPUs":["GPU-aaaaaaaa"]}');
    expect([status, st.overrides]).toEqual([200, { no_gpu: true, blocked: ['GPU-aaaaaaaa'] }]);
    expect(t.audit.records().find((r) => r.event === 'gui.override')).toMatchObject({
      machine: 'm1',
      noGPU: true,
      blockedGPUs: 'GPU-aaaaaaaa',
    });
    for (const bad of ['{"blockedGPUs":["0"]}', '{"other":1}', '{"paused":"yes"}', '['])
      expect([bad, (await post('override', bad))[0]]).toEqual([bad, 400]);
    expect((await post('restart'))[0]).toBe(200);
    expect(t.audit.records().find((r) => r.event === 'gui.restart')).toMatchObject({ machine: 'm1', status: 200 });
    t.prefs.set('gui.enabled', 'm1', false);
    expect(await post('restart')).toEqual([409, expect.objectContaining({ error: 'not_ready' })]);

    const viewer = guiHub({ level: 'view', machines: testMachines([sshSpec('m1')]) });
    const res = await viewer.request('POST', '/api/m/m1/gui/override', { origin: TEST_ORIGIN, body: '{"paused":true}' });
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([403, 'forbidden']);
  });
});

describe('enable', () => {
  const idle = (pid: number): Shells => ({
    all: () => ['t1'],
    shell: async () => ({ pid, idle: true }),
    send: async () => {},
  });

  test('refusals', async () => {
    let shells: Shells | undefined;
    const disp = new FakeDisplay();
    const machines = testMachines([sshSpec('m1')], { dial: agentDialer({ serve: disp.serve }) });
    const t = guiHub({ machines, gui: { shells: () => shells } });
    const post = async (body?: string) => {
      const res = await t.request('POST', '/api/m/m1/gui/enable', { origin: TEST_ORIGIN, body });
      return [res.status, ((await res.json()) as { error: string }).error];
    };
    expect(await post('{}')).toEqual([409, 'no_terminals']);
    shells = idle(11);
    expect(await post('{"terminals": "x"}')).toEqual([400, 'invalid']);
    expect(await post('{"terminals": null}')).toEqual([400, 'invalid']);
    expect(await post('null')).toEqual([400, 'invalid']);
    expect(await post('{')).toEqual([400, 'invalid']);
    expect(await post('x'.repeat((64 << 10) + 1))).toEqual([400, 'invalid']);
    expect(await post()).toEqual([409, 'not_ready']);
    t.prefs.set('gui.enabled', 'm1', false);
    expect(await post('{"terminals": []}')).toEqual([409, 'off']);
    expect(t.audit.records()).toEqual([]);
  });

  test('types and audits', async () => {
    const disp = new FakeDisplay();
    disp.procs = [{ pid: 11, comm: 'bash' }];
    const machines = testMachines([sshSpec('m1')], { dial: agentDialer({ serve: disp.serve }) });
    const sent: string[] = [];
    const shells: Shells = { ...idle(11), send: async (_id, text) => void sent.push(text) };
    const t = guiHub({ machines, gui: { shells: () => shells } });
    stops.push(running(t.hub));
    await disp.attached();
    await waitFor('the display', () => t.mgr().states()[0]?.phase === 'ready');
    const res = await t.request('POST', '/api/m/m1/gui/enable', { origin: TEST_ORIGIN, body: '{"terminals":["t1"]}' });
    expect([res.status, await res.json()]).toEqual([
      200,
      { enabled: 1, already: 0, busy: [], typed: ['t1'], failed: [], command: " export DISPLAY=':20' XAUTHORITY='/h/xauth'" },
    ]);
    expect(sent).toEqual(['\x03', " export DISPLAY=':20' XAUTHORITY='/h/xauth'\r"]);
    expect(t.audit.records().find((r) => r.event === 'gui.enable')).toMatchObject({ machine: 'm1', typed: ['t1'], busy: [], failed: [] });

    // The agent cannot be asked: transport, audited with the error.
    disp.failing.set('shells', 'boom');
    const failed = await t.request('POST', '/api/m/m1/gui/enable', { origin: TEST_ORIGIN });
    expect([failed.status, ((await failed.json()) as { error: string }).error]).toEqual([502, 'transport']);
    expect(
      t.audit
        .records()
        .filter((r) => r.event === 'gui.enable')
        .at(-1),
    ).toMatchObject({ error: 'agent gui: boom', typed: [] });
  });
});
