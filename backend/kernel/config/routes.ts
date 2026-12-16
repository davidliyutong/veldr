// Backend and combined settings routes over HTTP (docs/features/13-settings-and-appearance.md):
//
//   - /api/backend/settings (GET, PUT, DELETE, DELETE /unknown): backend-owned
//     settings only (including per-machine overrides).
//   - /api/settings (GET, PUT, DELETE, DELETE /unknown): combined compatibility
//     endpoint serving all settings and pushing "settings" messages on /ws.
//
// UI-owned settings (/api/ui/settings) and keybindings (/api/keybindings) live
// in kernel/ui/routes.ts.
import { z } from 'zod';
import { forbidden } from '../fail.ts';
import type { Ctx } from '../http/env.ts';
import { jsonBody, routeMeta, type Http } from '../http/app.ts';
import type { Pages } from '../pages.ts';
import { ConfigFail, detailed } from './fail.ts';
import { change, globalChange, settingValue } from './settings/changes.ts';
import type { Settings } from './settings/index.ts';

export interface SettingsRoutesDeps {
  settings: Settings;
  pages: Pages;
}

const cleanup = z.strictObject({
  entries: z.array(z.string().min(1)).min(1),
});

const overrideValue = settingValue.nullable();
const machineChange = z.strictObject({
  key: z.string().min(1),
  machine: z.string().min(1),
  expected: overrideValue,
  inherited: settingValue.optional(),
  destination: z.strictObject({ kind: z.enum(['local', 'ssh']), target: z.string() }).optional(),
  value: overrideValue,
  from: z.string().min(1).optional(),
  orphan: z.literal(true).optional(),
});

/** Serves /api/backend/settings and legacy /api/settings on http and pushes
 * setting changes to pages (/ws); returns what stops the pushes. */
