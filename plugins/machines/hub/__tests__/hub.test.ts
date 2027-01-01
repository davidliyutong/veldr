import { terminalsPlugin } from '../../../terminals/hub/index.ts';
import { defineHubPlugin } from '../../../../backend/kernel/plugins/plugin.ts';
import { sshSecrets } from '../contract.ts';
import { manifest as vault } from '../../../vault/manifest.gen.ts';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { channelPair, CloseCode, type ChannelOpen, type Message } from '../../../../backend/kernel/channel.ts';
import { Registry } from '../../../../backend/kernel/machines/registry.ts';
import { loadSpecs, LOCAL_ID, type State } from '../../../../backend/kernel/machines/spec.ts';
import { authCommand } from '../../../../backend/kernel/machines/transport/ssh.ts';
import type { Askpass } from '../../../../backend/kernel/machines/transport/askpass.ts';
import type { SSHSecrets } from '../contract.ts';
import type { Pty, SpawnPty } from '../../../../backend/kernel/pty.ts';
import { extended } from '../../../../backend/shared/testdata/extended.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import {
  agentDialer,
  checkGuarded,
  localSpec,
  running,
  sshSpec,
  TEST_ORIGIN,
  testHub,
  testMachines,
  waitFor,
  type TestHub,
} from '../../../../backend/kernel/testing.ts';
import { machinesPlugin, targetHost, type MachinesOptions } from '../index.ts';

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
});

/** A hub with the local machine, a stored SSH machine (gpu) and an --ssh
 * machine (extra), over a machines file in a temporary directory. The
 * machines do not connect. */
function fixture(o: Partial<MachinesOptions> = {}) {
  const path = join(tempDir('machines-'), 'machines.json');
  const reg = Registry.open(path);
  reg.put(sshSpec('gpu', 'u@gpu'));
  const machines = testMachines([localSpec(), sshSpec('gpu', 'u@gpu'), sshSpec('extra')], { registry: reg });
  const forgotten: string[] = [];
  const forgetter = defineHubPlugin(
    { id: 'forget', order: 50, hub: { toggle: false } },
    { id: 'forget', toggle: false, routes: [] },
    (ctx) => {
      ctx.machines.onForget((id) => void forgotten.push(id));
    },
  );
  const opts: MachinesOptions = { home: () => '', controlDir: '', ...o };
  const rw = testHub({ catalog: [machinesPlugin(opts), terminalsPlugin(), forgetter], machines });
  return {
    path,
    machines,
    rw,
    forgotten,
    stored: () => Registry.open(path).specs(),
    audited: () => rw.audit.text(),
  };
}

type Case = [method: string, path: string, body: string | undefined, status: number, want: string];

async function run(f: ReturnType<typeof fixture>, cases: Case[]) {
  for (const [method, path, body, status, want] of cases) {
    const res = await f.rw.request(method, path, { body });
    const text = await res.text();
    expect([method, path, body, res.status, text.includes(want) ? want : text]).toEqual([method, path, body, status, want]);
  }
}

