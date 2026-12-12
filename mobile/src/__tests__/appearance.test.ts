// The phone's appearance and its screen: light or dark (the user's choice,
// else the system's), the color theme, the language and the terminals' text
// size kept on this phone, the status bar and the browser's bar in the
// theme's bars' grey (the top bar's); the shell on the visual viewport, so that the soft keyboard
// shortens it rather than scrolling the page.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import tokens from '../../../spec/tokens.json';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  APPEARANCE_KEY,
  BACKDROP,
  applyAppearance,
  applySystemAccess,
  DEFAULT_APPEARANCE,
  readAppearance,
  resolveTheme,
  setAppearance,
  startAppearance,
  themeColor,
  under,
  useAppearance,
} from '../app/appearance.ts';
import { useClosable } from '../../../web/src/dialogClose.ts';
import { applyLanguage } from '../app/language.ts';
import { KEYBOARD_MIN_PX, trackViewport, useViewport } from '../app/viewport.ts';
import { getLocale } from '../i18n/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { teardown } from './teardown.ts';

/** A Storage in memory. */
function memoryStorage(seed: Record<string, string> = {}) {
  const items = new Map(Object.entries(seed));
  return {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
    items,
  };
}

afterEach(() =>
  teardown(
    () => localStorage.removeItem(APPEARANCE_KEY),
    () => useAppearance.setState({ appearance: DEFAULT_APPEARANCE }),
    () => {
      const root = document.documentElement;
      delete root.dataset.theme;
      delete root.dataset.accent;
    },
    () => document.head.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.remove()),
  ),
);

describe('the appearance kept on this phone', () => {
  it('reads what was kept, each unknown or missing choice its default', () => {
    const kept = memoryStorage({
      [APPEARANCE_KEY]: JSON.stringify({ theme: 'light', colorTheme: 'teal', language: 'zh-CN', terminalFont: 'lg' }),
    });
    expect(readAppearance(kept)).toEqual({ theme: 'light', colorTheme: 'teal', language: 'zh-CN', terminalFont: 'lg' });
    const odd = memoryStorage({
      [APPEARANCE_KEY]: JSON.stringify({ theme: 'sepia', colorTheme: 'neon', language: 'fr', terminalFont: 3 }),
    });
    expect(readAppearance(odd)).toEqual(DEFAULT_APPEARANCE);
    expect(readAppearance(memoryStorage({ [APPEARANCE_KEY]: '{not json' }))).toEqual(DEFAULT_APPEARANCE);
    expect(readAppearance(memoryStorage())).toEqual(DEFAULT_APPEARANCE);
    expect(readAppearance(null)).toEqual(DEFAULT_APPEARANCE);
  });

  it('keeps a choice when it changes, and only then', () => {
    const kept = memoryStorage();
    setAppearance({ theme: 'dark' }, kept);
    setAppearance({ colorTheme: 'rose' }, kept);
    expect(JSON.parse(kept.items.get(APPEARANCE_KEY)!)).toEqual({ ...DEFAULT_APPEARANCE, theme: 'dark', colorTheme: 'rose' });
    expect(useAppearance.getState().appearance).toMatchObject({ theme: 'dark', colorTheme: 'rose' });
    expect(readAppearance(kept)).toMatchObject({ theme: 'dark', colorTheme: 'rose' });
  });

  it('keeps the language and shows the app in it', async () => {
    await applyLanguage('zh-CN');
    expect(getLocale()).toBe('zh-CN');
    expect(useMobileStore.getState().locale).toBe('zh-CN');
    await applyLanguage('en');
    expect(useMobileStore.getState().locale).toBe('en');
  });
});

