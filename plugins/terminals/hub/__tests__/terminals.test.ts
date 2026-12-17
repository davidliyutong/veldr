import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { testHub, testMachines, sshSpec, waitFor } from '../../../../backend/kernel/testing.ts';
import { Agents, type AgentHost } from '../agents.ts';
import { terminalsFeature } from '../index.ts';
import { hcInventory } from '../lifecycle.ts';
import { FrameKind } from '../../../../packages/hub-contract/src/terminal.ts';
import type { Rec } from '../records.ts';
import { shells } from '../shells.ts';
import { errKind, rig, type Rig } from '../../tests/fixtures/testing.ts';

const rigs: Rig[] = [];
const start = async (o: Parameters<typeof rig>[0] = {}) => {
  const r = await rig(o);
  rigs.push(r);
  return r;
};
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.stop();
});

const kind = (m: Record<string, unknown>) => errKind(m);

describe('protocol', () => {
  test('subscribe, calls, streams, credit, a lost core', async () => {
    const r = await start();
    const core = r.sim.core!;
    const c = await r.client();
    c.send({ t: 'sub', m: 'nope' }); // unknown machines are ignored
    c.send({ t: 'sub', m: 'x' });
    expect(await c.until('backend')).toMatchObject({
      m: 'x',
      state: 'starting',
    });
    expect(await c.until('backend')).toMatchObject({
      state: 'ready',
      version: '9.9.9',
    });
    const snap = await c.until('snapshot');
    expect(snap.terminals).toEqual([{ address: 't1', state: 'live', cols: 80, rows: 24, future_field: 7 }]);
    expect(await c.until('event')).toMatchObject({
      type: 'status',
      terminal: 't1',
    });

    // Calls: allowed ones pass with their errors, the rest is refused.
    expect((await c.call(1, 'terminal.list')).result).toBeTruthy();
    expect(kind(await c.call(2, 'terminal.kill', { terminal: 't9' }))).toBe('not_found');
    const refused = [
      ['machine.exec', { argv: ['id'] }],
      ['file.read', { path: '/etc/passwd' }],
      ['server.stop', undefined],
      ['terminal.attach', undefined],
      ['terminal.read', { terminal: 't1', on: 'other' }],
    ] as const;
    for (const [i, [method, params]] of refused.entries())
      expect([method, kind(await c.call(10 + i, method, params))]).toEqual([method, 'refused']);
    expect(kind(await c.call(20, 'terminal.list', undefined, 'y'))).toBe('unavailable');
    const audit = r.tc.audit.text();
    expect(audit).toContain('"denied.term"');
    expect(audit).toContain('"machine.exec"');
    expect(audit).toContain('"event":"terminal.kill"');
    expect(r.tc.audit.records()).toContainEqual(
      expect.objectContaining({
        event: 'denied.term',
        method: 'terminal.read',
        param: 'on',
      }),
    );
    // Interrupting and keeping terminals are audited like killing them.
    for (const [i, method] of ['terminal.interrupt', 'terminal.keep'].entries()) {
      expect((await c.call(30 + i, method, { terminal: 't1' })).result).toBeTruthy();
      expect(r.tc.audit.records()).toContainEqual(
        expect.objectContaining({
          event: method,
          terminal: 't1',
          machine: 'x',
        }),
      );
    }

    // A stream: the reply, then output; input, credit and size reach the core.
    c.send({ t: 'attach', rid: 3, m: 'x', terminal: 't1', cols: 90, rows: 20 });
    const at = await c.until('attached');
    expect(at).toMatchObject({
      rid: 3,
      observe: false,
      automatic: true,
      cols: 100,
      terminal: 't1',
    });
    const sid = at.s as number;
    expect(await c.next()).toEqual({
      bin: sid,
      kind: FrameKind.Data,
      data: 'paint',
    });
    c.bin(sid, FrameKind.Data, 'ls\r');
    expect((await c.until('bin')).data).toBe('echo:ls\r');
    c.bin(sid, FrameKind.Automatic, '\x1b[?1;2c');
    await core.waitFor('6:\x1b[?1;2c');
    c.send({ t: 'ack', s: sid, n: 5 });
    await core.waitFor('1:\x05\x00\x00\x00');
    // Credit is returned for output the client was sent, no more: of 13
    // bytes ("paint", "echo:ls\r") 8 are left, and then none.
    c.send({ t: 'ack', s: sid, n: 1000 });
    await core.waitFor('1:\x08\x00\x00\x00');
    c.send({ t: 'ack', s: sid, n: 50 });
    c.send({ t: 'resize', s: sid, cols: 120, rows: 40 });
    await core.waitFor('3:\x78\x00\x28\x00');
    expect(core.seen('1:\xe8\x03') || core.seen('1:2\x00')).toBe(false);
    c.send({ t: 'focus', s: sid, focused: true });
    await core.waitFor('4:\x01');
    c.send({ t: 'facts', s: sid, display: { bg: '#101010', extra: 1 } });
    await core.waitFor('5:{"bg":"#101010"}');
    // The terminal's last viewer detaches: the program is told its focus is
    // gone, and the stream stays at the core, so that the terminal keeps
    // its size while no page shows it.
    c.send({ t: 'detach', s: sid });
    await core.waitFor('4:\x00');

    c.send({
      t: 'attach',
      rid: 4,
      m: 'x',
      terminal: 't404',
      cols: 80,
      rows: 24,
    });
    expect(await c.until('res')).toMatchObject({
      rid: 4,
      error: { kind: 'not_found' },
    });
    expect(core.seen('2:')).toBe(false);
    // A program that ends closes its stream with how. The terminal's new
    // viewer attached, the kept stream ends.
    c.send({
      t: 'attach',
      rid: 5,
      m: 'x',
      terminal: 't1',
      cols: 80,
      rows: 24,
      history: 1,
    });
    await core.waitFor('2:');
    expect(await c.until('closed')).toMatchObject({
      reason: 'exited',
      exit_code: 0,
      signal: null,
    });

    // A later client gets the terminals with the events applied.
    const c2 = await r.client();
    c2.send({ t: 'sub', m: 'x' });
    const t1 = ((await c2.until('snapshot')).terminals as Record<string, unknown>[])[0];
    expect(t1).toMatchObject({
      status: { state: 'working' },
      reported: true,
      future_field: 7,
    });

    // The core goes away: open streams end, the backend reports it and
    // comes back when the core answers again.
    c.send({ t: 'attach', rid: 6, m: 'x', terminal: 't1', cols: 80, rows: 24 });
    await c.until('attached');
    core.drop();
    let sawClosed = false;
    let sawError = false;
    while (!sawClosed || !sawError) {
      const m = await c.next();
      if (m.t === 'closed') sawClosed = m.reason === 'disconnected';
      if (m.t === 'backend') sawError ||= m.state === 'error' && m.code === 'disconnected';
    }
    r.feature.existing('x')!.wakeUp();
    while ((await c.until('backend')).state !== 'ready');
    await c.until('snapshot');
    expect(r.machines.get('x')!.state().hc).toEqual({
      state: 'ready',
      version: '9.9.9',
      kind: 'herdr-core',
    });
  });

  test('messages of the wrong types are ignored', async () => {
    const r = await start();
    const c = await r.client();
    await c.ready();
    for (const bad of [
      '{"t":"ping","rid":"1"}',
      '{"t":"ping","rid":1.5}',
      '[1]',
      'nope',
      '{"t":"call","rid":1,"m":"x","method":"terminal.list","observe":1}',
    ])
      c.sendRaw(bad);
    c.sendRaw('{"t":"ping","rid":7,"future":{}}');
    const seen: Array<Record<string, unknown>> = [];
    for (;;) {
      const m = await c.next();
      if (m.t === 'pong') {
        expect(m).toEqual({ t: 'pong', rid: 7 });
        break;
      }
      seen.push(m);
    }
    expect(seen.filter((m) => m.t === 'res')).toEqual([]);
    expect(r.sim.core!.calls.some((x) => x.method === 'terminal.list')).toBe(false);
  });

  test('an explicit observe attachment accepts no input', async () => {
    const r = await start();
    const core = r.sim.core!;
    const c = await r.client();
    await c.ready();
    // A watcher's attach observes, without display facts: the terminal's
    // size comes in the stream, and nothing it sends reaches the program.
    const b = r.backend();
    b.agents.apply({ terminal: 't1', agent: 'claude', status: 'done' });
    c.send({
      t: 'attach',
      rid: 3,
      m: 'x',
      terminal: 't1',
      cols: 80,
      rows: 24,
      observe: true,
      display: { bg: '#101010' },
    });
    const at = await c.until('attached');
    expect(at.observe).toBe(true);
    await core.waitFor('"observe":true');
    expect(core.calls.find((x) => x.method === 'terminal.attach')!.raw).not.toContain('"display"');
    expect(await c.next()).toMatchObject({
      kind: FrameKind.Resize,
      data: '\x64\x00\x1e\x00',
    });
    expect((await c.next()).data).toBe('paint');
    const sid = at.s as number;
    c.bin(sid, FrameKind.Data, 'rm -rf\r');
    c.send({ t: 'resize', s: sid, cols: 10, rows: 10 });
    c.send({ t: 'focus', s: sid, focused: true });
    c.send({ t: 'facts', s: sid, display: { bg: '#202020' } });
    // Credit only for the 5 bytes of output sent.
    c.send({ t: 'ack', s: sid, n: 500 });
    await core.waitFor('1:\x05\x00\x00\x00');
    for (const w of ['rm -rf', '3:', '4:', '5:', '1:\xf4\x01']) expect([w, core.seen(w)]).toEqual([w, false]);
    // A watcher looking at a finished turn does not mark it seen.
    expect(b.agents.get('t1')?.status).toBe('done');
  });

  test('without a terminal core', async () => {
    // None on the machine and none in this build.
    const r = await start({
      sim: (s) => ((s.digest = ''), (s.running = false)),
    });
    const c = await r.client();
    c.send({ t: 'sub', m: 'x' });
    let m;
    while ((m = await c.until('backend')).state !== 'error');
    expect(m.code).toBe('not_bundled');
    expect(kind(await c.call(1, 'terminal.list'))).toBe('unavailable');
  });

  test('installs and starts the build’s terminal core', async () => {
    const exe = Buffer.from('#!/bin/sh\n');
    const digest = createHash('sha256').update(exe).digest('hex');
    const r = await start({
      sim: (s) => ((s.digest = 'old'), (s.running = false)),
      options: { hc: async () => ({ gz: gzipSync(exe), digest }) },
    });
    const c = await r.client();
    await c.ready();
    expect(r.sim.digest).toBe(digest);
    expect(r.sim.actions).toEqual(['status', 'install', 'start']);
    expect(r.tc.audit.records().map((x) => x.event)).toEqual(expect.arrayContaining(['term.install', 'term.start']));
  });
});

