// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, api: () => Promise.resolve({}) } }));

import registry from '../../../spec/generated/registry.json';
import { AiPage } from '../ai/AiPage';
import { providersApi, useProviders } from '../ai/providers';
import type { ProviderView } from '../ai/types';
import { useAccess } from '../access';
import { resolveTheme } from '../appearance';
import { dropZone } from '../workbench/paneDrag';
import { matchesSearch, matchesText, problemText, SettingsPage, valueLabel } from '../components/SettingsPage';
import {
  groupSettingsPages,
  pluginSettingsPage,
  resolveSettingsPage,
  sectionDomain,
  settingsPages,
  SETTINGS_DOMAINS,
  type CorePage,
} from '../components/settings/pages';
import type { PluginDef } from '../plugins/api';
import { definePlugins } from '../plugins/registry';
import { createDesktopHost, setHostForTest } from '../host';
import { hasMessage } from '../i18n';
import {
  applySettings,
  builtinDefaults,
  loadSettings,
  placedSection,
  removeUnknownSettings,
  setSetting,
  useSettings,
  type Section,
  type SettingsDomainId,
  type SettingState,
} from '../settings';
import { getPrefs, usePrefs } from '../prefs';
import { useStore } from '../state/store';

describe('resolveTheme', () => {
  it('follows the system only when asked to', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
    expect(resolveTheme('light', true)).toBe('light');
  });
});

describe('dropZone', () => {
  const r = { left: 100, top: 100, width: 200, height: 100 };
  it('swaps in the middle and moves to the nearest edge elsewhere', () => {
    expect(dropZone(r, 200, 150)).toBe('center');
    expect(dropZone(r, 105, 150)).toBe('left');
    expect(dropZone(r, 295, 150)).toBe('right');
    expect(dropZone(r, 200, 102)).toBe('top');
    expect(dropZone(r, 200, 198)).toBe('bottom');
    // Near a corner, the closer edge (relative to the pane's size) wins.
    expect(dropZone(r, 110, 190)).toBe('left');
  });
});

describe('translations', () => {
  // spec/generated/registry.json lists the keys of every setting, option,
  // section and command the hub registers.
  it('has every label the hub’s registry needs', () => {
    expect(registry.i18n.length).toBeGreaterThan(80);
    for (const k of registry.i18n) expect(hasMessage(k), k).toBe(true);
  });
});

const values = (over: Record<string, unknown> = {}): Record<string, SettingState> => {
  const out: Record<string, SettingState> = {};
  for (const [k, v] of Object.entries(builtinDefaults)) out[k] = { value: v, source: 'default' };
  for (const [k, v] of Object.entries(over)) out[k] = { value: v as never, source: 'global' };
  return out;
};

describe('settings store', () => {
  afterEach(() => {
    applySettings({ values: values(), problems: [] });
    vi.unstubAllGlobals();
  });

  it('starts from the built-in defaults', () => {
    const p = getPrefs();
    expect(p.theme).toBe('system');
    expect(p.termFontSize).toBe(13);
    expect(p.termLineHeight).toBe(1.05);
    expect(p.colors.dark.palette).toHaveLength(16);
    expect(p.colors.dark.background).toBe('#0a0a0a');
  });

  it('follows the hub’s pushes', () => {
    applySettings({
      values: values({ 'terminal.fontSize': 15, 'terminal.colors.dark.foreground': '#ff0000' }),
      problems: [{ key: 'x', code: 'unknown' }],
    });
    expect(getPrefs().termFontSize).toBe(15);
    expect(getPrefs().colors.dark.foreground).toBe('#ff0000');
    expect(useSettings.getState().problems).toHaveLength(1);
    // Not a settings message: nothing changes.
    applySettings({});
    expect(getPrefs().termFontSize).toBe(15);
  });

  it('shows a change at once and keeps the hub’s answer', async () => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ values: values({ [body.key]: 16 }), problems: [] }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetch);
    const done = setSetting('terminal.fontSize', 18);
    expect(getPrefs().termFontSize).toBe(18);
    expect(await done).toBeUndefined();
    expect(getPrefs().termFontSize).toBe(16);
    expect(fetch).toHaveBeenCalledWith('/api/settings', expect.objectContaining({ method: 'PUT' }));
    usePrefs.getState().setPref('optionIsMeta', true);
    expect(fetch.mock.calls[1][1]?.body).toBe('{"key":"terminal.optionIsMeta","value":true}');
  });

  it('reports the hub’s error codes and shows the value before', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: 'locked' }), { status: 409 }));
    expect(await setSetting('terminal.fontSize', 18)).toBe('Fixed by a command-line flag');
    expect(getPrefs().termFontSize).toBe(13);
    vi.stubGlobal('fetch', async () => {
      throw new Error('offline');
    });
    expect(await setSetting('terminal.fontSize', 18)).toBe('Could not reach the server');
    // A code the settings have no text for: the common one; a failed save
    // with what the system said of the user's file.
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: 'forbidden', message: 'not allowed' }), { status: 403 }));
    expect(await setSetting('terminal.fontSize', 18)).toBe('Your access does not allow this.');
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: 'save', detail: 'EACCES' }), { status: 500 }));
    expect(await setSetting('terminal.fontSize', 18)).toBe('Could not save the settings file: EACCES');
  });
});

