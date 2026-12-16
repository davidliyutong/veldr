// The top of the screen (docs/features/53-mobile-pwa.md#the-whole-screen-and-the-keyboard):
// the installed app starts below the status bar (`default`, never
// `black-translucent`, under which iOS 26.1 and later lay their blur over
// the page's top), which the platform paints in the page's top bar's grey:
// `theme-color` per color scheme and the manifest's are the bars' token,
// and on iOS 26 and later WebKit takes the color of the sticky, opaque,
// full-width bar at the page's top. Every screen's top bar is that bar;
// the sides' and the home indicator's insets are kept; nothing blurs.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The terminal page's emulator in jsdom (vtStage.ts).
vi.mock('@workspace/terminal/vt/module', async (a) => (await import('./vtStage.ts')).moduleMock(a));
vi.mock('@workspace/terminal/vt/atlas', async (a) => (await import('./vtStage.ts')).atlasMock(a));
vi.mock('@workspace/terminal/vt/renderer', async (a) => (await import('./vtStage.ts')).rendererMock(a));

import tokens from '../../../spec/tokens.json';
import { App } from '../App.tsx';
import { applyAppearance, DEFAULT_APPEARANCE } from '../app/appearance.ts';
import { barColor, fillIndexHtml, pageColor, webManifest } from '../app/manifest.ts';
import type { NavEntry } from '../app/nav.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { MemoryIndexedDbDriver, MobileNamespaceStore } from '../storage/index.ts';
import { at, flushAct, startAt, until } from './screens.ts';

// The tests run in mobile/ (pnpm -C mobile test).
const MOBILE = process.cwd();
const read = (path: string): string => readFileSync(resolve(MOBILE, path), 'utf8');

/** The declarations of the rules of css whose selector list is exactly
 * selector (comments dropped), in order. */
function declarations(css: string, selector: string): Record<string, string> {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: Record<string, string> = {};
  for (const m of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (m[1]!.trim() !== selector) continue;
    for (const d of m[2]!.split(';')) {
      const i = d.indexOf(':');
      if (i > 0) out[d.slice(0, i).trim()] = d.slice(i + 1).trim();
    }
  }
  return out;
}

