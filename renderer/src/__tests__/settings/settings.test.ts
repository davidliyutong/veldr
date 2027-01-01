// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import registry from '../../../../spec/generated/registry.json';
import { resolveTheme } from '../../core/appearance';
import { matchesSearch, matchesText, problemText, SettingsPage, valueLabel } from '../../components/SettingsPage';
import { groupSettingsPages, pluginSettingsPage, sectionDomain, settingsPages, SETTINGS_DOMAINS } from '../../plugin-host/settingsCatalog';
import { createDesktopHost, setHostForTest } from '../../host';
import { hasMessage, t } from '../../i18n';
import {
  applySettings,
  disconnectSettings,
  loadOwner,
  builtinDefaults,
  loadSettings,
  removeUnknownSettings,
  setSetting,
  resetSetting,
  compareGlobalSetting,
  compareMachineSetting,
  useSettings,
  type Section,
  type SettingState,
} from '../../core/settings';
import { getPrefs, usePrefs } from '../../core/prefs';
import { useStore } from '../../state/store';

describe('resolveTheme', () => {
  it('follows the system only when asked to', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
    expect(resolveTheme('light', true)).toBe('light');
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
    useSettings.setState(useSettings.getInitialState());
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

  it('scopes versions to an owner connection and drops late results across a reconnect', async () => {
    const key = 'terminal.fontSize';
    const row = (value: number, defsRev: number) => ({
      defsRev,
      definitions: [{ key, owner: 'ui', scope: 'app', type: 'number', default: 13, section: 'terminal', order: 1 }],
      values: { [key]: { value, source: 'global' } },
    });
    applySettings(row(14, 12), 'ui');
    let finish!: (response: Response) => void;
    const send = vi
      .fn()
      .mockReturnValueOnce(new Promise<Response>((resolve) => (finish = resolve)))
      .mockResolvedValueOnce(Response.json(row(18, 0)));
    vi.stubGlobal('fetch', send);
    const pending = setSetting(key, 15);
    expect(new Headers(send.mock.calls[0][1].headers).get('X-Settings-Defs-Rev')).toBe('12');
    disconnectSettings('ui');
    expect(await setSetting(key, 16)).toBeTruthy();
    expect(send).toHaveBeenCalledTimes(1);
    expect(await loadOwner.ui()).toBe(true);
    finish(Response.json(row(15, 12)));
    expect(await pending).toBeTruthy();
    expect(useSettings.getState().values[key].value).toBe(18);
    disconnectSettings('ui');
  });

  it('never treats an empty machine id as a global change', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const before = useSettings.getState().values;
    expect(await setSetting('terminal.fontSize', 18, '')).toBeTruthy();
    expect(await resetSetting('terminal.fontSize', '')).toBeTruthy();
    expect(await compareMachineSetting({ key: 'terminal.fontSize', machine: '', expected: 12, value: null, orphan: true })).toBeTruthy();
    expect(useSettings.getState().values).toBe(before);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reads after a conflicting machine edit or a mismatched receipt without resubmitting', async () => {
    const edit = { key: 'chat.maxLive', machine: 'a', expected: 8, value: null };
    const current = { defsRev: 0, values: { 'chat.maxLive': { value: 4, source: 'default', machines: { a: 10 } } } };
    for (const response of [
      Response.json({ error: 'conflict' }, { status: 409 }),
      Response.json({ defsRev: 0, applied: { key: edit.key, machine: 'b' }, values: { 'chat.maxLive': { value: 4 } } }),
    ]) {
      const send = vi.fn().mockResolvedValueOnce(response).mockResolvedValueOnce(Response.json(current));
      vi.stubGlobal('fetch', send);
      expect(await compareMachineSetting(edit)).toBeTruthy();
      expect(send.mock.calls.map(([, init]) => init.method ?? 'GET')).toEqual(['PUT', 'GET']);
      expect(useSettings.getState().values[edit.key].machines?.a).toBe(10);
    }
  });

  it('follows the hub’s pushes', () => {
    applySettings(
      {
        defsRev: 0,
        values: values({ 'terminal.fontSize': 15, 'terminal.colors.dark.foreground': '#ff0000' }),
        problems: [],
      },
      'ui',
    );
    applySettings({ defsRev: 0, values: {}, problems: [{ key: 'x', code: 'unknown' }] }, 'backend');
    expect(getPrefs().termFontSize).toBe(15);
    expect(getPrefs().colors.dark.foreground).toBe('#ff0000');
    expect(useSettings.getState().problems).toHaveLength(1);
    // Not a settings message: nothing changes.
    applySettings({}, 'ui');
    expect(getPrefs().termFontSize).toBe(15);
  });

  it('shows a change at once and keeps the hub’s answer', async () => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ defsRev: 0, values: values({ [body.key]: 16 }), problems: [] }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetch);
    const done = setSetting('terminal.fontSize', 18);
    expect(getPrefs().termFontSize).toBe(18);
    expect(await done).toBeUndefined();
    expect(getPrefs().termFontSize).toBe(16);
    expect(fetch).toHaveBeenCalledWith('/api/ui/settings', expect.objectContaining({ method: 'PUT' }));
    usePrefs.getState().setPref('optionIsMeta', true);
    expect(fetch.mock.calls[1][1]?.body).toBe('{"key":"terminal.optionIsMeta","value":true}');
  });

  it('reconciles overlapping snapshots once without replaying either mutation', async () => {
    const writes: ((r: Response) => void)[] = [];
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      calls.push(init?.method ?? 'GET');
      if (init?.method === 'PUT') return new Promise<Response>((resolve) => writes.push(resolve));
      return Response.json({ defsRev: 0, values: values({ 'terminal.fontSize': 20, 'terminal.lineHeight': 1.25 }) });
    });
    const first = setSetting('terminal.fontSize', 20);
    const next = setSetting('terminal.lineHeight', 1.25);
    writes[1](Response.json({ defsRev: 0, values: values({ 'terminal.fontSize': 20, 'terminal.lineHeight': 1.25 }) }));
    await next;
    writes[0](Response.json({ defsRev: 0, values: values({ 'terminal.fontSize': 20 }) }));
    await first;
    expect(calls).toEqual(['PUT', 'PUT', 'GET']);
    expect(useSettings.getState().values['terminal.lineHeight'].value).toBe(1.25);
  });

  it('requires the edited global row on save, reset and recovery', async () => {
    const key = 'terminal.fontSize';
    const send = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ defsRev: 0, values: {} }))
      .mockResolvedValueOnce(Response.json({ defsRev: 0, values: values({ [key]: 17 }) }))
      .mockResolvedValueOnce(Response.json({ defsRev: 0, values: { [key]: { value: null } } }))
      .mockResolvedValueOnce(Response.json({ defsRev: 0, values: { 'terminal.lineHeight': { value: 1, source: 'global' } } }));
    vi.stubGlobal('fetch', send);
    expect(await setSetting(key, 20)).toBe(t('settings.error.unconfirmed'));
    expect(getPrefs().termFontSize).toBe(17);
    expect(await resetSetting(key)).toBe(t('settings.error.unconfirmed'));
    expect(getPrefs().termFontSize).toBe(17);
    expect(send.mock.calls.map(([, init]) => init.method ?? 'GET')).toEqual(['PUT', 'GET', 'DELETE', 'GET']);
  });

  it('keeps a newer push when an older full write reply arrives', async () => {
    let finish!: (r: Response) => void;
    vi.stubGlobal(
      'fetch',
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    const pending = setSetting('terminal.fontSize', 16);
    applySettings({ defsRev: 0, values: values({ 'terminal.fontSize': 22 }) }, 'ui');
    finish(Response.json({ defsRev: 0, values: values({ 'terminal.fontSize': 16 }) }));
    await pending;
    expect(getPrefs().termFontSize).toBe(22);
  });

  it('reports the hub’s error codes and shows the value before', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: 'locked' }), { status: 409 }));
    expect(await setSetting('terminal.fontSize', 18)).toBe('Fixed by a command-line flag');
    expect(getPrefs().termFontSize).toBe(13);
    vi.stubGlobal('fetch', async () => {
      throw new Error('offline');
    });
    expect(await setSetting('terminal.fontSize', 18)).toBe(t('settings.error.unconfirmed'));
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
    const { followSettingsFile } = await import('../../actions/settingsFile');
    useStore.setState({ order: ['local'], machines: { local: { id: 'local', kind: 'local', status: 'ready' } as never } });
    useSettings.setState({ file: '/home/u/.app/settings.json', problems: [] });
    const off = followSettingsFile();
    try {
      applySettings({ defsRev: 0, values: {}, problems: [{ code: 'parse', detail: 'line 3, column 1' }] }, 'backend');
      const toasts = useStore.getState().toasts;
      expect(toasts).toHaveLength(1);
      expect(toasts[0]).toMatchObject({ kind: 'warning', msg: expect.stringContaining('line 3, column 1') });
      expect(toasts[0]!.action?.label).toBeTruthy();
      // Still unreadable: no second toast; an ignored entry is no warning.
      applySettings({ defsRev: 0, values: {}, problems: [{ code: 'parse', detail: 'line 4, column 1' }] }, 'backend');
      applySettings({ defsRev: 0, values: {}, problems: [{ code: 'unknown', key: 'old.key' }] }, 'backend');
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

  it('refuses a changed selection or an owner without review tokens before sending a removal', async () => {
    const send = vi.fn();
    vi.stubGlobal('fetch', send);
    const shown = { code: 'unknown', key: 'ai.commit.provider' };
    useSettings.setState({ problems: [{ ...shown, token: 'new' }] });
    expect(await removeUnknownSettings([shown])).toBe(t('settings.error.compareUnsupported'));
    expect(await removeUnknownSettings([{ ...shown, token: 'old' }])).toBe(t('settings.error.conflict'));
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps remote switch comparisons with their owners and never retries an obsolete or ambiguous write', async () => {
    setHostForTest({ ...createDesktopHost(), mode: 'remote' });
    const before = useSettings.getState();
    const ui = 'files.markdownPreview';
    const hub = 'gui.enabled';
    const local = { value: false, source: 'global' as const };
    const prior = { value: true, source: 'default' as const, machines: { gpu: true } };
    const external = { value: true, source: 'global', machines: { gpu: false } };
    const send = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ defsRev: 0, applied: { key: ui, scope: 'global' }, values: { [ui]: { value: true, source: 'default' } } }),
      )
      .mockResolvedValueOnce(
        Response.json({ defsRev: 0, applied: { key: hub, scope: 'global' }, values: { [hub]: { value: false, source: 'global' } } }),
      )
      .mockResolvedValueOnce(Response.json({ defsRev: 0, values: { [hub]: external } }))
      .mockResolvedValueOnce(Response.json({ error: 'not_found' }, { status: 404 }));
    vi.stubGlobal('fetch', send);
    try {
      useSettings.setState({
        defs: [
          { key: ui, owner: 'ui', scope: 'app', type: 'bool', default: true, section: 'files', order: 1 },
          { key: hub, owner: 'backend', scope: 'remote-machine', type: 'bool', default: true, section: 'gui', order: 1 },
        ],
        values: { [ui]: local, [hub]: prior },
      });
      expect(await compareGlobalSetting(ui, local, null)).toBeUndefined();
      expect(await compareGlobalSetting(hub, prior, false)).toBe(t('settings.error.unconfirmed'));
      expect(useSettings.getState().values).toEqual({ [ui]: { value: true, source: 'default' }, [hub]: external });
      expect(await compareGlobalSetting(hub, prior, false)).toBe(t('settings.error.conflict'));
      expect(await compareGlobalSetting(hub, useSettings.getState().values[hub], false)).toBe(t('settings.error.compareUnsupported'));
      expect(send.mock.calls.map(([url, init]) => [init.method ?? 'GET', url])).toEqual([
        ['PUT', '/api/ui/settings/global'],
        ['PUT', '/api/backend/settings/global'],
        ['GET', '/api/backend/settings'],
        ['PUT', '/api/backend/settings/global'],
      ]);
      expect(JSON.parse(send.mock.calls[1][1].body)).toEqual({
        key: hub,
        expected: true,
        source: 'default',
        value: false,
        overrides: { gpu: true },
      });
    } finally {
      useSettings.setState(before);
    }
  });

  it('in remote mode, removes only the reviewed Hub entries and leaves the local UI file alone', async () => {
    setHostForTest({ ...createDesktopHost(), mode: 'remote' });
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${url}`);
        if (url === '/api/ui/settings' && method === 'GET') {
          return Response.json({
            defsRev: 0,
            sections: [{ id: 'appearance', order: 10 }],
            definitions: [
              { key: 'appearance.theme', type: 'string', default: 'system', owner: 'ui', scope: 'app', section: 'appearance', order: 1 },
            ],
            values: { 'appearance.theme': { value: 'dark', source: 'global' } },
            problems: [],
            file: '/local/settings.json',
            client: 'desktop',
          });
        }
        if (url === '/api/backend/settings' && method === 'GET') {
          return Response.json({
            defsRev: 0,
            sections: [{ id: 'machines', order: 95, advanced: true }],
            definitions: [
              { key: 'machines.download', type: 'bool', default: true, owner: 'backend', scope: 'app', section: 'machines', order: 1 },
            ],
            values: { 'machines.download': { value: true, source: 'default' } },
            problems: [{ code: 'unknown', key: 'legacy.key', token: 'reviewed' }],
            file: '/remote/settings.json',
            client: 'desktop',
          });
        }
        if (url === '/api/backend/settings/unknown' && method === 'PUT') {
          expect(JSON.parse(String(init?.body))).toEqual({ entries: ['reviewed'] });
          return Response.json({
            defsRev: 0,
            values: { 'machines.download': { value: true, source: 'default' } },
            problems: [],
            applied: { removed: 1 },
          });
        }
        return new Response('{}', { status: 404 });
      }),
    );

    expect(await loadSettings()).toBe(true);
    expect(useSettings.getState().uiFile).toBe('/local/settings.json');
    expect(useSettings.getState().file).toBe('/remote/settings.json');
    expect(useSettings.getState().problems).toEqual([{ code: 'unknown', key: 'legacy.key', token: 'reviewed' }]);

    expect(await removeUnknownSettings(useSettings.getState().problems)).toBeUndefined();
    expect(calls.filter((c) => c.endsWith('/unknown'))).toEqual(['PUT /api/backend/settings/unknown']);
    expect(useSettings.getState().values['appearance.theme'].value).toBe('dark');
    expect(useSettings.getState().problems).toEqual([]);
  });
});

describe('settings navigation', () => {
  it('keeps plugin pages together even when a hub gives them a core domain', () => {
    const sections: Section[] = [{ id: 'chat', plugin: 'chat', domain: 'ai', order: 1 }];
    const pages = settingsPages({ shown: sections, all: sections, plugins: [], core: [] });
    expect(pages.filter((p) => p.domain === 'plugins').map((p) => p.id)).toEqual(['plugins', 'plugin-market', 'chat']);
  });

  it('places sections without builtin metadata by kind', () => {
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
    });
    expect(pages.find((p) => p.id === 'aiproviders')?.domain).toBe('ai');
    // Empty domains are left out.
    expect(groupSettingsPages(pages).map((g) => g.id)).toEqual(['general', 'ai', 'plugins']);
    expect(SETTINGS_DOMAINS).toEqual(['general', 'terminal', 'ai', 'plugins', 'remote', 'system']);
  });

  it('resolves plugin settings pages including gui (without explicit section.plugin) and desktop browser webApps', () => {
    const sections = [
      { id: 'gui', order: 66, domain: 'plugins' as const },
      { id: 'codeServer', order: 65, domain: 'plugins' as const, plugin: 'vscode' },
    ];
    const defs = [
      {
        owner: 'backend' as const,
        key: 'gui.enabled',
        type: 'bool' as const,
        default: true,
        scope: 'remote-machine' as const,
        section: 'gui',
        order: 10,
      },
      {
        owner: 'backend' as const,
        key: 'codeServer.install',
        type: 'string' as const,
        default: 'push',
        scope: 'machine' as const,
        section: 'codeServer',
        order: 10,
      },
    ];
    expect(pluginSettingsPage({ id: 'gui' }, sections, defs)).toBe('gui');
    expect(pluginSettingsPage({ id: 'vscode' }, sections, defs)).toBe('codeServer');
    expect(pluginSettingsPage({ id: 'browser', settings: { section: 'browser', hasPage: () => false } }, sections, defs)).toBeUndefined();
    expect(pluginSettingsPage({ id: 'browser', settings: { section: 'browser', hasPage: () => true } }, sections, defs)).toBe('browser');
    expect(pluginSettingsPage({ id: 'transfers' }, sections, defs)).toBeUndefined();
    expect(matchesText(['Browser', 'Web Apps & Profiles'], 'web apps')).toBe(true);
    expect(matchesText(['Browser', 'Web Apps & Profiles'], 'terminal')).toBe(false);
  });

  it('renders a notice in SettingsPage when /api/backend/config reports ambiguous_dbs', async () => {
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
    useSettings.setState({
      loaded: true,
      defs: [{ owner: 'ui', key: 'general.lang', type: 'string', default: 'en', scope: 'app', section: 'general', order: 1 }],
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