describe('the theme on the page', () => {
  it('sets light or dark, the color theme and the browser’s bar from the tokens', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('light', true)).toBe('light');

    const root = document.documentElement;
    applyAppearance({ ...DEFAULT_APPEARANCE, theme: 'light', colorTheme: 'violet' }, true);
    expect(root.dataset.theme).toBe('light');
    expect(root.dataset.accent).toBe('violet');
    const meta = () => document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content;
    expect(meta()).toBe(tokens.color.sidebar.light);

    // The default color theme has no attribute of its own.
    applyAppearance({ ...DEFAULT_APPEARANCE, colorTheme: tokens.themes[0]!.id }, true);
    expect(root.dataset.theme).toBe('dark');
    expect(root.dataset.accent).toBeUndefined();
    expect(meta()).toBe(tokens.color.sidebar.dark);
    expect(themeColor('dark')).toBe(tokens.color.sidebar.dark);
    expect(document.querySelectorAll('meta[name="theme-color"]')).toHaveLength(1);
  });

  it('follows the system’s light or dark until the user chooses, and every choice at once', () => {
    const listeners = new Set<(e: MediaQueryListEvent) => void>();
    const query = {
      matches: true,
      addEventListener: (_: string, fn: (e: MediaQueryListEvent) => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: (e: MediaQueryListEvent) => void) => listeners.delete(fn),
    };
    const original = window.matchMedia;
    window.matchMedia = (() => query) as unknown as typeof window.matchMedia;
    try {
      const stop = startAppearance();
      const root = document.documentElement;
      expect(root.dataset.theme).toBe('dark');
      for (const fn of listeners) fn({ matches: false } as MediaQueryListEvent);
      expect(root.dataset.theme).toBe('light');
      expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content).toBe(tokens.color.sidebar.light);
      setAppearance({ theme: 'dark' }, null);
      expect(root.dataset.theme).toBe('dark');
      setAppearance({ colorTheme: 'amber' }, null);
      expect(root.dataset.accent).toBe('amber');
      stop();
      expect(listeners.size).toBe(0);
    } finally {
      window.matchMedia = original;
      delete document.documentElement.dataset.contrast;
      delete document.documentElement.dataset.motion;
    }
  });

  it('follows the system’s increased contrast and reduced motion, which the tokens key on', () => {
    const queries = new Map<string, { matches: boolean; listeners: Set<() => void> }>();
    const original = window.matchMedia;
    window.matchMedia = ((q: string) => {
      const entry = queries.get(q) ?? { matches: false, listeners: new Set<() => void>() };
      queries.set(q, entry);
      return {
        get matches() {
          return entry.matches;
        },
        addEventListener: (_: string, fn: () => void) => entry.listeners.add(fn),
        removeEventListener: (_: string, fn: () => void) => entry.listeners.delete(fn),
      };
    }) as unknown as typeof window.matchMedia;
    const root = document.documentElement;
    try {
      const stop = startAppearance();
      expect(root.dataset.contrast).toBeUndefined();
      expect(root.dataset.motion).toBeUndefined();
      for (const q of ['(prefers-contrast: more)', '(prefers-reduced-motion: reduce)']) {
        const entry = queries.get(q)!;
        entry.matches = true;
        for (const fn of entry.listeners) fn();
      }
      expect(root.dataset.contrast).toBe('high');
      expect(root.dataset.motion).toBe('reduced');
      applySystemAccess(false, false);
      expect(root.dataset.contrast).toBeUndefined();
      expect(root.dataset.motion).toBeUndefined();
      stop();
      expect([...queries.values()].every((e) => e.listeners.size === 0)).toBe(true);
    } finally {
      window.matchMedia = original;
      delete root.dataset.contrast;
      delete root.dataset.motion;
    }
  });
});