/** index.html's meta element named name: its attributes. */
function metas(html: string, name: string): Record<string, string>[] {
  return Array.from(html.matchAll(/<meta\s+([^>]*?)\/?>/g))
    .map((m) => Object.fromEntries(Array.from(m[1]!.matchAll(/([\w-]+)="([^"]*)"/g)).map((a) => [a[1]!, a[2]!])))
    .filter((a) => a.name === name);
}

describe('the page’s head and the manifest', () => {
  const html = read('index.html');

  it('start the installed app below the status bar, never under it', () => {
    expect(metas(html, 'apple-mobile-web-app-status-bar-style')).toEqual([
      { name: 'apple-mobile-web-app-status-bar-style', content: 'default' },
    ]);
    // The sides and the home indicator are still the page's, inset by it.
    expect(metas(html, 'viewport')[0]!.content).toContain('viewport-fit=cover');
  });

  it('give the status bar and the browser’s bar the top bar’s grey in each color scheme', () => {
    const filled = fillIndexHtml(html);
    expect(filled).not.toMatch(/%[A-Z_]+%/);
    const colors = metas(filled, 'theme-color').map((m) => [m.media, m.content]);
    expect(colors).toEqual([
      ['(prefers-color-scheme: dark)', tokens.color.sidebar.dark],
      ['(prefers-color-scheme: light)', tokens.color.sidebar.light],
    ]);
    expect(barColor('dark')).toBe(tokens.color.sidebar.dark);
    expect(pageColor('light')).toBe(tokens.color.background.light);
    // The bars' grey is opaque: a translucent one would be blended.
    for (const c of [tokens.color.sidebar.dark, tokens.color.sidebar.light]) expect(c).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it('is a standalone app whose splash is the page’s background, its first bar the top bar’s', () => {
    const m = webManifest();
    expect(m.display).toBe('standalone');
    expect(m.background_color).toBe(tokens.color.background.dark);
    expect(m.theme_color).toBe(tokens.color.sidebar.dark);
    // No orientation is locked.
    expect('orientation' in m).toBe(false);
  });

  it('follows the theme in use on every theme-color, whatever the system’s', () => {
    const head = document.head;
    const tags = fillIndexHtml(html).match(/<meta name="theme-color"[^>]*>/g) ?? [];
    expect(tags).toHaveLength(2);
    head.insertAdjacentHTML('beforeend', tags.join(''));
    try {
      applyAppearance({ ...DEFAULT_APPEARANCE, theme: 'light' }, true);
      const shown = Array.from(head.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')).map((m) => m.content);
      expect(shown).toEqual([tokens.color.sidebar.light, tokens.color.sidebar.light]);
    } finally {
      head.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.remove());
      delete document.documentElement.dataset.theme;
    }
  });
});

describe('the stylesheets of the screen’s edges', () => {
  it('make every top bar sticky and opaque, clear of the status bar and the sides', () => {
    const bar = declarations(read('src/ui/appBar.css'), '.m-bar');
    expect(bar.position).toBe('sticky');
    expect(bar.top).toBe('0');
    expect(bar.background).toBe('var(--bg-1)');
    expect(bar.padding).toBe('var(--safe-top) var(--safe-right) 0 var(--safe-left)');
    for (const k of ['opacity', 'backdrop-filter', '-webkit-backdrop-filter', 'filter']) expect(bar[k]).toBeUndefined();
    // --bg-1 is the bars' token, which the status bar takes too.
    expect(declarations(readFileSync(resolve(MOBILE, '../packages/ui/src/styles/vars.css'), 'utf8'), ':root')['--bg-1']).toBe(
      'var(--ds-color-sidebar)',
    );
  });

  it('keep the safe areas: the insets read from env(), the keyboard’s dropping the home indicator’s', () => {
    const base = read('src/styles/base.css');
    const root = declarations(base, ':root');
    expect(root['--safe-top']).toBe('env(safe-area-inset-top, 0px)');
    expect(root['--safe-right']).toBe('env(safe-area-inset-right, 0px)');
    expect(root['--safe-bottom']).toBe('env(safe-area-inset-bottom, 0px)');
    expect(root['--safe-left']).toBe('env(safe-area-inset-left, 0px)');
    expect(declarations(base, ":root[data-keyboard='open']")['--safe-bottom']).toBe('0px');
    // What scrolls and what sits at the foot keep clear of the home indicator and the sides.
    expect(declarations(read('src/ui/page.css'), '.m-content').padding).toBe(
      '4px var(--safe-right) calc(24px + var(--safe-bottom)) var(--safe-left)',
    );
    expect(declarations(read('src/ui/sheet.css'), '.ui-sheet.m-sheet').padding).toBe(
      '4px var(--safe-right) calc(8px + var(--safe-bottom)) var(--safe-left)',
    );
    const dialog = read('src/styles/dialog.css');
    expect(declarations(dialog, '.modal.dialog')['padding-bottom']).toBe('var(--safe-bottom)');
    expect(declarations(dialog, '.modal-backdrop').padding).toBe('0 var(--safe-right) 0 var(--safe-left)');
    expect(declarations(read('src/ui/terminal.css'), '.m-term-view').margin).toBe('0 var(--safe-right) 0 var(--safe-left)');
  });

  it('size the shell and the sheets by the visual viewport, and let nothing bounce the page', () => {
    const base = read('src/styles/base.css');
    expect(declarations(base, '.m-shell').height).toBe('var(--vv-height, 100dvh)');
    expect(declarations(base, 'html,\nbody,\n#root')['overscroll-behavior']).toBe('none');
    const backdrop = declarations(read('src/styles/dialog.css'), '.modal-backdrop');
    expect(backdrop.top).toBe('var(--vv-top, 0px)');
    expect(backdrop.height).toBe('var(--vv-height, 100dvh)');
    // The layout viewport's units are wrong in an installed app (WebKit
    // bug 316008): none in the app's own stylesheets.
    const own = [
      'src/styles/base.css',
      'src/styles/dialog.css',
      'src/styles/chat.css',
      'src/ui/page.css',
      'src/ui/sheet.css',
      'src/ui/appBar.css',
    ];
    const ui = [
      'src/ui/home.css',
      'src/ui/notices.css',
      'src/ui/preview.css',
      'src/ui/qrScanner.css',
      'src/ui/terminal.css',
      'src/ui/menu/menu.css',
    ];
    for (const f of [...own, ...ui]) {
      const css = read(f).replace(/\/\*[\s\S]*?\*\//g, '');
      expect(css, f).not.toMatch(/\d(l|s)?vh\b/);
      expect(css, f).not.toMatch(/backdrop-filter/);
    }
  });
});

describe('every screen’s top bar', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  afterEach(() => {
    if (root) act(() => root!.unmount());
    root = null;
    container?.remove();
    container = null;
  });

  const SCREENS: readonly NavEntry[][] = [
    [],
    [{ page: 'chat', machineId: 'm1', chatId: 'c0123456789abcdef' }],
    [{ page: 'terminal', machineId: 'm1', terminal: 't1' }],
    [{ page: 'menu', menu: 'root' }],
    [{ page: 'menu', menu: 'hubs' }],
    [{ page: 'menu', menu: 'pair' }],
    [{ page: 'menu', menu: 'notifications' }],
    [{ page: 'menu', menu: 'appearance' }],
    [{ page: 'menu', menu: 'colorTheme' }],
    [{ page: 'menu', menu: 'notOpen' }],
    [{ page: 'menu', menu: 'about' }],
    [{ page: 'hubSwitcher' }],
    [{ page: 'uncertain' }],
  ];

  it('is the app’s bar, the first thing of the page or layer on top', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    useMobileStore.getState().resetNamespaceData();
    useMobileStore.setState({ locale: 'en', pairings: [], activeHubId: null, connectionStatus: 'disconnected', machines: [] });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    for (const entries of SCREENS) {
      await act(async () => {
        startAt(at(...entries));
        root!.render(<App key={JSON.stringify(entries)} cloud={null} store={store} autoConnect={false} />);
      });
      await until(() => container!.querySelector('.ui-loading') === null);
      await flushAct();
      const pages = container.querySelectorAll('.m-shell > .m-page');
      const top = pages[pages.length - 1] as HTMLElement;
      const what = JSON.stringify(entries);
      expect(top, what).toBeDefined();
      expect(top.firstElementChild?.tagName, what).toBe('HEADER');
      expect(top.firstElementChild?.classList.contains('m-bar'), what).toBe(true);
      // No other bar of its own.
      expect(
        Array.from(container.querySelectorAll('header')).every((h) => h.classList.contains('m-bar')),
        what,
      ).toBe(true);
    }
  });
});
