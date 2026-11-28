// @vitest-environment jsdom
//
// The "system" theme follows the system's theme without the settings
// changing. In the desktop app that happens right after switching from
// "dark" to "system": the shell's nativeTheme.themeSource turns from dark to
// system, and only then does the page's color-scheme query change. The pane
// surface draws with useThemeKind, so it must re-render then.
//
// A window material shows only where the desktop app draws it: the page
// marks <html data-material> and sees its terminals through as much as the
// opacity says, else stays opaque whatever the setting says.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));
const shell = vi.hoisted(() => ({ current: undefined as undefined | { materials?: readonly string[] } }));
vi.mock('../shell', () => ({
  get desktopShell() {
    return shell.current;
  },
}));

import { usePrefs } from '../prefs';
import { fakeSettingsApi } from './fakeSettings';
import { appearanceOf, initAppearance, useSystemDark, useThemeKind } from '../appearance';
import { backgroundAlpha, DEFAULT_MATERIAL, materialAttribute, materials, materialsAvailable } from '../materials';
import { builtinDefaults, useSettings, type SettingValue } from '../settings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Probe() {
  return createElement('span', null, useThemeKind());
}

describe('useThemeKind', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    useSystemDark.setState({ dark: true });
    fakeSettingsApi();
    usePrefs.getState().setPref('theme', 'dark');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(createElement(Probe)));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('turns light when the system does after switching from dark to system', async () => {
    expect(host.textContent).toBe('dark');
    // The setting changes first, while the system still reads dark.
    await act(async () => usePrefs.getState().setPref('theme', 'system'));
    expect(host.textContent).toBe('dark');
    await act(async () => useSystemDark.setState({ dark: false }));
    expect(host.textContent).toBe('light');
    expect(appearanceOf(usePrefs.getState().prefs).theme).toBe('light');
  });

  it('ignores the system when the setting names a theme', async () => {
    await act(async () => useSystemDark.setState({ dark: false }));
    expect(host.textContent).toBe('dark');
    await act(async () => usePrefs.getState().setPref('theme', 'light'));
    await act(async () => useSystemDark.setState({ dark: true }));
    expect(host.textContent).toBe('light');
  });

  it('applies separate UI and monospace English/CJK font stacks to root CSS and clears on reset', async () => {
    initAppearance();
    await act(async () => {
      usePrefs.getState().setPref('uiFontFamily', 'Inter');
      usePrefs.getState().setPref('uiCjkFontFamily', 'LXGW WenKai');
      usePrefs.getState().setPref('termFontFamily', 'Fira Code');
      usePrefs.getState().setPref('termCjkFontFamily', 'Sarasa Mono SC');
    });
    const rootStyle = document.documentElement.style;
    expect(rootStyle.fontFamily).toContain('Inter');
    expect(rootStyle.fontFamily).toContain('LXGW WenKai');
    expect(rootStyle.fontFamily.indexOf('Inter')).toBeLessThan(rootStyle.fontFamily.indexOf('LXGW WenKai'));
    const mono = rootStyle.getPropertyValue('--mono');
    expect(mono).toContain('Fira Code');
    expect(mono).toContain('Sarasa Mono SC');
    expect(mono.indexOf('Fira Code')).toBeLessThan(mono.indexOf('Sarasa Mono SC'));

    await act(async () => {
      usePrefs.getState().setPref('uiFontFamily', '');
      usePrefs.getState().setPref('uiCjkFontFamily', '');
      usePrefs.getState().setPref('termFontFamily', '');
      usePrefs.getState().setPref('termCjkFontFamily', '');
    });
    expect(rootStyle.fontFamily).toBe('');
    expect(rootStyle.getPropertyValue('--mono')).toBe('');
  });
});

// Node's file system, without its types in the browser project; the tests
// run in the web UI's directory.
const fsModule = 'node:fs';
const fs = (await import(/* @vite-ignore */ fsModule)) as {
  readFileSync(p: string, enc: 'utf8'): string;
  readdirSync(p: string, o: { recursive: true }): string[];
};

