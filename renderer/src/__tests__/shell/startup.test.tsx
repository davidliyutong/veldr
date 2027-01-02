// @vitest-environment jsdom
// Startup optimization regression tests: parallel bootstrap deduplication,
// reconnect-only update checks, and lazyPlugin lifecycle & message buffering.
import { createElement, Suspense } from 'react';
import { act } from 'react';
import { withTestRoot } from '@test/teardown';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Puzzle } from 'lucide-react';
import { useAccess } from '../../platform/access';
import { APP_SLUG, storage } from '@workspace/client-core/brand';
import type { LocalPackage } from '@workspace/hub-contract/plugins';
import { useHubPlugins } from '../../core/hubPlugins';
import { uiFeed } from '../../core/uiCapabilities';
import {
  cachedFontWeight,
  cachedLocale,
  loadConfig,
  rememberFontWeight,
  rememberLocale,
  resetBootstrapForTests,
  retryFailedBootstrap,
  startBootstrap,
} from '../../app/bootstrap';
import { workbenchPackage, workbenchPanelPackage } from '../../app/workbenchPackages';
import { conn } from '../../lib/conn';
import * as transport from '../../host/transport';
import { terms } from '../../state/terms';
import { setLocale, t, type MessageKey } from '../../i18n';
import { initUpdateCheck } from '../../shell/update';
import { FileTitle } from '../../components/PluginPane';
import { FileWatchService, serviceRegistry } from '../../plugin-host/platform';
import { withoutService } from '../fixtures';
import { lazyPlugin } from '../../plugin-host/lazy';
import { allPlugins, definePlugins, ensurePluginLoaded, pluginMessage } from '../../plugin-host/registry';
import type { PluginDef } from '../../plugin-host/api';
import { loadSettings, useSettings } from '../../core/settings';
import { applyKeybindings, loadKeybindings, platform, saveUserRules, useKeys } from '../../commands/keybindings';
import { useStore } from '../../state/store';
import { tooltipText } from '@workspace/ui/testing';

const ui = withTestRoot();

beforeEach(() => {
  resetBootstrapForTests();
  useStore.setState({ connected: false, sshLogin: true, toasts: [] });
});