test('an earlier node reporting a running core without its kind keeps the original executable until an explicit restart', async () => {
  const r = await start({
    sim: (s) => {
      s.digest = 'old';
      s.embedded = 'e'.repeat(64);
      s.running = true;
    },
    options: { embeddedHC: async () => 'e'.repeat(64) },
  });
  await (await r.client()).ready();
  expect(r.sim.actions).toEqual(['status']);
  expect(r.sim.digest).toBe('old');
  expect((await r.tc.request('POST', '/api/m/x/hc/restart')).status).toBe(200);
  expect(r.sim.digest).toBe('e'.repeat(64));
  expect(r.sim.actions.filter((action) => action !== 'status')).toEqual(['install-embedded', 'restart']);
});

// A machine build that carries its herdr-core (the TypeScript machine
// executable) installs that one, from its own copy: the hub uploads
// nothing, also when it carries one for the platform.
test('a machine build that carries herdr-core installs and runs its own', async () => {
  const exe = Buffer.from('#!/bin/sh\n');
  const digest = createHash('sha256').update(exe).digest('hex');
  const r = await start({
    sim: (s) => ((s.digest = 'old'), (s.embedded = 'e'.repeat(64)), (s.running = false)),
    options: { hc: async () => ({ gz: gzipSync(exe), digest }) },
  });
  const c = await r.client();
  await c.ready();
  expect(r.sim.digest).toBe('e'.repeat(64));
  expect(r.sim.actions).toEqual(['status', 'install-embedded', 'start']);
});

// The core's release recorded which herdr-core each platform's build
// carries: a machine build that carries another is not run.
test('a machine build whose herdr-core the release did not record is refused', async () => {
  const r = await start({
    sim: (s) => ((s.digest = ''), (s.embedded = 'e'.repeat(64)), (s.running = false)),
    options: { embeddedHC: async () => 'f'.repeat(64) },
  });
  const c = await r.client();
  c.send({ t: 'sub', m: 'x' });
  let m;
  while ((m = await c.until('backend')).state !== 'error');
  expect(m.code).toBe('install_failed');
  expect(r.sim.actions).not.toContain('install-embedded');
  // The recorded one runs.
  const ok = await start({
    sim: (s) => ((s.digest = ''), (s.embedded = 'e'.repeat(64)), (s.running = false)),
    options: { embeddedHC: async () => 'e'.repeat(64) },
  });
  await (await ok.client()).ready();
  expect(ok.sim.actions).toContain('install-embedded');
});

// The terminal core is stopped, started and restarted from the UI. A
// stopped core stays stopped while a client is subscribed (code stopped)
// until it is started again; the machine's state shows the backend's, and
// every action is audited.
test('the terminal core’s lifecycle from the UI', async () => {
  const r = await start();
  const c = await r.client();
  await c.ready();
  const mc = r.machines.get('x')!;
  await waitFor('the machine state', () => mc.state().hc?.state === 'ready' && mc.state().hc?.version === '9.9.9');
  const json = async (res: Response) => [res.status, await res.json()] as const;
  expect(await json(await r.tc.request('GET', '/api/m/x/hc'))).toEqual([
    200,
    expect.objectContaining({ running: true, version: '9.9.9', digest: 'd1' }),
  ]);
  expect(await json(await r.tc.request('GET', '/api/m/x/privacy'))).toEqual([200, r.sim.privacy]);
  expect((await r.tc.request('GET', '/api/m/nope/hc')).status).toBe(404);

  // Stop: the core goes away and the backend does not start another.
  expect(await json(await r.tc.request('POST', '/api/m/x/hc/stop'))).toEqual([200, expect.objectContaining({ running: false })]);
  while ((await c.until('backend')).code !== 'stopped');
  await waitFor('stopped in the machine state', () => mc.state().hc?.code === 'stopped');

  // Start: the backend connects again.
  expect(await json(await r.tc.request('POST', '/api/m/x/hc/start'))).toEqual([200, expect.objectContaining({ running: true })]);
  while ((await c.until('backend')).state !== 'ready');
  expect(await json(await r.tc.request('POST', '/api/m/x/hc/restart'))).toEqual([200, expect.objectContaining({ running: true })]);
  expect((await r.tc.request('POST', '/api/m/x/hc/explode')).status).toBe(404);
  const events = r.tc.audit.records().map((x) => x.event);
  for (const e of ['hc.stop', 'hc.start', 'hc.restart', 'term.restart']) expect([e, events.includes(e)]).toEqual([e, true]);

  // An agent that fails: the code, audited.
  r.sim.digest = '';
  r.sim.running = false;
  expect(await json(await r.tc.request('POST', '/api/m/x/hc/start'))).toEqual([502, expect.objectContaining({ error: 'not_bundled' })]);
  expect(r.tc.audit.records().at(-1)).toMatchObject({
    event: 'hc.start',
    machine: 'x',
    error: 'not_bundled',
  });
});

