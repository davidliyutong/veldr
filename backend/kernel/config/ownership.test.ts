import { Access } from '#kernel/access/index.ts';
import { describe, expect, test } from 'bun:test';
import { discard } from '#shared/lib/log.ts';
import { running, testMachines, testPeer } from '#kernel/testing.ts';
import { noAudit } from '#kernel/audit.ts';
import { createHub } from '#kernel/hub.ts';
import { Guard } from '#kernel/http/guard.ts';
import { ROUTE_OWNERSHIP, WS_EVENTS } from '#kernel/ownership.ts';
import { classifyPath } from '../../../packages/hub-contract/src/path.ts';
import { shellPaths } from '../../../packages/desktop-contract/src/shellPaths.ts';
import { hostRoutes } from '#hosts/common/compose.ts';
import { extensionHost } from '#hosts/common/testdata/sources.ts';
import { builtins } from '#hosts/common/source-fixtures.ts';
import { Keybindings } from './keybindings/index.ts';
import { catalogModules } from './registry.ts';
import { Settings } from './settings/index.ts';

describe('composed hub setting ownership', () => {
  const settings = new Settings('', { modules: catalogModules(builtins()) });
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
  test('the live hub, the shell classifier and the generated catalog agree on every endpoint and channel', async () => {
    const { hub, stop } = config({});
    try {
      await hub.ready;
      const live = hub.http
        .hostRoutes()
        .map(({ method, path }) => method + ' ' + path)
        .sort();
      expect(live).toEqual(ROUTE_OWNERSHIP.map(({ method, path }) => method + ' ' + path).sort());
      for (const { path, method, kind, owner } of ROUTE_OWNERSHIP) {
        const sample = path.replace(/:\w+/g, 'sample').replace(/\/\*$/, '/nested/path');
        if (kind !== 'http') expect(classifyPath('GET', sample, shellPaths, true), path).toBe(owner);
        if (kind === 'ws') continue;
        const methods = method === 'ALL' ? ['GET', 'HEAD', 'POST'] : method === 'GET' ? ['GET', 'HEAD'] : [method];
        for (const verb of methods) expect(classifyPath(verb, sample, shellPaths), path).toBe(owner);
      }
      const events = [...hub.pages.declaredEvents('/ws'), ...hub.uiPages.declaredEvents('/api/ui/ws')];
      expect(events).toHaveLength(WS_EVENTS.length);
      expect(events).toEqual(expect.arrayContaining([...WS_EVENTS]));
    } finally {
      await stop();
    }
  });

  function config(options: Pick<Parameters<typeof hostRoutes>[1], 'hubName' | 'ambiguousDbs'>) {
    const features = builtins();
    const settings = new Settings('', { catalog: catalogModules(features) });
    const hub = createHub({
      guard: new Guard({ allowedOrigins: [], logger: discard }),
      audit: noAudit,
      logger: discard,
      machines: testMachines([]),
      settings,
      catalog: features,
      extensionHost,
    });
    const shutdown = running(hub);
    const detach = hostRoutes(hub, { access: new Access(), settings, keybindings: new Keybindings(''), sshLogin: false, ...options });
    const call = async (path: string, desktop = false) => {
      const response = await hub.fetch(
        new Request(`http://localhost:7780${path}`, { headers: { Host: 'localhost:7780' } }),
        testPeer({ desktop }),
      );
      expect(response.status).toBe(200);
      return (await response.json()) as Record<string, unknown>;
    };
    return {
      hub,
      call,
      stop: async () => {
        detach();
        await shutdown();
      },
    };
  }

  test('composed hub serves split /api/ui/config, /api/backend/config, and legacy /api/config', async () => {
    // A host named in another script, with a control character to drop.
    const { call, stop } = config({ hubName: () => ' 张三的MacBook Pro\n' });
    try {
      const ui = await call('/api/ui/config', true);
      expect(Object.keys(ui).sort()).toEqual(['client', 'name', 'slug', 'version']);
      expect(ui.client).toBe('desktop');

      const be = await call('/api/backend/config');
      expect(Object.keys(be).sort()).toEqual(['client', 'device_class', 'hub_name', 'ssh_login', 'user', 'version']);
      expect(be.hub_name).toBe('张三的MacBook Pro');
      expect(be.ssh_login).toBe(false);

      const legacy = await call('/api/config');
      expect(Object.keys(legacy).sort()).toEqual(['client', 'device_class', 'name', 'slug', 'ssh_login', 'user', 'version']);
      expect(legacy.ssh_login).toBe(false);
      expect(legacy.client).toBe('remote');
    } finally {
      await stop();
    }
  });

  test('/api/backend/config exposes ambiguous_dbs (basenames only)', async () => {
    const expected = [{ chosen: 'hub-mac2-a1b2c3d4.db', others: ['hub-mac1-a1b2c3d4.db'] }];
    const { call, stop } = config({ ambiguousDbs: () => expected });
    try {
      for (const desktop of [false, true]) expect((await call('/api/backend/config', desktop)).ambiguous_dbs).toEqual(expected);
    } finally {
      await stop();
    }
  });
});
