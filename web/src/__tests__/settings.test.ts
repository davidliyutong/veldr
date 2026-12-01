// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, api: () => Promise.resolve({}) } }));

import registry from '../../../spec/generated/registry.json';
import { resolveTheme } from '../appearance';
import { dropZone } from '../paneDrag';
import { matchesSearch, problemText, valueLabel } from '../components/SettingsPage';
import { hasMessage } from '../i18n';
import { applySettings, builtinDefaults, setSetting, useSettings, type SettingState } from '../settings';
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
  it('are removed from the file by the banner’s button', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? 'GET'} ${url}`);
        return new Response(JSON.stringify({ values: useSettings.getState().values, problems: [] }));
      }),
    );
    try {
      const { removeUnknownSettings } = await import('../settings');
      useSettings.setState({ problems: [{ code: 'unknown', key: 'ai.commit.provider' }] });
      expect(await removeUnknownSettings()).toBeUndefined();
      expect(calls).toEqual(['DELETE /api/settings/unknown']);
      expect(useSettings.getState().problems).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