describe('the status bar under a dialog', () => {
  it('dims as the stylesheet’s backdrop does in each theme', () => {
    const css = readFileSync(resolve(process.cwd(), '../web/src/styles/vars.css'), 'utf8');
    const backdrops = [...css.matchAll(/--backdrop: rgba\(([^)]+)\)/g)].map((m) => m[1]!.split(',').map(Number));
    expect(backdrops).toEqual([[...BACKDROP.dark], [...BACKDROP.light]]);
  });

  it('takes the backdrop over the bar while a dialog or a sheet is open, and its own grey again after', async () => {
    expect(under('#202020', [0, 0, 0, 0.5])).toBe('#101010');
    expect(under('#ffffff', [10, 10, 10, 0.38])).toBe('#a2a2a2');
    expect(under('not a color', [0, 0, 0, 0.5])).toBe('not a color');
    useAppearance.setState({ appearance: { ...DEFAULT_APPEARANCE, theme: 'dark' } });
    const stop = startAppearance();
    const meta = () => document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content;
    const bar = themeColor('dark');
    expect(meta()).toBe(bar);
    function Open() {
      useClosable(() => {});
      return null;
    }
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(Open)));
      expect(meta()).toBe(under(bar, [0, 0, 0, 0.4]));
      expect(meta()).not.toBe(bar);
      await act(async () => root.render(null));
      expect(meta()).toBe(bar);
    } finally {
      act(() => root.unmount());
      stop();
    }
  });
});

describe('the shell on the visual viewport', () => {
  function viewport(height: number, offsetTop = 0) {
    const target = new EventTarget();
    const vv = Object.assign(target, { height, offsetTop });
    return {
      vv,
      move(h: number, top = 0) {
        vv.height = h;
        vv.offsetTop = top;
        target.dispatchEvent(new Event('resize'));
      },
      scroll(top: number) {
        vv.offsetTop = top;
        target.dispatchEvent(new Event('scroll'));
      },
    };
  }

  it('is as high as the visual viewport and where it is, and tells when a keyboard is open', () => {
    const root = document.createElement('div');
    const screen = viewport(844);
    const stop = trackViewport({ innerHeight: 844, visualViewport: screen.vv }, root);
    expect(root.style.getPropertyValue('--vv-height')).toBe('844px');
    expect(root.style.getPropertyValue('--vv-top')).toBe('0px');
    expect(root.dataset.keyboard).toBeUndefined();

    // The keyboard opens: the shell shortens, the inputs right above it.
    screen.move(844 - 336, 0);
    expect(root.style.getPropertyValue('--vv-height')).toBe('508px');
    expect(root.dataset.keyboard).toBe('open');
    // The browser scrolls the visual viewport: the shell follows it.
    screen.scroll(120);
    expect(root.style.getPropertyValue('--vv-top')).toBe('120px');
    // The browser's own bars are no keyboard.
    screen.move(844 - KEYBOARD_MIN_PX + 20, 0);
    expect(root.dataset.keyboard).toBeUndefined();

    stop();
    expect(root.style.getPropertyValue('--vv-height')).toBe('');
    screen.move(300);
    expect(root.style.getPropertyValue('--vv-height')).toBe('');
  });

  it('follows the window’s visual viewport while the app is mounted (useViewport)', () => {
    const screen = viewport(800);
    const original = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: screen.vv });
    const html = document.documentElement;
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      act(() => root.render(createElement(() => (useViewport(), null))));
      expect(html.style.getPropertyValue('--vv-height')).toBe('800px');
      act(() => screen.move(400, 40));
      expect(html.style.getPropertyValue('--vv-height')).toBe('400px');
      expect(html.style.getPropertyValue('--vv-top')).toBe('40px');
      act(() => root.unmount());
      expect(html.style.getPropertyValue('--vv-height')).toBe('');
      expect(html.dataset.keyboard).toBeUndefined();
    } finally {
      if (original) Object.defineProperty(window, 'visualViewport', original);
      else delete (window as { visualViewport?: unknown }).visualViewport;
    }
  });

  it('leaves the shell at 100dvh without a visual viewport', () => {
    const root = document.createElement('div');
    const stop = trackViewport({ innerHeight: 844 }, root);
    expect(root.style.getPropertyValue('--vv-height')).toBe('');
    stop();
  });
});