afterEach(() => {
  ui.unmount();
  resetBootstrapForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('startBootstrap', () => {
  it('starts settings, keybindings and config fetches in parallel once per page', async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        urls.push(url);
        if (url === '/api/config')
          return new Response(JSON.stringify({ client: 'remote', user: 'paired', ssh_login: false }), { status: 200 });
        if (url === '/api/ui/settings' || url === '/api/backend/settings')
          return new Response(JSON.stringify({ defsRev: 0, definitions: [], sections: [], values: {}, problems: [] }), { status: 200 });
        if (url === '/api/ui/keybindings')
          return new Response(JSON.stringify({ commands: [], user: [], effective: {}, problems: [] }), { status: 200 });
        return new Response('{}', { status: 404 });
      }),
    );

    const first = startBootstrap();
    const second = startBootstrap();
    expect(second).toBe(first);
    await Promise.all([first.settings, first.keybindings, first.config]);

    expect(urls.sort()).toEqual(['/api/backend/settings', '/api/config', '/api/ui/keybindings', '/api/ui/settings']);
    expect(useAccess.getState().user).toBe('paired');
    expect(useStore.getState().sshLogin).toBe(false);

    // When all bootstrap requests succeeded, retryFailedBootstrap makes zero extra requests.
    urls.length = 0;
    await Promise.all([retryFailedBootstrap(first, 'backend'), retryFailedBootstrap(first, 'ui')]);
    expect(urls).toEqual([]);
  });

  it('retries only transient bootstrap failures when /ws connects', async () => {
    const urls: string[] = [];
    let attempt = 0;
    useSettings.setState({ loaded: false });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        urls.push(url);
        if (url === '/api/ui/keybindings')
          return new Response(JSON.stringify({ commands: [], user: [], effective: {}, problems: [] }), { status: 200 });
        attempt++;
        // Both owners and the config fail on the first pass.
        if (attempt <= 3) return new Response('unavailable', { status: 503 });
        if (url === '/api/config')
          return new Response(JSON.stringify({ client: 'remote', user: 'paired', ssh_login: false }), { status: 200 });
        return new Response(JSON.stringify({ defsRev: 0, definitions: [], sections: [], values: {}, problems: [] }), { status: 200 });
      }),
    );

    const boot = startBootstrap();
    expect(await Promise.all([boot.settings, boot.keybindings, boot.config])).toEqual([false, true, false]);
    expect(useSettings.getState().loaded).toBe(false);

    urls.length = 0;
    await retryFailedBootstrap(boot, 'backend');
    expect(urls.sort()).toEqual(['/api/backend/settings', '/api/config']);
    await retryFailedBootstrap(boot, 'ui');
    expect(urls.sort()).toEqual(['/api/backend/settings', '/api/config', '/api/ui/settings']);
    expect(useSettings.getState().loaded).toBe(true);
    expect(useAccess.getState().user).toBe('paired');
  });

  it('drops a replaced configuration and retains pushes during the newest bootstrap reads', async ({ onTestFinished }) => {
    const bindings = useKeys.getState();
    const settings = useSettings.getState();
    const access = useAccess.getState();
    onTestFinished(() => {
      useKeys.setState(bindings);
      useSettings.setState(settings);
      useAccess.setState(access);
    });
    const waiting: Array<(response: Response) => void> = [];
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      'fetch',
      (_url: string, init: RequestInit) =>
        new Promise<Response>((resolve) => {
          waiting.push(resolve);
          signals.push(init.signal!);
        }),
    );
    const old = loadConfig();
    const current = loadConfig();
    expect(signals[0].aborted).toBe(true);
    expect(await old).toBe(false);
    waiting[1](Response.json({ client: 'remote', user: 'paired', ssh_login: false }));
    await current;
    const keys = loadKeybindings();
    const loading = loadSettings();
    const pushed = [{ command: 'view.zoomReset', key: 'cmd+0', when: 'always' }];
    applyKeybindings({ effective: { [platform()]: pushed } });
    waiting[0](Response.json({ ssh_login: true }));
    const commands = [{ id: 'localhello.greet', section: 'view', when: 'terminal', installed: true }];
    waiting[2](Response.json({ commands, effective: { [platform()]: [] }, file: 'keys' }));
    waiting[3](Response.json({ defsRev: 0, definitions: [], values: {}, file: 'ui' }));
    waiting[4](Response.json({ defsRev: 0, definitions: [], values: {}, file: 'settings' }));
    await Promise.all([keys, loading]);
    expect(useStore.getState().sshLogin).toBe(false);
    expect(useKeys.getState()).toMatchObject({ commands, effective: pushed, file: 'keys' });
    const reconnect = loadKeybindings();
    applyKeybindings({ commands: [], effective: { [platform()]: [] } });
    waiting[5](Response.json({ commands, effective: { [platform()]: pushed } }));
    await reconnect;
    expect(useKeys.getState()).toMatchObject({ commands: [], effective: [] });
    expect(useSettings.getState()).toMatchObject({ file: 'settings' });
  });

  it('does not undo a concurrent shortcut change or roll it back with an older save reply', async ({ onTestFinished }) => {
    const original = useKeys.getState();
    onTestFinished(() => useKeys.setState(original));
    const newer = { revision: 'newer', user: [], effective: { [platform()]: [] } };
    const fetch = vi.fn(async (_url: string, init?: RequestInit) =>
      Response.json(init?.method === 'PUT' ? { ...newer, revision: 'saved' } : newer),
    );
    vi.stubGlobal('fetch', fetch);
    applyKeybindings({ ...newer, revision: 'original' });
    const saving = saveUserRules([{ command: 'tab.new', key: 'ctrl+t' }], 'original');
    applyKeybindings(newer);
    const result = await saving;
    expect(result).toEqual({ ok: true, revision: 'saved' });
    expect(useKeys.getState().revision).toBe('newer');
    expect(await saveUserRules([], 'saved')).toMatchObject({ ok: false });
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
  });

  it('remembers and restores cached terminal font weight', () => {
    rememberFontWeight(500);
    expect(cachedFontWeight()).toBe(500);
    rememberFontWeight(400);
    expect(cachedFontWeight()).toBe(400);
  });

  it('caches locale so mountReady resolves without waiting on /api/backend/settings or /api/ui/settings', async () => {
    const resolveMap = new Map<string, (r: Response) => void>();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (input: string | URL) =>
          new Promise<Response>((resolve) => {
            resolveMap.set(String(input), resolve);
          }),
      ),
    );
    try {
      // First-ever boot (no cached locale): mountReady waits for /api/ui/settings, NOT /api/backend/settings.
      storage.remove('locale');
      expect(cachedLocale()).toBeUndefined();
      const first = startBootstrap();
      let firstReady = false;
      void first.mountReady.then(() => {
        firstReady = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(firstReady).toBe(false);

      resolveMap.get('/api/ui/settings')!(
        Response.json({
          defsRev: 0,
          definitions: [
            { key: 'appearance.language', owner: 'ui', scope: 'app', type: 'enum', default: 'auto', section: 'appearance', order: 1 },
          ],
          sections: [],
          values: { 'appearance.language': { value: 'zh-CN', source: 'global' } },
          problems: [],
        }),
      );
      await first.mountReady;
      expect(firstReady).toBe(true);
      expect(cachedLocale()).toBe('zh-CN');

      // Subsequent boot (cached locale hit): mountReady resolves immediately without waiting on EITHER settings fetch!
      resetBootstrapForTests();
      resolveMap.clear();
      const second = startBootstrap();
      await second.mountReady;
      expect(resolveMap.has('/api/ui/settings')).toBe(true);
      expect(resolveMap.has('/api/backend/settings')).toBe(true);

      rememberLocale('en');
      expect(cachedLocale()).toBe('en');
      rememberLocale('invalid-locale');
      expect(cachedLocale()).toBe('en');
    } finally {
      storage.remove('locale');
      setLocale('auto');
      for (const resolve of resolveMap.values()) resolve(Response.json({}));
    }
  });

  it('reloads once cleanly on initial cached-locale mismatch with sessionStorage loop guard and never on cache hit or retry', async () => {
    const guardKey = `${APP_SLUG}.localeReloaded`;
    const uiSettingsBody = (lang: string) =>
      Response.json({
        defsRev: 0,
        definitions: [
          { key: 'appearance.language', owner: 'ui', scope: 'app', type: 'enum', default: 'auto', section: 'appearance', order: 1 },
        ],
        sections: [],
        values: { 'appearance.language': { value: lang, source: 'global' } },
        problems: [],
      });
    try {
      // 1. Stale cached 'en' while server reports 'zh-CN': remembers 'zh-CN' and reloads once.
      sessionStorage.removeItem(guardKey);
      rememberLocale('en');
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL) => (String(input) === '/api/ui/settings' ? uiSettingsBody('zh-CN') : Response.json({}))),
      );
      const reload1 = vi.fn();
      const boot1 = startBootstrap({ reloadOnLocaleMismatch: reload1 });
      await boot1.ui;
      expect(cachedLocale()).toBe('zh-CN');
      expect(reload1).toHaveBeenCalledTimes(1);
      expect(sessionStorage.getItem(guardKey)).toBe('zh-CN');

      // 2. If storage persistence failed (cache still reads 'en'), sessionStorage guard prevents a reload loop.
      resetBootstrapForTests();
      rememberLocale('en');
      const reload2 = vi.fn();
      const boot2 = startBootstrap({ reloadOnLocaleMismatch: reload2 });
      await boot2.ui;
      expect(reload2).toHaveBeenCalledTimes(0);

      // 3. Matching cached locale ('zh-CN' === 'zh-CN') clears guard and does not reload.
      resetBootstrapForTests();
      rememberLocale('zh-CN');
      const reload3 = vi.fn();
      const boot3 = startBootstrap({ reloadOnLocaleMismatch: reload3 });
      await boot3.ui;
      expect(reload3).toHaveBeenCalledTimes(0);
      expect(sessionStorage.getItem(guardKey)).toBeNull();

      // 4. Transient startup 503 followed by retryFailedBootstrap never triggers reload.
      resetBootstrapForTests();
      rememberLocale('en');
      let uiAttempt = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL) => {
          if (String(input) === '/api/ui/settings') {
            uiAttempt++;
            return uiAttempt === 1 ? new Response('unavailable', { status: 503 }) : uiSettingsBody('zh-CN');
          }
          return Response.json({});
        }),
      );
      const reload4 = vi.fn();
      const boot4 = startBootstrap({ reloadOnLocaleMismatch: reload4 });
      expect(await boot4.ui).toBe(false);
      await retryFailedBootstrap(boot4, 'ui');
      expect(cachedLocale()).toBe('zh-CN');
      expect(reload4).toHaveBeenCalledTimes(0);
    } finally {
      sessionStorage.removeItem(guardKey);
      storage.remove('locale');
      setLocale('auto');
    }
  });

  it('preconnects /ws and /api/v1/term in parallel when connect: true', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>(() => {})),
    );
    const preconnectSpy = vi.spyOn(conn, 'preconnect').mockImplementation(() => {});
    const termsStartSpy = vi.spyOn(terms, 'start').mockImplementation(() => {});
    startBootstrap({ connect: true });
    expect(preconnectSpy).toHaveBeenCalledTimes(1);
    expect(termsStartSpy).toHaveBeenCalledTimes(1);
  });
});

