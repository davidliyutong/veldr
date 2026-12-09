import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { discard } from '#shared/lib/log.ts';
import { Caller } from '../access/caller.ts';
import { Access, type Grant, type Level } from '../access/index.ts';
import type { Audit, AuditFields } from '../audit.ts';
import { Http } from '../http/app.ts';
import { Guard } from '../http/guard.ts';
import type { Machine } from '../machines/machine.ts';
import { Pages } from '../pages.ts';
import { uiRoutes } from '../ui/routes.ts';
import { Keybindings } from './keybindings/index.ts';
import { besideSettings, settingsPath } from './paths.ts';
import { settingsRoutes } from './routes.ts';
import { REMOTE, RemoteKey } from './remote.ts';
import { bool, defineModule, enumOf, Settings } from './settings/index.ts';

const temps: string[] = [];
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

const MODULE = defineModule({
  sections: [{ id: 's', order: 1 }],
  settings: {
    's.mode': enumOf(['x', 'y'], { owner: 'ui', default: 'x', section: 's' }),
    's.remote': bool({ owner: 'backend', default: true, scope: 'remote-machine', section: 's' }),
    's.flagged': bool({ owner: 'backend', default: false, section: 's', flag: 'flagged' }),
  },
});

/** The hub's remote publishing: admin settings. */
const ADMIN_KEYS = Object.values(RemoteKey);