test('inventory requests uncached status', async () => {
  const r = await start();
  const route = '/api/m/x/hc?inventory=1';
  const response = await r.tc.request('GET', route);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(r.agent().headers.at(-1)).toMatchObject({
    action: 'status',
    hc_inventory: true,
  });
});

test('offline machine and missing WebSocket upgrade', async () => {
  const machines = testMachines([sshSpec('x')]);
  const rw = testHub({ features: [terminalsFeature()], machines });
  // An offline machine.
  expect(await (await rw.request('GET', '/api/m/x/hc')).json()).toMatchObject({
    error: 'machine_offline',
  });
  expect((await rw.request('GET', '/api/m/x/privacy')).status).toBe(409);
  // Read-only inventory marks an offline machine explicitly unknown ('offline') and starts nothing.
  const offlineMachine = machines.get('x')!;
  expect(await hcInventory(offlineMachine, AbortSignal.timeout(5000), 5000)).toEqual({
    instance: '',
    host: '',
    state: 'unknown',
    reason: 'offline',
  });
  // Not a WebSocket.
  expect((await rw.request('GET', '/api/v1/term')).status).toBe(426);
});

// New terminals get the machine's virtual display: its variables replace
// the client's, the rest of the client's environment stays, and the audit
// log names them. Malformed environments are refused.
test('terminal.run gets the display', async () => {
  let display: Record<string, string> | undefined = {
    DISPLAY: ':20',
    XAUTHORITY: '/home/u/.veldr/run/xauth',
  };
  const r = await start({ options: { paneEnv: () => display } });
  const core = r.sim.core!;
  const c = await r.client();
  await c.ready();
  const run = await c.call(1, 'terminal.run', {
    argv: ['sh'],
    cwd: '/srv/api',
    env: { DISPLAY: ':0', TOKEN: 's3cret' },
  });
  expect(run.error).toBeUndefined();
  const last = () => core.calls.filter((x) => x.method === 'terminal.run').at(-1)!.params as Record<string, unknown>;
  expect(last().env).toEqual({
    DISPLAY: ':20',
    TOKEN: 's3cret',
    XAUTHORITY: '/home/u/.veldr/run/xauth',
  });
  // The audit entry names the variables added and those the client gave,
  // with its working directory, but no values.
  expect(r.tc.audit.records()).toContainEqual(
    expect.objectContaining({
      event: 'terminal.run',
      env: ['DISPLAY', 'XAUTHORITY'],
      client_env: ['DISPLAY', 'TOKEN'],
      cwd: '/srv/api',
      argv: ['sh'],
    }),
  );
  expect(r.tc.audit.text()).not.toContain('s3cret');
  expect(kind(await c.call(2, 'terminal.run', { env: 'DISPLAY=:0' }))).toBe('usage');
  // Without a display nothing is added.
  display = undefined;
  await c.call(3, 'terminal.run', { argv: ['sh'] });
  expect('env' in last()).toBe(false);
});

// A pane asked for on a GPU (hub-only gpu, a UUID): the display's
// variables are asked for with it, it does not reach the terminal core,
// and the audit log names it; anything but a UUID is refused.
test('terminal.run on a GPU', async () => {
  const asked: Array<string | undefined> = [];
  const r = await start({
    options: {
      paneEnv: (_m, o) => (asked.push(o?.gpu), { DISPLAY: ':20', GPUPICK_DEFAULT: o?.gpu ?? '' }),
    },
  });
  const core = r.sim.core!;
  const c = await r.client();
  await c.ready();
  expect(
    (
      await c.call(1, 'terminal.run', {
        argv: ['sh'],
        gpu: 'GPU-46f915f8-3cfa',
      })
    ).error,
  ).toBeUndefined();
  const params = core.calls.filter((x) => x.method === 'terminal.run').at(-1)!.params as Record<string, unknown>;
  expect(params.gpu).toBeUndefined();
  expect(params.env).toEqual({
    DISPLAY: ':20',
    GPUPICK_DEFAULT: 'GPU-46f915f8-3cfa',
  });
  expect(asked).toEqual(['GPU-46f915f8-3cfa']);
  expect(r.tc.audit.records()).toContainEqual(
    expect.objectContaining({
      event: 'terminal.run',
      gpu: 'GPU-46f915f8-3cfa',
    }),
  );
  for (const gpu of ['0', 'GPU-x', 7]) expect(kind(await c.call(2, 'terminal.run', { gpu }))).toBe('usage');
});

// New terminals of an ssh machine get the variables of its agent's ssh
// session: what the client gave stays, the audit log names the ones added,
// the setting turns them off, and clients do not see the session in the
// machine's state.
test('terminal.run gets the ssh session', async () => {
  const settings = { 'terminal.sshEnv': true };
  let display: Record<string, string> | undefined;
  const r = await start({
    ssh: '10.0.0.2 51000 10.0.0.9 22',
    settings,
    options: { paneEnv: () => display },
  });
  const core = r.sim.core!;
  const c = await r.client();
  await c.ready();
  const last = () => core.calls.filter((x) => x.method === 'terminal.run').at(-1)!.params as Record<string, unknown>;
  expect((await c.call(1, 'terminal.run', { argv: ['sh'] })).error).toBeUndefined();
  expect(last().env).toEqual({
    SSH_CONNECTION: '10.0.0.2 51000 10.0.0.9 22',
    SSH_CLIENT: '10.0.0.2 51000 22',
  });
  expect(r.tc.audit.records().at(-1)).toMatchObject({
    env: ['SSH_CLIENT', 'SSH_CONNECTION'],
  });
  expect(r.tc.audit.text()).not.toContain('51000');
  // The client's own value stays, and the display's variables come too.
  display = { DISPLAY: ':20' };
  await c.call(2, 'terminal.run', {
    argv: ['sh'],
    env: { SSH_CONNECTION: 'mine' },
  });
  expect(last().env).toEqual({
    SSH_CONNECTION: 'mine',
    SSH_CLIENT: '10.0.0.2 51000 22',
    DISPLAY: ':20',
  });
  expect(r.tc.audit.records().at(-1)).toMatchObject({
    env: ['DISPLAY', 'SSH_CLIENT'],
  });
  display = undefined;
  // Clients see the machine, not its ssh session.
  expect(JSON.stringify(r.machines.get('x')!.state())).not.toContain('51000');
  // Off for this machine: nothing is added.
  r.tc.settings['terminal.sshEnv'] = false;
  await c.call(3, 'terminal.run', { argv: ['sh'] });
  expect('env' in last()).toBe(false);
});