describe('machines API', () => {
  // Adding stores an SSH machine and adds it to the running hub; targets
  // that would read as options, odd labels and existing targets are refused.
  test('add', async () => {
    const f = fixture();
    await run(f, [
      ['POST', '/api/machines', '{"target":"-oProxyCommand=x"}', 400, '"error":"invalid_target"'],
      ['POST', '/api/machines', '{"target":"a b"}', 400, '"error":"invalid_target"'],
      ['POST', '/api/machines', '{"target":""}', 400, '"error":"invalid_target"'],
      ['POST', '/api/machines', '{}', 400, '"error":"invalid_target"'],
      ['POST', '/api/machines', '{"target":"h!x"}', 400, '"error":"invalid_target"'],
      ['POST', '/api/machines', '{"target":"box;id"}', 400, '"error":"invalid_target"'],
      ['POST', '/api/machines', '{"target":"$(id)"}', 400, '"error":"invalid_target"'],
      ['POST', '/api/machines', '{"target":"box\\u000aid"}', 400, '"error":"invalid_target"'],
      ['POST', '/api/machines', '{"target":"box","label":"a\\nb"}', 400, '"error":"invalid"'],
      ['POST', '/api/machines', `{"target":"box","label":"${'x'.repeat(65)}"}`, 400, '"error":"invalid"'],
      ['POST', '/api/machines', '{', 400, '"error":"invalid"'],
      ['POST', '/api/machines', '{"target":1}', 400, '"error":"invalid"'],
      ['POST', '/api/machines', '{"target":"u@gpu"}', 409, 'machine_exists'],
      ['POST', '/api/machines', '{"target":"extra"}', 409, 'machine_exists'],
      ['GET', '/api/machines/add?target=box', undefined, 404, 'not_found'],
      ['POST', '/api/machines/refresh', '', 404, 'not_found'],
    ]);
    expect(f.machines.states().length).toBe(3);

    let res = await f.rw.request('POST', '/api/machines', { body: '{"target":" u@new-host ","label":" New host "}' });
    const st = (await res.json()) as State;
    expect([res.status, st.label, st.target, st.kind, st.enabled, st.id.length]).toEqual([201, 'New host', 'u@new-host', 'ssh', true, 16]);
    expect(f.machines.get(st.id)).toBeDefined();
    expect(f.machines.states().length).toBe(4);
    const got = f.stored();
    expect(got).toEqual([sshSpec('gpu', 'u@gpu'), { id: st.id, label: 'New host', kind: 'ssh', target: 'u@new-host', enabled: true }]);
    // Without a label, the target names it.
    res = await f.rw.request('POST', '/api/machines', { body: '{"target":"plain"}' });
    expect([res.status, ((await res.json()) as State).label]).toEqual([201, 'plain']);
    // User names and aliases OpenSSH takes.
    for (const target of ['user+tag@host', 'me@[fe80::1%en0]:2222', 'ssh://u@h:22', 'ユーザー@ホスト']) {
      res = await f.rw.request('POST', '/api/machines', { body: JSON.stringify({ target }) });
      expect([target, res.status]).toEqual([target, 201]);
    }
    const text = f.audited();
    for (const want of [
      '"event":"machine.add"',
      '"target":"u@new-host"',
      '"error":"machine_exists"',
      '"error":"invalid_target"',
      `"machine":"${st.id}"`,
    ])
      expect(text).toContain(want);
    expect(f.rw.audit.records().filter((r) => r.event === 'machine.add').length).toBe(14 + 6);
  });

  // Renaming changes the label at once; it is stored for stored machines
  // and kept for this run for --ssh ones.
  test('rename', async () => {
    const f = fixture();
    await run(f, [
      ['PUT', '/api/m/gpu/label', '{"before":"gpu","after":"  "}', 400, 'invalid'],
      ['PUT', '/api/m/gpu/label', '{"before":"gpu","after":"a\\u0007b"}', 400, 'invalid'],
      ['PUT', '/api/m/gpu/label', `{"before":"gpu","after":"${'x'.repeat(65)}"}`, 400, 'invalid'],
      ['PUT', '/api/m/gpu/label', '{"label":"legacy"}', 400, 'invalid'],
      ['PUT', '/api/m/gpu/label', '{"before":"gpu","after":"extra"}', 409, 'label_taken'],
      ['PUT', '/api/m/nope/label', '{"before":"nope","after":"x"}', 404, '"error":"unknown"'],
    ]);
    const res = await f.rw.request('PUT', '/api/m/gpu/label', { body: '{"before":"gpu","after":" -GPU box "}' });
    expect([res.status, ((await res.json()) as State).label, f.machines.get('gpu')!.label]).toEqual([200, '-GPU box', '-GPU box']);
    await run(f, [['PUT', '/api/m/gpu/label', '{"before":"gpu","after":"stale"}', 409, 'conflict']]);
    expect([f.machines.get('gpu')!.label, f.stored()[0].label]).toEqual(['-GPU box', '-GPU box']);
    expect((await f.rw.request('PUT', '/api/m/extra/label', { body: '{"before":"extra","after":"Extra"}' })).status).toBe(200);
    expect([f.machines.get('extra')!.label, f.stored().length]).toEqual(['Extra', 1]);
    expect((await f.rw.request('PUT', '/api/m/local/label', { body: '{"before":"local","after":"Workstation"}' })).status).toBe(200);
    expect(f.machines.get('local')!.label).toBe('Workstation');
    for (const want of ['"event":"machine.rename"', '"from":"gpu"', '"label":"-GPU box"']) expect(f.audited()).toContain(want);
  });

  // Replacing a target generates a fresh id at the same position in order,
  // forgets the old id in every feature (vault grants, caches), keeps custom
  // labels (and updates default ones), stores stored machines atomically and
  // leaves --ssh machines out of the file; unchanged targets are no-ops.
  test('replace target', async () => {
    const f = fixture();
    await run(f, [
      [
        'PUT',
        '/api/m/gpu/target',
        '{"before":{"target":"u@gpu","enabled":true},"after":"-oProxyCommand=x"}',
        400,
        '"error":"invalid_target"',
      ],
      ['PUT', '/api/m/gpu/target', '{"before":{"target":"u@gpu","enabled":true},"after":""}', 400, '"error":"invalid_target"'],
      ['PUT', '/api/m/gpu/target', '{"target":"legacy"}', 400, 'invalid'],
      ['PUT', '/api/m/gpu/target', '{"before":{"target":"old","enabled":true},"after":"new"}', 409, 'conflict'],
      ['PUT', '/api/m/gpu/target', '{"before":{"target":"u@gpu","enabled":true},"after":"extra"}', 409, 'machine_exists'],
      ['PUT', '/api/m/local/target', '{"before":{"target":"","enabled":true},"after":"u@box"}', 400, '"error":"local"'],
      ['PUT', '/api/m/nope/target', '{"before":{"target":"","enabled":true},"after":"u@box"}', 404, '"error":"unknown"'],
    ]);

    const settings = f.rw.settings;
    settings.set('terminal.sshEnv', 'gpu', false);
    // Same target: returns the existing machine without replacing or forgetting.
    let res = await f.rw.request('PUT', '/api/m/gpu/target', { body: '{"before":{"target":"u@gpu","enabled":true},"after":" u@gpu "}' });
    let st = (await res.json()) as State;
    expect([res.status, st.id, st.target, f.forgotten.length, settings.bool('terminal.sshEnv', 'gpu')]).toEqual([
      200,
      'gpu',
      'u@gpu',
      0,
      false,
    ]);

    // Rename gpu first to verify a custom label is kept, then replace its target.
    await f.rw.request('PUT', '/api/m/gpu/label', { body: '{"before":"gpu","after":"My GPU"}' });
    res = await f.rw.request('PUT', '/api/m/gpu/target', { body: '{"before":{"target":"u@gpu","enabled":true},"after":" u@gpu2 "}' });
    st = (await res.json()) as State;
    expect([res.status, st.label, st.target, st.kind, st.enabled, st.id.length]).toEqual([200, 'My GPU', 'u@gpu2', 'ssh', true, 16]);
    expect(st.id).not.toBe('gpu');
    expect(f.machines.get('gpu')).toBeUndefined();
    expect(f.machines.states().map((s) => s.id)).toEqual([LOCAL_ID, st.id, 'extra']);
    expect(f.forgotten).toEqual(['gpu']);
    // Its own settings follow it to the new id.
    expect([settings.bool('terminal.sshEnv', 'gpu'), settings.bool('terminal.sshEnv', st.id)]).toEqual([true, false]);
    expect(f.stored()).toEqual([{ id: st.id, label: 'My GPU', kind: 'ssh', target: 'u@gpu2', enabled: true }]);
    for (const want of ['"event":"machine.replace"', '"from":"u@gpu"', '"target":"u@gpu2"', `"next":"${st.id}"`])
      expect(f.audited()).toContain(want);

    // An --ssh machine (not stored) replaces in memory without writing to the file.
    res = await f.rw.request('PUT', '/api/m/extra/target', { body: '{"before":{"target":"extra","enabled":true},"after":"u@extra2"}' });
    const extra2 = (await res.json()) as State;
    expect([res.status, extra2.label, extra2.target, f.stored().length]).toEqual([200, 'u@extra2', 'u@extra2', 1]);
    expect(f.forgotten).toEqual(['gpu', 'extra']);
  });

  // Ordering names every machine once; the order is stored, and a hub
  // that starts over the machines file lists them in it.
  test('order', async () => {
    const f = fixture();
    await run(f, [
      ['PUT', '/api/machines/order', '{"order":["gpu","extra","local"]}', 400, 'invalid'],
      ['PUT', '/api/machines/order', '{"before":["local","gpu","extra"],"after":["gpu","local"]}', 400, 'invalid'],
      ['PUT', '/api/machines/order', '{"before":["local","gpu","extra"],"after":["gpu","gpu","local"]}', 400, 'invalid'],
      ['PUT', '/api/machines/order', '{"before":["local","gpu","extra"],"after":["gpu","nope","local"]}', 400, 'invalid'],
    ]);
    const res = await f.rw.request('PUT', '/api/machines/order', {
      body: '{"before":["local","gpu","extra"],"after":["gpu","extra","local"]}',
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as State[]).map((s) => s.id)).toEqual(['gpu', 'extra', 'local']);
    // A second window still sees the old order. It cannot undo this move.
    await run(f, [['PUT', '/api/machines/order', '{"before":["local","gpu","extra"],"after":["extra","local","gpu"]}', 409, 'conflict']]);
    expect(f.machines.states().map((s) => s.id)).toEqual(['gpu', 'extra', 'local']);
    const again = testMachines([localSpec(), sshSpec('new'), sshSpec('gpu', 'u@gpu')], { registry: Registry.open(f.path) });
    expect(again.states().map((s) => s.id)).toEqual(['gpu', 'local', 'new']);
    expect(f.audited()).toContain('"event":"machine.order"');
  });

  // Removing drops the machine and its record and tells every feature;
  // the local machine stays.
  test('remove', async () => {
    const f = fixture();
    await run(f, [
      ['DELETE', '/api/m/local', undefined, 400, '"error":"local"'],
      ['DELETE', '/api/m/nope', undefined, 404, '"error":"unknown"'],
    ]);
    let res = await f.rw.request('DELETE', '/api/m/gpu');
    expect([res.status, await res.json(), f.machines.get('gpu'), f.stored().length]).toEqual([200, { removed: 'gpu' }, undefined, 0]);
    expect(f.forgotten).toEqual(['gpu']);
    res = await f.rw.request('DELETE', '/api/m/extra');
    expect([res.status, f.machines.get('extra')]).toEqual([200, undefined]);
    for (const want of ['"event":"machine.remove"', '"target":"u@gpu"']) expect(f.audited()).toContain(want);
  });

  test('enabled', async () => {
    const f = fixture();
    await run(f, [
      ['PUT', '/api/m/nope/enabled', '{"before":true,"after":false}', 404, '"error":"unknown"'],
      ['PUT', '/api/m/gpu/enabled', '{"enabled":false}', 400, 'invalid'],
      ['PUT', '/api/m/gpu/enabled', '{"before":false,"after":"no"}', 400, 'invalid'],
    ]);
    expect(f.machines.get('gpu')!.state().enabled).toBe(true);
    let res = await f.rw.request('PUT', '/api/m/gpu/enabled', { body: '{"before":true,"after":false}' });
    expect([res.status, f.machines.get('gpu')!.state().status]).toEqual([200, 'disabled']);
    await run(f, [
      ['PUT', '/api/m/gpu/enabled', '{"before":true,"after":false}', 409, 'conflict'],
      ['PUT', '/api/m/gpu/target', '{"before":{"target":"u@gpu","enabled":true},"after":"new"}', 409, 'conflict'],
    ]);
    expect(f.stored()[0].enabled).toBe(false);
    res = await f.rw.request('PUT', '/api/m/local/enabled', { body: '{"before":true,"after":false}' });
    expect([res.status, f.stored().length]).toEqual([200, 2]);
    res = await f.rw.request('PUT', '/api/m/gpu/enabled', { body: '{"before":false,"after":true}' });
    expect([res.status, f.machines.get('gpu')!.state().status]).toEqual([200, 'connecting']);
    for (const want of ['"event":"machine.disable"', '"machine":"gpu"', '"event":"machine.enable"']) expect(f.audited()).toContain(want);
  });

  // A stored machine whose target validTarget refuses is listed in error
  // with its code, can be renamed and removed, and never reaches ssh, not
  // even through the authentication terminal.
  test('a machine with an invalid target', async () => {
    const path = join(tempDir('machines-'), 'machines.json');
    writeFileSync(
      path,
      '{"version":1,"machines":[{"id":"bad","label":"bad","kind":"ssh","target":"-oProxyCommand=touch /tmp/x","enabled":true,"future":1}]}',
    );
    const reg = Registry.open(path);
    let dials = 0;
    const machines = testMachines(loadSpecs(reg.specs(), [], 'box'), {
      registry: reg,
      dial: async () => {
        dials++;
        throw new Error('dialed');
      },
    });
    const spawned: string[][] = [];
    const t = testHub({ catalog: [machinesPlugin({ home: () => '', controlDir: '/tmp/ctl', pty: fakePty(spawned).spawn })], machines });
    const list = (await (await t.request('GET', '/api/machines')).json()) as State[];
    const { updated_at, ...bad } = list.find((s) => s.id === 'bad')!;
    expect(typeof updated_at).toBe('number');
    expect(bad).toEqual({
      id: 'bad',
      label: 'bad',
      kind: 'ssh',
      target: '-oProxyCommand=touch /tmp/x',
      enabled: true,
      status: 'error',
      code: 'invalid_target',
    });
    let res = await t.request('GET', '/api/m/bad/auth', { upgrade: () => new Response(null) });
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, 'invalid_target']);
    res = await t.request('PUT', '/api/m/bad/label', { body: '{"before":"bad","after":"Old box"}' });
    expect([res.status, Registry.open(path).specs()[0].label]).toEqual([200, 'Old box']);
    const file = readFileSync(path, 'utf8');
    expect(file).toContain('"future": 1');
    expect(file).toContain('ProxyCommand');
    res = await t.request('DELETE', '/api/m/bad');
    expect([res.status, Registry.open(path).specs().length]).toEqual([200, 0]);
    expect([dials, spawned]).toEqual([0, []]);
  });

  // A file that cannot be written fails the change with save, and the
  // machines stay as they were. (Root writes into a read-only directory.)
  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a failed save', async () => {
    const f = fixture();
    // A directory that takes no new file: the file is written beside it
    // and renamed into place, so every write of it fails.
    const { chmodSync } = await import('node:fs');
    chmodSync(dirname(f.path), 0o500);
    try {
      for (const [method, path, body] of [
        ['POST', '/api/machines', '{"target":"new"}'],
        ['PUT', '/api/m/gpu/label', '{"before":"gpu","after":"G"}'],
        ['PUT', '/api/m/gpu/target', '{"before":{"target":"u@gpu","enabled":true},"after":"u@gpu2"}'],
        ['PUT', '/api/m/gpu/enabled', '{"before":true,"after":false}'],
        ['PUT', '/api/machines/order', '{"before":["local","gpu","extra"],"after":["gpu","extra","local"]}'],
        ['DELETE', '/api/m/gpu', undefined],
      ] as const) {
        const res = await f.rw.request(method, path, { body });
        expect([method, path, res.status, ((await res.json()) as { error: string }).error]).toEqual([method, path, 500, 'save']);
      }
      expect(f.machines.states().map((s) => [s.id, s.label, s.enabled])).toEqual([
        [LOCAL_ID, 'local', true],
        ['gpu', 'gpu', true],
        ['extra', 'extra', true],
      ]);
    } finally {
      chmodSync(dirname(f.path), 0o700);
    }
  });

  // A file changed on disk (by hand) refuses changes rather than being
  // written over (machines_changed); the hub takes it when it starts again.
  test('a file changed on disk', async () => {
    const f = fixture();
    writeFileSync(f.path, readFileSync(f.path, 'utf8') + '\n');
    const res = await f.rw.request('PUT', '/api/m/gpu/label', { body: '{"before":"gpu","after":"G"}' });
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([409, 'machines_changed']);
    expect(f.machines.get('gpu')!.label).toBe('gpu');
  });

  test('list and perf', async () => {
    const f = fixture();
    const list = (await (await f.rw.request('GET', '/api/machines')).json()) as State[];
    expect(list.map((s) => [s.id, s.kind, s.status])).toEqual([
      [LOCAL_ID, 'local', 'connecting'],
      ['gpu', 'ssh', 'connecting'],
      ['extra', 'ssh', 'connecting'],
    ]);
    const res = await f.rw.request('GET', '/api/perf', { host: 'localhost:7780' });
    const u = (await res.json()) as Record<string, number>;
    expect(res.status).toBe(200);
    expect(Object.keys(u).sort()).toEqual(['cpu_ms', 'cpus', 'memory', 'uptime_ms']);
    expect(u.cpu_ms).toBeGreaterThanOrEqual(0);
    expect(u.uptime_ms).toBeGreaterThanOrEqual(0);
    expect(u.memory).toBeGreaterThan(0);
    expect(u.cpus).toBeGreaterThanOrEqual(1);
  });
});

