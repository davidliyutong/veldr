// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, api: () => Promise.resolve({}) } }));

import registry from '../../../spec/generated/registry.json';
import { resolveTheme } from '../appearance';
import { dropZone } from '../paneDrag';
import { matchesSearch, matchesText, problemText, valueLabel } from '../components/SettingsPage';
import {
  domainOfPage,
  groupSettingsPages,
  KEYS_PAGE,
  PLUGINS_PAGE,
  pluginSettingsPage,
  resolveSettingsPage,
  SETTINGS_DOMAINS,
  type Page,
} from '../components/settings/pages';
import { createDesktopHost, setHostForTest } from '../host';
import { hasMessage } from '../i18n';
import {
  applySettings,
  builtinDefaults,
  loadSettings,
  removeUnknownSettings,
  setSetting,
  useSettings,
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
  it('groups all pages into the 6 canonical domains in order and omits empty domains', () => {
    const pages: Page[] = [
      { id: 'machines', advanced: true },
      { id: 'monitor', plugin: 'monitor' },
      { id: 'remote' },
      { id: 'usage', plugin: 'usage' },
      { id: 'layout' },
      { id: 'notifications' },
      { id: 'deps' },
      { id: 'gui', plugin: 'gui' },
      { id: 'browser', plugin: 'browser' },
      { id: 'chat', plugin: 'chat' },
      { id: 'terminal' },
      { id: 'colors' },
      { id: 'performance', advanced: true },
      { id: 'aiproviders' },
      { id: 'ai', plugin: 'ai' },
      { id: 'agents', plugin: 'agents' },
      { id: 'codeServer', plugin: 'vscode' },
      { id: 'files', plugin: 'files' },
      { id: 'git', plugin: 'git' },
      { id: 'search', plugin: 'search' },
      { id: 'databases', plugin: 'databases' },
      { id: 'whiteboard', plugin: 'whiteboard' },
      { id: 'collab', plugin: 'collab' },
      { id: 'vault', plugin: 'vault' },
      { id: 'history', plugin: 'history' },
      { id: 'transfers', plugin: 'transfers' },
      { id: PLUGINS_PAGE },
      { id: KEYS_PAGE },
      { id: 'appearance' },
    ];

    const groups = groupSettingsPages(pages);
    expect(groups.map((g) => g.id)).toEqual([...SETTINGS_DOMAINS]);
    expect(groups.map((g) => [g.id, g.pages.map((p) => p.id)])).toEqual([
      ['general', ['appearance', 'colors', 'keys', 'notifications']],
      ['terminal', ['terminal', 'layout']],
      ['ai', ['aiproviders', 'ai', 'agents', 'chat', 'usage']],
      [
        'plugins',
        [
          'plugins',
          'files',
          'git',
          'search',
          'browser',
          'codeServer',
          'gui',
          'databases',
          'whiteboard',
          'collab',
          'vault',
          'history',
          'monitor',
          'transfers',
        ],
      ],
      ['remote', ['remote']],
      ['system', ['performance', 'deps', 'machines']],
    ]);
    // Every input page is preserved exactly once.
    expect(groups.flatMap((g) => g.pages)).toHaveLength(pages.length);

    // Sparse subset omits empty domains cleanly.
    const sparse = groupSettingsPages([{ id: 'terminal' }, { id: 'performance', advanced: true }]);
    expect(sparse.map((g) => g.id)).toEqual(['terminal', 'system']);

    // Unknown pages fall back cleanly by plugin/advanced/general classification.
    expect(domainOfPage({ id: 'custom-ai', plugin: 'chat' })).toBe('ai');
    expect(domainOfPage({ id: 'custom-plugin', plugin: 'demo' })).toBe('plugins');
    expect(domainOfPage({ id: 'custom-adv', advanced: true })).toBe('system');
    expect(domainOfPage({ id: 'custom-core' })).toBe('general');
    expect(domainOfPage({ id: 'audit' })).toBe('remote');
  });

  it('resolves legacy and shorthand page aliases without breaking canonical IDs', () => {
    expect(resolveSettingsPage('webapps')).toBe('browser');
    expect(resolveSettingsPage('webApps')).toBe('browser');
    expect(resolveSettingsPage('providers')).toBe('aiproviders');
    expect(resolveSettingsPage('vscode')).toBe('codeServer');
    expect(resolveSettingsPage('terminal')).toBe('terminal');
    expect(resolveSettingsPage(undefined)).toBeUndefined();
  });

  it('resolves plugin settings pages including gui (without explicit section.plugin) and desktop browser webApps', () => {
    const sections = [
      { id: 'gui', order: 70, advanced: true },
      { id: 'codeServer', order: 60, advanced: true, plugin: 'vscode' },
    ];
    const defs = [
      { key: 'gui.enabled', type: 'bool' as const, default: true, scope: 'remote-machine' as const, section: 'gui', order: 10 },
      { key: 'codeServer.install', type: 'string' as const, default: 'push', scope: 'machine' as const, section: 'codeServer', order: 10 },
    ];
    expect(pluginSettingsPage({ id: 'gui' }, sections, defs)).toBe('gui');
    expect(pluginSettingsPage({ id: 'vscode' }, sections, defs)).toBe('codeServer');
    expect(pluginSettingsPage({ id: 'browser', settings: { section: 'browser' } }, sections, defs, false)).toBeUndefined();
    expect(pluginSettingsPage({ id: 'browser', settings: { section: 'browser' } }, sections, defs, true)).toBe('browser');
    expect(pluginSettingsPage({ id: 'transfers' }, sections, defs)).toBeUndefined();
    expect(matchesText(['Browser', 'Web Apps & Profiles'], 'web apps')).toBe(true);
    expect(matchesText(['Browser', 'Web Apps & Profiles'], 'terminal')).toBe(false);
  });
});
