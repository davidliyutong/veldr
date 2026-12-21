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

import { onTestFinished, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';

const shell = vi.hoisted(() => ({ current: undefined as undefined | { materials?: readonly string[] } }));
vi.mock('../../host/desktop/bridge', () => ({
  readDesktopShell: () => shell.current,
}));

import { usePrefs } from '../../core/prefs';
import { fakeSettingsApi } from '../fakeSettings';
import { appearanceOf, initAppearance, useSystemAppearance, useThemeKind } from '../../core/appearance';
import { backgroundAlpha, DEFAULT_MATERIAL, materialAttribute, materials, materialsAvailable } from '../../platform/materials';
import { builtinDefaults, useSettings, type SettingValue } from '../../core/settings';

function Probe() {
  return createElement('span', null, useThemeKind());
}

describe('useThemeKind', () => {
  const ui = withTestRoot();

  beforeEach(async () => {
    useSystemAppearance.setState({ dark: true });
    fakeSettingsApi();
    usePrefs.getState().setPref('theme', 'dark');

    await ui.renderAsync(createElement(Probe));
  });

  it('turns light when the system does after switching from dark to system', async () => {
    expect(ui.host.textContent).toBe('dark');
    // The setting changes first, while the system still reads dark.
    await act(async () => usePrefs.getState().setPref('theme', 'system'));
    expect(ui.host.textContent).toBe('dark');
    await act(async () => useSystemAppearance.setState({ dark: false }));
    expect(ui.host.textContent).toBe('light');
    expect(appearanceOf(usePrefs.getState().prefs).theme).toBe('light');
  });

  it('ignores the system when the setting names a theme', async () => {
    await act(async () => useSystemAppearance.setState({ dark: false }));
    expect(ui.host.textContent).toBe('dark');
    await act(async () => usePrefs.getState().setPref('theme', 'light'));
    await act(async () => useSystemAppearance.setState({ dark: true }));
    expect(ui.host.textContent).toBe('light');
  });

  it('applies separate UI and monospace English/CJK font stacks to root CSS and clears on reset', async () => {
    act(() => {
      onTestFinished(initAppearance());
    });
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

  it('registers the bundled faces when the UI font names the bundled family, as no computer has it installed', async () => {
    const added: Array<{ family: string; weight?: string; style?: string }> = [];
    class FakeFace {
      constructor(
        readonly family: string,
        readonly source: string,
        readonly desc: { weight?: string; style?: string } = {},
      ) {}
      load() {
        return Promise.resolve(this);
      }
    }
    vi.stubGlobal('FontFace', FakeFace);
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: { add: (f: FakeFace) => added.push({ family: f.family, ...f.desc }) },
    });
    try {
      act(() => {
        onTestFinished(initAppearance());
      });
      await act(async () => usePrefs.getState().setPref('uiFontFamily', 'Inter'));
      expect(added).toEqual([]);
      await act(async () => usePrefs.getState().setPref('uiFontFamily', 'JetBrains Mono'));
      expect(document.documentElement.style.fontFamily).toContain('JetBrains Mono');
      expect(added.map((f) => `${f.family} ${f.weight} ${f.style}`).sort()).toEqual(
        ['400 italic', '400 normal', '500 italic', '500 normal', '700 italic', '700 normal'].map((w) => `JetBrains Mono ${w}`),
      );
    } finally {
      await act(async () => usePrefs.getState().setPref('uiFontFamily', ''));
      delete (document as { fonts?: unknown }).fonts;
      vi.unstubAllGlobals();
    }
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

/** The opening tag JSX starts with: up to its first > outside quotes and
 * braces. */
function openingTag(src: string): string {
  let depth = 0;
  let quote = '';
  for (let i = 1; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === quote && src[i - 1] !== '\\') quote = '';
    } else if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '{') depth++;
    else if (c === '}') depth--;
    else if (c === '>' && depth === 0) return src.slice(0, i);
  }
  return src;
}

/** The selectors material.css keeps opaque (the floats and what is inside them). */
function opaqueSelectors(): string[] {
  const material = rules(fs.readFileSync('src/styles/material.css', 'utf8'));
  const opaque = material.find((r) => /--bg: var\(--ds-color-background\)/.test(r.body))!;
  return /:is\(([^)]*)\)/
    .exec(opaque.selector)![1]
    .split(',')
    .map((s) => s.trim());
}

function rendererFiles() {
  return [
    ...fs.readdirSync('src', { recursive: true }),
    ...['ui', 'session-views'].flatMap((pkg) =>
      fs.readdirSync('../packages/' + pkg + '/src', { recursive: true }).map((f) => '../../packages/' + pkg + '/src/' + f),
    ),
    ...fs
      .readdirSync('../plugins', { recursive: true })
      .filter((f) => /^[^\\/]+[\\/]ui[\\/]/.test(f))
      .map((f) => '../../plugins/' + f),
  ];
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
    const files = rendererFiles().filter((f) => f.endsWith('.css') && !f.endsWith('tokens.css'));
    const placed = files
      .filter((f) => !f.endsWith('material.css'))
      .flatMap((f) => rules(fs.readFileSync(`src/${f}`, 'utf8')))
      .filter((r) => /position:\s*(absolute|fixed|sticky)/.test(r.body) && /background(-color)?:[^;]*var\(--(bg|field|card)/.test(r.body))
      .map((r) => r.selector);
    const kept = opaqueSelectors();
    expect(placed.length).toBeGreaterThan(10);
    expect(placed.filter((sel) => !kept.includes(sel))).toEqual([]);
  });

  // Under a material, one element with a backdrop filter anywhere in a
  // window makes Chromium on macOS composite the whole window without
  // clearing its see-through parts between frames: scrolled terminals and
  // panes leave ghosts of earlier frames and the material darkens.
  it('use no backdrop filter', () => {
    const files = rendererFiles()
      .map((f) => f.replace(/\\/g, '/'))
      .filter((f) => /\.(css|tsx?)$/.test(f) && !f.split('/').includes('__tests__'));
    expect(files.length).toBeGreaterThan(100);
    const bad = files.filter((f) =>
      /backdrop-filter\s*:|['"]backdrop-filter['"]|backdropFilter\s*[:=]/.test(fs.readFileSync(`src/${f}`, 'utf8')),
    );
    expect(bad).toEqual([]);
  });

  // A float of its own (a portal) lies wherever its portal puts it, and
  // inside a see-through region (a status bar item's, a pane's) it would
  // take that region's films for its backgrounds. The root of each portal
  // says it is a float (data-float) or has a class material.css keeps
  // opaque; those that need neither say why here.
  it('keep every portaled float opaque', () => {
    const kept = opaqueSelectors();
    expect(kept).toContain('[data-float]');
    const byClass: Record<string, string> = {
      'modal-backdrop': 'a dialog over the whole window, always a portal to the body, outside every see-through region',
    };
    const byFile: Record<string, string> = {
      'app/DetachedTabApp.tsx': 'The root of another window has its own background and overlay stack.',
      '../../plugins/ai/ui/BatchReview.tsx': 'its drawer (a variable) is .ai-overlay-backdrop, kept opaque',
      '../../plugins/ai/ui/DiffReview.tsx': 'review cards portaled into Monaco view zones by renderCard: .ai-viewzone-card, kept opaque',
      'editor/monacoFind.tsx': "an editor's find bar in its container: the kit's FindBar, its root .find-bar and data-float",
      '../../packages/ui/src/ui/PanelActions.tsx':
        "a panel's actions put in its own header (PanelActions): no float, they take the header's look",
    };
    const sources = rendererFiles()
      .map((f) => f.replace(/\\/g, '/'))
      .filter((f) => /\.tsx?$/.test(f) && !f.split('/').includes('__tests__'));
    const bad: string[] = [];
    let portals = 0;
    for (const f of sources) {
      const text = fs.readFileSync(`src/${f}`, 'utf8');
      for (const m of text.matchAll(/createPortal\(\s*/g)) {
        portals++;
        const rest = text.slice(m.index! + m[0].length);
        if (!rest.startsWith('<')) {
          if (!byFile[f]) bad.push(`${f}: ${rest.slice(0, 40)}`);
          continue;
        }
        const tag = openingTag(rest);
        if (/\bdata-float\b/.test(tag)) continue;
        const cls = /className=(?:"([^"]*)"|\{\s*[`'"]([^`'"$]*))/.exec(tag);
        const classes = (cls?.[1] ?? cls?.[2] ?? '').trim().split(/\s+/).filter(Boolean);
        if (classes.some((c) => kept.includes(`.${c}`) || byClass[c])) continue;
        bad.push(`${f}: ${tag.trim().slice(0, 60)}`);
      }
    }
    expect(portals).toBeGreaterThan(10);
    expect(bad).toEqual([]);
  });

  // On macOS the window's top strip drags the window: a float over it must
  // say no-drag, or its buttons move the window instead (an AI result card
  // grown over the tab bar). The result card keeps its own height bound.
  it('stay clickable over the window drag strip', () => {
    const app = fs.readFileSync('src/styles/app.css', 'utf8');
    const rule = /:root\[data-titlebar='mac'\] :is\(([^)]*)\)\s*\{\s*-webkit-app-region:\s*no-drag;/.exec(app);
    expect(rule?.[1].split(/,\s*/)).toEqual(expect.arrayContaining(['[data-float]', '.modal-backdrop', '.context-menu', '.picker']));
    const ai = fs.readFileSync('../plugins/ai/ui/ai.css', 'utf8');
    expect(/\.ai-result > \.ai-overlay\s*\{[^}]*max-height\s*:/.test(ai)).toBe(false);
    expect(/\.ai-overlay\s*\{[^}]*max-height:\s*min\(65vh, 520px\)/.test(ai)).toBe(true);
  });

  it('mark the page and its terminals where the shell draws them', async () => {
    fakeSettingsApi();
    onTestFinished(initAppearance());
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
