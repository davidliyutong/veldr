import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Level } from '#kernel/access/index.ts';
import { Caller } from '#kernel/access/caller.ts';
import { channelPair, CloseCode, type ChannelOpen, type Message } from '#kernel/channel.ts';
import { defineFeature } from '#kernel/feature.ts';
import { Registry } from '#kernel/machines/registry.ts';
import { loadSpecs, LOCAL_ID, type State } from '#kernel/machines/spec.ts';
import { authCommand } from '#kernel/machines/transport/ssh.ts';
import type { Askpass } from '#kernel/machines/transport/askpass.ts';
import type { SSHSecrets } from '#features/vault/ops/ssh.ts';
import type { Pty, SpawnPty } from '#kernel/pty.ts';
import { extended } from '#shared/testdata/extended.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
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
} from '#kernel/testing.ts';
import { machinesFeature, targetHost, type MachinesFeatureOptions } from './hub.ts';

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
});

/** A hub with the local machine, a stored SSH machine (gpu) and an --ssh
 * machine (extra), over a machines file in a temporary directory. The
 * machines do not connect. */
function fixture(o: Partial<MachinesFeatureOptions> = {}) {
  const path = join(tempDir('machines-'), 'machines.json');
  const reg = Registry.open(path);
  reg.put(sshSpec('gpu', 'u@gpu'));
  const machines = testMachines([localSpec(), sshSpec('gpu', 'u@gpu'), sshSpec('extra')], { registry: reg });
  const forgotten: string[] = [];
  const forgetter = defineFeature({ id: 'forget', toggle: false, setup: (ctx) => ctx.onForget((id) => void forgotten.push(id)) });
  const opts: MachinesFeatureOptions = { home: () => '', controlDir: '', ...o };
  const hub = (level: Level = 'admin') => testHub({ features: [machinesFeature(opts), forgetter], machines, level });
  const rw = hub();
  return {
    path,
    machines,
    rw,
    viewer: () => hub('view'),
    operator: () => hub('operate'),
    forgotten,
    stored: () => Registry.open(path).specs(),
    audited: () => rw.audit.text(),
  };
}

type Case = [asViewer: boolean, method: string, path: string, body: string | undefined, status: number, want: string];

async function run(f: ReturnType<typeof fixture>, cases: Case[]) {
  const viewer = f.viewer();
  for (const [asViewer, method, path, body, status, want] of cases) {
    const res = await (asViewer ? viewer : f.rw).request(method, path, { body });
    const text = await res.text();
    expect([method, path, body, asViewer, res.status, text.includes(want) ? want : text]).toEqual([
      method,
      path,
      body,
      asViewer,
      status,
      want,
    ]);
  }
}

const FORBIDDEN = '"error":"forbidden"';