// Program windows read each terminal's record now and type as a viewer of
// the terminal's own size.
test('shells', async () => {
  const r = await start();
  const core = r.sim.core!;
  expect(r.feature.shells('x')).toBeUndefined();
  const c = await r.client();
  await c.ready();
  const sh = r.feature.shells('x')!;
  expect(sh.all()).toEqual(['t1']);
  expect(await sh.shell('t1')).toEqual({ pid: 42, idle: true });
  await sh.send('t1', 'echo typed\r');
  await core.waitFor('0:echo typed\r');
  await core.waitFor('"resumed":true');
  await core.waitFor('"cols":80,"rows":24');
  expect(shells(r.backend()).all()).toEqual(['t1']);
});

describe('agents', () => {
  // Detected agents reach the terminal records, the subscribers (an
  // "agent" event) and /ws (agent messages, with the terminal's address).
  // A turn that ended is seen, and reported idle, when a client has the
  // terminal focused, then or later.
  test('records, events and /ws', async () => {
    const r = await start();
    const c = await r.client();
    await c.ready();
    const b = r.backend();
    const from = Date.now();
    b.agents.apply({ terminal: 't1', agent: 'claude', status: 'working' });
    const began = (await c.agentData()).agent_status_ms as number;
    // The machine's events carry no time: the hub's clock says when the
    // status began.
    expect([began >= from, began <= Date.now()]).toEqual([true, true]);
    // A later subscriber finds it in the record.
    const c2 = await r.client();
    c2.send({ t: 'sub', m: 'x' });
    expect(((await c2.until('snapshot')).terminals as object[])[0]).toMatchObject({
      agent: 'claude',
      agent_status: 'working',
      agent_status_ms: began,
    });
    b.agents.apply({ terminal: 't1', agent: 'claude', status: 'done' });
    expect((await c.agentData()).agent_status).toBe('done');
    // Focusing the terminal sees it.
    c.send({ t: 'attach', rid: 1, m: 'x', terminal: 't1', cols: 80, rows: 24 });
    const sid = (await c.until('attached')).s;
    c.send({ t: 'focus', s: sid, focused: true });
    expect((await c.agentData()).agent_status).toBe('idle');
    // While it has the focus, a turn that ends is seen at once.
    b.agents.apply({ terminal: 't1', agent: 'claude', status: 'working' });
    await c.agentData();
    b.agents.apply({ terminal: 't1', agent: 'claude', status: 'done' });
    expect((await c.agentData()).agent_status).toBe('idle');
    b.agents.apply({ terminal: 't1', agent: '', status: '' });
    expect((await c.agentData()).agent).toBeNull();
    b.agents.apply({ terminal: 't1', agent: '', status: '' }); // nothing to clear: no event
    expect(r.ws.length).toBe(6);
    expect(r.ws[0]).toEqual({
      agent: 'claude',
      agent_status: 'working',
      agent_status_ms: began,
      display_agent: 'claude',
      terminal: 't1',
      title: '',
    });
    expect(r.ws[1]).toMatchObject({ agent_status: 'done' });
    expect(r.ws[5]).toMatchObject({ agent: null, agent_status_ms: null });
  });

  // Since when a terminal's agent has its status, by the hub's clock
  // (agent_status_ms, in the record, the agent event and /ws): it moves
  // with the agent or its status, never with its session alone or a client
  // seeing an ended turn; an agent detected again after a switch with the
  // status the clients were told of keeps its time.
  test('since when an agent has its status', () => {
    let clock = 1000;
    const rec: Rec = { address: 't1', state: 'live', cols: 80, rows: 24 };
    const events: Record<string, unknown>[] = [];
    const ws: Record<string, unknown>[] = [];
    const host: AgentHost = {
      id: 'x',
      record: (addr) => (addr === 't1' ? rec : undefined),
      isHidden: () => false,
      focused: () => false,
      label: () => {},
      broadcast: (m) => void events.push((m as { data: Record<string, unknown> }).data),
      notify: (d) => void ws.push(d as Record<string, unknown>),
    };
    const agents = new Agents(host, { now: () => clock });
    const S1 = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
    /** The status and its time in the record, the last agent event and the last /ws message. */
    const now = () => [rec.agent_status, rec.agent_status_ms, events.at(-1)?.agent_status_ms, ws.at(-1)?.agent_status_ms];
    const ev = (status: string, o: object = {}) => ({
      terminal: 't1',
      agent: 'claude',
      status,
      ...o,
    });

    agents.apply(ev('working'));
    expect(now()).toEqual(['working', 1000, 1000, 1000]);
    clock = 2000;
    agents.apply(ev('working', { session: S1, session_source: 'pid' }));
    expect([events.at(-1)?.agent_session, ws.length]).toEqual([S1, 1]);
    expect(now()).toEqual(['working', 1000, 1000, 1000]);
    clock = 3000;
    agents.apply(ev('blocked', { session: S1, session_source: 'pid' }));
    expect(now()).toEqual(['blocked', 3000, 3000, 3000]);
    clock = 4000;
    agents.apply(ev('done', { session: S1, session_source: 'pid' }));
    expect(now()).toEqual(['done', 4000, 4000, 4000]);
    clock = 5000;
    agents.seen('t1');
    expect(now()).toEqual(['idle', 4000, 4000, 4000]);
    clock = 6000;
    agents.apply({ terminal: 't1', agent: 'codex', status: 'idle' });
    expect(now()).toEqual(['idle', 6000, 6000, 6000]);
    agents.apply({ terminal: 't1', agent: '', status: '' });
    expect(['agent_status_ms' in rec, events.at(-1)?.agent_status_ms, ws.at(-1)?.agent_status_ms]).toEqual([false, null, null]);

    // Detected again (after its detection ended: a lost stream or
    // connection, a switch, the hub observing the machine again): the
    // status the clients were told of keeps its time, another one begins
    // now.
    clock = 7000;
    agents.apply(ev('blocked'));
    agents.suspend(true);
    clock = 8000;
    const n = ws.length;
    agents.resume();
    agents.applyDetected(ev('blocked'));
    // /ws was told of this block already.
    expect([...now(), ws.length - n]).toEqual(['blocked', 7000, 7000, 7000, 0]);
    agents.suspend(true);
    clock = 9000;
    agents.resume();
    agents.applyDetected(ev('working'));
    expect(now()).toEqual(['working', 9000, 9000, 9000]);
  });

  // A done the program reports itself (OSC 7501) outlives the hub: a
  // client that sees it labels the terminal with its turn, and a hub that
  // starts again reads that turn's done as seen; a later turn's done is
  // news.
  test('a seen turn outlives the hub', async () => {
    const rec = (turn: number, labels: object) => [
      {
        address: 't1',
        state: 'live',
        cols: 80,
        rows: 24,
        labels,
        reported: true,
        status: { state: 'done' },
        turn,
      },
    ];
    const begin = async (snap: object[]) => {
      const r = await start({ sim: (s) => (s.core!.snap = snap) });
      const c = await r.client();
      await c.ready();
      return { r, c, b: r.backend() };
    };
    let { r, c, b } = await begin(rec(3, { seen: '3', closing: '' }));
    b.agents.apply({ terminal: 't1', agent: 'codex', status: 'done' });
    expect((await c.agentData()).agent_status).toBe('idle');
    ({ r, c, b } = await begin(rec(4, { seen: '3' })));
    b.agents.apply({ terminal: 't1', agent: 'codex', status: 'done' });
    expect((await c.agentData()).agent_status).toBe('done');
    const labels = () => r.sim.core!.calls.filter((x) => x.method === 'terminal.label').map((x) => x.params);
    expect(labels()).toEqual([]);
    c.send({ t: 'attach', rid: 1, m: 'x', terminal: 't1', cols: 80, rows: 24 });
    const sid = (await c.until('attached')).s;
    c.send({ t: 'focus', s: sid, focused: true });
    expect((await c.agentData()).agent_status).toBe('idle');
    await waitFor('the seen label', () => JSON.stringify(labels()) === '[{"labels":{"seen":"4"},"terminal":"t1"}]');
    // A done the program does not report itself is never taken for seen.
    ({ c, b } = await begin([
      {
        address: 't1',
        state: 'live',
        cols: 80,
        rows: 24,
        labels: { seen: '0' },
      },
    ]));
    b.agents.apply({ terminal: 't1', agent: 'claude', status: 'done' });
    expect((await c.agentData()).agent_status).toBe('done');
  });
});