describe('conn preconnect buffering', () => {
  it('buffers incoming frames while preconnecting, delivers onConnection and flushes in order on start', () => {
    const sockets: Array<{
      onopen: (() => void) | null;
      onclose: ((ev?: CloseEvent) => void) | null;
      onmessage: ((ev: MessageEvent) => void) | null;
      send: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      readyState: number;
    }> = [];
    const openSpy = vi.spyOn(transport, 'openChannel').mockImplementation(() => {
      const ws = { onopen: null, onclose: null, onmessage: null, send: vi.fn(), close: vi.fn(), readyState: 1 };
      sockets.push(ws);
      return ws as unknown as WebSocket;
    });
    try {
      conn.close();
      conn.preconnect();
      expect(sockets).toHaveLength(1);
      sockets[0]!.onopen?.();
      sockets[0]!.onmessage?.({ data: JSON.stringify({ t: 'machines', list: [{ id: 'm1' }] }) } as MessageEvent);
      sockets[0]!.onmessage?.({ data: JSON.stringify({ t: 'plugins', document: { rev: 2 } }) } as MessageEvent);
      // Flushing while no listener is attached must retain buffered frames.
      conn.flushIncoming();

      const events: string[] = [];
      const stop = conn.start({
        onConnection: (up) => events.push(`conn:${up}`),
        onMachines: (list) => events.push(`machines:${list.length}`),
        onMachine: () => {},
        onAgent: () => {},
        onPlugins: (doc) => events.push(`plugins:${(doc as { rev: number }).rev}`),
      });
      expect(events).toEqual(['conn:true', 'machines:1', 'plugins:2']);
      stop();

      // Frames buffered on a socket that closes before a listener attaches are discarded.
      conn.close();
      conn.preconnect();
      expect(sockets).toHaveLength(2);
      sockets[1]!.onopen?.();
      sockets[1]!.onmessage?.({ data: JSON.stringify({ t: 'machines', list: [{ id: 'stale' }] }) } as MessageEvent);
      sockets[1]!.onclose?.({ code: 1006 } as CloseEvent);

      const afterDrop: string[] = [];
      const stop2 = conn.start({
        onConnection: (up) => afterDrop.push(`conn:${up}`),
        onMachines: (list) => afterDrop.push(`machines:${list.length}`),
        onMachine: () => {},
        onAgent: () => {},
      });
      expect(afterDrop).toEqual([]);
      stop2();

      // Overflow during preconnect (>512 bursts) coalesces & preserves snapshot frames
      // (machines, plugins, settings, keybindings) and evicts oldest non-snapshot frames instead.
      conn.close();
      conn.preconnect();
      expect(sockets).toHaveLength(3);
      sockets[2]!.onopen?.();
      sockets[2]!.onmessage?.({ data: JSON.stringify({ t: 'machines', list: [{ id: 'm-old' }] }) } as MessageEvent);
      sockets[2]!.onmessage?.({ data: JSON.stringify({ t: 'plugins', document: { rev: 5 } }) } as MessageEvent);
      sockets[2]!.onmessage?.({ data: JSON.stringify({ t: 'settings', values: { k: 1 } }) } as MessageEvent);
      sockets[2]!.onmessage?.({ data: JSON.stringify({ t: 'keybindings', effective: {} }) } as MessageEvent);
      for (let i = 0; i < 600; i++) {
        sockets[2]!.onmessage?.({
          data: JSON.stringify({ t: 'agent', m: 'm1', data: { terminal: `t-${i}`, status: 'working' } }),
        } as MessageEvent);
      }
      sockets[2]!.onmessage?.({ data: JSON.stringify({ t: 'machines', list: [{ id: 'm-latest' }] }) } as MessageEvent);

      const seenMachines: string[][] = [];
      const seenPlugins: number[] = [];
      let seenSettings = 0;
      let seenKeys = 0;
      const seenAgents: string[] = [];
      const stop3 = conn.start({
        onConnection: () => {},
        onMachines: (list) => seenMachines.push(list.map((m) => m.id)),
        onMachine: () => {},
        onAgent: (_m, data) => seenAgents.push(String((data as { terminal?: string }).terminal)),
        onPlugins: (doc) => seenPlugins.push((doc as { rev: number }).rev),
        onSettings: () => void (seenSettings += 1),
        onKeybindings: () => void (seenKeys += 1),
      });
      expect(seenMachines).toEqual([['m-latest']]);
      expect(seenPlugins).toEqual([5]);
      expect(seenSettings).toBe(1);
      expect(seenKeys).toBe(1);
      expect(seenAgents.length).toBeLessThan(600);
      expect(seenAgents.at(-1)).toBe('t-599');
      stop3();
    } finally {
      conn.close();
      openSpy.mockRestore();
    }
  });
});