describe('machines API', () => {
  // Adding stores an SSH machine and adds it to the running hub; targets
  // that would read as options, odd labels, a target the hub has and
  // viewers are refused.
  test('add', async () => {
    const f = fixture();
    await run(f, [
      [false, 'POST', '/api/machines', '{"target":"-oProxyCommand=x"}', 400, '"error":"invalid_target"'],
      [false, 'POST', '/api/machines', '{"target":"a b"}', 400, '"error":"invalid_target"'],
      [false, 'POST', '/api/machines', '{"target":""}', 400, '"error":"invalid_target"'],
      [false, 'POST', '/api/machines', '{}', 400, '"error":"invalid_target"'],
      [false, 'POST', '/api/machines', '{"target":"h!x"}', 400, '"error":"invalid_target"'],
      [false, 'POST', '/api/machines', '{"target":"box;id"}', 400, '"error":"invalid_target"'],
      [false, 'POST', '/api/machines', '{"target":"$(id)"}', 400, '"error":"invalid_target"'],
      [false, 'POST', '/api/machines', '{"target":"box\\u000aid"}', 400, '"error":"invalid_target"'],
      [false, 'POST', '/api/machines', '{"target":"box","label":"a\\nb"}', 400, '"error":"invalid"'],
      [false, 'POST', '/api/machines', `{"target":"box","label":"${'x'.repeat(65)}"}`, 400, '"error":"invalid"'],
      [false, 'POST', '/api/machines', '{', 400, '"error":"invalid"'],
      [false, 'POST', '/api/machines', '{"target":1}', 400, '"error":"invalid"'],
      [false, 'POST', '/api/machines', '{"target":"u@gpu"}', 409, 'machine_exists'],
      [false, 'POST', '/api/machines', '{"target":"extra"}', 409, 'machine_exists'],
      [true, 'POST', '/api/machines', '{"target":"box"}', 403, FORBIDDEN],
      [false, 'GET', '/api/machines/add?target=box', undefined, 404, 'not_found'],
      [false, 'POST', '/api/machines/refresh', '', 404, 'not_found'],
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
    // A viewer's refusals and requests that never reached the route are not
    // audited as its event.
    expect(f.rw.audit.records().filter((r) => r.event === 'machine.add').length).toBe(14 + 6);
  });

  // Renaming changes the label at once; it is stored for stored machines
  // and kept for this run for --ssh ones. Empty, odd or taken labels and
  // viewers are refused.
  test('rename', async () => {
    const f = fixture();
    await run(f, [
      [false, 'PUT', '/api/m/gpu/label', '{"label":"  "}', 400, 'invalid'],
      [false, 'PUT', '/api/m/gpu/label', '{"label":"a\\u0007b"}', 400, 'invalid'],
      [false, 'PUT', '/api/m/gpu/label', `{"label":"${'x'.repeat(65)}"}`, 400, 'invalid'],
      [false, 'PUT', '/api/m/gpu/label', '{}', 400, 'invalid'],
      [false, 'PUT', '/api/m/gpu/label', '{"label":"extra"}', 409, 'label_taken'],
      [false, 'PUT', '/api/m/nope/label', '{"label":"x"}', 404, '"error":"unknown"'],
      [true, 'PUT', '/api/m/gpu/label', '{"label":"x"}', 403, FORBIDDEN],
    ]);
    const res = await f.rw.request('PUT', '/api/m/gpu/label', { body: '{"label":" -GPU box "}' });
    expect([res.status, ((await res.json()) as State).label, f.machines.get('gpu')!.label]).toEqual([200, '-GPU box', '-GPU box']);
    expect(f.stored()[0].label).toBe('-GPU box');
    expect((await f.rw.request('PUT', '/api/m/extra/label', { body: '{"label":"Extra"}' })).status).toBe(200);
    expect([f.machines.get('extra')!.label, f.stored().length]).toEqual(['Extra', 1]);
    expect((await f.rw.request('PUT', '/api/m/local/label', { body: '{"label":"Workstation"}' })).status).toBe(200);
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
      [false, 'PUT', '/api/m/gpu/target', '{"target":"-oProxyCommand=x"}', 400, '"error":"invalid_target"'],
      [false, 'PUT', '/api/m/gpu/target', '{"target":""}', 400, '"error":"invalid_target"'],
      [false, 'PUT', '/api/m/gpu/target', '{}', 400, 'invalid'],
      [false, 'PUT', '/api/m/gpu/target', '{"target":"extra"}', 409, 'machine_exists'],
      [false, 'PUT', '/api/m/local/target', '{"target":"u@box"}', 400, '"error":"local"'],
      [false, 'PUT', '/api/m/nope/target', '{"target":"u@box"}', 404, '"error":"unknown"'],
      [true, 'PUT', '/api/m/gpu/target', '{"target":"u@box"}', 403, FORBIDDEN],
    ]);

    // Same target: returns the existing machine without replacing or forgetting.
    let res = await f.rw.request('PUT', '/api/m/gpu/target', { body: '{"target":" u@gpu "}' });
    let st = (await res.json()) as State;
    expect([res.status, st.id, st.target, f.forgotten.length, f.rw.moved.length]).toEqual([200, 'gpu', 'u@gpu', 0, 0]);

    // Rename gpu first to verify a custom label is kept, then replace its target.
    await f.rw.request('PUT', '/api/m/gpu/label', { body: '{"label":"My GPU"}' });
    res = await f.rw.request('PUT', '/api/m/gpu/target', { body: '{"target":" u@gpu2 "}' });
    st = (await res.json()) as State;
    expect([res.status, st.label, st.target, st.kind, st.enabled, st.id.length]).toEqual([200, 'My GPU', 'u@gpu2', 'ssh', true, 16]);
    expect(st.id).not.toBe('gpu');
    expect(f.machines.get('gpu')).toBeUndefined();
    expect(f.machines.states().map((s) => s.id)).toEqual([LOCAL_ID, st.id, 'extra']);
    expect(f.forgotten).toEqual(['gpu']);
    // Its own settings follow it to the new id.
    expect(f.rw.moved).toEqual([['gpu', st.id]]);
    expect(f.stored()).toEqual([{ id: st.id, label: 'My GPU', kind: 'ssh', target: 'u@gpu2', enabled: true }]);
    for (const want of ['"event":"machine.replace"', '"from":"u@gpu"', '"target":"u@gpu2"', `"next":"${st.id}"`])
      expect(f.audited()).toContain(want);

    // An --ssh machine (not stored) replaces in memory without writing to the file.
    res = await f.rw.request('PUT', '/api/m/extra/target', { body: '{"target":"u@extra2"}' });
    const extra2 = (await res.json()) as State;
    expect([res.status, extra2.label, extra2.target, f.stored().length]).toEqual([200, 'u@extra2', 'u@extra2', 1]);
    expect(f.forgotten).toEqual(['gpu', 'extra']);
  });

  // Ordering names every machine once; the order is stored, and a hub
  // that starts over the machines file lists them in it.
  test('order', async () => {
    const f = fixture();
    await run(f, [
      [false, 'PUT', '/api/machines/order', '{}', 400, 'invalid'],
      [false, 'PUT', '/api/machines/order', '{"order":["gpu","local"]}', 400, 'invalid'],
      [false, 'PUT', '/api/machines/order', '{"order":["gpu","gpu","local"]}', 400, 'invalid'],
      [false, 'PUT', '/api/machines/order', '{"order":["gpu","nope","local"]}', 400, 'invalid'],
      [true, 'PUT', '/api/machines/order', '{"order":["gpu","extra","local"]}', 403, FORBIDDEN],
    ]);
    const res = await f.rw.request('PUT', '/api/machines/order', { body: '{"order":["gpu","extra","local"]}' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as State[]).map((s) => s.id)).toEqual(['gpu', 'extra', 'local']);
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
      [false, 'DELETE', '/api/m/local', undefined, 400, '"error":"local"'],
      [false, 'DELETE', '/api/m/nope', undefined, 404, '"error":"unknown"'],
      [true, 'DELETE', '/api/m/gpu', undefined, 403, FORBIDDEN],
    ]);
    let res = await f.rw.request('DELETE', '/api/m/gpu');
    expect([res.status, await res.json(), f.machines.get('gpu'), f.stored().length]).toEqual([200, { removed: 'gpu' }, undefined, 0]);
    expect(f.forgotten).toEqual(['gpu']);
    res = await f.rw.request('DELETE', '/api/m/extra');
    expect([res.status, f.machines.get('extra')]).toEqual([200, undefined]);
    for (const want of ['"event":"machine.remove"', '"target":"u@gpu"']) expect(f.audited()).toContain(want);
  });

  // Enabling and disabling is a mutation: refused for a viewer,
  // checked, audited and stored.
  test('enabled', async () => {
    const f = fixture();
    await run(f, [
      [true, 'PUT', '/api/m/gpu/enabled', '{"enabled":false}', 403, FORBIDDEN],
      [false, 'PUT', '/api/m/nope/enabled', '{"enabled":false}', 404, '"error":"unknown"'],
      [false, 'PUT', '/api/m/gpu/enabled', '{}', 400, 'invalid'],
      [false, 'PUT', '/api/m/gpu/enabled', '{"enabled":"no"}', 400, 'invalid'],
    ]);
    expect(f.machines.get('gpu')!.state().enabled).toBe(true);
    let res = await f.rw.request('PUT', '/api/m/gpu/enabled', { body: '{"enabled":false}' });
    expect([res.status, f.machines.get('gpu')!.state().status]).toEqual([200, 'disabled']);
    expect(f.stored()[0].enabled).toBe(false);
    res = await f.rw.request('PUT', '/api/m/local/enabled', { body: '{"enabled":false}' });
    expect([res.status, f.stored().length]).toEqual([200, 2]);
    res = await f.rw.request('PUT', '/api/m/gpu/enabled', { body: '{"enabled":true}' });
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
    const t = testHub({ features: [machinesFeature({ home: () => '', controlDir: '/tmp/ctl', pty: fakePty(spawned).spawn })], machines });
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
    res = await t.request('PUT', '/api/m/bad/label', { body: '{"label":"Old box"}' });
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
        ['PUT', '/api/m/gpu/label', '{"label":"G"}'],
        ['PUT', '/api/m/gpu/target', '{"target":"u@gpu2"}'],
        ['PUT', '/api/m/gpu/enabled', '{"enabled":false}'],
        ['PUT', '/api/machines/order', '{"order":["gpu","extra","local"]}'],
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
    const res = await f.rw.request('PUT', '/api/m/gpu/label', { body: '{"label":"G"}' });
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([409, 'machines_changed']);
    expect(f.machines.get('gpu')!.label).toBe('gpu');
  });

  test('list and perf', async () => {
    const f = fixture();
    const viewer = f.viewer();
    const list = (await (await viewer.request('GET', '/api/machines')).json()) as State[];
    expect(list.map((s) => [s.id, s.kind, s.status])).toEqual([
      [LOCAL_ID, 'local', 'connecting'],
      ['gpu', 'ssh', 'connecting'],
      ['extra', 'ssh', 'connecting'],
    ]);
    // The hub process's use of the system, for those who operate: a viewer
    // is refused it (monitoring is no operation of a viewer).
    const refused = await viewer.request('GET', '/api/perf', { host: 'localhost:7780' });
    expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([403, 'forbidden']);
    const res = await f.operator().request('GET', '/api/perf', { host: 'localhost:7780' });
    const u = (await res.json()) as Record<string, number>;
    expect(res.status).toBe(200);
    expect(Object.keys(u).sort()).toEqual(['cpu_ms', 'cpus', 'memory', 'uptime_ms']);
    expect(u.cpu_ms).toBeGreaterThanOrEqual(0);
    expect(u.uptime_ms).toBeGreaterThanOrEqual(0);
    expect(u.memory).toBeGreaterThan(0);
    expect(u.cpus).toBeGreaterThanOrEqual(1);
  });
});