test('mutating routes are guarded', async () => {
  const machines = testMachines([localSpec(), sshSpec('x')]);
  const hub = testHub({
    catalog: [machinesPlugin({ home: () => '', controlDir: '/tmp/ctl' })],
    machines,
    guard: { allowedOrigins: ['https://ide.example.com'] },
  });
  const writableGET = [
    'GET /api/m/:id/auth', // starts an interactive ssh login
    'GET /api/m/:id/auth/secret', // whether a sign-in secret is saved: the machine's management
    // Changes nothing, but only adding a machine needs the hub host's ssh
    // aliases: guarded as the changes are.
    'GET /api/ssh/hosts',
    'GET /api/machines/known-hosts',
  ];
  const { problems, checked } = await checkGuarded(hub, { machine: 'x', writableGET });
  expect(problems).toEqual([]);
  expect(checked.sort()).toEqual([
    'DELETE /api/m/:id',
    'DELETE /api/m/:id/auth/login',
    'DELETE /api/m/:id/auth/secret',
    'DELETE /api/machines/known-hosts/:id',
    'GET /api/m/:id/auth',
    'GET /api/m/:id/auth/secret',
    'GET /api/machines/known-hosts',
    'GET /api/ssh/hosts',
    'POST /api/m/:id/auth/login',
    'POST /api/machines',
    'POST /api/machines/resume',
    'PUT /api/m/:id/enabled',
    'PUT /api/m/:id/label',
    'PUT /api/m/:id/target',
    'PUT /api/machines/order',
  ]);
});