describe('settings page', () => {
  it('finds settings', () => {
    expect(matchesSearch({ key: 'terminal.fontSize' }, 'font size')).toBe(true);
    expect(matchesSearch({ key: 'terminal.fontSize' }, 'FONTSIZE')).toBe(true);
    expect(matchesSearch({ key: 'terminal.cursorStyle', enum: ['block', 'bar', 'underline'] }, 'underline')).toBe(true);
    expect(matchesSearch({ key: 'terminal.fontSize' }, 'cursor')).toBe(false);
    expect(matchesSearch({ key: 'terminal.fontSize' }, '  ')).toBe(true);
    // A whole key when the query names one; a page's name alone does not
    // bring every setting of the page.
    expect(matchesSearch({ key: 'terminal.fontSize' }, 'terminal.font')).toBe(true);
    expect(matchesSearch({ key: 'appearance.uiFontSize' }, 'appearance')).toBe(false);
  });
  it('labels values and problems', () => {
    expect(valueLabel({ key: 'gui.enabled', type: 'bool' }, false)).toBe('Off');
    expect(valueLabel({ key: 'gui.gpu', type: 'enum' }, 'all')).toBe('All programs');
    expect(valueLabel({ key: 'terminal.fontSize', type: 'number' }, 13)).toBe('13');
    expect(problemText({ key: 'gui.enabled', machine: 'm1', code: 'invalid', detail: 'must be true or false' })).toBe(
      'gui.enabled (m1) · invalid value · must be true or false',
    );
    expect(problemText({ code: 'parse' })).toContain('JSON');
  });
});

describe('the settings file', () => {
  afterEach(() => {
    useSettings.setState({ problems: [], file: '' });
    useStore.setState({ toasts: [] });
  });

  it('warns once each time the hub cannot read it, with a button that opens it on the hub’s machine', async () => {
    const { followSettingsFile } = await import('../settingsFile');
    useStore.setState({ viewOnly: false, order: ['local'], machines: { local: { id: 'local', kind: 'local', status: 'ready' } as never } });
    useSettings.setState({ file: '/home/u/.app/settings.json', problems: [] });
    const off = followSettingsFile();
    try {
      applySettings({ values: {}, problems: [{ code: 'parse', detail: 'line 3, column 1' }] });
      const toasts = useStore.getState().toasts;
      expect(toasts).toHaveLength(1);
      expect(toasts[0]).toMatchObject({ kind: 'warning', msg: expect.stringContaining('line 3, column 1') });
      expect(toasts[0]!.action?.label).toBeTruthy();
      // Still unreadable: no second toast; an ignored entry is no warning.
      applySettings({ values: {}, problems: [{ code: 'parse', detail: 'line 4, column 1' }] });
      applySettings({ values: {}, problems: [{ code: 'unknown', key: 'old.key' }] });
      expect(useStore.getState().toasts).toHaveLength(1);
    } finally {
      off();
    }
  });
});