// Every route that changes something, taken from the hub's own route
// table: a request from another site is refused, and so is a viewer's. A
// route added without mutating or writable fails here.
test('mutating routes are guarded', async () => {
  const machines = testMachines([localSpec(), sshSpec('x')]);
  const make = (level: Level): TestHub =>
    testHub({
      features: [machinesFeature({ home: () => '', controlDir: '/tmp/ctl' })],
      machines,
      level,
      guard: { allowedOrigins: ['https://ide.example.com'] },
    });
  const writableGET = [
    'GET /api/m/:id/auth', // starts an interactive ssh login
    'GET /api/m/:id/auth/secret', // whether a sign-in secret is saved: the machine's management
    // Changes nothing, but only adding a machine needs the hub host's ssh
    // aliases: guarded as the changes are.
    'GET /api/ssh/hosts',
    // The keys the hub trusts: an administrator's.
    'GET /api/machines/known-hosts',
  ];
  const { problems, checked } = await checkGuarded(make('admin'), make('view'), { machine: 'x', writableGET });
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
// none from another site or for a viewer, and an empty list without a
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
  res = await get(f.viewer());
  const text = await res.text();
  expect([res.status, text.includes('lab')]).toEqual([403, false]);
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
      const t = testHub({ features: [machinesFeature({ home: () => '', ...o })], machines });
      const res = await t.request('GET', '/api/m/gpu/auth', { upgrade });
      expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([status, code]);
    }
    const t = testHub({
      features: [machinesFeature({ home: () => '', controlDir: '/tmp/ctl', pty: fakePty().spawn })],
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
      features: [machinesFeature({ home: () => '', controlDir: '/tmp/ctl', pty: pty.spawn, ptyDrainMs: 300 })],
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

  // ssh asks the terminal about a key never seen: only an administrator
  // may trust one there, as in the sign-in prompt.
  test("refuses a new host key in an operator's terminal", async () => {
    const spawned: string[][] = [];
    const pty = fakePty(spawned, []);
    const machines = testMachines([sshSpec('gpu', 'u@gpu')]);
    const t = testHub({
      features: [machinesFeature({ home: () => '', controlDir: '/tmp/ctl', pty: pty.spawn, ptyDrainMs: 300 })],
      machines,
      level: 'operate',
    });
    const p = channelPair();
    p.b.adopt(() => ({ message: () => {} }));
    await t.request('GET', '/api/m/gpu/auth?cols=80&rows=24', {
      upgrade: (open: ChannelOpen) => {
        p.a.adopt(open);
        return new Response(null);
      },
    });
    expect(spawned).toEqual([authCommand('/tmp/ctl', 'u@gpu', ['-o', 'StrictHostKeyChecking=yes'])]);
    p.b.close();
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
      features: [machinesFeature({ home: () => '', controlDir: '/tmp/ctl', pty: spawn, ptyDrainMs: 500 })],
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
    const t = testHub({ features: [machinesFeature({ home: () => '', controlDir: '' })], machines });
    const connect = () => {
      const { a, b } = channelPair();
      const got: Array<Record<string, unknown>> = [];
      a.adopt((ch) => t.hub.pages.connect(ch, { client: 'remote', level: 'admin', who: {} }));
      b.adopt(() => ({ message: (m) => void got.push(JSON.parse(m as string)) }));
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

  // A page tells its user only the agents of the machines whose terminals (a
  // terminal's agent) or chats (a chat's) the user may view, as its device
  // class: a phone of a user granted one machine hears nothing of another.
  test("agents' events by the page's grants", async () => {
    const machines = testMachines([localSpec(), sshSpec('gpu')]);
    const t = testHub({
      features: [machinesFeature({ home: () => '', controlDir: '' })],
      machines,
      grants: [
        { subject: 'owner', tag: '*', level: 'admin' },
        { subject: 'alice', tag: `machine:${LOCAL_ID}`, level: 'view' },
      ],
    });
    const { a, b } = channelPair();
    const scoped: Array<Record<string, unknown>> = [];
    a.adopt((ch) =>
      t.hub.pages.connect(ch, {
        client: 'remote',
        level: 'view',
        who: { user: 'alice' },
        caller: new Caller(t.access, { user: 'alice' }, 'remote', 'mobile'),
      }),
    );
    b.adopt(() => ({ message: (m) => void scoped.push(JSON.parse(m as string)) }));
    await waitFor('initial list', () => scoped.length >= 1);
    machines.publishAgent({ m: 'gpu', data: { terminal: 't1', agent: 'claude', agent_status: 'blocked' } });
    machines.publishAgent({ m: LOCAL_ID, data: { terminal: 't2', agent: 'claude', agent_status: 'blocked' } });
    machines.publishAgent({ m: 'gpu', data: { chat: 'c1', agent: 'claude', agent_status: 'blocked' } });
    machines.publishAgent({ m: LOCAL_ID, data: { chat: 'c2', agent: 'claude', agent_status: 'blocked' } });
    await waitFor('allowed agent events', () => scoped.filter((x) => x.t === 'agent').length === 2);
    await new Promise((r) => setTimeout(r, 0));
    const told = scoped
      .filter((x) => x.t === 'agent')
      .map((x) => {
        const d = x.data as { terminal?: string; chat?: string };
        return [x.m, d.terminal ?? d.chat];
      });
    expect(told).toEqual([
      [LOCAL_ID, 't2'],
      [LOCAL_ID, 'c2'],
    ]);
    b.close();
  });

  // A user knows of the machines it holds a grant on, and of no other:
  // GET /api/machines and a page's list, the machines' states and their
  // agents' events, the same for the same caller; a change of the grants
  // sends an open page its list again, and what it may no longer know
  // stops.
  test('the machines a page may know of, by its grants, live', async () => {
    const machines = testMachines([localSpec(), sshSpec('gpu'), sshSpec('box')]);
    const t = testHub({
      features: [machinesFeature({ home: () => '', controlDir: '' })],
      machines,
      grants: [
        { subject: 'owner', tag: '*', level: 'admin' },
        { subject: 'alice', tag: 'machine:gpu', level: 'operate' },
        { subject: 'bob', tag: 'machine:box', level: 'view' },
      ],
    });
    const ids = (list: unknown) => (list as State[]).map((st) => st.id);
    const page = async (user: string) => {
      const got: Array<Record<string, unknown>> = [];
      const { a, b } = channelPair();
      const res = await t.request('GET', '/ws', {
        user,
        upgrade: (open) => {
          b.adopt(open);
          return new Response(null);
        },
      });
      expect(res.status).toBe(200);
      a.adopt(() => ({ message: (m) => void got.push(JSON.parse(m as string)) }));
      return got;
    };
    const listed = async (user: string) => ids(await (await t.request('GET', '/api/machines', { user })).json());
    expect([await listed('alice'), await listed('bob'), await listed('owner')]).toEqual([['gpu'], ['box'], [LOCAL_ID, 'gpu', 'box']]);
    const alice = await page('alice');
    const bob = await page('bob');
    await waitFor('the lists', () => alice.length > 0 && bob.length > 0);
    expect([ids(alice[0].list), ids(bob[0].list)]).toEqual([['gpu'], ['box']]);
    machines.get('gpu')!.setLabel('GPU');
    machines.get('box')!.setLabel('BOX');
    machines.publishAgent({ m: 'gpu', data: { terminal: 't1', agent: 'claude', agent_status: 'blocked' } });
    machines.publishAgent({ m: 'box', data: { terminal: 't2', agent: 'claude', agent_status: 'blocked' } });
    await waitFor('machine and agent events', () => alice.length >= 3 && bob.length >= 3);
    const told = (got: Array<Record<string, unknown>>) =>
      got.slice(1).map((x) => `${x.t}:${x.t === 'machine' ? (x.state as State).id : x.t === 'machines' ? ids(x.list).join(',') : x.m}`);
    expect([told(alice), told(bob)]).toEqual([
      ['machine:gpu', 'agent:gpu'],
      ['machine:box', 'agent:box'],
    ]);
    // Alice is granted box too: her page gets the list again, and box's
    // states from then on; bob's grant goes for another one: his page
    // gets the new list and nothing more of box.
    const aliceLists = alice.filter((x) => x.t === 'machines').length;
    const bobLists = bob.filter((x) => x.t === 'machines').length;
    t.access.setGrant({ subject: 'alice', tag: 'machine:box', level: 'view' });
    t.access.setGrant({ subject: 'bob', tag: 'machine:gpu', level: 'view' });
    t.access.deleteGrant('bob', 'machine:box');
    await waitFor(
      'grant-updated lists',
      () => alice.filter((x) => x.t === 'machines').length > aliceLists && bob.filter((x) => x.t === 'machines').length >= bobLists + 2,
    );
    expect(ids(alice.filter((x) => x.t === 'machines').at(-1)!.list)).toEqual(['gpu', 'box']);
    expect(ids(bob.filter((x) => x.t === 'machines').at(-1)!.list)).toEqual(['gpu']);
    const [na, nb] = [alice.length, bob.length];
    machines.get('box')!.setLabel('Box');
    machines.publishAgent({ m: 'box', data: { terminal: 't2', agent: 'claude', agent_status: 'done' } });
    await waitFor('alice got box events', () => alice.length >= na + 2);
    await new Promise((r) => setTimeout(r, 0));
    expect([told(alice.slice(na - 1)), told(bob.slice(nb - 1))]).toEqual([['machine:box', 'agent:box'], []]);
    expect(await listed('bob')).toEqual(['gpu']);
  });

  // A phone may not manage machines (the device class's machines
  // category): its retry is refused, also an administrator's.
  test("retry is the machine management, which a phone's page may not do", async () => {
    const machines = testMachines([localSpec(), sshSpec('gpu')]);
    const t = testHub({
      features: [machinesFeature({ home: () => '', controlDir: '' })],
      machines,
      grants: [{ subject: 'owner', tag: '*', level: 'admin' }],
    });
    let wakes = 0;
    const m = machines.get('gpu')!;
    m.wake = () => void wakes++;
    const page = (user: string, deviceClass: 'desktop' | 'mobile') => {
      const { a, b } = channelPair();
      a.adopt((ch) =>
        t.hub.pages.connect(ch, {
          client: 'remote',
          level: 'admin',
          who: { user },
          caller: new Caller(t.access, { user }, 'remote', deviceClass),
        }),
      );
      b.adopt(() => ({ message: () => {} }));
      return (msg: object) => b.send(JSON.stringify(msg));
    };
    page('owner', 'mobile')({ t: 'retry', m: 'gpu' });
    await waitFor('denied.retry audited', () => t.audit.records().some((r) => r.event === 'denied.retry'));
    expect(wakes).toBe(0);
    page('owner', 'desktop')({ t: 'retry', m: 'gpu' });
    await waitFor('desktop wake', () => wakes === 1);
    expect(wakes).toBe(1);
    expect(
      t.audit
        .records()
        .filter((r) => r.event === 'denied.retry')
        .map((r) => r.user),
    ).toEqual(['owner']);
  });

  // A viewer's page cannot make a machine reconnect: its retry is refused
  // and audited, and the machine keeps its session. A page that may wakes
  // a machine's wait.
  test('retry', async () => {
    const dial = agentDialer();
    const machines = testMachines([sshSpec('x')], { dial });
    const t = testHub({ features: [machinesFeature({ home: () => '', controlDir: '' })], machines });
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
    const page = (viewer: boolean) => {
      const { a, b } = channelPair();
      a.adopt((ch) => t.hub.pages.connect(ch, { client: 'remote', level: viewer ? 'view' : 'admin', who: { remote: '10.0.0.1' } }));
      b.adopt(() => ({ message: () => {} }));
      return (msg: object) => b.send(JSON.stringify(msg));
    };
    page(true)({ t: 'retry', m: 'x' });
    await waitFor('denied.retry audited', () => t.audit.records().some((r) => r.event === 'denied.retry'));
    expect([first.closed, m.live() === first, wakes]).toEqual([false, true, 0]);
    expect(t.audit.records().find((r) => r.event === 'denied.retry')).toMatchObject({ machine: 'x', remote: '10.0.0.1' });
    const send = page(false);
    send({ t: 'retry', m: 'nope' });
    send({ t: 'retry' });
    send({ t: 'retry', m: 'x' });
    await waitFor('writable wake', () => wakes === 1);
    expect([wakes, m.live() === first]).toEqual([1, true]);
  });

  // A viewer's page cannot interrupt a machine's retries: its stop is refused
  // and audited. A writable page stops automatic retries and parks the machine.
  test('stop', async () => {
    let dials = 0;
    const machines = testMachines([sshSpec('x')], {
      dial: async () => {
        dials++;
        throw new Error('connection refused');
      },
    });
    const t = testHub({ features: [machinesFeature({ home: () => '', controlDir: '' })], machines });
    stops.push(running(machines));
    const m = machines.get('x')!;
    await waitFor('auto-retrying', () => dials >= 1 && m.state().status === 'error' && m.state().retrying === true);
    const page = (viewer: boolean) => {
      const { a, b } = channelPair();
      a.adopt((ch) => t.hub.pages.connect(ch, { client: 'remote', level: viewer ? 'view' : 'admin', who: { remote: '10.0.0.1' } }));
      b.adopt(() => ({ message: () => {} }));
      return (msg: object) => b.send(JSON.stringify(msg));
    };
    page(true)({ t: 'stop', m: 'x' });
    await waitFor('denied.stop audited', () => t.audit.records().some((r) => r.event === 'denied.stop'));
    expect(m.state().stopped).toBeUndefined();
    expect(t.audit.records().find((r) => r.event === 'denied.stop')).toMatchObject({ machine: 'x', remote: '10.0.0.1' });

    const send = page(false);
    send({ t: 'stop', m: 'nope' });
    send({ t: 'stop' });
    send({ t: 'stop', m: 'x' });
    await waitFor('stopped', () => m.state().status === 'error' && m.state().stopped === true && m.state().retrying === undefined);
    const count = dials;
    await new Promise((r) => setTimeout(r, 0));
    expect([dials, m.state().enabled]).toEqual([count, true]);
  });

  // POST /api/machines/resume requires operate+, resumes only SSH machines the
  // caller may manage, and skips viewers.
  test('POST /api/machines/resume resumes permitted SSH machines and refuses viewers', async () => {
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
    const denied = await f.viewer().request('POST', '/api/machines/resume');
    expect(denied.status).toBe(403);
    expect(resumed).toEqual([]);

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
      features: [
        machinesFeature({
          home: () => '',
          controlDir: '/tmp/ctl',
          askpass: fakeAskpass,
          secrets: () => fakeSecrets,
          loginTiming: { autoRetryMs: 60_000 },
        }),
      ],
      machines,
    });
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

    // A viewer's WS retry is refused and does not clear quiet on 'stopped'.
    const page = (level: Level) => {
      const { a, b } = channelPair();
      a.adopt((ch) => t.hub.pages.connect(ch, { client: 'remote', level, who: { remote: '10.0.0.1' } }));
      b.adopt(() => ({ message: () => {} }));
      return (msg: object) => b.send(JSON.stringify(msg));
    };
    page('view')({ t: 'retry', m: 'stopped' });
    await waitFor('denied.retry audited', () => t.audit.records().some((r) => r.event === 'denied.retry'));
    loginCalls.length = 0;
    expect(await tryAuto('stopped')).toBe(false);
    expect(loginCalls).toEqual([]);

    // An operator/admin WS retry clears quiet cooldown and wakes 'stopped'.
    const stoppedM = machines.get('stopped')!;
    let woken = 0;
    const origWake = stoppedM.wake.bind(stoppedM);
    stoppedM.wake = () => {
      woken++;
      origWake();
    };
    page('operate')({ t: 'retry', m: 'stopped' });
    await waitFor('stopped woken by retry', () => woken === 1);
    loginCalls.length = 0;
    expect(await tryAuto('stopped')).toBe(false);
    expect(loginCalls).toEqual(['u@stopped']);
  });
});