// The Add Machine dialog's list of the hub host's ssh aliases: aliases
// that are no machine's target yet, with their HostName and User only;
// none from another site, and an empty list without a
// configuration or a home.
test('ssh hosts', async () => {
  const home = tempDir('home-');
  mkdirSync(join(home, '.ssh'), { mode: 0o700 });
  writeFileSync(
    join(home, '.ssh', 'config'),
    `Host gpu extra lab bad|alias *.corp
  HostName 10.0.0.5
  User yutong
  IdentityFile ~/.ssh/id_secret
Host EXTRA2 other
`,
  );
  let current = tempDir('home-');
  const f = fixture({ home: () => current });
  const get = (t: TestHub, origin?: string) => t.request('GET', '/api/ssh/hosts', { origin });
  let res = await get(f.rw);
  expect([res.status, await res.text()]).toEqual([200, '[]']);
  current = home;
  res = await get(f.rw, TEST_ORIGIN);
  const body = await res.text();
  // gpu is u@gpu's host and extra a target: both are machines already.
  expect([res.status, JSON.parse(body)]).toEqual([
    200,
    [{ alias: 'lab', hostname: '10.0.0.5', user: 'yutong' }, { alias: 'EXTRA2' }, { alias: 'other' }],
  ]);
  expect(body).not.toContain('id_secret');
  expect((await get(f.rw, 'https://evil.example')).status).toBe(403);
  current = '';
  res = await get(f.rw);
  expect([res.status, await res.text()]).toEqual([200, '[]']);
});