describe('unknown entries of the settings file', () => {
  afterEach(() => {
    setHostForTest(undefined);
    useSettings.setState({ problems: [], file: '', uiFile: '' });
    vi.unstubAllGlobals();
  });

  it('are removed from the file by the banner’s button', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? 'GET'} ${url}`);
        return new Response(JSON.stringify({ values: useSettings.getState().values, problems: [] }));
      }),
    );
    useSettings.setState({ problems: [{ code: 'unknown', key: 'ai.commit.provider' }] });
    expect(await removeUnknownSettings()).toBeUndefined();
    expect(calls).toEqual(['DELETE /api/settings/unknown']);
    expect(useSettings.getState().problems).toEqual([]);
  });

  it('in remote mode, tracks dual uiFile/file and removes unknown keys from both UI and Hub endpoints', async () => {
    setHostForTest({ ...createDesktopHost(), mode: 'remote' });
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${url}`);
        if (url === '/api/ui/settings' && method === 'GET') {
          return Response.json({
            sections: [{ id: 'appearance', order: 10 }],
            definitions: [
              { key: 'appearance.theme', type: 'string', default: 'system', owner: 'ui', scope: 'app', section: 'appearance', order: 1 },
            ],
            values: { 'appearance.theme': { value: 'dark', source: 'global' } },
            problems: [],
            level: 'admin',
            file: '/local/settings.json',
            client: 'desktop',
          });
        }
        if (url === '/api/backend/settings' && method === 'GET') {
          return Response.json({
            sections: [{ id: 'machines', order: 95, advanced: true }],
            definitions: [
              { key: 'machines.download', type: 'bool', default: true, owner: 'backend', scope: 'app', section: 'machines', order: 1 },
            ],
            values: { 'machines.download': { value: true, source: 'default' } },
            problems: [{ code: 'unknown', key: 'legacy.key' }],
            level: 'operate',
            file: '/remote/settings.json',
            client: 'desktop',
          });
        }
        if (url === '/api/ui/settings/unknown' && method === 'DELETE') {
          return Response.json({ values: { 'appearance.theme': { value: 'dark', source: 'global' } }, problems: [] });
        }
        if (url === '/api/backend/settings/unknown' && method === 'DELETE') {
          return Response.json({ values: { 'machines.download': { value: true, source: 'default' } }, problems: [] });
        }
        return new Response('{}', { status: 404 });
      }),
    );

    expect(await loadSettings()).toBe(true);
    expect(useSettings.getState().uiFile).toBe('/local/settings.json');
    expect(useSettings.getState().file).toBe('/remote/settings.json');
    expect(useSettings.getState().problems).toEqual([{ code: 'unknown', key: 'legacy.key' }]);

    expect(await removeUnknownSettings()).toBeUndefined();
    expect(calls).toContain('DELETE /api/ui/settings/unknown');
    expect(calls).toContain('DELETE /api/backend/settings/unknown');
    expect(useSettings.getState().problems).toEqual([]);
  });
});