describe('the last viewer', () => {
  test('a pending attach ends when the client stops following its machine', async () => {
    const r = await start();
    const core = r.sim.core!;
    const client = await r.client();
    const entered = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    core.beforeAttach = () => {
      entered.resolve();
      return reply.promise;
    };
    try {
      client.send({ t: 'sub', m: 'x' });
      await client.until('snapshot');
      client.send({
        t: 'attach',
        rid: 1,
        m: 'x',
        terminal: 't1',
        cols: 80,
        rows: 24,
      });
      await entered.promise;
      client.send({ t: 'unsub', m: 'x' });
      client.send({ t: 'sub', m: 'x' });
      let subscribed = false;
      let cancelled = false;
      while (!subscribed || !cancelled) {
        const event = await client.next();
        if (event.t === 'snapshot') subscribed = true;
        if (event.t === 'res') {
          expect(event).toMatchObject({
            rid: 1,
            error: { kind: 'unavailable' },
          });
          cancelled = true;
        }
      }
    } finally {
      reply.resolve();
    }
    await waitFor('the late core stream is closed', () => core.closes === 1);
  });

  // A terminal's size is its last active viewer's: the stream of the last
  // viewer that sets the size stays attached until another has attached or
  // the terminal ends. Any other viewer's stream is closed when it leaves,
  // and an observer's always.
  test('is kept', async () => {
    const r = await start();
    const core = r.sim.core!;
    const closes = (n: number) => waitFor(`${n} streams closed`, () => core.closes === n);
    const attach = async (c: Awaited<ReturnType<Rig['client']>>, rid: number, observe: boolean) => {
      c.send({
        t: 'attach',
        rid,
        m: 'x',
        terminal: 't1',
        cols: 80,
        rows: 24,
        observe,
      });
      return (await c.until('attached')).s;
    };
    const a = await r.client();
    const b = await r.client();
    for (const c of [a, b]) {
      c.send({ t: 'sub', m: 'x' });
      await c.until('snapshot');
    }
    const sa = await attach(a, 1, false);
    const sb = await attach(b, 1, false);
    let so = await attach(a, 2, true);
    // One of two viewers leaves, and an observer: both streams are closed.
    a.send({ t: 'detach', s: sa });
    await closes(1);
    a.send({ t: 'detach', s: so });
    await closes(2);
    // The last one leaves: its stream stays.
    b.send({ t: 'detach', s: sb });
    a.send({
      t: 'attach',
      rid: 3,
      m: 'x',
      terminal: 't404',
      cols: 80,
      rows: 24,
    });
    await a.until('res');
    expect(core.closes).toBe(2);
    // An observer does not take its place; the next viewer does.
    so = await attach(a, 4, true);
    a.send({ t: 'detach', s: so });
    await closes(3);
    await attach(a, 5, false);
    await closes(4);
    // A client that leaves with the terminal's last viewer: the stream
    // stays as after a detach, until the next client's viewer has attached.
    a.close();
    await new Promise((res) => setTimeout(res, 0));
    b.send({
      t: 'attach',
      rid: 6,
      m: 'x',
      terminal: 't404',
      cols: 80,
      rows: 24,
    });
    await b.until('res');
    expect(core.closes).toBe(4);
    await attach(b, 7, false);
    await closes(5);
  });

  // The stream kept for a terminal's size is handed back by a client that
  // stopped following the machine, and ends with its terminal also when
  // the events saying so were missed.
  test('ends with its terminal', async () => {
    const r = await start();
    const core = r.sim.core!;
    const a = await r.client();
    const sub = async () => {
      a.send({ t: 'sub', m: 'x' });
      await a.until('snapshot');
    };
    const attach = async (rid: number) => {
      a.send({ t: 'attach', rid, m: 'x', terminal: 't1', cols: 80, rows: 24 });
      return (await a.until('attached')).s;
    };
    const barrier = async (rid: number) => {
      a.send({
        t: 'attach',
        rid,
        m: 'x',
        terminal: 't404',
        cols: 80,
        rows: 24,
      });
      await a.until('res');
    };
    await sub();
    let sa = await attach(1);
    a.send({ t: 'unsub', m: 'x' });
    a.send({ t: 'detach', s: sa });
    a.send({ t: 'sub', m: 'x' });
    await a.until('snapshot');
    await barrier(2);
    expect(core.closes).toBe(0);
    // The next viewer takes its place and is the last one in turn.
    sa = await attach(3);
    await waitFor('1 stream closed', () => core.closes === 1);
    a.send({ t: 'detach', s: sa });
    await barrier(4);
    expect(core.closes).toBe(1);
    // t1 ended while the events were missed.
    core.notify('{"jsonrpc":"2.0","method":"missed","params":{"seq":9,"terminals":[]}}');
    await waitFor('2 streams closed', () => core.closes === 2);
    void sub;
  });
});

test('a removed machine’s backend goes', async () => {
  const r = await start();
  const c = await r.client();
  await c.ready();
  const b = r.backend();
  r.tc.hub.forget('x');
  expect(r.feature.existing('x')).toBeUndefined();
  // The client no longer follows it: a call is unavailable, a sub starts a
  // new backend.
  expect(kind(await c.call(1, 'terminal.list'))).toBe('unavailable');
  c.send({ t: 'sub', m: 'x' });
  while ((await c.until('backend')).state !== 'ready');
  expect(r.feature.existing('x')).not.toBe(b);
  expect(b.connection()).toBeNull();
});

test('an idle backend closes its connection', async () => {
  const r = await start({ options: { timing: { idleMs: 20 } } });
  const c = await r.client();
  await c.ready();
  const b = r.backend();
  c.send({ t: 'unsub', m: 'x' });
  await waitFor('the connection closes', () => b.connection() === null);
  await waitFor('the machine shows no terminal core', () => r.machines.get('x')!.state().hc === undefined);
  c.send({ t: 'sub', m: 'x' });
  while ((await c.until('backend')).state !== 'ready');
});