test('targetHost', () => {
  for (const [i, want] of Object.entries({
    gpu: 'gpu',
    'me@gpu': 'gpu',
    'ssh://me@gpu:2222': 'gpu',
    'gpu:22': 'gpu',
    'me@[fe80::1%en0]:22': 'fe80::1%en0',
    'fe80::1': 'fe80::1',
    'u%40x@h': 'h',
  }))
    expect([i, targetHost(i)]).toEqual([i, want]);
});

/** A SpawnPty whose program echoes the first line it reads ("got:<line>")
 * and exits. */
function fakePty(spawned: string[][] = [], sizes: Array<{ cols: number; rows: number }> = []) {
  let kills = 0;
  const spawn: SpawnPty = (argv, size) => {
    spawned.push([...argv]);
    sizes.push(size);
    const listeners: Array<(d: Uint8Array) => void> = [];
    let exit!: (code: number) => void;
    let input = '';
    const pty: Pty = {
      write(d) {
        input += typeof d === 'string' ? d : Buffer.from(d).toString();
        const i = input.indexOf('\r');
        if (i < 0) return;
        const out = Buffer.from(`${input.slice(0, i)}\r\ngot:${input.slice(0, i)}\r\n`);
        setTimeout(() => {
          for (const l of listeners) l(out);
          exit(0);
        }, 0);
      },
      resize() {},
      kill: () => void kills++,
      onData: (fn) => void listeners.push(fn),
      exited: new Promise((r) => (exit = r)),
    };
    return pty;
  };
  return { spawn, kills: () => kills };
}

