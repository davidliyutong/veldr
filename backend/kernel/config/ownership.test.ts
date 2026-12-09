// Verifies setting ownership, route/WS/event ownership matching, and split
// config endpoints across the composed hub (PLAN.md §4.2, §13 Step 1).
import { describe, expect, test } from 'bun:test';
import { discard } from '#shared/lib/log.ts';
import { Access } from '#kernel/access/index.ts';
import { noAudit } from '#kernel/audit.ts';
import { createHub } from '#kernel/hub.ts';
import { Guard } from '#kernel/http/guard.ts';
import { Machines } from '#kernel/machines/manager.ts';
import { Registry } from '#kernel/machines/registry.ts';
import {
  isShellAsset,
  matchRoute,
  ROUTE_OWNERSHIP,
  routeOwner,
  routesByOwner,
  WS_ENDPOINTS,
  WS_EVENTS,
  wsEndpointOwner,
  wsEventOwner,
  wsEventsByOwner,
} from '#kernel/ownership.ts';
import { describedFeatures, hostRoutes } from '#hosts/common/compose.ts';
import { Keybindings } from './keybindings/index.ts';
import { hubModules } from './registry.ts';
import { Settings } from './settings/index.ts';

describe('composed hub setting ownership', () => {
  const settings = new Settings('', { modules: hubModules(describedFeatures()) });
  const defs = settings.defs();

  test('every setting has an explicit owner and UI-owned settings are always scope app', () => {
    expect(defs.length).toBeGreaterThan(50);
    for (const d of defs) {
      expect(['ui', 'backend']).toContain(d.owner);
      if (d.owner === 'ui') {
        expect(d.scope, `${d.key} is UI-owned and must have scope 'app'`).toBe('app');
      }
      if (d.scope !== 'app') {
        expect(d.owner, `${d.key} has scope '${d.scope}' and must belong to 'backend'`).toBe('backend');
      }
    }
  });

  test('key ownership mapping matches architecture split', () => {
    const ownerOf = (key: string) => settings.lookup(key)?.owner;

    for (const uiKey of [
      'appearance.theme',
      'appearance.colorTheme',
      'appearance.language',
      'appearance.uiFontSize',
      'appearance.uiFontFamily',
      'window.zoom',
      'window.material',
      'window.opacity',
      'layout.undoClose',
      'terminal.fontFamily',
      'terminal.fontSize',
      'terminal.cursorStyle',
      'terminal.scrollback',
      'terminal.colorScheme.dark',
      'performance.keptTerminals',
      'notifications.sound',
      'browser.openLinks',
      'files.showHidden',
      'git.changesView',
      'monitor.refreshSeconds',
      'chat.newTabMenu.claude',
    ]) {
      expect(ownerOf(uiKey), uiKey).toBe('ui');
    }

    for (const backendKey of [
      'machines.download',
      'terminal.sshEnv',
      'plugins.vscode.enabled',
      'plugins.chat.enabled',
      'plugins.ai.enabled',
      'browser.forwardIdle',
      'codeServer.install',
      'codeServer.path',
      'gui.enabled',
      'history.capture',
      'chat.permissionMode',
      'chat.maxLive',
      'chat.lastModel.claude',
      'purpose.chat.claude',
      'purpose.ai.commit',
      'vault.autoLock',
      'usage.refresh',
      'ai.complete.maxTokens',
    ]) {
      expect(ownerOf(backendKey), backendKey).toBe('backend');
    }
  });
});

