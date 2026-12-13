// Backend and combined settings routes over HTTP (docs/features/13-settings-and-appearance.md):
//
//   - /api/backend/settings (GET, PUT, DELETE, DELETE /unknown): backend-owned
//     settings only (including per-machine overrides).
//   - /api/settings (GET, PUT, DELETE, DELETE /unknown): combined compatibility
//     endpoint serving all settings and pushing "settings" messages on /ws.
//
// UI-owned settings (/api/ui/settings) and keybindings (/api/keybindings) live
// in kernel/ui/routes.ts.
//
// Changing a setting needs operate; changing an admin one (what opens the hub
// to the network: Placement.admin) needs admin on the hub. A caller reads the
// machines' own values (and problems) of the machines it may know of only,
// over HTTP and on /ws alike, as GET /api/machines lists them.
import { z } from 'zod';
import { Caller } from '../access/caller.ts';
import { atLeast } from '../access/types.ts';
import { forbidden } from '../fail.ts';
import type { Ctx } from '../http/env.ts';
import { jsonBody, routeMeta, type Http } from '../http/app.ts';
import type { Pages } from '../pages.ts';
import { ConfigFail, detailed } from './fail.ts';
import type { Settings, State } from './settings/index.ts';

export interface SettingsRoutesDeps {
  settings: Settings;
  pages: Pages;
}

// {key, value, machine?}: the value typed as the definition says (true,
// 14, "dark", ["#000000", …]); machine sets that machine's own value.
const change = z
  .object({ key: z.string().default(''), value: z.unknown(), machine: z.string().default('') })
  .refine((b) => b.value !== undefined, { message: 'no value', path: ['value'] });

/** The settings as caller may read them: the machines' own values and
 * problems of the machines it holds any grant on (none: every one). */
export function stateFor(state: State, caller: Caller | undefined): State {
  if (!caller) return state;
  const may = (m: string) => caller.machineLevel(m, 'hub') !== undefined;
  const values: State['values'] = {};
  for (const [key, v] of Object.entries(state.values)) {
    if (!v.machines) {
      values[key] = v;
      continue;
    }
    const { machines, ...rest } = v;
    const kept = Object.fromEntries(Object.entries(machines).filter(([m]) => may(m)));
    values[key] = Object.keys(kept).length ? { ...rest, machines: kept } : rest;
  }
  return { values, problems: state.problems.filter((p) => !p.machine || may(p.machine)) };
}

/** Serves /api/backend/settings and legacy /api/settings on http and pushes
 * setting changes to pages (/ws); returns what stops the pushes. */
export function settingsRoutes(http: Http, { settings, pages }: SettingsRoutesDeps): () => void {
  const { app } = http;
  /** The settings of owner (both halves without) as the request's caller
   * may read them. */
  const read = (c: Ctx, owner?: 'backend') =>
    stateFor(settings.state(owner), new Caller(http.options.access, c.var.who, c.var.client, c.var.deviceClass));

  /** A per-machine change names a machine the hub has, and not the
   * hub's own for settings of remote machines only. */
  const target = (key: string, machine: string) => {
    if (!machine) return;
    const m = http.options.machine(machine);
    if (!m) throw new ConfigFail('unknown', 404, `unknown machine ${machine}`, `machine ${machine}`);
    if (settings.lookup(key)?.scope === 'remote-machine' && m.local) throw detailed('scope', 400, `${key} applies to remote machines only`);
  };

  /** Refuses a change of an admin setting to a caller below admin on the hub. */
  const requireLevelFor = (c: Ctx, key: string) => {
    if (settings.lookup(key)?.admin && !atLeast(c.var.hubLevel, 'admin')) throw forbidden();
  };

  /** Ensures key exists and belongs to the backend half. */
  const requireBackendSetting = (key: string) => {
    const d = settings.lookup(key);
    if (!d) throw new ConfigFail('unknown', 404, `unknown setting: ${key}`);
    if (d.owner !== 'backend') throw detailed('owner', 400, `setting belongs to ui: ${key}`);
  };

  // Backend-owned settings only (may vary per machine).
  const readMeta = routeMeta({ owner: 'backend', operation: 'hub', isBootstrapRead: true });
  const writeMeta = routeMeta({ owner: 'backend', operation: 'settings' });

  app.get('/api/backend/settings', readMeta, (c) =>
    c.json({
      sections: settings.sections('backend'),
      definitions: settings.definitions('backend'),
      ...read(c, 'backend'),
      level: c.var.level,
      file: settings.path,
      client: c.var.client,
    }),
  );

  app.put(
    '/api/backend/settings',
    writeMeta,
    http.mutating('settings.set'),
    jsonBody(change, { code: 'invalid', limit: 64 << 10 }),
    (c) => {
      const { key, value, machine } = c.req.valid('json');
      Object.assign(c.var.audit, { key, value, machine });
      requireBackendSetting(key);
      requireLevelFor(c, key);
      target(key, machine);
      settings.set(key, machine, value);
      return c.json(read(c, 'backend'));
    },
  );

  app.delete('/api/backend/settings', writeMeta, http.mutating('settings.reset'), (c) => {
    const key = c.req.query('key') ?? '';
    const machine = c.req.query('machine') ?? '';
    Object.assign(c.var.audit, { key, machine });
    requireBackendSetting(key);
    requireLevelFor(c, key);
    target(key, machine);
    settings.reset(key, machine);
    return c.json(read(c, 'backend'));
  });

  app.delete('/api/backend/settings/unknown', writeMeta, http.mutating('settings.remove_unknown'), (c) => {
    c.var.audit.removed = settings.removeUnknown();
    return c.json(read(c, 'backend'));
  });

  // Combined settings endpoints: sections, definitions and values for both halves,
  // kept for existing web UI and all-in-one callers.
  app.get('/api/settings', readMeta, (c) =>
    c.json({
      sections: settings.sections(),
      definitions: settings.definitions(),
      ...read(c),
      level: c.var.level,
      file: settings.path,
      client: c.var.client,
    }),
  );

  app.put('/api/settings', writeMeta, http.mutating('settings.set'), jsonBody(change, { code: 'invalid', limit: 64 << 10 }), (c) => {
    const { key, value, machine } = c.req.valid('json');
    Object.assign(c.var.audit, { key, value, machine });
    requireLevelFor(c, key);
    target(key, machine);
    settings.set(key, machine, value);
    return c.json(read(c));
  });

  // ?key=&machine=: the global value goes back to the default, a machine's
  // own to the global one.
  app.delete('/api/settings', writeMeta, http.mutating('settings.reset'), (c) => {
    const key = c.req.query('key') ?? '';
    const machine = c.req.query('machine') ?? '';
    Object.assign(c.var.audit, { key, machine });
    requireLevelFor(c, key);
    target(key, machine);
    settings.reset(key, machine);
    return c.json(read(c));
  });

  // Removes the keys of the file no setting has (an earlier or later
  // version's), which are ignored.
  app.delete('/api/settings/unknown', writeMeta, http.mutating('settings.remove_unknown'), (c) => {
    c.var.audit.removed = settings.removeUnknown();
    return c.json(read(c));
  });

  pages.declareOutbound('settings', 'backend');
  return settings.onChange(() => {
    const state = settings.state();
    pages.each((p) => p.send({ t: 'settings', ...stateFor(state, p.caller) }));
  });
}