describe('ssh login', () => {
  // Without a control directory (Windows: ssh shares no connections) or a
  // terminal on the hub's host the endpoint refuses a login.
  test('needs a control directory', async () => {
    const machines = testMachines([sshSpec('gpu')]);
    const upgrade = () => new Response(null);
    for (const [o, status, code] of [
      [{ controlDir: '' }, 501, 'ssh_login_unsupported'],
      [{ controlDir: '/tmp/ctl' }, 501, 'ssh_login_unsupported'],
      [{ controlDir: '', pty: fakePty().spawn }, 501, 'ssh_login_unsupported'],
    ] as const) {
      const t = testHub({ catalog: [machinesPlugin({ home: () => '', ...o })], machines });
      const res = await t.request('GET', '/api/m/gpu/auth', { upgrade });
      expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([status, code]);
    }
    const t = testHub({
      catalog: [machinesPlugin({ home: () => '', controlDir: '/tmp/ctl', pty: fakePty().spawn })],
      machines: testMachines([localSpec(), sshSpec('gpu')]),
    });
    let res = await t.request('GET', '/api/m/gpu/auth');
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([426, 'upgrade_required']);
    res = await t.request('GET', '/api/m/local/auth', { upgrade });
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, 'not_ssh']);
  });

  // The login runs ssh in a terminal of the hub's host, bridged to a
  // channel: what the page types reaches it, its output reaches the page,
  // and the channel closes with "done" once ssh exited; a closed channel
  // ends the program.
  test('bridges a terminal', async () => {
    const spawned: string[][] = [];
    const sizes: Array<{ cols: number; rows: number }> = [];
    const pty = fakePty(spawned, sizes);
    const machines = testMachines([sshSpec('gpu', 'u@gpu')]);
    const t = testHub({
      catalog: [machinesPlugin({ home: () => '', controlDir: '/tmp/ctl', pty: pty.spawn, ptyDrainMs: 300 })],
      machines,
    });
    const { a, b } = channelPair();
    const out: Message[] = [];
    let closed: [number, string] | undefined;
    b.adopt(() => ({ message: (m) => void out.push(m), close: (code, reason) => void (closed = [code, reason]) }));
    let woken = false;
    const m = machines.get('gpu')!;
    const wake = m.wake.bind(m);
    m.wake = () => {
      woken = true;
      wake();
    };
    const res = await t.request('GET', '/api/m/gpu/auth?cols=80&rows=24', {
      upgrade: (open: ChannelOpen) => {
        a.adopt(open);
        return new Response(null);
      },
    });
    expect(res.status).toBe(200);
    expect(spawned).toEqual([authCommand('/tmp/ctl', 'u@gpu')]);
    expect(sizes).toEqual([{ cols: 80, rows: 24 }]);
    b.send('hi\r');
    await waitFor('the channel to close', () => closed !== undefined, 3000);
    expect(Buffer.concat(out.map((d) => Buffer.from(d))).toString()).toContain('got:hi');
    expect(closed).toEqual([CloseCode.Normal, 'done']);
    expect(woken).toBe(true);
    const rec = t.audit.records().find((r) => r.event === 'ssh.auth');
    expect(rec).toMatchObject({ machine: 'gpu', target: 'u@gpu' });

    // A size out of bounds is the default one; the page leaving ends ssh.
    const p2 = channelPair();
    p2.b.adopt(() => ({ message: () => {} }));
    await t.request('GET', '/api/m/gpu/auth?cols=0&rows=99999', {
      upgrade: (open: ChannelOpen) => {
        p2.a.adopt(open);
        return new Response(null);
      },
    });
    expect(sizes[1]).toEqual({ cols: 100, rows: 24 });
    const kills = pty.kills();
    p2.b.close();
    await waitFor('pty killed on close', () => pty.kills() === kills + 1);
    expect(pty.kills()).toBe(kills + 1);
  });

  // A process that stays silent for >100 ms before exiting (for example ssh
  // connecting to a refusing port on a busy host) still has its buffered PTY
  // output drained when data arrives shortly after exited resolves.
  extended('drains PTY output arriving shortly after a delayed exit', async () => {
    const spawn: SpawnPty = () => {
      const listeners: Array<(d: Uint8Array) => void> = [];
      const exited = new Promise<number>((resolve) => {
        setTimeout(() => {
          resolve(255);
          setTimeout(() => {
            const bytes = new TextEncoder().encode('ssh: connect to host 127.0.0.1 port 9: Connection refused\r\n');
            for (const fn of listeners) fn(bytes);
          }, 30);
        }, 120);
      });
      return {
        write: () => {},
        resize: () => {},
        kill: () => {},
        onData: (fn) => void listeners.push(fn),
        exited,
      };
    };
    const machines = testMachines([sshSpec('gpu', 'u@gpu')]);
    const t = testHub({
      catalog: [machinesPlugin({ home: () => '', controlDir: '/tmp/ctl', pty: spawn, ptyDrainMs: 500 })],
      machines,
    });
    const { a, b } = channelPair();
    const out: Message[] = [];
    let closed: [number, string] | undefined;
    b.adopt(() => ({ message: (m) => void out.push(m), close: (code, reason) => void (closed = [code, reason]) }));
    const res = await t.request('GET', '/api/m/gpu/auth?cols=80&rows=24', {
      upgrade: (open: ChannelOpen) => {
        a.adopt(open);
        return new Response(null);
      },
    });
    expect(res.status).toBe(200);
    await waitFor('the channel to close', () => closed !== undefined, 3000);
    expect(Buffer.concat(out.map((d) => Buffer.from(d))).toString()).toMatch(/Connection refused/);
    expect(closed).toEqual([CloseCode.Normal, 'done']);
  });
});

