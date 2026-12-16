// The hub's UI-side HTTP routes and event channel (docs/architecture.md):
// UI configuration (/api/ui/config), UI-owned settings (/api/ui/settings),
// keybindings (/api/keybindings), and the UI-only WebSocket (/api/ui/ws).
//
// Dependency boundary: this module is UI-side and imports no backend
// internal modules (machines, access, features, agent actions, SQLite store).
// UI-owned settings always have scope 'app' and never touch machine state.
import { z } from 'zod';
import { NAME, SLUG } from '#shared/lib/brand.ts';
import { ConfigFail, detailed } from '../config/fail.ts';
import { SECTIONS, type Keybindings } from '../config/keybindings/index.ts';
import { change, globalChange } from '../config/settings/changes.ts';
import type { Settings } from '../config/settings/index.ts';
import { Fail } from '../fail.ts';
import { jsonBody, routeMeta, type Http } from '../http/app.ts';
import type { Pages } from '../pages.ts';

export interface UiRoutesDeps {
  settings: Settings;
  keybindings: Keybindings;
  /** The build version reported by GET /api/ui/config. */
  version: string;
  /** The UI-side event channel (/api/ui/ws). */
  uiPages: Pages;
  /** Optional legacy /ws channel to mirror keybindings pushes for older clients
   * while current web clients subscribe to /api/ui/ws directly in both local and
   * remote mode. */
  legacyPages?: Pages;
}

/** Registers all UI-owned host endpoints and pushes UI setting and
 * keybinding changes to uiPages (/api/ui/ws); returns what stops the pushes. */
export function uiRoutes(http: Http, { settings, keybindings, version, uiPages, legacyPages }: UiRoutesDeps): () => void {
  const { app } = http;

  /** Ensures key exists, belongs to the UI half, and carries no machine scope. */
  const requireUiSetting = (key: string, machine = '') => {
    const d = settings.lookup(key);
    if (!d) throw new ConfigFail('unknown', 404, `unknown setting: ${key}`);
    if (d.owner !== 'ui') throw detailed('owner', 400, `setting belongs to backend: ${key}`);
    if (machine) throw detailed('scope', 400, `setting has no per-machine values: ${key}`);
  };

  const uiRead = routeMeta({ owner: 'ui', operation: 'hub' });
  const uiWrite = routeMeta({ owner: 'ui', operation: 'settings' });

  // UI-side build & client identity (never backend authorization or ssh_login).
  app.get('/api/ui/config', uiRead, (c) =>
    c.json({
      name: NAME,
      slug: SLUG,
      version,
      client: c.var.client,
    }),
  );

  // UI-owned settings only (all have scope 'app').
  app.get('/api/ui/settings', uiRead, (c) =>
    c.json({
      sections: settings.sections('ui'),
      definitions: settings.definitions('ui'),
      ...settings.state('ui'),
      file: settings.path,
      client: c.var.client,
    }),
  );

  app.put('/api/ui/settings', uiWrite, http.mutating('settings.set'), jsonBody(change, { code: 'invalid', limit: 64 << 10 }), (c) => {
    const { key, value, machine } = c.req.valid('json');
    Object.assign(c.var.audit, { key, value, machine });
    requireUiSetting(key, machine);
    settings.set(key, '', value);
    return c.json(settings.state('ui'));
  });

  app.put(
    '/api/ui/settings/global',
    uiWrite,
    http.mutating('settings.global'),
    jsonBody(globalChange, { code: 'invalid', limit: 128 << 10 }),
    (c) => {
      const edit = c.req.valid('json');
      const { key } = edit;
      Object.assign(c.var.audit, { key });
      requireUiSetting(key);
      settings.compareGlobal(edit);
      return c.json({ ...settings.state('ui'), applied: { key, scope: 'global' } });
    },
  );

  app.delete('/api/ui/settings', uiWrite, http.mutating('settings.reset'), (c) => {
    const key = c.req.query('key') ?? '';
    const machine = c.req.query('machine') ?? '';
    Object.assign(c.var.audit, { key, machine });
    requireUiSetting(key, machine);
    settings.reset(key, '');
    return c.json(settings.state('ui'));
  });

  app.delete('/api/ui/settings/unknown', uiWrite, http.mutating('settings.remove_unknown'), (c) => {
    // An older split client also sends this request to its local UI hub.
    // All unknown keys belong to the backend, never to the UI snapshot.
    c.var.audit.removed = 0;
    return c.json(settings.state('ui'));
  });

  // The commands, the default bindings, the user's rules and, per
  // platform, the bindings in effect and their conflicts.
  app.get('/api/keybindings', uiRead, (c) =>
    c.json({
      sections: SECTIONS,
      commands: keybindings.commands(),
      defaults: keybindings.allDefaults(),
      ...keybindings.state(),
      file: keybindings.path,
    }),
  );

  // Replaces the user's rules with the array in the body.
  app.put(
    '/api/keybindings',
    uiWrite,
    http.mutating('keybindings.set'),
    jsonBody(z.array(z.unknown()), { code: 'invalid', limit: 256 << 10 }),
    (c) => {
      const user = c.req.valid('json');
      Object.assign(c.var.audit, { rules: user.length });
      keybindings.setUser(user, c.req.query('expectedRevision') ?? '');
      return c.json(keybindings.state());
    },
  );

  // The UI-side event channel: carries UI settings and keybindings only.
  app.get('/api/ui/ws', routeMeta({ owner: 'ui', kind: 'ws', operation: 'hub' }), (c) => {
    if (!c.env.upgrade) throw new Fail('upgrade_required', 426);
    return c.env.upgrade((ch) => uiPages.connect(ch, { client: c.var.client, who: c.var.who }), { compress: true });
  });

  uiPages.declareOutbound('ui.settings', 'ui');
  uiPages.declareOutbound('keybindings', 'ui');
  legacyPages?.declareOutbound('keybindings', 'ui');
  const stops = [
    settings.onChange((changes) => {
      if (changes.length === 0 || changes.some((ch) => settings.lookup(ch.key)?.owner === 'ui')) {
        uiPages.broadcast({ t: 'ui.settings', ...settings.state('ui') });
      }
    }),
    keybindings.onChange(() => {
      const msg = { t: 'keybindings', ...keybindings.state() };
      uiPages.broadcast(msg);
      legacyPages?.broadcast(msg);
    }),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}
