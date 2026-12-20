// The hub's UI-side HTTP routes and event channel (docs/architecture.md):
// UI configuration (/api/ui/config), UI-owned settings (/api/ui/settings),
// keybindings (/api/ui/keybindings), and the UI-only WebSocket (/api/ui/ws).
//
// Dependency boundary: this module is UI-side and imports no backend
// internal modules (machines, access, features, agent actions, SQLite store).
// UI-owned settings always have scope 'app' and never touch machine state.
import { z } from 'zod';
import { NAME, SLUG } from '#shared/lib/brand.ts';
import { type Keybindings } from '../config/keybindings/index.ts';
import { ownerRoutes } from '../config/settings/routes.ts';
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
}

/** Registers all UI-owned host endpoints and pushes UI setting and
 * keybinding changes to uiPages (/api/ui/ws); returns what stops the pushes. */
export function uiRoutes(http: Http, { settings, keybindings, version, uiPages }: UiRoutesDeps): () => void {
  const { app } = http;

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

  // The commands, the default bindings, the user's rules and, per
  // platform, the bindings in effect and their conflicts.
  app.get('/api/ui/keybindings', uiRead, (c) =>
    c.json({
      sections: keybindings.sections,
      commands: keybindings.commands(),
      defaults: keybindings.allDefaults(),
      ...keybindings.state(),
      file: keybindings.path,
    }),
  );

  // Replaces the user's rules with the array in the body.
  app.put(
    '/api/ui/keybindings',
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

  uiPages.declareOutbound('keybindings', 'ui');
  const stopSettings = ownerRoutes(http, settings, uiPages, { owner: 'ui' });
  const stopKeys = keybindings.onChange((commands) =>
    uiPages.broadcast({
      t: 'keybindings',
      ...(commands && { commands, sections: keybindings.sections, defaults: keybindings.allDefaults() }),
      ...keybindings.state(),
    }),
  );
  return () => {
    stopSettings();
    stopKeys();
  };
}
