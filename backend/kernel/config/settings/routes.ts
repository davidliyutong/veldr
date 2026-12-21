import { isDeepStrictEqual } from 'node:util';
import { DEFS_HEADER, type SettingOwner } from '../../../../packages/hub-contract/src/settings.ts';
import type { Ctx } from '../../http/env.ts';
import { jsonBody, routeMeta, type Http } from '../../http/app.ts';
import type { Pages } from '../../pages.ts';
import { ConfigFail, detailed } from '../fail.ts';
import { change, globalChange } from './changes.ts';
import type { Settings } from './store.ts';

type Placement = { owner: 'ui' } | { owner: 'backend'; target(key: string, machine: string): void };

/** Verify after reading the body. A catalog change during an upload makes
 * the old definition unsafe even if the new one has the same key. */
export function checkDefinition(c: Ctx, settings: Settings, owner: SettingOwner, key?: string) {
  if (c.req.header(DEFS_HEADER) !== String(settings.defsRev(owner))) throw new ConfigFail('conflict', 409, 'setting definitions changed');
  if (key === undefined) return;
  const d = settings.lookup(key);
  if (!d) throw new ConfigFail('unknown', 404, `unknown setting: ${key}`);
  if (d.owner !== owner) throw detailed('owner', 400, `setting belongs to ${d.owner}: ${key}`);
}

export function ownerRoutes(http: Http, settings: Settings, pages: Pages, placement: Placement) {
  const { owner } = placement;
  const { app } = http;
  const path = '/api/' + owner + '/settings';
  const write = routeMeta({ owner, operation: 'settings' });
  const definitions = () => ({ sections: settings.sections(owner), definitions: settings.definitions(owner) });
  const target = (c: Ctx, key: string, machine: string) => {
    checkDefinition(c, settings, owner, key);
    if (placement.owner === 'ui') {
      if (machine || c.req.query('orphan') !== undefined) throw detailed('scope', 400, `setting has no per-machine values: ${key}`);
      return;
    }
    if (c.req.method === 'DELETE' && c.req.query('orphan') !== undefined) {
      // Never interpret a missing id as a global reset or clear a reconnected machine.
      if (
        c.req.query('orphan') !== '1' ||
        !machine ||
        http.options.machine(machine) ||
        !Object.hasOwn(settings.state(owner).values[key]?.machines ?? {}, machine)
      )
        throw detailed('scope', 400, 'expected a removed machine override');
    } else placement.target(key, machine);
  };
  app.get(path, routeMeta({ owner, operation: 'hub' }), (c) =>
    c.json({ ...definitions(), ...settings.state(owner), file: settings.path, client: c.var.client }),
  );
  app.put(path, write, http.mutating('settings.set'), jsonBody(change, { code: 'invalid', limit: 64 << 10 }), (c) => {
    const { key, value, machine } = c.req.valid('json');
    Object.assign(c.var.audit, { key, machine });
    target(c, key, machine);
    settings.set(key, machine, value);
    return c.json(settings.state(owner));
  });
  app.delete(path, write, http.mutating('settings.reset'), (c) => {
    const key = c.req.query('key') ?? '';
    const machine = c.req.query('machine') ?? '';
    Object.assign(c.var.audit, { key, machine });
    target(c, key, machine);
    settings.reset(key, machine);
    return c.json(settings.state(owner));
  });
  app.put(path + '/global', write, http.mutating('settings.global'), jsonBody(globalChange, { code: 'invalid', limit: 128 << 10 }), (c) => {
    const edit = c.req.valid('json');
    const { key } = edit;
    Object.assign(c.var.audit, { key });
    checkDefinition(c, settings, owner, key);
    settings.compareGlobal(edit);
    return c.json({ ...settings.state(owner), applied: { key, scope: 'global' } });
  });

  const t = owner === 'ui' ? 'ui.settings' : 'settings';
  pages.declareOutbound(t, owner);
  let previous = settings.state(owner);
  return settings.onChange(() => {
    const next = settings.state(owner);
    if (isDeepStrictEqual(next, previous)) return;
    const changed = next.defsRev !== previous.defsRev;
    previous = next;
    pages.broadcast({ t, ...next, ...(changed ? definitions() : {}) });
  });
}