describe('workbenchPackages lazy loading', () => {
  it('mounts workbench.panel plugins synchronously with zero ui.mjs fetch until opened and cleans up on dispose', async () => {
    let imports = 0;
    const PanelView = () => createElement('div', { className: 'stub-panel-body' }, 'loaded');
    const pack: LocalPackage = {
      id: 'panelstub',
      digest: 'a'.repeat(64),
      version: '1.0.0',
      ui: true,
      extension: false,
      workspace: false,
      toggle: null,
      title: { en: 'Panel Stub', 'zh-CN': '面板桩' },
      description: { en: 'Stub description' },
      commands: [],
      workbench: {
        shipped: false,
        imports: ['@workspace/ui/Chart'],
        manifestImports: [],
        panel: 'Sigma',
        panelIcon: { name: 'sigma', size: 24, node: [['path', { d: 'M18 7V5', key: 'k' }]] },
        panelLabel: { en: 'Show Panel Stub' },
      },
    };
    const entry = workbenchPanelPackage(pack, async () => {
      imports++;
      return {
        panelIcon: Puzzle,
        loadPanel: async () => PanelView,
        messagesEn: { 'panelstub.extra': 'Extra Text' },
        stylesheet: '.panelstub-marker { color: red; }',
      };
    });
    try {
      expect(imports).toBe(0);
      expect(t('panelstub.title' as MessageKey)).toBe('Panel Stub');
      expect(t('panelstub.description' as MessageKey)).toBe('Stub description');
      expect(t('command.view.panel.panelstub' as MessageKey)).toBe('Show Panel Stub');
      expect(entry.plugin.panels?.[0]?.icon).toBeDefined();

      definePlugins([entry.plugin]);
      const real = await ensurePluginLoaded('panelstub');
      expect(imports).toBe(1);
      expect(real?.panels?.[0]?.component).toBe(PanelView);
      expect(t('panelstub.extra' as MessageKey)).toBe('Extra Text');
      expect([...document.head.querySelectorAll('style')].some((s) => s.textContent?.includes('.panelstub-marker'))).toBe(true);
    } finally {
      entry.dispose();
    }
    expect([...document.head.querySelectorAll('style')].some((s) => s.textContent?.includes('.panelstub-marker'))).toBe(false);
    expect(t('panelstub.extra' as MessageKey)).toBe('panelstub.extra');
  });

  it('defers heavy runtime workbench.imports until loadPlugin for mode: lazy packages', async () => {
    const sdk = (globalThis as Record<symbol, { get(name: string): unknown }>)[Symbol.for('workbench.sdk')]!;
    const pack: LocalPackage = {
      id: 'lazysplit',
      digest: 'b'.repeat(64),
      version: '1.0.0',
      ui: true,
      extension: false,
      workspace: false,
      toggle: null,
      commands: [],
      workbench: {
        shipped: false,
        mode: 'lazy',
        manifestImports: ['@host/icons'],
        imports: ['@host/icons', '@host/editor'],
      },
    };
    let runtimeResolvedBeforeLoad: boolean | undefined;
    let runtimeResolvedInsideLoad: boolean | undefined;
    const mount = await workbenchPackage(pack, async () => {
      // @host/icons is in manifestImports (and core), so available immediately:
      expect(sdk.get('@host/icons')).toBeDefined();
      try {
        sdk.get('@host/editor');
        runtimeResolvedBeforeLoad = true;
      } catch {
        runtimeResolvedBeforeLoad = false;
      }
      return {
        manifest: { id: 'lazysplit', title: 'files.title', icon: Puzzle },
        loadPlugin: async () => {
          runtimeResolvedInsideLoad = Boolean(sdk.get('@host/editor'));
          return { id: 'lazysplit', title: 'files.title', icon: Puzzle };
        },
      };
    });
    const entry = mount();
    try {
      expect(runtimeResolvedBeforeLoad).toBe(false);
      definePlugins([entry.plugin!]);
      await ensurePluginLoaded('lazysplit');
      expect(runtimeResolvedInsideLoad).toBe(true);
    } finally {
      entry.dispose();
    }
  });

  it('uiFeed().receive() preserves description, manifestImports, panelIcon, and panelLabel end-to-end into workbench packages', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>(() => {})),
    );
    const feed = uiFeed();
    const raw = {
      bootId: 'boot-roundtrip',
      revision: 1,
      available: {},
      packages: [
        {
          id: 'roundpanel',
          digest: 'c'.repeat(64),
          title: { en: 'Round Panel', 'zh-CN': '往返面板' },
          description: { en: 'Round panel description' },
          version: '1.0.0',
          workbench: {
            shipped: true,
            imports: ['@workspace/ui/Chart'],
            manifestImports: [],
            panel: 'Sigma',
            panelIcon: { name: 'sigma', size: 24, node: [['path', { d: 'M18 7V5', key: 'k' }]] },
            panelLabel: { en: 'Show Round Panel' },
          },
          commands: [],
          ui: true,
          extension: false,
          workspace: false,
          toggle: 'plugins.roundpanel.enabled',
        },
        {
          id: 'roundlazy',
          digest: 'd'.repeat(64),
          title: { en: 'Round Lazy' },
          description: { en: 'Lazy description' },
          version: '1.0.0',
          workbench: {
            shipped: true,
            mode: 'lazy',
            manifestImports: ['@host/icons'],
            imports: ['@host/icons', '@host/editor'],
          },
          commands: [],
          ui: true,
          extension: false,
          workspace: false,
          toggle: null,
        },
      ],
    };
    try {
      feed.receive(raw);
      const parsed = useHubPlugins.getState().local?.packages;
      expect(parsed).toHaveLength(2);
      const [panelPkg, lazyPkg] = parsed!;
      expect(panelPkg.description).toEqual({ en: 'Round panel description' });
      expect(panelPkg.workbench?.manifestImports).toEqual([]);
      expect(panelPkg.workbench?.panelIcon).toEqual(raw.packages[0].workbench.panelIcon);
      expect(panelPkg.workbench?.panelLabel).toEqual({ en: 'Show Round Panel' });
      expect(lazyPkg.workbench?.manifestImports).toEqual(['@host/icons']);

      const panelEntry = workbenchPanelPackage(panelPkg);
      try {
        expect(t('roundpanel.description' as MessageKey)).toBe('Round panel description');
        expect(t('settings.plugins.roundpanel.enabled.desc' as MessageKey)).toBe('Round panel description');
        expect(t('command.view.panel.roundpanel' as MessageKey)).toBe('Show Round Panel');
        expect(panelEntry.plugin.panels?.[0]?.icon).not.toBe(Puzzle);
      } finally {
        panelEntry.dispose();
      }
    } finally {
      feed.close();
    }
  });
});