export function settingsRoutes(http: Http, { settings, pages }: SettingsRoutesDeps): () => void {
  const { app } = http;
  /** A per-machine change names a machine the hub has, and not the
   * hub's own for settings of remote machines only. */
  const target = (key: string, machine: string) => {
    if (!machine) return;
    const m = http.options.machine(machine);
    if (!m) throw new ConfigFail('unknown', 404, `unknown machine ${machine}`, `machine ${machine}`);
    if (settings.lookup(key)?.scope === 'remote-machine' && m.local) throw detailed('scope', 400, `${key} applies to remote machines only`);
  };

  // Never interpret a missing id as a global reset or clear a reconnected machine.
  const reset = (c: Ctx, key: string, machine: string) => {
    if (c.req.query('orphan') !== undefined) {
      if (
        c.req.query('orphan') !== '1' ||
        !machine ||
        http.options.machine(machine) ||
        !Object.hasOwn(settings.state().values[key]?.machines ?? {}, machine)
      )
        throw detailed('scope', 400, 'expected a removed machine override');
    } else target(key, machine);
    settings.reset(key, machine);
  };

  /** Ensures key exists and belongs to the backend half. */
  const requireBackendSetting = (key: string) => {
    const d = settings.lookup(key);
    if (!d) throw new ConfigFail('unknown', 404, `unknown setting: ${key}`);
    if (d.owner !== 'backend') throw detailed('owner', 400, `setting belongs to ui: ${key}`);
  };

  // Backend-owned settings only (may vary per machine).
  const readMeta = routeMeta({ owner: 'backend', operation: 'hub' });
  const writeMeta = routeMeta({ owner: 'backend', operation: 'settings' });

  app.get('/api/backend/settings', readMeta, (c) =>
    c.json({
      sections: settings.sections('backend'),
      definitions: settings.definitions('backend'),
      ...settings.state('backend'),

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

      target(key, machine);
      settings.set(key, machine, value);
      return c.json(settings.state('backend'));
    },
  );

  app.delete('/api/backend/settings', writeMeta, http.mutating('settings.reset'), (c) => {
    const key = c.req.query('key') ?? '';
    const machine = c.req.query('machine') ?? '';
    Object.assign(c.var.audit, { key, machine });
    requireBackendSetting(key);

    reset(c, key, machine);
    return c.json(settings.state('backend'));
  });

  const removeUnknown = (c: Ctx, entries?: string[]) => {
    const removed = settings.removeUnknown(entries);
    c.var.audit.removed = removed;
    return removed;
  };

  app.put(
    '/api/backend/settings/unknown',
    writeMeta,
    http.mutating('settings.remove_unknown'),
    jsonBody(cleanup, { code: 'invalid', limit: 128 << 10 }),
    (c) => {
      const removed = removeUnknown(c, c.req.valid('json').entries);
      return c.json({ ...settings.state('backend'), applied: { removed } });
    },
  );

  app.delete('/api/backend/settings/unknown', writeMeta, http.mutating('settings.remove_unknown'), (c) => {
    removeUnknown(c);
    return c.json(settings.state('backend'));
  });

  // A distinct path means an older hub cannot ignore a comparison and
  // silently perform an unconditional write.
  app.put(
    '/api/backend/settings/global',
    writeMeta,
    http.mutating('settings.global'),
    jsonBody(globalChange, { code: 'invalid', limit: 128 << 10 }),
    (c) => {
      const edit = c.req.valid('json');
      const { key } = edit;
      Object.assign(c.var.audit, { key });
      requireBackendSetting(key);

      settings.compareGlobal(edit);
      return c.json({ ...settings.state('backend'), applied: { key, scope: 'global' } });
    },
  );

  app.put(
    '/api/backend/settings/machine',
    writeMeta,
    http.mutating('settings.machine'),
    jsonBody(machineChange, { code: 'invalid', limit: 128 << 10 }),
    (c) => {
      const { key, machine, expected, value, from, orphan, inherited, destination } = c.req.valid('json');
      Object.assign(c.var.audit, { key, machine });
      requireBackendSetting(key);

      if (orphan) {
        if (value !== null || expected === null || from !== undefined || http.options.machine(machine))
          throw new ConfigFail('scope', 400, 'invalid orphan reset');
      } else target(key, machine);
      if (from !== undefined) target(key, from);
      if (destination) {
        const current = http.options.machine(machine);
        if (!current || current.kind !== destination.kind || current.target !== destination.target)
          throw new ConfigFail('conflict', 409, 'machine destination changed');
      }
      settings.compareMachine(key, machine, expected, value, from, inherited);
      return c.json({ ...settings.state('backend'), applied: { key, machine } });
    },
  );

  // Only the built-in desktop owns both halves of the combined snapshot.
  app.put(
    '/api/settings/application',
    writeMeta,
    http.mutating('settings.application'),
    jsonBody(globalChange, { code: 'invalid', limit: 128 << 10 }),
    (c) => {
      if (c.var.client !== 'desktop') throw forbidden();
      const edit = c.req.valid('json');
      const { key } = edit;
      Object.assign(c.var.audit, { key });

      settings.compareGlobal(edit);
      return c.json({ ...settings.state(), applied: { key, scope: 'app' } });
    },
  );

  // Combined settings endpoints: sections, definitions and values for both halves,
  // kept for existing web UI and all-in-one callers.
  app.get('/api/settings', readMeta, (c) =>
    c.json({
      sections: settings.sections(),
      definitions: settings.definitions(),
      ...settings.state(),

      file: settings.path,
      client: c.var.client,
    }),
  );

  app.put('/api/settings', writeMeta, http.mutating('settings.set'), jsonBody(change, { code: 'invalid', limit: 64 << 10 }), (c) => {
    const { key, value, machine } = c.req.valid('json');
    Object.assign(c.var.audit, { key, value, machine });

    target(key, machine);
    settings.set(key, machine, value);
    return c.json(settings.state());
  });

  // ?key=&machine=: the global value goes back to the default, a machine's
  // own to the global one.
  app.delete('/api/settings', writeMeta, http.mutating('settings.reset'), (c) => {
    const key = c.req.query('key') ?? '';
    const machine = c.req.query('machine') ?? '';
    Object.assign(c.var.audit, { key, machine });

    reset(c, key, machine);
    return c.json(settings.state());
  });

  // Removes the keys of the file no setting has (an earlier or later
  // version's), which are ignored.
  app.delete('/api/settings/unknown', writeMeta, http.mutating('settings.remove_unknown'), (c) => {
    removeUnknown(c);
    return c.json(settings.state());
  });

  pages.declareOutbound('settings', 'backend');
  return settings.onChange(() => {
    pages.broadcast({ t: 'settings', ...settings.state() });
  });
}