// The hub follows a machine itself (observe: the phones' home list and
// notifications): its backend connects to a terminal core that runs and
// detects its agents without any client, starts none, and lets the
// machine go idleMs after the last observer, telling /ws nothing of its
// agents; a client that subscribes later has the core brought up as ever.
describe('the hub observes a machine', () => {
  const blocked = { terminal: 't1', agent: 'claude', status: 'blocked' };

  test('its agents reach /ws without a client', async () => {
    let word = blocked;
    const r = await start({
      options: { timing: { idleMs: 20 } },
      sim: (s) => (s.onDetect = () => [word]),
    });
    expect(r.feature.existing('x')).toBeUndefined();
    const release = r.feature.observe('x');
    await waitFor('the agent on /ws', () => r.ws.length === 1);
    expect(r.ws[0]).toMatchObject({
      agent: 'claude',
      agent_status: 'blocked',
      terminal: 't1',
    });
    // Only asked whether a core runs: none was brought up for the hub.
    expect(r.sim.actions).toEqual(['status']);
    expect(r.machines.get('x')!.state().hc?.state).toBe('ready');
    word = { ...blocked, status: 'working' };
    r.sim.openDetects()[0].send(word);
    await waitFor('the change on /ws', () => r.ws.length === 2);

    // Let go: the connection ends idleMs later, and /ws is told nothing.
    release();
    await waitFor('the connection closes', () => r.backend().connection() === null);
    await waitFor('the machine shows no terminal core', () => r.machines.get('x')!.state().hc === undefined);
    expect(r.sim.openDetects()).toHaveLength(0);
    await new Promise((res) => setTimeout(res, 0));
    expect(r.ws).toHaveLength(2);

    // Observed again: the same agent found again is no news.
    const again = r.feature.observe('x');
    await waitFor('detected again', () => r.sim.detects.length === 2 && !r.backend().agents.isUnconfirmed('t1'));
    expect(r.ws).toHaveLength(2);
    again();
  });

  test('a machine without a terminal core gets none', async () => {
    const r = await start({
      options: { timing: { coreWaitMs: 60_000 } },
      sim: (s) => (s.running = false),
    });
    r.feature.observe('x');
    await waitFor('asked', () => r.sim.actions.length === 1);
    await new Promise((res) => setTimeout(res, 0));
    expect(r.sim.actions).toEqual(['status']);
    expect(r.machines.get('x')!.state().hc).toBeUndefined();
    // A client starts one, at once.
    const c = await r.client();
    await c.ready();
    expect(r.sim.actions).toContain('start');
    expect(r.sim.running).toBe(true);
    // Its leaving changes nothing of the hub's connection (the backend stays held).
    c.send({ t: 'unsub', m: 'x' });
    c.send({ t: 'ping', rid: 1 });
    await c.until('pong');
    expect(r.backend().isHeld()).toBe(true);
    expect(r.backend().connection()).not.toBeNull();
  });

  test('a client of a connection the hub made has the core brought up', async () => {
    const r = await start();
    r.feature.observe('x');
    await waitFor('connected', () => r.backend().connection() !== null);
    expect(r.sim.actions).toEqual(['status']);
    const c = await r.client();
    await c.ready();
    await waitFor('ensured', () => r.sim.actions.length === 2);
    expect(r.sim.actions).toEqual(['status', 'status']);
  });

  test('a core stopped from the UI is not started again for the hub', async () => {
    const r = await start({ options: { timing: { coreWaitMs: 60_000 } } });
    const release = r.feature.observe('x');
    const c = await r.client();
    await c.ready();
    expect((await r.tc.request('POST', '/api/m/x/hc/stop')).status).toBe(200);
    while ((await c.until('backend')).code !== 'stopped');
    c.send({ t: 'unsub', m: 'x' });
    c.send({ t: 'ping', rid: 1 });
    await c.until('pong');
    expect([r.sim.running, r.backend().stopped]).toEqual([false, true]);
    // A client finds it stopped until it is started again.
    c.send({ t: 'sub', m: 'x' });
    while ((await c.until('backend')).code !== 'stopped');
    expect(r.sim.running).toBe(false);
    release();
  });

  test('one backend per machine, also after it was removed and added again', async () => {
    const r = await start({ options: { timing: { idleMs: 20 } } });
    const a = r.feature.observe('x');
    const b = r.feature.observe('x');
    await waitFor('connected', () => r.backend().connection() !== null);
    const first = r.backend();
    expect(r.sim.openDetects()).toHaveLength(1);
    a();
    a();
    expect(first.isHeld()).toBe(true);
    await new Promise((res) => setTimeout(res, 0));
    expect(first.connection()).not.toBeNull();
    r.tc.hub.forget('x');
    await waitFor('its connection closes', () => first.connection() === null);
    expect(r.feature.existing('x')).not.toBe(first);
    expect(r.feature.existing('x')!.isHeld()).toBe(true);
    b();
    expect(r.feature.existing('x')!.isHeld()).toBe(false);
  });
});

// A client that only reads (the phone's home list, reading the layouts)
// subscribes passively: the hub connects only to a terminal core that runs
// and starts none for it, and tells it when none runs (no_core, with no
// terminals); a core started later reaches it as to any subscriber.
describe('a passive subscription', () => {
  const passive = (c: Awaited<ReturnType<Rig['client']>>, m = 'x') => c.send({ t: 'sub', m, passive: true });
  /** The backend messages until one in state (and code). */
  const until = async (c: Awaited<ReturnType<Rig['client']>>, state: string, code = '') => {
    for (;;) {
      const m = await c.until('backend');
      if (m.state === state && (code === '' || m.code === code)) return m;
    }
  };
  let fenceRid = 9000;
  const fence = async (c: Awaited<ReturnType<Rig['client']>>) => {
    const rid = ++fenceRid;
    c.send({ t: 'ping', rid });
    while ((await c.until('pong')).rid !== rid);
  };

  test('starts no terminal core, and hears of one started later', async () => {
    const r = await start({
      options: { timing: { coreWaitMs: 60_000 } },
      sim: (s) => (s.running = false),
    });
    const c = await r.client();
    passive(c);
    expect(await until(c, 'error')).toMatchObject({
      m: 'x',
      state: 'error',
      code: 'no_core',
    });
    expect(await c.until('snapshot')).toEqual({
      t: 'snapshot',
      m: 'x',
      terminals: [],
    });
    // Only asked whether a core runs; the machine shows none.
    await fence(c);
    expect([r.sim.actions, r.sim.running, r.machines.get('x')!.state().hc]).toEqual([['status'], false, undefined]);
    // Its calls find no core to answer them.
    expect(kind(await c.call(1, 'doc.get', { name: 'layout' }))).toBe('unavailable');

    // A core started from the UI reaches it, its terminals with it.
    expect((await r.tc.request('POST', '/api/m/x/hc/start')).status).toBe(200);
    await until(c, 'ready');
    expect((await c.until('snapshot')).terminals).toEqual([expect.objectContaining({ address: 't1' })]);
    expect(r.backend().connection()).not.toBeNull();
  });

  test('another client that subscribes starts one, which it hears of', async () => {
    const r = await start({
      options: { timing: { coreWaitMs: 60_000 } },
      sim: (s) => (s.running = false),
    });
    const reader = await r.client();
    passive(reader);
    await until(reader, 'error', 'no_core');
    // A client as ever (the desktop's): the core is brought up for it.
    const user = await r.client();
    await user.ready();
    expect(r.sim.actions).toContain('start');
    expect(r.sim.running).toBe(true);
    await until(reader, 'ready');
    expect((await reader.until('snapshot')).terminals).toEqual([expect.objectContaining({ address: 't1' })]);
    // The reader alone keeps the connection, which starts nothing when the
    // core ends: it hears that none runs.
    user.send({ t: 'unsub', m: 'x' });
    await waitFor('the machine shows the core while connected', () => r.machines.get('x')!.state().hc?.state === 'ready');
    const actions = r.sim.actions.length;
    expect((await r.tc.request('POST', '/api/m/x/hc/stop')).status).toBe(200);
    await until(reader, 'error', 'no_core');
    await fence(reader);
    expect(r.sim.running).toBe(false);
    expect(r.sim.actions.slice(actions).filter((a) => a !== 'status')).toEqual(['stop']);
  });

  test('to a core that runs: connected as it runs, without bringing it up', async () => {
    const r = await start();
    const c = await r.client();
    passive(c);
    await until(c, 'ready');
    expect((await c.until('snapshot')).terminals).toEqual([expect.objectContaining({ address: 't1' })]);
    expect((await c.call(1, 'terminal.list')).result).toBeTruthy();
    // Asked whether one runs, not ensured (no install, no restart onto
    // this build's).
    expect(r.sim.actions).toEqual(['status']);
  });

  test('subscribed again without passive, it has the core brought up', async () => {
    const r = await start({
      options: { timing: { coreWaitMs: 60_000 } },
      sim: (s) => (s.running = false),
    });
    const c = await r.client();
    passive(c);
    await until(c, 'error', 'no_core');
    // passive again changes nothing.
    passive(c);
    await fence(c);
    expect(r.sim.running).toBe(false);
    c.send({ t: 'sub', m: 'x' });
    await until(c, 'ready');
    expect([r.sim.actions.includes('start'), r.sim.running]).toEqual([true, true]);
    await waitFor('shown in the machine state', () => r.machines.get('x')!.state().hc?.state === 'ready');
  });

  test('a core stopped from the UI stays stopped', async () => {
    const r = await start({ options: { timing: { coreWaitMs: 60_000 } } });
    const user = await r.client();
    await user.ready();
    expect((await r.tc.request('POST', '/api/m/x/hc/stop')).status).toBe(200);
    while ((await user.until('backend')).code !== 'stopped');
    user.send({ t: 'unsub', m: 'x' });
    const c = await r.client();
    passive(c);
    await until(c, 'error', 'no_core');
    await fence(c);
    expect([r.sim.running, r.backend().stopped]).toEqual([false, true]);
  });
});

