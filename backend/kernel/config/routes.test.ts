import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { discard } from '#shared/lib/log.ts';
import { testPeer } from '../testing.ts';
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

function setup(o: { remote?: boolean } = {}) {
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
    m2: { id: 'm2', local: false, kind: 'ssh', target: 'user@box' },
  };
  const http = new Http({
    guard: new Guard(),
    audit,
    logger: discard,
    machine: (id) => machines[id] as Machine | undefined,
  });
  const pages = new Pages({ logger: discard, audit });
  const uiPages = new Pages({ logger: discard, audit, trackActive: false });
  const pushed: { t: string }[] = [];
  const uiPushed: { t: string }[] = [];
  pages.connect({ send: (d) => void pushed.push(JSON.parse(d as string)), buffered: 0, close() {} }, { client: 'remote', who: {} });
  uiPages.connect({ send: (d) => void uiPushed.push(JSON.parse(d as string)), buffered: 0, close() {} }, { client: 'desktop', who: {} });
  const stopSettings = settingsRoutes(http, { settings, pages });
  const stopUi = uiRoutes(http, { settings, keybindings, version: '1.2.3-test', uiPages });
  const stop = () => {
    stopSettings();
    stopUi();
  };
  const call = async (method: string, path: string, body?: unknown, desktop = false, deviceClass?: 'desktop' | 'mobile', defsRev = 0) => {
    const res = await http.app.request(
      path,
      {
        method,
        headers: {
          Host: 'localhost:7780',
          'X-Settings-Defs-Rev': String(defsRev),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      },
      testPeer({ desktop, deviceClass }),
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  return { dir, settings, keybindings, http, pages, uiPages, call, audited, pushed, uiPushed, stop };
}

describe('settings routes', () => {
  test('catalog changes publish only their owner and invalidate stale edits before any writes', async () => {
    const { settings, http, call, pushed, uiPushed, stop } = setup();
    const path = '/api/backend/settings';
    const before = (await call('GET', path)).body;
    expect(before.values['s.flagged']).toEqual({ value: true, source: 'flag', locked: true });
    const extra = settings.register([{ settings: { 's.extra': bool({ owner: 'backend', default: true, section: 's' }) } }]);
    const next = (await call('GET', path)).body;
    expect(next.defsRev).toBeGreaterThan(before.defsRev);
    expect(pushed.at(-1)).toMatchObject({ t: 'settings', definitions: next.definitions, defsRev: next.defsRev });
    const body = { key: 's.remote', value: false };
    expect((await call('PUT', path, body, false, undefined, before.defsRev)).status).toBe(409);
    expect(settings.get(body.key)).toBe(true);
    expect((await call('PUT', path, body, false, undefined, next.defsRev)).status).toBe(200);
    extra.dispose();
    expect(pushed.at(-1)).toMatchObject({ t: 'settings', definitions: before.definitions });
    expect(uiPushed).toHaveLength(0);
    for (const path of ['/api/%75i/settings', '/api/ui%2Fsettings', '/api/ui/%5c', '/api/%zz'])
      expect((await http.app.request(path, { headers: { Host: 'localhost:7780' } }, testPeer())).status).toBe(400);
    stop();
  });

  test('clears only existing removed-machine overrides', async () => {
    const endpoint = '/api/backend/settings';
    const { call, settings, stop } = setup();
    try {
      settings.set('s.remote', 'gone', false);
      settings.set('s.remote', 'm1', false);
      const url = endpoint + '?key=s.remote&orphan=1';
      for (const machine of ['', 'm1', 'unknown']) expect((await call('DELETE', url + '&machine=' + machine)).status).toBe(400);
      expect((await call('DELETE', endpoint + '?key=s.remote&machine=gone')).status).toBe(404);
      expect((await call('DELETE', url + '&machine=gone')).status).toBe(200);
      expect(settings.state().values['s.remote']?.machines).toEqual({ m1: false });
    } finally {
      stop();
    }
  });

  test('UI comparisons check the source even when the requested value already appears selected', async () => {
    const { call, settings, stop, pushed } = setup();
    const endpoint = '/api/ui/settings/global';
    const edit = { key: 's.mode', source: 'default', expected: 'x', value: 'x' };
    try {
      const unchanged = await call('PUT', endpoint, edit);
      expect(unchanged.body.applied).toEqual({ key: edit.key, scope: 'global' });
      expect(unchanged.body.values[edit.key].source).toBe('default');
      expect(pushed).toHaveLength(0);
      mkdirSync(dirname(settings.path), { recursive: true });
      writeFileSync(settings.path, '{"s.mode":"x"}');
      expect((await call('PUT', endpoint, edit, true)).status).toBe(409);
      expect((await call('PUT', endpoint, { ...edit, source: 'global', value: 'y' }, true)).status).toBe(200);
      expect((await call('PUT', endpoint, { ...edit, source: 'global' }, true)).status).toBe(409);
      expect(settings.state().values[edit.key]?.value).toBe('y');
      const reset = await call('PUT', endpoint, { ...edit, source: 'global', expected: 'y', value: null }, true);
      expect(reset.body).toEqual({ ...settings.state('ui'), applied: { key: edit.key, scope: 'global' } });
      expect(reset.body.values[edit.key]).toEqual({ source: 'default', value: 'x' });
      const duplicate = '{"s.mode":"x","s.mode":"y"}';
      writeFileSync(settings.path, duplicate);
      expect((await call('PUT', endpoint, { ...edit, source: 'global', expected: 'y', value: null }, true)).status).toBe(409);
      expect(readFileSync(settings.path, 'utf8')).toBe(duplicate);
      expect((await call('PUT', endpoint, { ...edit, key: 's.remote', expected: true, value: false }, true)).status).toBe(400);
    } finally {
      stop();
    }
  });

  test('conditional global changes stay with their owner and cannot become unconditional writes', async () => {
    const { call, settings, stop } = setup();
    const ui = '/api/ui/settings/global';
    const backend = '/api/backend/settings/global';
    const edit = { key: 's.mode', source: 'default', expected: 'x', value: 'y' };
    const remote = { key: 's.remote', source: 'default', expected: true, value: false };
    try {
      for (const path of ['/api/ui/settings', '/api/backend/settings'])
        expect((await call('PUT', path, path === '/api/backend/settings' ? remote : edit)).status).toBe(400);
      expect((await call('PUT', ui, remote)).body.error).toBe('owner');
      expect((await call('PUT', backend, edit)).body.error).toBe('owner');
      expect((await call('PUT', ui, { ...edit, overrides: {} })).status).toBe(400);
      expect((await call('PUT', backend, remote)).status).toBe(400);
      const appliedBackend = await call('PUT', backend, { ...remote, overrides: {} });
      expect(appliedBackend.body).toEqual({ ...settings.state('backend'), applied: { key: remote.key, scope: 'global' } });
      expect(settings.get(remote.key)).toBe(false);
      const applied = await call('PUT', ui, edit);
      expect(applied.body).toEqual({ ...settings.state('ui'), applied: { key: edit.key, scope: 'global' } });
      expect((await call('PUT', ui, { ...edit, value: null })).status).toBe(409);
      expect(settings.get(edit.key)).toBe('y');
      const reset = await call('PUT', ui, { ...edit, source: 'global', expected: 'y', value: null });
      expect(reset.body.values[edit.key]).toEqual({ value: 'x', source: 'default' });
    } finally {
      stop();
    }
  });

  test('global writes and resets compare the full override set after refreshing the file', async () => {
    const { call, settings, stop } = setup();
    const path = '/api/backend/settings/global';
    const key = 's.remote';
    const edit = { key, source: 'default', expected: true, value: false, overrides: {} };
    try {
      const applied = await call('PUT', path, edit);
      expect(applied.body).toEqual({ ...settings.state('backend'), applied: { key, scope: 'global' } });
      expect((await call('PUT', path, edit)).status).toBe(409);
      const reset = { ...edit, source: 'global', expected: false, value: null };
      const external = JSON.stringify({ [key]: false, '[machine:m1]': { [key]: false } });
      writeFileSync(settings.path, external);
      expect((await call('PUT', path, reset)).status).toBe(409);
      expect((await call('PUT', path, { ...reset, overrides: { m1: true } })).status).toBe(409);
      expect(readFileSync(settings.path, 'utf8')).toBe(external);
      const result = await call('PUT', path, { ...reset, overrides: { m1: false } });
      expect(result.body.values[key]).toEqual({ source: 'default', value: true, machines: { m1: false } });
      settings.reset(key, 'm1');
      expect((await call('PUT', path, { ...edit, overrides: { m1: false } })).status).toBe(409);
    } finally {
      stop();
    }
  });

  test('restoring inheritance requires both the original host and the observed fallback', async () => {
    const { call, settings, stop } = setup();
    const endpoint = '/api/backend/settings/machine';
    const key = 's.remote';
    const reset = { key, machine: 'm2', expected: false, value: null, inherited: true, destination: { kind: 'ssh', target: 'user@box' } };
    try {
      settings.set(key, 'm2', false);
      expect((await call('PUT', endpoint, { ...reset, destination: { kind: 'ssh', target: 'user@other' } })).status).toBe(409);
      settings.set(key, '', false);
      expect((await call('PUT', endpoint, reset)).status).toBe(409);
      expect(settings.state().values[key]?.machines?.m2).toBe(false);
      expect((await call('PUT', endpoint, { ...reset, inherited: false })).status).toBe(200);
      expect(settings.state().values[key]?.machines?.m2).toBeUndefined();
    } finally {
      stop();
    }
  });

  test('conditional copies and undo check both stored overrides after a concurrent file edit', async () => {
    const { call, settings, stop, pushed } = setup();
    const endpoint = '/api/backend/settings/machine';
    const key = 's.remote';
    const copy = { key, machine: 'm2', from: 'm1', expected: null, value: false };
    try {
      settings.set(key, 'm1', false);
      const edit = { key, machine: 'm2', expected: null, inherited: false, value: false };
      expect((await call('PUT', endpoint, edit)).status).toBe(409);
      const applied = await call('PUT', endpoint, { ...copy, inherited: true });
      expect(applied.status).toBe(200);
      expect(applied.body.applied).toEqual({ key, machine: 'm2' });
      const count = pushed.length;
      expect((await call('PUT', endpoint, copy)).status).toBe(409);
      expect(pushed).toHaveLength(count);
      const reset = { key, machine: 'm2', expected: false, value: null };
      expect((await call('PUT', endpoint, reset)).status).toBe(200);
      const edited = JSON.stringify({ '[machine:m1]': { [key]: true }, '[machine:m2]': { [key]: true } });
      writeFileSync(settings.path, edited);
      const undo = { key, machine: 'm2', expected: null, value: false };
      expect((await call('PUT', endpoint, undo)).status).toBe(409);
      expect((await call('PUT', endpoint, { ...copy, expected: true })).status).toBe(409);
      expect((await call('PUT', endpoint, reset)).status).toBe(409);
      expect(readFileSync(settings.path, 'utf8')).toBe(edited);
      expect((await call('PUT', endpoint, { ...reset, expected: true, orphan: true })).status).toBe(400);
      expect((await call('PUT', endpoint, { ...reset, machine: '' })).status).toBe(400);
      settings.set(key, 'gone', false);
      expect((await call('PUT', endpoint, { ...reset, machine: 'gone', orphan: true })).status).toBe(200);
    } finally {
      stop();
    }
  });

  test('owner writes, validation and audit', async () => {
    const { call, audited, pushed, uiPushed, settings, stop } = setup();
    let r = await call('PUT', '/api/ui/settings', { key: 's.mode', value: 'y' });
    expect(r).toEqual({ status: 200, body: settings.state('ui') });
    expect(r.body.values['s.mode']).toEqual({ value: 'y', source: 'global' });
    expect(readFileSync(settings.path, 'utf8')).toBe('{\n  "s.mode": "y"\n}\n');
    expect(audited.at(-1)).toEqual({ event: 'settings.set', fields: { key: 's.mode', machine: '', status: 200 } });
    expect(uiPushed.at(-1)).toEqual({ t: 'ui.settings', ...settings.state('ui') } as never);
    expect(pushed).toHaveLength(0);
    const sensitive = 'sensitive text supplied by the client';
    expect((await call('PUT', '/api/ui/settings', { key: 's.mode', value: sensitive })).status).toBe(400);
    expect(JSON.stringify(audited)).not.toContain(sensitive);

    r = await call('PUT', '/api/backend/settings', { key: 's.remote', value: false, machine: 'm1' });
    expect(r.body.values['s.remote']).toEqual({ value: true, source: 'default', machines: { m1: false } });

    r = await call('DELETE', '/api/backend/settings?key=s.remote&machine=m1');
    expect([r.status, r.body.values['s.remote']]).toEqual([200, { value: true, source: 'default' }]);
    expect(audited.at(-1)).toEqual({ event: 'settings.reset', fields: { key: 's.remote', machine: 'm1', status: 200 } });

    // The codes the UI translates, with the detail it shows.
    const cases: [string, string, unknown, number, Record<string, unknown>][] = [
      ['PUT', '/api/backend/settings', { key: 'nope', value: 1 }, 404, { error: 'unknown' }],
      [
        'PUT',
        '/api/ui/settings',
        { key: 's.mode', value: 'z' },
        400,
        { error: 'invalid', detail: 'invalid value: s.mode: must be one of x, y' },
      ],
      ['PUT', '/api/ui/settings', { key: 's.mode' }, 400, { error: 'invalid' }],
      ['PUT', '/api/backend/settings', '{"key": ', 400, { error: 'invalid' }],
      ['PUT', '/api/backend/settings', { key: 's.flagged', value: true }, 409, { error: 'locked' }],
      [
        'PUT',
        '/api/ui/settings',
        { key: 's.mode', value: 'y', machine: 'm1' },
        400,
        { error: 'scope', detail: 'setting has no per-machine values: s.mode' },
      ],
      [
        'PUT',
        '/api/backend/settings',
        { key: 's.remote', value: false, machine: 'local' },
        400,
        { error: 'scope', detail: 's.remote applies to remote machines only' },
      ],
      [
        'PUT',
        '/api/backend/settings',
        { key: 's.remote', value: false, machine: 'gone' },
        404,
        { error: 'unknown', detail: 'machine gone' },
      ],
      ['DELETE', '/api/backend/settings?key=nope', undefined, 404, { error: 'unknown' }],
      ['PUT', '/api/backend/settings', 'x'.repeat(65 << 10), 413, { error: 'too_large' }],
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
    expect(await call('PUT', '/api/ui/settings', { key: 's.mode', value: 'x' })).toMatchObject({ status: 409, body: { error: 'file' } });

    stop();
    const n = pushed.length;
    settings.reload();
    expect(pushed.length).toBe(n);
  });

  test('reviewed cleanup preserves invalid values and comments', async () => {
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
    const entries = settings.state('backend').problems.flatMap((p) => (p.code === 'unknown' ? [p.token] : []));
    const r = await call('PUT', '/api/backend/settings/unknown', { entries });
    // An invalid value and one a machine may not have stay, shown at their setting.
    expect([r.status, r.body.problems.map((p: { code: string }) => p.code)]).toEqual([200, ['invalid']]);
    expect(readFileSync(settings.path, 'utf8')).toBe(
      '{\n  // kept\n  "s.mode": "y",\n  "s.remote": "no",\n  "[machine:m1]": {"s.mode": "x"}\n}\n',
    );
    expect(audited.at(-1)).toEqual({ event: 'settings.remove_unknown', fields: { removed: 3, status: 200 } });
    stop();
  });

  test('unknown cleanup is bound to the exact file and removes only the reviewed backend entries', async () => {
    const { call, settings, stop, audited } = setup();
    const path = '/api/backend/settings/unknown';
    const put = (entries: string[]) => call('PUT', path, { entries });
    const tokens = () => settings.state('backend').problems.flatMap((p) => (p.code === 'unknown' ? [p.token] : []));
    mkdirSync(dirname(settings.path), { recursive: true });
    const stamp = new Date(1700000000000);
    const replace = (raw: string) => {
      writeFileSync(settings.path, raw);
      utimesSync(settings.path, stamp, stamp);
    };
    try {
      const raw = '{"old":"private","s.remote":5,"[machine:m1]":{"old":1}}';
      replace(raw);
      settings.load();
      const entries = tokens();
      expect(new Set(entries).size).toBe(2);
      replace(raw);
      settings.load();
      expect(tokens()).toEqual(entries);
      expect(JSON.stringify((await call('GET', '/api/backend/settings')).body.problems)).not.toContain('private');
      expect((await put([])).status).toBe(400);
      expect((await put([...entries, ...entries])).status).toBe(400);
      expect((await put(entries.slice(1))).status).toBe(409);
      const changed = raw.replace('private', 'changed');
      replace(changed);
      expect((await put(entries)).status).toBe(409);
      expect(readFileSync(settings.path, 'utf8')).toBe(changed);
      const fresh = tokens();
      expect(fresh.every((id) => !entries.includes(id))).toBe(true);
      const result = await put(fresh.reverse());
      expect(result.body).toEqual({ ...settings.state('backend'), applied: { removed: 2 } });
      expect(result.body.problems).toMatchObject([{ key: 's.remote', code: 'invalid' }]);
      expect(audited.at(-1)?.fields).toEqual({ removed: 2, status: 200 });
      const duplicate = '{"old":1,"old":2,"other":3}';
      replace(duplicate);
      settings.load();
      expect((await put(tokens())).status).toBe(409);
      expect(readFileSync(settings.path, 'utf8')).toBe(duplicate);
    } finally {
      stop();
    }
  });

  test('a paired phone can change hub publishing settings', async () => {
    const { call, settings, stop } = setup({ remote: true });
    try {
      const change = { key: RemoteKey.WssListen, source: 'default', expected: '', value: '127.0.0.1:8443' };
      expect((await call('PUT', '/api/backend/settings/global', change, false, 'mobile')).status).toBe(200);
      expect(settings.get(RemoteKey.WssListen)).toBe(change.value);
    } finally {
      stop();
    }
  });
});

describe('keybindings routes', () => {
  test('GET and PUT /api/ui/keybindings', async () => {
    const { call, audited, pushed, uiPushed, keybindings, dir } = setup();
    let r = await call('GET', '/api/ui/keybindings');
    expect(r.status).toBe(200);
    expect(Object.keys(r.body)).toEqual([
      'sections',
      'commands',
      'defaults',
      'user',
      'revision',
      'effective',
      'conflicts',
      'problems',
      'file',
    ]);
    const initial = r.body.revision;
    expect(initial).toBeString();
    expect(r.body.file).toBe(join(dir, '.veldr-dev', 'keybindings.json'));
    expect(r.body.sections[0]).toEqual({ id: 'app', order: 10 });
    expect(Object.keys(r.body.effective)).toEqual(['linux', 'mac', 'windows']);

    const put = (revision: string, user: unknown[]) => call('PUT', '/api/ui/keybindings?expectedRevision=' + revision, user);
    r = await put(initial, [{ key: 'ctrl+k n', command: 'tab.new' }]);
    expect(r.status).toBe(200);
    expect(Object.keys(r.body)).toEqual(['user', 'revision', 'effective', 'conflicts', 'problems']);
    expect(r.body.revision).not.toBe(initial);
    expect(r.body.user).toEqual([{ key: 'ctrl+k n', command: 'tab.new' }]);
    expect(r.body.effective.mac).toContainEqual({ key: 'ctrl+k n', command: 'tab.new', when: 'terminal' });
    expect(audited.at(-1)).toEqual({ event: 'keybindings.set', fields: { rules: 1, status: 200 } });
    expect(uiPushed.at(-1)).toEqual({ t: 'keybindings', ...r.body });
    expect(pushed).toHaveLength(0);

    expect(await call('PUT', '/api/ui/keybindings', [])).toMatchObject({ status: 409, body: { error: 'conflict' } });
    expect(await put(initial, [])).toMatchObject({ status: 409, body: { error: 'conflict' } });
    expect(await put(initial, r.body.user)).toMatchObject({ status: 409, body: { error: 'conflict' } });
    expect(uiPushed).toHaveLength(1);
    expect(keybindings.state().user).toEqual(r.body.user);
    expect((await put(r.body.revision, [])).body.revision).toBe(initial);

    r = await call('PUT', '/api/ui/keybindings', [{ key: 'x', command: 'tab.new' }]);
    expect(r).toMatchObject({ status: 400, body: { error: 'invalid', detail: 'invalid keybindings: rule 1: key: typing: x' } });
    expect((await call('PUT', '/api/ui/keybindings', { key: 'x' })).body.error).toBe('invalid');
  });
});

describe('split UI and backend routes', () => {
  test('GET /api/ui/config returns UI-side identity without backend fields', async () => {
    const { call } = setup();
    const r = await call('GET', '/api/ui/config');
    expect(r.status).toBe(200);
    expect(Object.keys(r.body).sort()).toEqual(['client', 'name', 'slug', 'version']);
    expect(r.body.version).toBe('1.2.3-test');
    expect(r.body.client).toBe('remote');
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