/** The rules of a stylesheet without nested blocks: selector and body. */
function rules(css: string): Array<{ selector: string; body: string }> {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: Array<{ selector: string; body: string }> = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = re.exec(text); m; m = re.exec(text)) out.push({ selector: m[1].trim().replace(/\s+/g, ' '), body: m[2] });
  return out;
}

describe('window materials', () => {
  const glass = { materials: ['glass'] };
  afterEach(() => {
    shell.current = undefined;
    useSettings.setState({ values: {} });
  });

  it('are the tokens’ materials, the opaque one the default', () => {
    expect(materials.map((m) => m.id)).toEqual(['opaque', 'glass']);
    expect(builtinDefaults['window.material']).toBe(DEFAULT_MATERIAL);
    expect(builtinDefaults['window.opacity']).toBe(80);
  });

  it('show only what the shell draws', () => {
    expect(materialAttribute('glass', glass)).toBe('glass');
    expect(materialAttribute('opaque', glass)).toBeUndefined();
    expect(materialAttribute('frost', { materials: ['frost'] })).toBe('frost');
    for (const s of [undefined, {}, { materials: [] }]) {
      expect(materialAttribute('glass', s)).toBeUndefined();
      expect(materialsAvailable(s)).toBe(false);
    }
    expect(materialsAvailable(glass)).toBe(true);
    expect(backgroundAlpha('glass', 80, glass)).toBe(0.8);
    expect(backgroundAlpha('glass', 80, undefined)).toBe(1);
    expect(backgroundAlpha('opaque', 50, glass)).toBe(1);
    for (const v of ['50', NaN, undefined]) expect(backgroundAlpha('glass', v, glass)).toBe(1);
    expect(backgroundAlpha('glass', 140, glass)).toBe(1);
  });

  // Inside a see-through pane the page's backgrounds (--bg…) are
  // see-through: a surface placed over others that paints one (a menu, a
  // popover, a sticky head) must be among those material.css keeps opaque,
  // or what it covers shows through it.
  it('keep every surface placed over others opaque', () => {
    const files = fs.readdirSync('src', { recursive: true }).filter((f) => f.endsWith('.css') && !f.endsWith('tokens.css'));
    const placed = files
      .filter((f) => !f.endsWith('material.css'))
      .flatMap((f) => rules(fs.readFileSync(`src/${f}`, 'utf8')))
      .filter((r) => /position:\s*(absolute|fixed|sticky)/.test(r.body) && /background(-color)?:[^;]*var\(--(bg|field|card)/.test(r.body))
      .map((r) => r.selector);
    const material = rules(fs.readFileSync('src/styles/material.css', 'utf8'));
    const opaque = material.find((r) => /--bg: var\(--ds-color-background\)/.test(r.body))!;
    const kept = /:is\(([^)]*)\)/
      .exec(opaque.selector)![1]
      .split(',')
      .map((s) => s.trim());
    expect(placed.length).toBeGreaterThan(10);
    expect(placed.filter((sel) => !kept.includes(sel))).toEqual([]);
  });

  it('mark the page and its terminals where the shell draws them', async () => {
    fakeSettingsApi();
    initAppearance();
    const root = document.documentElement;
    const set = (key: string, value: SettingValue) =>
      act(async () => useSettings.setState((s) => ({ values: { ...s.values, [key]: { value, source: 'global' } } })));
    await set('window.material', 'glass');
    await set('window.opacity', 70);
    // A browser: opaque, whatever the setting says.
    expect(root.dataset.material).toBeUndefined();
    expect(appearanceOf(usePrefs.getState().prefs).backgroundAlpha).toBe(1);
    // The desktop app drawing glass.
    shell.current = glass;
    await set('window.opacity', 65);
    expect(root.dataset.material).toBe('glass');
    expect(root.style.getPropertyValue('--window-opacity')).toBe('0.65');
    expect(appearanceOf(usePrefs.getState().prefs).backgroundAlpha).toBe(0.65);
    await set('window.material', 'opaque');
    expect(root.dataset.material).toBeUndefined();
    expect(root.style.getPropertyValue('--window-opacity')).toBe('');
    expect(appearanceOf(usePrefs.getState().prefs).backgroundAlpha).toBe(1);
  });
});