// The hub reads a core's documents itself (the layout, for the phones'
// notifications): over a connection of its own that ends with the read while
// no client follows the machine, else over the backend's, whose events tell
// of the documents' changes, and of its coming and going.
test('the hub reads the cores’ documents and is told of their changes', async () => {
  const r = await start();
  const core = r.sim.core!;
  const layout = { version: 2, selected: 0, workspaces: [] };
  core.docs.set('layout', layout);
  const changes: Array<string | undefined> = [];
  const stop = r.feature.onDocChange((m, name) => m === 'x' && changes.push(name));
  try {
    const signal = AbortSignal.timeout(10_000);
    expect(await r.feature.readDoc('x', 'layout', signal)).toEqual({
      doc: { name: 'layout', version: 1, value: layout },
      watched: false,
    });
    await waitFor('its connection ends', () => core.connections === 0);
    expect(r.feature.existing('x')).toBeUndefined();
    expect(await r.feature.readDoc('x', 'other', signal)).toEqual({
      doc: { name: 'other', version: 0, value: null },
      watched: false,
    });
    await expect(r.feature.readDoc('nope', 'layout', signal)).rejects.toThrow(/unknown machine/);

    const c = await r.client();
    await c.ready();
    await waitFor('told that the backend follows the core', () => changes.includes(undefined));
    changes.length = 0;
    expect(await r.feature.readDoc('x', 'layout', signal)).toEqual({
      doc: { name: 'layout', version: 1, value: layout },
      watched: true,
    });
    core.notify(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'event',
        params: {
          seq: 10,
          type: 'doc',
          terminal: '',
          data: { name: 'layout', version: 2 },
        },
      }),
    );
    await waitFor('told of the change', () => changes.includes('layout'));
    // The connection goes: nothing follows what was read.
    core.drop();
    await waitFor('told that it went', () => changes.includes(undefined));
  } finally {
    stop();
  }
});

// Disabling a machine whose terminal core was stopped rests its backend
// without retry churn, and re-enabling the machine clears the stopped flag
// so the terminal core starts automatically once the machine reconnects.
test('disabling with a stopped core rests quietly and re-enabling starts the core again', async () => {
  const r = await start({
    options: { timing: { backoffMinMs: 20, backoffMaxMs: 40 } },
  });
  const c = await r.client();
  await c.ready();
  const mc = r.machines.get('x')!;
  await waitFor('ready', () => mc.state().hc?.state === 'ready');

  // Stop core (as "Also stop terminal core" does before disable), then disable.
  expect((await r.tc.request('POST', '/api/m/x/hc/stop')).status).toBe(200);
  while ((await c.until('backend')).code !== 'stopped');
  expect(r.backend().stopped).toBe(true);

  r.machines.setEnabled('x', false);
  await waitFor('disabled', () => mc.state().status === 'disabled');
  while ((await c.until('backend')).code !== 'machine_offline');
  const actionsWhileDisabled = r.sim.actions.length;
  await new Promise((res) => setTimeout(res, 0));
  // Backend rests while disabled: no ensure/status churn.
  expect(r.sim.actions.length).toBe(actionsWhileDisabled);

  // Re-enabling clears stopped and brings the terminal core back automatically.
  r.machines.setEnabled('x', true);
  await waitFor('machine ready again', () => mc.state().status === 'ready');
  await waitFor('terminal core ready again', () => mc.state().hc?.state === 'ready');
  expect(r.backend().stopped).toBe(false);
  while ((await c.until('backend')).state !== 'ready');
  expect((await c.until('snapshot')).terminals).toHaveLength(1);
});