describe('pages', () => {
  // A page starts from the list of machines and follows their states and
  // agents' events; the event that sounds goes to the page used last.
  test('machine messages', async () => {
    const machines = testMachines([localSpec(), sshSpec('gpu')]);
    const t = testHub({ catalog: [machinesPlugin({ home: () => '', controlDir: '' })], machines });
    await t.hub.ready;
    const connect = () => {
      const { a, b } = channelPair();
      const got: Array<Record<string, unknown>> = [];
      a.adopt((ch) => t.hub.pages.connect(ch, { client: 'remote', who: {} }));
      b.adopt(() => ({
        message: (m) => {
          const msg = JSON.parse(m as string);
          if (msg.t !== 'plugins') got.push(msg);
        },
      }));
      return { got, send: (m: object) => b.send(JSON.stringify(m)), close: () => b.close() };
    };
    const p1 = connect();
    const p2 = connect();
    await waitFor('initial machines list', () => p1.got.length >= 1 && p2.got.length >= 1);
    expect(p1.got[0]).toMatchObject({ t: 'machines', list: [{ id: LOCAL_ID }, { id: 'gpu' }] });
    p2.send({ t: 'active', idle: 0 });
    p1.send({ t: 'active', idle: 10_000 });
    await new Promise((r) => setTimeout(r, 0));
    machines.publishAgent({ m: 'gpu', data: { state: 'done' } });
    machines.get('gpu')!.setLabel('GPU');
    await waitFor('agent and label updates', () => p1.got.length >= 3 && p2.got.length >= 2);
    expect(p1.got.slice(1)).toEqual([
      { t: 'agent', m: 'gpu', data: { state: 'done' }, sound: false },
      { t: 'machine', state: expect.objectContaining({ id: 'gpu', label: 'GPU' }) },
    ]);
    expect(p2.got[1]).toEqual({ t: 'agent', m: 'gpu', data: { state: 'done' }, sound: true });
    // A page that left follows nothing.
    p2.close();
    await new Promise((r) => setTimeout(r, 0));
    const n = p2.got.length;
    machines.publishAgent({ m: 'gpu', data: 2 });
    await waitFor('p1 got second agent event', () => p1.got.length >= 4);
    expect(p2.got.length).toBe(n);
    // Adding broadcasts the list.
    const res = await t.request('POST', '/api/machines', { body: '{"target":"new"}' });
    expect(res.status).toBe(201);
    await waitFor('updated machines list', () => p1.got.at(-1)?.t === 'machines');
    expect(p1.got.at(-1)).toMatchObject({ t: 'machines', list: [{ id: LOCAL_ID }, { id: 'gpu' }, { target: 'new' }] });
  });

  test('paired phones receive agent events from each machine', async () => {
    const machines = testMachines([localSpec(), sshSpec('gpu')]);
    const t = testHub({
      catalog: [machinesPlugin({ home: () => '', controlDir: '' })],
      machines,
    });
    const { a, b } = channelPair();
    const scoped: Array<Record<string, unknown>> = [];
    a.adopt((ch) =>
      t.hub.pages.connect(ch, {
        client: 'remote',
        who: { user: 'alice' },
        deviceClass: 'mobile',
      }),
    );
    b.adopt(() => ({ message: (m) => void scoped.push(JSON.parse(m as string)) }));
    await waitFor('initial list', () => scoped.length >= 1);
    machines.publishAgent({ m: 'gpu', data: { terminal: 't1', agent: 'claude', agent_status: 'blocked' } });
    machines.publishAgent({ m: LOCAL_ID, data: { terminal: 't2', agent: 'claude', agent_status: 'blocked' } });
    machines.publishAgent({ m: 'gpu', data: { chat: 'c1', agent: 'claude', agent_status: 'blocked' } });
    machines.publishAgent({ m: LOCAL_ID, data: { chat: 'c2', agent: 'claude', agent_status: 'blocked' } });
    await waitFor('agent events', () => scoped.filter((x) => x.t === 'agent').length === 4);
    const told = scoped
      .filter((x) => x.t === 'agent')
      .map((x) => {
        const d = x.data as { terminal?: string; chat?: string };
        return [x.m, d.terminal ?? d.chat];
      });
    expect(told).toEqual([
      ['gpu', 't1'],
      [LOCAL_ID, 't2'],
      ['gpu', 'c1'],
      [LOCAL_ID, 'c2'],
    ]);
    b.close();
  });

  const phone = (t: TestHub) => {
    const { a, b } = channelPair();
    a.adopt((ch) => t.hub.pages.connect(ch, { client: 'remote', deviceClass: 'mobile', who: { remote: '10.0.0.1' } }));
    b.adopt(() => ({ message: () => {} }));
    return (msg: object) => b.send(JSON.stringify(msg));
  };
  test('retry', async () => {
    const dial = agentDialer();
    const machines = testMachines([sshSpec('x')], { dial });
    const t = testHub({ catalog: [machinesPlugin({ home: () => '', controlDir: '' })], machines });
    stops.push(running(machines));
    const m = machines.get('x')!;
    await waitFor('ready', () => m.ready);
    const first = m.live();
    let wakes = 0;
    const wake = m.wake.bind(m);
    m.wake = () => {
      wakes++;
      wake();
    };
    const send = phone(t);
    send({ t: 'retry', m: 'nope' });
    send({ t: 'retry' });
    send({ t: 'retry', m: 'x' });
    await waitFor('writable wake', () => wakes === 1);
    expect([wakes, m.live() === first]).toEqual([1, true]);
  });

  test('stop', async () => {
    let dials = 0;
    const machines = testMachines([sshSpec('x')], {
      dial: async () => {
        dials++;
        throw new Error('connection refused');
      },
    });
    const t = testHub({ catalog: [machinesPlugin({ home: () => '', controlDir: '' })], machines });
    stops.push(running(machines));
    const m = machines.get('x')!;
    await waitFor('auto-retrying', () => dials >= 1 && m.state().status === 'error' && m.state().recovery === 'retrying');
    const send = phone(t);
    send({ t: 'stop', m: 'nope' });
    send({ t: 'stop' });
    send({ t: 'stop', m: 'x' });
    await waitFor('stopped', () => m.state().status === 'error' && m.state().recovery === 'stopped');
    const count = dials;
    await new Promise((r) => setTimeout(r, 0));
    expect([dials, m.state().enabled]).toEqual([count, true]);
  });

  test('POST /api/machines/resume resumes SSH machines', async () => {
    const f = fixture();
    const resumed: string[] = [];
    for (const m of f.machines.list()) {
      const orig = m.resume.bind(m);
      m.resume = () => {
        const ok = orig();
        if (ok) resumed.push(m.id);
        return ok;
      };
    }
    const ok = await f.rw.request('POST', '/api/machines/resume');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, resumed: 2 });
    expect(resumed.sort()).toEqual(['extra', 'gpu']);
  });

  // POST /api/machines/resume skips disabled, stopped and unusable SSH machines
  // without counting them or clearing their saved-secret quiet cooldowns; active
  // SSH machines have their cooldown cleared, and WS retry clears quiet on retry.
  test('POST /api/machines/resume skips disabled/stopped/unusable SSH machines and clears quiet only for resumed ones and on retry', async () => {
    const loginCalls: string[] = [];
    const fakeAskpass = {
      supported: true,
      login: async (o: { target: string }) => {
        loginCalls.push(o.target);
        // Fail before reaching any prompt so SSHLogins puts the machine into quiet cooldown.
        return { ok: false, code: 'failed' as const, detail: 'unreachable' };
      },
    } as unknown as Askpass;
    const fakeSecrets = {
      state: () => 'open',
      infos: () => [],
      save: async () => {},
      forget: async () => false,
      use: async (_id: string, target: string) => [{ kind: 'password' as const, prompt: `${target}'s password:`, take: async () => 'pw' }],
    } as unknown as SSHSecrets;

    const specs = [
      localSpec(),
      sshSpec('gpu', 'u@gpu'),
      sshSpec('stopped', 'u@stopped'),
      { ...sshSpec('off', 'u@off'), enabled: false },
      sshSpec('bad', '-oProxyCommand=x'),
    ];
    const machines = testMachines(specs);
    machines.get('stopped')!.stop();

    const t = testHub({
      catalog: [
        machinesPlugin({
          home: () => '',
          controlDir: '/tmp/ctl',
          askpass: fakeAskpass,
          loginTiming: { autoRetryMs: 60_000 },
        }),
        defineHubPlugin(vault, { id: 'vault', routes: [] }, (ctx) => {
          ctx.contribute(sshSecrets, fakeSecrets);
        }),
      ],
      machines,
    });
    await t.hub.ready;
    const ac = new AbortController();
    const tryAuto = (id: string) => machines.storedLogin!(machines.get(id)!.spec(), ac.signal);

    // Put active, stopped and disabled SSH machines into quiet cooldown.
    for (const id of ['gpu', 'stopped', 'off']) expect(await tryAuto(id)).toBe(false);
    expect(loginCalls).toEqual(['u@gpu', 'u@stopped', 'u@off']);
    // Second call is suppressed by quiet cooldown for all three.
    for (const id of ['gpu', 'stopped', 'off']) expect(await tryAuto(id)).toBe(false);
    expect(loginCalls).toEqual(['u@gpu', 'u@stopped', 'u@off']);

    // POST /api/machines/resume only resumes 'gpu' (skips local, stopped, off, bad).
    const res = await t.request('POST', '/api/machines/resume');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, resumed: 1 });

    // Only 'gpu' had its quiet cooldown cleared; 'stopped' and 'off' stay quiet.
    loginCalls.length = 0;
    for (const id of ['gpu', 'stopped', 'off']) expect(await tryAuto(id)).toBe(false);
    expect(loginCalls).toEqual(['u@gpu']);

    const stoppedM = machines.get('stopped')!;
    let woken = 0;
    const origWake = stoppedM.wake.bind(stoppedM);
    stoppedM.wake = () => {
      woken++;
      origWake();
    };
    phone(t)({ t: 'retry', m: 'stopped' });
    await waitFor('stopped woken by retry', () => woken === 1);
    loginCalls.length = 0;
    expect(await tryAuto('stopped')).toBe(false);
    expect(loginCalls).toEqual(['u@stopped']);
  });
});