describe('6-domain settings IA helpers', () => {
  // The hub's sections say where their pages go (registry.json "sections",
  // the build's copy of what the hub sends); core pages say it at
  // registerCorePage; the keyboard shortcuts are General & Appearance's.
  it('places every page by its metadata, in the domains and their order', () => {
    const sections: Section[] = Object.entries(registry.sections).map(([id, p]) => ({
      id,
      order: p.order,
      domain: p.domain as SettingsDomainId,
      ...(['files', 'git', 'search', 'browser', 'monitor', 'usage', 'vault', 'chat', 'history', 'ai', 'databases', 'collab'].includes(id)
        ? { plugin: id }
        : {}),
      ...(id === 'codeServer' ? { plugin: 'vscode' } : {}),
    }));
    const plugins = [
      'files',
      'git',
      'search',
      'browser',
      'monitor',
      'usage',
      'vault',
      'chat',
      'history',
      'ai',
      'databases',
      'collab',
      'gui',
      'vscode',
    ].map((id) => ({ id, title: 'plugins.title', icon: (() => null) as never }) as unknown as PluginDef);
    const page = (id: string, o: Partial<CorePage>): CorePage => ({ id, order: 0, label: () => id, component: () => null, ...o });
    const core = [
      page('aiproviders', { order: 75, sections: ['aiproviders'] }),
      page('remote', { domain: 'remote', order: 80, sections: ['remote'] }),
      page('hubs', { domain: 'remote', order: 85 }),
      page('machineDiff', { domain: 'system', order: 96 }),
    ];
    const pages = settingsPages({ shown: sections, all: sections, plugins, core, machine: false });
    expect(groupSettingsPages(pages).map((g) => [g.id, g.pages.map((p) => p.id)])).toEqual([
      ['general', ['appearance', 'layout', 'keys', 'notifications']],
      ['terminal', ['terminal', 'colors', 'history']],
      ['ai', ['aiproviders', 'ai', 'chat', 'usage', 'collab']],
      ['plugins', ['plugins', 'files', 'git', 'search', 'browser', 'codeServer', 'gui', 'databases', 'vault', 'monitor']],
      ['remote', ['remote', 'hubs']],
      ['system', ['performance', 'deps', 'machines', 'machineDiff']],
    ]);
    // Every page once, in the navigation's order.
    expect(pages.map((p) => p.id)).toEqual(groupSettingsPages(pages).flatMap((g) => g.pages.map((p) => p.id)));
  });

  it('places what a hub of an earlier release does not say as the build says, else by kind', () => {
    // An old hub's section without a domain: the build's placement, order too.
    expect(placedSection({ id: 'colors', order: 40 })).toEqual({ id: 'colors', order: 40, domain: 'terminal' });
    expect(placedSection({ id: 'usage', order: 68, plugin: 'usage' })).toMatchObject({ domain: 'ai', order: 78 });
    // A section the hub places is left as it is.
    expect(placedSection({ id: 'usage', order: 1, domain: 'plugins' })).toEqual({ id: 'usage', order: 1, domain: 'plugins' });
    // Unknown to both: a plugin's page among the plugins, any other in General.
    const sections: Section[] = [
      { id: 'x', order: 1 },
      { id: 'y', order: 2, plugin: 'y' },
    ];
    expect(sectionDomain('x', sections)).toBe('general');
    expect(sectionDomain('y', sections)).toBe('plugins');
    expect(sectionDomain('z', sections, 'z')).toBe('plugins');
    // A core page without a domain is where its first section is.
    const pages = settingsPages({
      shown: [],
      all: [{ id: 'aiproviders', order: 75, domain: 'ai' }],
      plugins: [],
      core: [{ id: 'aiproviders', order: 75, label: () => '', component: () => null, sections: ['aiproviders'] }],
      machine: false,
    });
    expect(pages.find((p) => p.id === 'aiproviders')?.domain).toBe('ai');
    // Empty domains are left out.
    expect(groupSettingsPages(pages).map((g) => g.id)).toEqual(['general', 'ai', 'plugins']);
    expect(SETTINGS_DOMAINS).toEqual(['general', 'terminal', 'ai', 'plugins', 'remote', 'system']);
  });

  it('resolves legacy and shorthand page aliases without breaking canonical IDs', () => {
    definePlugins([
      {
        id: 'browser',
        title: 'browser.title',
        icon: () => null,
        settings: { section: 'browser', aliases: ['webapps', 'webApps'] },
      },
      {
        id: 'vscode',
        title: 'plugins.vscode.title',
        icon: () => null,
        settings: { section: 'codeServer', aliases: ['vscode'] },
      },
    ]);
    try {
      expect(resolveSettingsPage('webapps')).toBe('browser');
      expect(resolveSettingsPage('webApps')).toBe('browser');
      expect(resolveSettingsPage('providers')).toBe('aiproviders');
      expect(resolveSettingsPage('vscode')).toBe('codeServer');
      expect(resolveSettingsPage('terminal')).toBe('terminal');
      expect(resolveSettingsPage(undefined)).toBeUndefined();
    } finally {
      definePlugins([]);
    }
  });

  it('resolves plugin settings pages including gui (without explicit section.plugin) and desktop browser webApps', () => {
    const sections = [
      { id: 'gui', order: 66, domain: 'plugins' as const },
      { id: 'codeServer', order: 65, domain: 'plugins' as const, plugin: 'vscode' },
    ];
    const defs = [
      { key: 'gui.enabled', type: 'bool' as const, default: true, scope: 'remote-machine' as const, section: 'gui', order: 10 },
      { key: 'codeServer.install', type: 'string' as const, default: 'push', scope: 'machine' as const, section: 'codeServer', order: 10 },
    ];
    expect(pluginSettingsPage({ id: 'gui' }, sections, defs)).toBe('gui');
    expect(pluginSettingsPage({ id: 'vscode' }, sections, defs)).toBe('codeServer');
    expect(pluginSettingsPage({ id: 'browser', settings: { section: 'browser', hasPage: () => false } }, sections, defs)).toBeUndefined();
    expect(pluginSettingsPage({ id: 'browser', settings: { section: 'browser', hasPage: () => true } }, sections, defs)).toBe('browser');
    expect(pluginSettingsPage({ id: 'transfers' }, sections, defs)).toBeUndefined();
    expect(matchesText(['Browser', 'Web Apps & Profiles'], 'web apps')).toBe(true);
    expect(matchesText(['Browser', 'Web Apps & Profiles'], 'terminal')).toBe(false);
  });

  it('offers undoToast when removing a manual model in AiPage', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const provider: ProviderView = {
      id: 'custom-1',
      name: 'Custom API',
      type: 'openai-compatible',
      enabled: true,
      baseUrl: 'https://api.example.com/v1',
      caps: ['text'],
      manualModels: ['custom/model-a', 'custom/model-b'],
      visibleModels: ['custom/model-a'],
      key: { set: true },
      status: { available: true },
    };
    const modelInfos = [
      { id: 'custom/model-a', caps: ['text' as const] },
      { id: 'custom/model-b', caps: ['text' as const] },
    ];
    useProviders.setState({
      loaded: true,
      providers: [provider],
      models: { 'custom-1': { models: modelInfos, loading: false, refreshing: false } },
      purposes: [],
      addable: [],
      error: undefined,
    });
    const updateSpy = vi.spyOn(providersApi, 'update').mockImplementation(async (_id, body) => ({
      ...provider,
      manualModels: body.manualModels ?? provider.manualModels,
      visibleModels: body.visibleModels ?? provider.visibleModels,
    }));
    const listSpy = vi.spyOn(providersApi, 'list').mockResolvedValue({ rev: 1, providers: [provider], purposes: [], addable: [] });
    const modelsSpy = vi.spyOn(providersApi, 'models').mockResolvedValue({ models: modelInfos, fetchedAt: new Date().toISOString() });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    useStore.getState().openSettings({ page: 'aiproviders', row: 'provider:custom-1' });
    try {
      await act(async () => {
        root.render(createElement(AiPage, { viewOnly: false, visit: 1, section: () => null }));
      });
      await act(async () => {});
      await act(async () => {});
      const removeBtn = host.querySelector<HTMLButtonElement>('[role=row][data-sel-id="custom/model-a"] [data-remove-model]');
      expect(removeBtn).not.toBeNull();
      await act(async () => removeBtn!.click());
      expect(updateSpy).toHaveBeenCalledWith('custom-1', {
        manualModels: ['custom/model-b'],
        visibleModels: [],
      });
      const toast = useStore.getState().toasts.at(-1);
      expect(toast?.msg).toContain('custom/model-a');
      expect(toast?.action?.label).toBeTruthy();
      await act(async () => {
        await toast!.action!.run();
      });
      expect(updateSpy).toHaveBeenLastCalledWith('custom-1', {
        manualModels: ['custom/model-a', 'custom/model-b'],
        visibleModels: ['custom/model-a'],
      });
    } finally {
      await act(async () => root.unmount());
      host.remove();
      updateSpy.mockRestore();
      listSpy.mockRestore();
      modelsSpy.mockRestore();
      useStore.setState({ toasts: [], settingsTab: undefined });
    }
  });

  it('renders an admin notice in SettingsPage when /api/backend/config reports ambiguous_dbs', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/backend/config') {
          return new Response(JSON.stringify({ ambiguous_dbs: [{ chosen: 'hub-a.db', others: ['hub-b.db', 'hub-c.db'] }] }), {
            status: 200,
          });
        }
        return new Response('{}', { status: 200 });
      }),
    );
    useAccess.setState({
      capabilities: {
        rev: 1,
        user: null,
        client: 'desktop',
        deviceClass: 'desktop',
        level: 'admin',
        canAdmin: true,
        operations: {},
        machines: {},
        workspaces: {},
        plugins: {},
      },
    });
    useSettings.setState({
      loaded: true,
      defs: [{ key: 'general.lang', type: 'string', default: 'en', scope: 'app', section: 'general', order: 1 }],
      sections: [{ id: 'general', order: 1 }],
      values: {},
      problems: [],
    });
    useStore.getState().openSettings({ page: 'general' });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(createElement(SettingsPage));
      });
      await act(async () => {});
      const notice = host.querySelector('[data-ambiguous-dbs]');
      expect(notice).not.toBeNull();
      expect(notice?.textContent).toContain('hub-a.db');
      expect(notice?.textContent).toContain('hub-b.db, hub-c.db');
    } finally {
      await act(async () => root.unmount());
      host.remove();
      useStore.setState({ settingsTab: undefined });
      vi.unstubAllGlobals();
    }
  });
});