test('terminal.run stages vault env ephemerally out of terminal.run.env, strips internal argv, and drops on failure', async () => {
  const calls: Array<{ m: string; ws: string }> = [];
  const r = await start({
    ssh: '10.0.0.1 1234 10.0.0.2 22',
    options: {
      paneEnv: () => ({ DISPLAY: ':99' }),
      workspaceEnv: async (m, ws) => {
        calls.push({ m: m.id, ws });
        return {
          env: {
            VAULT_SECRET: 's3cr3t-value',
            DISPLAY: ':wrong',
            CLIENT_OVERRIDE: 'from-vault',
          },
          names: ['VAULT_SECRET', 'DISPLAY', 'CLIENT_OVERRIDE'],
          presets: ['p1'],
          missing: [],
          locked: false,
        };
      },
    },
  });
  const c = await r.client();
  await c.ready();
  const res = await c.call(1, 'terminal.run', {
    keep: true,
    workspace: 'ws-42',
    argv: ['claude', '--resume'],
    env: { CLIENT_OVERRIDE: 'from-client', BUN_BE_BUN: '1' },
  });
  // Returned terminal record preserves explicit target argv without exposing `term-env` or token.
  expect(res.result).toEqual({ address: 't2', argv: ['claude', '--resume'] });
  expect(calls).toEqual([{ m: 'x', ws: 'ws-42' }]);

  const runCall = r.sim.core!.calls.find((x) => x.method === 'terminal.run')!;
  const params = runCall.params as Record<string, unknown>;
  expect(params.workspace).toBeUndefined();
  // Core receives client/display/ssh env ONLY — never vault secrets and never BUN_* foreign runtime vars.
  expect(params.env).toEqual({
    CLIENT_OVERRIDE: 'from-client',
    DISPLAY: ':99',
    SSH_CLIENT: '10.0.0.1 1234 22',
    SSH_CONNECTION: '10.0.0.1 1234 10.0.0.2 22',
  });
  expect(JSON.stringify(runCall)).not.toContain('s3cr3t-value');
  expect(JSON.stringify(runCall)).not.toContain('VAULT_SECRET');

  // Staged payload carries only effective vault secrets + moved BUN_* client vars + target argv.
  expect(r.sim.stagedEnvs).toHaveLength(1);
  expect(r.sim.stagedEnvs[0]).toMatchObject({
    env: { VAULT_SECRET: 's3cr3t-value', BUN_BE_BUN: '1' },
    argv: ['claude', '--resume'],
  });
  const token = r.sim.stagedEnvs[0].token;
  expect((params.argv as string[]).slice(-4)).toEqual(['term-env', token, 'claude', '--resume']);

  // Events, snapshots and terminal.list also strip internal `term-env <token>` argv.
  r.sim.core!.list = {
    terminals: [
      {
        address: 't2',
        state: 'live',
        argv: params.argv,
        foreground: {
          pid: 55,
          name: 'x',
          argv: (params.argv as string[]).slice(0, -2),
        },
      },
    ],
    hidden_finished: 0,
  };
  const listed = (await c.call(2, 'terminal.list')).result as {
    terminals: Array<Record<string, unknown>>;
  };
  expect(listed.terminals[0].argv).toEqual(['claude', '--resume']);
  expect(listed.terminals[0].foreground).toBeUndefined();
  expect(JSON.stringify(listed)).not.toContain(token);

  r.sim.core!.event('created', 't2', {
    address: 't2',
    state: 'live',
    argv: (params.argv as string[]).slice(0, -2),
  });
  const created = await c.until('event');
  expect(created).toMatchObject({
    type: 'created',
    terminal: 't2',
    data: { address: 't2', state: 'live', argv: [] },
  });
  expect(JSON.stringify(created)).not.toContain(token);

  // `line` parameter is moved to staged payload and omitted from core params.
  const lineRes = await c.call(3, 'terminal.run', {
    workspace: 'ws-42',
    line: 'echo hi',
  });
  expect(lineRes.result).toEqual({ address: 't2', argv: [] });
  const lineCall = r.sim.core!.calls.at(-1)!.params as Record<string, unknown>;
  expect(lineCall.line).toBeUndefined();
  expect(r.sim.stagedEnvs[1]).toMatchObject({
    env: { VAULT_SECRET: 's3cr3t-value' },
    line: 'echo hi',
  });

  // Audit records names only, never secret values.
  const auditRec = r.tc.audit.records().find((a) => a.event === 'terminal.run');
  expect(auditRec).toMatchObject({
    client_env: ['BUN_BE_BUN', 'CLIENT_OVERRIDE'],
    vault_env: ['VAULT_SECRET'],
    vault_presets: ['p1'],
  });
  expect(r.tc.audit.text()).not.toContain('s3cr3t-value');

  // If terminal.run on herdr-core fails after staging, the hub drops the staged token.
  r.sim.core!.drop();
  const failed = await c.call(4, 'terminal.run', { workspace: 'ws-42' });
  expect(failed.error).toBeTruthy();
  await waitFor('staged token dropped on failure', () => r.sim.stagedEnvs[2]?.dropped === true);
});

test('a node of an earlier release, which cannot stage vault env, starts the terminal without it', async () => {
  const r = await start({
    ssh: '10.0.0.1 1234 10.0.0.2 22',
    options: {
      paneEnv: () => ({ DISPLAY: ':99' }),
      workspaceEnv: async () => ({
        env: { VAULT_SECRET: 's3cr3t-value' },
        names: ['VAULT_SECRET'],
        presets: ['p1'],
        missing: [],
        locked: false,
      }),
    },
  });
  r.sim.termEnvUnknown = true;
  const c = await r.client();
  await c.ready();
  const res = await c.call(1, 'terminal.run', {
    workspace: 'ws-42',
    argv: ['/bin/sh'],
    env: { CLIENT_X: '1' },
  });
  expect(res.error).toBeUndefined();
  const params = r.sim.core!.calls.find((x) => x.method === 'terminal.run')!.params as Record<string, unknown>;
  expect(params.argv).toEqual(['/usr/bin/env', '-u', 'HC_SESSION', '-u', 'HC_SOCKET', '/bin/sh']);
  expect(params.env).toEqual({
    CLIENT_X: '1',
    DISPLAY: ':99',
    SSH_CLIENT: '10.0.0.1 1234 22',
    SSH_CONNECTION: '10.0.0.1 1234 10.0.0.2 22',
  });
  expect(JSON.stringify(params)).not.toContain('s3cr3t-value');
  expect(r.sim.stagedEnvs).toEqual([]);
  const auditRec = r.tc.audit.records().find((a) => a.event === 'terminal.run');
  expect(auditRec).toMatchObject({
    vault_unsupported: ['VAULT_SECRET'],
    env: ['DISPLAY', 'SSH_CLIENT', 'SSH_CONNECTION'],
  });
  expect(auditRec?.vault_env).toBeUndefined();
});

test('non-mobile terminal data input (excluding automatic input) renews implicit desktop presence', async () => {
  const r = await start();
  const core = r.sim.core!;
  const ownerPhone = {
    id: 'p1',
    pubkey: 'a'.repeat(64),
    name: 'iPhone',
    user: 'owner',
    deviceClass: 'mobile' as const,
    createdAt: 0,
    lastSeen: 0,
  };
  const desk = await r.client({ desktop: true });
  await desk.ready();
  desk.send({
    t: 'attach',
    rid: 1,
    m: 'x',
    terminal: 't1',
    cols: 80,
    rows: 24,
  });
  const deskAt = await desk.until('attached');
  const deskSid = deskAt.s as number;
  await desk.next(); // initial paint

  // Automatic terminal replies (DA/OSC) do NOT renew human desktop presence.
  expect(r.tc.hub.presence.decideMobilePush(ownerPhone)).toBe('deliver_now');
  desk.bin(deskSid, FrameKind.Automatic, '\x1b[?1;2c');
  await core.waitFor('6:\x1b[?1;2c');
  expect(r.tc.hub.presence.decideMobilePush(ownerPhone)).toBe('deliver_now');

  // Mobile client typing does NOT count as desktop presence.
  const phone = await r.client({ user: 'owner', deviceClass: 'mobile' });
  await phone.ready();
  phone.send({ t: 'attach', rid: 2, m: 'x', terminal: 't1', cols: 0, rows: 0 });
  const phoneAt = await phone.until('attached');
  const phoneSid = phoneAt.s as number;
  await phone.next(); // initial paint
  phone.bin(phoneSid, FrameKind.Data, 'hi');
  await phone.until('bin');
  expect(r.tc.hub.presence.decideMobilePush(ownerPhone)).toBe('deliver_now');

  // Human desktop keystroke DOES renew implicit desktop presence.
  desk.bin(deskSid, FrameKind.Data, 'ls\r');
  await desk.until('bin');
  expect(r.tc.hub.presence.decideMobilePush(ownerPhone)).toBe('hold_desktop_active');
});