describe('initUpdateCheck', () => {
  it('skips fetching / on initial connect and checks only on reconnect', async () => {
    const script = document.createElement('script');
    script.type = 'module';
    script.src = '/assets/index-old.js';
    document.head.append(script);
    const fetches: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        fetches.push(url);
        return new Response('<!doctype html><script type="module" src="/assets/index-new.js"></script>', { status: 200 });
      }),
    );

    try {
      initUpdateCheck();
      // First connection: page was just loaded with this script -> no fetch.
      useStore.setState({ connected: true });
      await Promise.resolve();
      expect(fetches).toEqual([]);

      // Disconnect then reconnect: hub may have upgraded -> check / once.
      useStore.setState({ connected: false });
      useStore.setState({ connected: true });
      await vi.waitFor(() => expect(fetches).toEqual(['/']));
      await vi.waitFor(() => expect(useStore.getState().toasts.length).toBe(1));
    } finally {
      script.remove();
    }
  });
});

describe('lazyPlugin', () => {
  it('exposes metadata synchronously, loads once on demand, replaces itself, and replays buffered messages in order', async () => {
    const received: Array<{ m: string; data: unknown }> = [];
    let loads = 0;
    let release!: (p: PluginDef) => void;
    const realLoaded = new Promise<PluginDef>((r) => (release = r));

    const stub = lazyPlugin(
      {
        id: 'lazydemo',
        title: 'files.title',
        icon: Puzzle,
        settings: { section: 'lazydemo', hasExtra: true },
        panels: [{ id: 'lazydemo', title: 'files.title', icon: Puzzle, command: 'view.panel.lazydemo' }],
        paneViews: {
          doc: {
            icon: Puzzle,
            title: (_m, v) => String(v.name ?? 'doc'),
            path: (_m, v) => (typeof v.path === 'string' ? v.path : undefined),
          },
        },
        newTabItems: [{ id: 'lazydemo', title: 'files.title', icon: Puzzle }],
        receivesMessages: true,
      },
      () => {
        loads++;
        return realLoaded;
      },
    );

    definePlugins([stub]);
    expect(allPlugins()[0]).toBe(stub);
    expect(stub.settings?.section).toBe('lazydemo');
    expect(stub.settings?.extra).toBeDefined();
    expect(stub.paneViews?.doc.title('m1', { plugin: 'lazydemo', kind: 'doc', id: '1', name: 'readme.md' })).toBe('readme.md');
    expect(loads).toBe(0);

    // Two messages arrive before the module loads: both buffer and trigger one load.
    pluginMessage('lazydemo', 'm1', { seq: 1 });
    pluginMessage('lazydemo', 'm1', { seq: 2 });
    expect(loads).toBe(1);
    expect(received).toEqual([]);

    const PanelBody = () => createElement('div', { className: 'lazy-panel-loaded' }, 'ready');
    const real: PluginDef = {
      id: 'lazydemo',
      title: 'files.title',
      icon: Puzzle,
      panels: [{ id: 'lazydemo', title: 'files.title', icon: Puzzle, component: PanelBody }],
      onMessage(m, data) {
        received.push({ m, data });
      },
    };
    release(real);
    const published = await ensurePluginLoaded('lazydemo');

    expect(loads).toBe(1);
    expect(allPlugins()[0]).toBe(published);
    expect(published?.panels).toBe(real.panels);
    expect(published?.settings).toEqual({ section: 'lazydemo' });
    expect(real.settings).toBeUndefined();
    expect(received).toEqual([
      { m: 'm1', data: { seq: 1 } },
      { m: 'm1', data: { seq: 2 } },
    ]);

    const Panel = stub.panels![0].component;
    await act(async () => {
      ui.draw(createElement(Suspense, { fallback: null }, createElement(Panel)));
    });
    expect(ui.host.querySelector('.lazy-panel-loaded')?.textContent).toBe('ready');
  });

  it('runs a synchronous stub onMessage immediately without clobbering replaced test plugins', async () => {
    const syncCalls: unknown[] = [];
    const realCalls: unknown[] = [];
    let release!: (p: PluginDef) => void;
    const realLoaded = new Promise<PluginDef>((r) => (release = r));

    const stub = lazyPlugin(
      {
        id: 'syncdemo',
        title: 'files.title',
        icon: Puzzle,
        onMessage(_m, data) {
          syncCalls.push(data);
        },
      },
      () => realLoaded,
    );

    definePlugins([stub]);
    pluginMessage('syncdemo', 'm1', { kind: 'urgent' });
    expect(syncCalls).toEqual([{ kind: 'urgent' }]);

    // Another test swaps the plugin list before the async import resolves.
    const replacement: PluginDef = { id: 'syncdemo', title: 'files.title', icon: Puzzle };
    definePlugins([replacement]);
    release({
      id: 'syncdemo',
      title: 'files.title',
      icon: Puzzle,
      onMessage(_m, data) {
        realCalls.push(data);
      },
    });
    await ensurePluginLoaded('syncdemo');

    // Must not overwrite replacement and must not replay already-handled sync message.
    expect(allPlugins()[0]).toBe(replacement);
    expect(realCalls).toEqual([]);
  });

  it('triggers loading lazy FileWatchService when FileTitle mounts for a PreviewPane', async () => {
    withoutService(FileWatchService);
    let loads = 0;
    let release!: () => void;
    const ready = new Promise<void>((r) => (release = r));
    let disposeWatch: { dispose(): void } | undefined;
    const offReq = serviceRegistry.onServiceRequest(FileWatchService, async () => {
      loads++;
      await ready;
      disposeWatch = serviceRegistry.provide(FileWatchService, {
        followFile: () => () => {},
        useFileGone: () => true,
        useFileGoneLabel: () => 'deleted',
        getFileGoneLabel: () => 'deleted',
        subscribeFileGone: () => () => {},
      });
    });

    try {
      await act(async () => {
        ui.draw(
          <FileTitle m="m1" path="/tmp/a.txt" className="tab-label" tooltip={(gone) => (gone ? `a.txt · ${gone}` : 'a.txt')}>
            a.txt
          </FileTitle>,
        );
      });
      expect(loads).toBe(1);
      expect(ui.host.querySelector('.is-gone')).toBeNull();

      await act(async () => {
        release();
        await Promise.resolve();
      });
      const el = ui.host.querySelector<HTMLElement>('.tab-label');
      expect(el?.classList.contains('is-gone')).toBe(true);
      expect(tooltipText(el!)).toBe('a.txt · deleted');
    } finally {
      offReq.dispose();
      await act(async () => disposeWatch?.dispose());
    }
  });
});
