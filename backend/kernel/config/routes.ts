import { z } from 'zod';
import { ownerRoutes, checkDefinition } from './settings/routes.ts';
import { jsonBody, routeMeta, type Http } from '../http/app.ts';
import type { Pages } from '../pages.ts';
import { ConfigFail, detailed } from './fail.ts';
import { settingValue } from './settings/changes.ts';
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

  const stop = ownerRoutes(http, settings, pages, { owner: 'backend', target });
  const writeMeta = routeMeta({ owner: 'backend', operation: 'settings' });

  app.put(
    '/api/backend/settings/unknown',
    writeMeta,
    http.mutating('settings.remove_unknown'),
    jsonBody(cleanup, { code: 'invalid', limit: 128 << 10 }),
    (c) => {
      checkDefinition(c, settings, 'backend');
      const removed = settings.removeUnknown(c.req.valid('json').entries);
      c.var.audit.removed = removed;
      return c.json({ ...settings.state('backend'), applied: { removed } });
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
      checkDefinition(c, settings, 'backend', key);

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

  return stop;
}
