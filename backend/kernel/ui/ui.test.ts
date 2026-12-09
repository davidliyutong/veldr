import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { discard } from '#shared/lib/log.ts';
import { Access, type Level } from '../access/index.ts';
import type { Audit, AuditFields } from '../audit.ts';
import { Keybindings } from '../config/keybindings/index.ts';
import { besideSettings, settingsPath } from '../config/paths.ts';
import { bool, defineModule, enumOf, Settings } from '../config/settings/index.ts';
import { Http } from '../http/app.ts';
import { Guard } from '../http/guard.ts';
import { Pages } from '../pages.ts';
import { uiRoutes } from './routes.ts';

const temps: string[] = [];
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

const MODULE = defineModule({
  sections: [{ id: 's', order: 1 }],
  settings: {
    's.mode': enumOf(['x', 'y'], { owner: 'ui', default: 'x', section: 's' }),
    's.remote': bool({ owner: 'backend', default: true, scope: 'remote-machine', section: 's' }),
  },
});

function setup(o: { level?: Level } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ui-routes-'));
  temps.push(dir);
  const settingsFile = settingsPath(dir, 'dev');
  const settings = new Settings(settingsFile, { modules: [MODULE] });
  const keybindings = new Keybindings(besideSettings(settingsFile, 'keybindings'));
  const audited: { event: string; fields?: AuditFields }[] = [];
  const audit: Audit = { log: (_who, event, fields) => void audited.push({ event, fields }) };
  const http = new Http({
    guard: new Guard(),
    audit,
    access: new Access([{ subject: '*', tag: '*', level: o.level ?? 'admin' }]),
    logger: discard,
    machine: () => undefined,
  });
  const uiPages = new Pages({ logger: discard, audit, trackActive: false });
  const uiPushed: { t: string; values?: Record<string, unknown>; problems?: unknown[] }[] = [];
  uiPages.connect(
    { send: (d) => void uiPushed.push(JSON.parse(d as string)), buffered: 0, close() {} },
    { client: 'desktop', level: 'admin', who: {} },
  );
  const stop = uiRoutes(http, { settings, keybindings, version: '2.0.0-test', uiPages });
  const call = async (method: string, path: string, body?: unknown, desktop = false) => {
    const res = await http.app.request(
      path,
      {
        method,
        headers: { Host: 'localhost:7780', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      },
      { desktop, remote: desktop ? undefined : '127.0.0.1' },
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  return { dir, settings, keybindings, call, audited, uiPushed, stop };
}

describe('ui routes', () => {
  test('DELETE /api/ui/settings/unknown removes unknown keys, keeps comments and known values, audits, and returns ui state', async () => {
    const { call, audited, uiPushed, settings, stop } = setup();
    mkdirSync(dirname(settings.path), { recursive: true, mode: 0o700 });
    writeFileSync(settings.path, '{\n  // kept\n  "s.mode": "y",\n  "old.ui.key": 1,\n  "[machine:m1]": {"gone": 2}\n}\n');
    const future = new Date(Date.now() + 60_000);
    utimesSync(settings.path, future, future);
    settings.reload();
    expect(settings.state().problems.map((p) => p.code)).toEqual(['unknown', 'unknown']);

    const beforePush = uiPushed.length;
    const r = await call('DELETE', '/api/ui/settings/unknown');
    expect(r.status).toBe(200);
    expect(Object.keys(r.body.values)).toEqual(['s.mode']);
    expect(r.body.values['s.mode']).toEqual({ value: 'y', source: 'global' });
    expect(r.body.problems).toEqual([]);
    expect(readFileSync(settings.path, 'utf8')).toBe('{\n  // kept\n  "s.mode": "y"\n}\n');
    expect(audited.at(-1)).toEqual({ event: 'settings.remove_unknown', fields: { removed: 2, status: 200 } });
    expect(uiPushed.length).toBeGreaterThan(beforePush);
    expect(uiPushed.at(-1)).toEqual({ t: 'ui.settings', ...settings.state('ui') } as never);

    // Second call with nothing left to remove writes nothing and audits removed: 0.
    const r2 = await call('DELETE', '/api/ui/settings/unknown');
    expect(r2.status).toBe(200);
    expect(audited.at(-1)).toEqual({ event: 'settings.remove_unknown', fields: { removed: 0, status: 200 } });
    stop();
  });

  test('DELETE /api/ui/settings/unknown rejects view-only callers with 403', async () => {
    const { call, stop } = setup({ level: 'view' });
    expect(await call('DELETE', '/api/ui/settings/unknown')).toMatchObject({ status: 403, body: { error: 'forbidden' } });
    stop();
  });

  test('GET /api/ui/settings returns file path and ui-only definitions', async () => {
    const { call, settings, stop } = setup();
    const r = await call('GET', '/api/ui/settings', undefined, true);
    expect(r.status).toBe(200);
    expect(r.body.file).toBe(settings.path);
    expect(r.body.definitions.map((d: { key: string }) => d.key)).toEqual(['s.mode']);
    expect(r.body.client).toBe('desktop');
    stop();
  });
});