function setup(o: { level?: Level; remote?: boolean; grants?: readonly Grant[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'config-routes-'));
  temps.push(dir);
  const settingsFile = settingsPath(dir, 'dev');
  const settings = new Settings(settingsFile, { modules: o.remote ? [MODULE, REMOTE] : [MODULE], flags: { flagged: 'on' } });
  const keybindings = new Keybindings(besideSettings(settingsFile, 'keybindings'));
  const audited: { event: string; fields?: AuditFields }[] = [];
  const audit: Audit = { log: (_who, event, fields) => void audited.push({ event, fields }) };
  const machines: Record<string, Partial<Machine>> = {
    local: { id: 'local', local: true },
    m1: { id: 'm1', local: false },
    m2: { id: 'm2', local: false },
  };
  const access = new Access(o.grants ?? [{ subject: '*', tag: '*', level: o.level ?? 'admin' }]);
  const http = new Http({
    guard: new Guard(),
    audit,
    access,
    logger: discard,
    machine: (id) => machines[id] as Machine | undefined,
  });
  const pages = new Pages({ logger: discard, audit });
  const uiPages = new Pages({ logger: discard, audit, trackActive: false });
  const pushed: { t: string }[] = [];
  const uiPushed: { t: string }[] = [];
  pages.connect(
    { send: (d) => void pushed.push(JSON.parse(d as string)), buffered: 0, close() {} },
    { client: 'remote', level: 'admin', who: {} },
  );
  uiPages.connect(
    { send: (d) => void uiPushed.push(JSON.parse(d as string)), buffered: 0, close() {} },
    { client: 'desktop', level: 'admin', who: {} },
  );
  const stopSettings = settingsRoutes(http, { settings, pages });
  const stopUi = uiRoutes(http, { settings, keybindings, version: '1.2.3-test', uiPages, legacyPages: pages });
  const stop = () => {
    stopSettings();
    stopUi();
  };
  const call = async (method: string, path: string, body?: unknown, desktop = false, user?: string) => {
    const res = await http.app.request(
      path,
      {
        method,
        headers: { Host: 'localhost:7780', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      },
      { desktop, remote: desktop ? undefined : '127.0.0.1', user },
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  return { dir, settings, keybindings, http, access, pages, uiPages, call, audited, pushed, uiPushed, stop };
}

describe('settings routes', () => {
  test('GET /api/settings', async () => {
    const { call, dir } = setup();
    const { status, body } = await call('GET', '/api/settings');
    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(['sections', 'definitions', 'values', 'problems', 'level', 'file', 'client']);
    expect(body.sections).toEqual([{ id: 's', order: 1 }]);
    expect(body.definitions[0]).toEqual({
      key: 's.mode',
      type: 'enum',
      default: 'x',
      enum: ['x', 'y'],
      owner: 'ui',
      scope: 'app',
      section: 's',
      order: 0,
    });
    expect(body.values['s.flagged']).toEqual({ value: true, source: 'flag', locked: true });
    expect([body.problems, body.level, body.file, body.client]).toEqual([[], 'admin', join(dir, '.veldr-dev', 'settings.json'), 'remote']);
  });

  test('PUT and DELETE /api/settings', async () => {
    const { call, audited, pushed, settings, stop } = setup();
    let r = await call('PUT', '/api/settings', { key: 's.mode', value: 'y' });
    expect(r).toEqual({ status: 200, body: { values: settings.state().values, problems: [] } });
    expect(r.body.values['s.mode']).toEqual({ value: 'y', source: 'global' });
    expect(readFileSync(settings.path, 'utf8')).toBe('{\n  "s.mode": "y"\n}\n');
    expect(audited.at(-1)).toEqual({ event: 'settings.set', fields: { key: 's.mode', value: 'y', machine: '', status: 200 } });
    expect(pushed.at(-1)).toEqual({ t: 'settings', ...settings.state() } as never);

    r = await call('PUT', '/api/settings', { key: 's.remote', value: false, machine: 'm1' });
    expect(r.body.values['s.remote']).toEqual({ value: true, source: 'default', machines: { m1: false } });

    r = await call('DELETE', '/api/settings?key=s.remote&machine=m1');
    expect([r.status, r.body.values['s.remote']]).toEqual([200, { value: true, source: 'default' }]);
    expect(audited.at(-1)).toEqual({ event: 'settings.reset', fields: { key: 's.remote', machine: 'm1', status: 200 } });

    // The codes the UI translates, with the detail it shows.
    const cases: [string, string, unknown, number, Record<string, unknown>][] = [
      ['PUT', '/api/settings', { key: 'nope', value: 1 }, 404, { error: 'unknown' }],
      [
        'PUT',
        '/api/settings',
        { key: 's.mode', value: 'z' },
        400,
        { error: 'invalid', detail: 'invalid value: s.mode: must be one of x, y' },
      ],
      ['PUT', '/api/settings', { key: 's.mode' }, 400, { error: 'invalid' }],
      ['PUT', '/api/settings', '{"key": ', 400, { error: 'invalid' }],
      ['PUT', '/api/settings', { key: 's.flagged', value: true }, 409, { error: 'locked' }],
      [
        'PUT',
        '/api/settings',
        { key: 's.mode', value: 'y', machine: 'm1' },
        400,
        { error: 'scope', detail: 'setting has no per-machine values: s.mode' },
      ],
      [
        'PUT',
        '/api/settings',
        { key: 's.remote', value: false, machine: 'local' },
        400,
        { error: 'scope', detail: 's.remote applies to remote machines only' },
      ],
      ['PUT', '/api/settings', { key: 's.remote', value: false, machine: 'gone' }, 404, { error: 'unknown', detail: 'machine gone' }],
      ['DELETE', '/api/settings?key=nope', undefined, 404, { error: 'unknown' }],
      ['PUT', '/api/settings', 'x'.repeat(65 << 10), 413, { error: 'too_large' }],
    ];
    for (const [method, path, body, status, want] of cases) {
      const got = await call(method, path, body);
      expect(got.status, JSON.stringify(body)?.slice(0, 60)).toBe(status);
      expect(got.body, JSON.stringify(body)?.slice(0, 60)).toMatchObject(want);
      if (!('detail' in want)) expect(got.body.detail).toBeUndefined();
    }
    expect(audited.at(-2)).toMatchObject({ event: 'settings.reset', fields: { key: 'nope', status: 404, error: 'unknown' } });

    // A file broken by hand refuses changes.
    writeFileSync(settings.path, '{"s.mode": ');
    const future = new Date(Date.now() + 60_000);
    utimesSync(settings.path, future, future);
    expect(await call('PUT', '/api/settings', { key: 's.mode', value: 'x' })).toMatchObject({ status: 409, body: { error: 'file' } });

    stop();
    const n = pushed.length;
    settings.reload();
    expect(pushed.length).toBe(n);
  });

  test('DELETE /api/settings/unknown', async () => {
    const { call, audited, settings, stop } = setup();
    mkdirSync(dirname(settings.path), { recursive: true, mode: 0o700 });
    writeFileSync(
      settings.path,
      '{\n  // kept\n  "s.mode": "y",\n  "old.key": 1,\n  "s.remote": "no",\n  "[machine:m1]": {"s.mode": "x", "gone": 2},\n  "[machine:m2]": {"gone": 3}\n}\n',
    );
    const future = new Date(Date.now() + 60_000);
    utimesSync(settings.path, future, future);
    settings.reload();
    expect(settings.state().problems.length).toBe(5);
    const r = await call('DELETE', '/api/settings/unknown');
    // An invalid value and one a machine may not have stay, shown at their setting.
    expect([r.status, r.body.problems.map((p: { code: string }) => p.code)]).toEqual([200, ['scope', 'invalid']]);
    expect(readFileSync(settings.path, 'utf8')).toBe(
      '{\n  // kept\n  "s.mode": "y",\n  "s.remote": "no",\n  "[machine:m1]": {"s.mode": "x"}\n}\n',
    );
    expect(audited.at(-1)).toEqual({ event: 'settings.remove_unknown', fields: { removed: 3, status: 200 } });
    // Nothing left: nothing written.
    expect((await call('DELETE', '/api/settings/unknown')).status).toBe(200);
    expect(audited.at(-1)?.fields?.removed).toBe(0);
    stop();
  });

  test('a viewer', async () => {
    const { call } = setup({ level: 'view' });
    expect((await call('GET', '/api/settings')).body.level).toBe('view');
    expect((await call('GET', '/api/keybindings')).body.level).toBe('view');
    expect(await call('PUT', '/api/settings', { key: 's.mode', value: 'y' })).toMatchObject({ status: 403, body: { error: 'forbidden' } });
    expect(await call('DELETE', '/api/settings?key=s.mode')).toMatchObject({ status: 403 });
    expect(await call('DELETE', '/api/settings/unknown')).toMatchObject({ status: 403 });
    expect(await call('PUT', '/api/keybindings', [])).toMatchObject({ status: 403 });
  });

  test("an operator changes settings but not an administrator's (the remote.* ones), which the definitions mark", async () => {
    const operator = setup({ level: 'operate', remote: true });
    for (const path of ['/api/backend/settings', '/api/settings']) {
      expect(await operator.call('PUT', path, { key: 's.remote', value: false })).toMatchObject({ status: 200 });
      expect(await operator.call('PUT', path, { key: RemoteKey.WssListen, value: '0.0.0.0:8443' })).toMatchObject({
        status: 403,
        body: { error: 'forbidden' },
      });
      expect(await operator.call('DELETE', `${path}?key=${RemoteKey.Ssh}`)).toMatchObject({ status: 403 });
    }
    expect(operator.settings.get(RemoteKey.WssListen)).toBe('');
    const defs = (await operator.call('GET', '/api/backend/settings')).body.definitions as Array<{ key: string; admin?: boolean }>;
    expect(defs.filter((d) => d.admin).map((d) => d.key)).toEqual(ADMIN_KEYS);
    operator.stop();

    const admin = setup({ level: 'admin', remote: true });
    expect(await admin.call('PUT', '/api/backend/settings', { key: RemoteKey.WssListen, value: '127.0.0.1:8443' })).toMatchObject({
      status: 200,
    });
    expect(admin.settings.get(RemoteKey.WssListen)).toBe('127.0.0.1:8443');
    // The desktop app's windows are admin.
    expect(await admin.call('PUT', '/api/backend/settings', { key: RemoteKey.Ssh, value: 'on' }, true)).toMatchObject({ status: 200 });
    admin.stop();
  });
});

// A machine's own values (and the problems of its block) reach the users
// who may know of the machine, over HTTP and on /ws: a user granted one
// machine reads the global values and that machine's, not another's.
test("the machines' own settings by the caller's grants", async () => {
  const { call, settings, pages, access, stop } = setup({
    grants: [
      { subject: 'owner', tag: '*', level: 'admin' },
      { subject: 'alice', tag: 'machine:m1', level: 'operate' },
    ],
  });
  settings.set('s.remote', 'm1', false);
  settings.set('s.remote', 'm2', false);
  const own = (body: Record<string, any>) => Object.keys(body.values['s.remote'].machines ?? {}).sort();
  for (const path of ['/api/settings', '/api/backend/settings']) {
    expect([path, own((await call('GET', path, undefined, false, 'alice')).body)]).toEqual([path, ['m1']]);
    expect([path, own((await call('GET', path, undefined, false, 'owner')).body)]).toEqual([path, ['m1', 'm2']]);
  }
  const got: Array<Record<string, any>> = [];
  pages.connect(
    { send: (d) => void got.push(JSON.parse(d as string)), buffered: 0, close() {} },
    { client: 'remote', level: 'view', who: { user: 'alice' }, caller: new Caller(access, { user: 'alice' }, 'remote', 'mobile') },
  );
  settings.set('s.remote', 'm2', true);
  expect(own(got.filter((m) => m.t === 'settings').at(-1)!)).toEqual(['m1']);
  // Granted m2 too, she reads both.
  access.setGrant({ subject: 'alice', tag: 'machine:m2', level: 'view' });
  expect(own((await call('GET', '/api/settings', undefined, false, 'alice')).body)).toEqual(['m1', 'm2']);
  stop();
});

describe('keybindings routes', () => {
  test('GET and PUT /api/keybindings', async () => {
    const { call, audited, pushed, keybindings, dir } = setup();
    let r = await call('GET', '/api/keybindings');
    expect(r.status).toBe(200);
    expect(Object.keys(r.body)).toEqual([
      'sections',
      'commands',
      'defaults',
      'user',
      'effective',
      'conflicts',
      'problems',
      'level',
      'file',
    ]);
    expect(r.body.file).toBe(join(dir, '.veldr-dev', 'keybindings.json'));
    expect(r.body.sections[0]).toEqual({ id: 'app', order: 10 });
    expect(Object.keys(r.body.effective)).toEqual(['linux', 'mac', 'windows']);

    r = await call('PUT', '/api/keybindings', [{ key: 'ctrl+k n', command: 'tab.new' }]);
    expect(r.status).toBe(200);
    expect(Object.keys(r.body)).toEqual(['user', 'effective', 'conflicts', 'problems']);
    expect(r.body.user).toEqual([{ key: 'ctrl+k n', command: 'tab.new' }]);
    expect(r.body.effective.mac).toContainEqual({ key: 'ctrl+k n', command: 'tab.new', when: 'terminal' });
    expect(audited.at(-1)).toEqual({ event: 'keybindings.set', fields: { rules: 1, status: 200 } });
    expect(pushed.at(-1)).toEqual({ t: 'keybindings', ...keybindings.state() } as never);

    r = await call('PUT', '/api/keybindings', [{ key: 'x', command: 'tab.new' }]);
    expect(r).toMatchObject({ status: 400, body: { error: 'invalid', detail: 'invalid keybindings: rule 1: key: typing: x' } });
    expect((await call('PUT', '/api/keybindings', { key: 'x' })).body.error).toBe('invalid');
  });
});

describe('split UI and backend routes', () => {
  test('GET /api/ui/config returns UI-side identity without backend fields', async () => {
    const { call } = setup({ level: 'view' });
    const r = await call('GET', '/api/ui/config');
    expect(r.status).toBe(200);
    expect(Object.keys(r.body).sort()).toEqual(['client', 'name', 'slug', 'version']);
    expect(r.body.version).toBe('1.2.3-test');
    expect(r.body.client).toBe('remote');
    expect(r.body.level).toBeUndefined();
    expect(r.body.ssh_login).toBeUndefined();

    const desktop = await call('GET', '/api/ui/config', undefined, true);
    expect(desktop.body.client).toBe('desktop');
  });

  test('UI settings endpoints isolate owner=ui and push ui.settings only for UI changes', async () => {
    const { call, uiPushed, settings, stop } = setup();
    const get = await call('GET', '/api/ui/settings');
    expect(get.status).toBe(200);
    expect(get.body.definitions.map((d: { key: string }) => d.key)).toEqual(['s.mode']);
    expect(Object.keys(get.body.values)).toEqual(['s.mode']);

    // Modifying a UI setting succeeds and pushes ui.settings to /api/ui/ws.
    const put = await call('PUT', '/api/ui/settings', { key: 's.mode', value: 'y' });
    expect(put.status).toBe(200);
    expect(Object.keys(put.body.values)).toEqual(['s.mode']);
    expect(put.body.values['s.mode']).toEqual({ value: 'y', source: 'global' });
    expect(uiPushed.at(-1)).toEqual({ t: 'ui.settings', ...settings.state('ui') } as never);

    // Rejects backend-owned settings, unknown settings, and per-machine overrides.
    expect(await call('PUT', '/api/ui/settings', { key: 's.remote', value: false })).toMatchObject({
      status: 400,
      body: { error: 'owner' },
    });
    expect(await call('PUT', '/api/ui/settings', { key: 's.mode', value: 'x', machine: 'm1' })).toMatchObject({
      status: 400,
      body: { error: 'scope' },
    });
    expect(await call('PUT', '/api/ui/settings', { key: 'nope', value: 1 })).toMatchObject({ status: 404, body: { error: 'unknown' } });
    expect(await call('DELETE', '/api/ui/settings?key=s.remote')).toMatchObject({ status: 400, body: { error: 'owner' } });
    expect(await call('DELETE', '/api/ui/settings?key=s.mode&machine=m1')).toMatchObject({ status: 400, body: { error: 'scope' } });

    const del = await call('DELETE', '/api/ui/settings?key=s.mode');
    expect(del.status).toBe(200);
    expect(del.body.values['s.mode']).toEqual({ value: 'x', source: 'default' });
    stop();
  });

  test('backend settings endpoints isolate owner=backend and do not spam /api/ui/ws', async () => {
    const { call, uiPushed, pushed, stop } = setup();
    const get = await call('GET', '/api/backend/settings');
    expect(get.status).toBe(200);
    expect(get.body.definitions.map((d: { key: string }) => d.key)).toEqual(['s.remote', 's.flagged']);
    expect(Object.keys(get.body.values)).toEqual(['s.flagged', 's.remote']);

    const beforeUi = uiPushed.length;
    const put = await call('PUT', '/api/backend/settings', { key: 's.remote', value: false, machine: 'm1' });
    expect(put.status).toBe(200);
    expect(put.body.values['s.remote']).toEqual({ value: true, source: 'default', machines: { m1: false } });
    expect(uiPushed.length).toBe(beforeUi);
    expect(pushed.at(-1)?.t).toBe('settings');

    // Rejects UI-owned settings on backend endpoints.
    expect(await call('PUT', '/api/backend/settings', { key: 's.mode', value: 'y' })).toMatchObject({
      status: 400,
      body: { error: 'owner' },
    });
    expect(await call('DELETE', '/api/backend/settings?key=s.mode')).toMatchObject({ status: 400, body: { error: 'owner' } });
    expect(await call('PUT', '/api/backend/settings', { key: 'nope', value: 1 })).toMatchObject({
      status: 404,
      body: { error: 'unknown' },
    });

    const del = await call('DELETE', '/api/backend/settings?key=s.remote&machine=m1');
    expect(del.status).toBe(200);
    expect(del.body.values['s.remote']).toEqual({ value: true, source: 'default' });
    expect(uiPushed.length).toBe(beforeUi);
    stop();
  });

  test('GET /api/ui/ws requires upgrade and handles only UI events', async () => {
    const { call, http, uiPages, stop } = setup();
    expect(await call('GET', '/api/ui/ws')).toMatchObject({ status: 426, body: { error: 'upgrade_required' } });
    expect(uiPages.handledTypes()).toEqual(['ping']);

    const sent: Record<string, unknown>[] = [];
    let onMessage!: (data: string) => void;
    const res = await http.app.request(
      '/api/ui/ws',
      { method: 'GET', headers: { Host: 'localhost:7780' } },
      {
        desktop: true,
        upgrade: (open) => {
          const handlers = open({ send: (d) => void sent.push(JSON.parse(d as string)), buffered: 0, close() {} });
          onMessage = (d) => handlers.message?.(d);
          return new Response(null, { status: 200 });
        },
      },
    );
    expect(res.status).toBe(200);
    onMessage(JSON.stringify({ t: 'ping', rid: 7 }));
    expect(sent).toEqual([{ t: 'pong', rid: 7 }]);
    stop();
  });
});