describe('route, WebSocket and /ws event ownership', () => {
  test('routeOwner classifies UI, backend, proxy and unknown API paths accurately', () => {
    // UI-owned routes.
    expect(routeOwner('GET', '/api/ui/config')).toBe('ui');
    expect(routeOwner('GET', '/api/ui/settings')).toBe('ui');
    expect(routeOwner('PUT', '/api/ui/settings')).toBe('ui');
    expect(routeOwner('DELETE', '/api/ui/settings?key=appearance.theme')).toBe('ui');
    expect(routeOwner('GET', '/api/keybindings')).toBe('ui');
    expect(routeOwner('PUT', '/api/keybindings')).toBe('ui');
    expect(routeOwner('GET', '/api/web-apps')).toBe('ui');
    expect(routeOwner('PUT', '/api/web-apps')).toBe('ui');
    expect(routeOwner('GET', '/api/ui/ws')).toBe('ui');
    expect(routeOwner('GET', '/api/p/ai/speech/ws')).toBe('ui');
    // The UI's static files are the desktop shell's, no route of the hub.
    expect(routeOwner('GET', '/')).toBeUndefined();
    expect(routeOwner('HEAD', '/assets/app.js')).toBeUndefined();
    expect(routeOwner('GET', '/m/local/gui/42')).toBeUndefined();

    // Backend-owned routes, WebSockets and proxies.
    expect(routeOwner('GET', '/ws')).toBe('backend');
    expect(routeOwner('GET', '/api/backend/config')).toBe('backend');
    expect(routeOwner('GET', '/api/config')).toBe('backend');
    expect(routeOwner('GET', '/api/backend/settings')).toBe('backend');
    expect(routeOwner('PUT', '/api/backend/settings')).toBe('backend');
    expect(routeOwner('DELETE', '/api/backend/settings/unknown')).toBe('backend');
    expect(routeOwner('GET', '/api/machines')).toBe('backend');
    expect(routeOwner('POST', '/api/machines')).toBe('backend');
    expect(routeOwner('GET', '/api/v1/term')).toBe('backend');
    expect(routeOwner('GET', '/api/p/chat/ws')).toBe('backend');
    expect(routeOwner('GET', '/m/m1/gui/7/ws')).toBe('backend');
    expect(routeOwner('GET', '/m/m1/code')).toBe('backend');
    expect(routeOwner('POST', '/m/m1/code/remote/workbench')).toBe('backend');
    expect(routeOwner('POST', '/api/m/m1/p/git/commit')).toBe('backend');
    expect(routeOwner('PUT', '/api/m/m1/p/browser/forwards/3000')).toBe('backend');
    expect(routeOwner('GET', '/api/access/capabilities')).toBe('backend');
    expect(routeOwner('POST', '/api/access/users')).toBe('backend');
    expect(routeOwner('GET', '/api/p/vault')).toBe('backend');

    expect(routeOwner('GET', '/api/does-not-exist')).toBeUndefined();
    expect(routeOwner('GET', '/api')).toBeUndefined();
    expect(matchRoute('POST', '/assets/app.js')).toBeUndefined();
  });

  test("isShellAsset: GET and HEAD outside /api that no hub route takes are the shell's", () => {
    const table: Array<[string, string, boolean]> = [
      // The app shell, its files and client-side routes.
      ['GET', '/', true],
      ['HEAD', '/', true],
      ['GET', '/index.html', true],
      ['GET', '/assets/index-abc123.js', true],
      ['HEAD', '/assets/pdfjs/cmaps/UniGB-UCS2-H.bcmap', true],
      ['GET', '/licenses.md', true],
      ['GET', '/window/tab', true],
      ['GET', '/m/local/gui/42', true],
      ['GET', '/m/ssh%3A%2F%2Fhost/gui/7', true],
      ['GET', '/src/main.tsx', true],
      ['GET', '/@vite/client', true],
      // Other methods are never assets.
      ['POST', '/', false],
      ['PUT', '/assets/x.js', false],
      ['OPTIONS', '/', false],
      // The API, known or not, and its root.
      ['GET', '/api', false],
      ['GET', '/api/', false],
      ['GET', '/api/does-not-exist', false],
      ['GET', '/api/ui/config', false],
      ['HEAD', '/api/machines', false],
      ['GET', '/%61pi/machines', false],
      ['GET', '/%2561pi/machines', true],
      // Hub routes outside /api: its event channel, program windows' channels,
      // VS Code's proxy (any method, HEAD as its GET).
      ['GET', '/ws', false],
      ['HEAD', '/ws', false],
      ['GET', '/m/local/gui/42/ws', false],
      ['GET', '/m/local/code', false],
      ['GET', '/m/local/code/static/x.js', false],
      ['HEAD', '/m/local/code/', false],
      ['GET', '/m/local/%63ode/x', false],
      // The router decodes with decodeURI, which keeps %2F: a machine id
      // with a slash still reaches the hub's proxy.
      ['GET', '/m/a%2Fb/%63ode/x', false],
      // Malformed percent encoding goes to the hub, which refuses it.
      ['GET', '/%zz', false],
    ];
    for (const [method, path, want] of table) expect(isShellAsset(method, path), `${method} ${path}`).toBe(want);
  });

  test('wsEndpointOwner and wsEventOwner cover every WebSocket and event channel', () => {
    expect(WS_ENDPOINTS.length).toBeGreaterThanOrEqual(8);
    expect(wsEndpointOwner('/api/ui/ws')).toBe('ui');
    expect(wsEndpointOwner('/api/p/ai/speech/ws')).toBe('ui');
    expect(wsEndpointOwner('/ws')).toBe('backend');
    expect(wsEndpointOwner('/api/v1/term')).toBe('backend');
    expect(wsEndpointOwner('/api/p/chat/ws')).toBe('backend');
    expect(wsEndpointOwner('/api/m/m1/auth')).toBe('backend');
    expect(wsEndpointOwner('/m/m1/gui/12/ws')).toBe('backend');
    expect(wsEndpointOwner('/m/m1/code/ws')).toBe('backend');
    expect(wsEndpointOwner('/api/machines')).toBeUndefined();

    expect(wsEventOwner('ui.settings', 'out', '/api/ui/ws')).toBe('ui');
    expect(wsEventOwner('keybindings', 'out', '/api/ui/ws')).toBe('ui');
    expect(wsEventOwner('webApps', 'out', '/api/ui/ws')).toBe('ui');
    expect(wsEventOwner('webApps', 'out', '/ws')).toBe('ui');
    expect(wsEventOwner('ping', 'in', '/api/ui/ws')).toBe('ui');
    expect(wsEventOwner('machines', 'out', '/ws')).toBe('backend');
    expect(wsEventOwner('access', 'out', '/ws')).toBe('backend');
    expect(wsEventOwner('retry', 'in', '/ws')).toBe('backend');
    expect(wsEventOwner('bridge.send', 'out', '/ws')).toBe('backend');
    expect(wsEventOwner('unknown_event')).toBeUndefined();

    expect(routesByOwner('ui').length + routesByOwner('backend').length).toBe(ROUTE_OWNERSHIP.length);
    expect(wsEventsByOwner('ui').length + wsEventsByOwner('backend').length).toBe(WS_EVENTS.length);
  });

  test('composed hub serves split /api/ui/config, /api/backend/config, and legacy /api/config', async () => {
    const features = describedFeatures();
    const settings = new Settings('', { modules: hubModules(features) });
    const hub = createHub({
      guard: new Guard({ allowedOrigins: [], logger: discard }),
      audit: noAudit,
      access: new Access([{ subject: '*', tag: '*', level: 'view' }]),
      logger: discard,
      machines: new Machines({
        specs: [],
        registry: Registry.memory(),
        logger: discard,
        dial: () => Promise.reject(new Error('no machines')),
      }),
      settings,
      features,
    });
    // A host named in another script, with a control character to drop.
    const stop = hostRoutes(hub, { settings, keybindings: new Keybindings(''), sshLogin: false, hubName: () => ' 张三的MacBook Pro\n' });
    try {
      const call = async (path: string, desktop = false) => {
        const res = await hub.fetch(new Request(`http://localhost:7780${path}`, { headers: { Host: 'localhost:7780' } }), {
          desktop,
          remote: desktop ? undefined : '127.0.0.1',
        });
        return { status: res.status, body: (await res.json()) as Record<string, unknown> };
      };

      const ui = await call('/api/ui/config', true);
      expect(ui.status).toBe(200);
      expect(Object.keys(ui.body).sort()).toEqual(['client', 'name', 'slug', 'version']);
      expect(ui.body.client).toBe('desktop');

      const be = await call('/api/backend/config');
      expect(be.status).toBe(200);
      expect(Object.keys(be.body).sort()).toEqual(['capabilities', 'device_class', 'hub_name', 'level', 'ssh_login', 'user', 'version']);
      expect(be.body.hub_name).toBe('张三的MacBook Pro');
      expect(be.body.level).toBe('view');
      expect(be.body.ssh_login).toBe(false);

      const legacy = await call('/api/config');
      expect(legacy.status).toBe(200);
      expect(Object.keys(legacy.body).sort()).toEqual([
        'capabilities',
        'client',
        'device_class',
        'level',
        'name',
        'slug',
        'ssh_login',
        'user',
        'version',
      ]);
      expect(legacy.body.level).toBe('view');
      expect(legacy.body.ssh_login).toBe(false);
      expect(legacy.body.client).toBe('remote');
    } finally {
      stop();
    }
  });

  test('/api/backend/config exposes ambiguous_dbs (basenames only) strictly to admin peers', async () => {
    const features = describedFeatures();
    const settings = new Settings('', { modules: hubModules(features) });
    const hub = createHub({
      guard: new Guard({ allowedOrigins: [], logger: discard }),
      audit: noAudit,
      access: new Access([{ subject: '*', tag: '*', level: 'view' }]),
      logger: discard,
      machines: new Machines({
        specs: [],
        registry: Registry.memory(),
        logger: discard,
        dial: () => Promise.reject(new Error('no machines')),
      }),
      settings,
      features,
    });
    const stop = hostRoutes(hub, {
      settings,
      keybindings: new Keybindings(''),
      sshLogin: false,
      ambiguousDbs: () => [{ chosen: 'hub-mac2-a1b2c3d4.db', others: ['hub-mac1-a1b2c3d4.db'] }],
    });
    try {
      const fetchCfg = async (desktop: boolean) => {
        const res = await hub.fetch(new Request('http://localhost:7780/api/backend/config', { headers: { Host: 'localhost:7780' } }), {
          desktop,
          remote: desktop ? undefined : '127.0.0.1',
        });
        return (await res.json()) as Record<string, unknown>;
      };
      const viewer = await fetchCfg(false);
      expect(viewer.level).toBe('view');
      expect('ambiguous_dbs' in viewer).toBe(false);

      const admin = await fetchCfg(true);
      expect(admin.level).toBe('admin');
      expect(admin.ambiguous_dbs).toEqual([{ chosen: 'hub-mac2-a1b2c3d4.db', others: ['hub-mac1-a1b2c3d4.db'] }]);
    } finally {
      stop();
    }
  });
});
