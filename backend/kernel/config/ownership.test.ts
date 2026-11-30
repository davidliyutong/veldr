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
    ]) {
      expect(ownerOf(uiKey), uiKey).toBe('ui');
    }

    for (const backendKey of [
      'machines.download',
      'terminal.sshEnv',
      'plugins.vscode.enabled',
      'plugins.vscode.browser',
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
    // UI-owned routes and static assets.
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
    expect(routeOwner('GET', '/')).toBe('ui');
    expect(routeOwner('HEAD', '/assets/app.js')).toBe('ui');
    expect(routeOwner('GET', '/m/local/gui/42')).toBe('ui');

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

    // Unknown /api/* paths must never fall through to static UI ownership.
    expect(routeOwner('GET', '/api/does-not-exist')).toBeUndefined();
    expect(routeOwner('GET', '/api')).toBeUndefined();
    expect(matchRoute('POST', '/assets/app.js')).toBeUndefined();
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
      guard: new Guard({ allowedOrigins: [], proxySecret: '', logger: discard }),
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
    const stop = hostRoutes(hub, { settings, keybindings: new Keybindings(''), sshLogin: false, web: null });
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
      expect(Object.keys(be.body).sort()).toEqual(['capabilities', 'device_class', 'level', 'ssh_login', 'user', 'version']);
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
      expect(legacy.body.client).toBe('browser');
    } finally {
      stop();
    }
  });
});
