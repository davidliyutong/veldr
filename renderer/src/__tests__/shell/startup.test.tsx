// @vitest-environment jsdom
// Startup optimization regression tests: parallel bootstrap deduplication,
// reconnect-only update checks, and lazyPlugin lifecycle & message buffering.
import { createElement, Suspense } from 'react';
import { act } from 'react';
import { withTestRoot } from '@test/teardown';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Puzzle } from 'lucide-react';
import { useAccess } from '../../platform/access';
import {
  cachedFontWeight,
  loadConfig,
  rememberFontWeight,
  resetBootstrapForTests,
  retryFailedBootstrap,
  startBootstrap,
} from '../../app/bootstrap';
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
