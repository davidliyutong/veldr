// @vitest-environment jsdom
// The appearance settings that select design tokens by an attribute of
// <html>: the density, the contrast and reduced motion, the last two
// following the system's requests when set to "system"; and the wheel
// stepping setting's getters.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The system's answers to the media queries appearance.ts asks when it
// loads; a test changes one as the system would.
const system = vi.hoisted(() => {
  type Listener = (e: { matches: boolean }) => void;
  const queries = new Map<string, { matches: boolean; listeners: Set<Listener> }>();
  const entry = (q: string) => {
    let e = queries.get(q);
    if (!e) queries.set(q, (e = { matches: false, listeners: new Set() }));
    return e;
  };
  const matchMedia = (q: string) => {
    const e = entry(q);
    return {
      media: q,
      get matches() {
        return e.matches;
      },
      addEventListener: (_: string, l: Listener) => e.listeners.add(l),
      removeEventListener: (_: string, l: Listener) => e.listeners.delete(l),
    };
  };
  Object.defineProperty(globalThis, 'matchMedia', { configurable: true, value: matchMedia });
  return {
    set(q: string, matches: boolean) {
      const e = entry(q);
      e.matches = matches;
      for (const l of e.listeners) l({ matches });
    },
  };
});

import {
  APPEARANCE_CACHE_KEY,
  initAppearance,
  readCachedAppearance,
  resolveContrast,
  resolveMotion,
  writeCachedAppearance,
} from '../../core/appearance';
import { storage } from '@workspace/client-core/brand';
import { createDesktopHost, setHostForTest } from '../../host';
import { useWheelSteps, wheelStepsEnabled } from '../../core/prefs';
import { useSettings } from '../../core/settings';

const MORE_CONTRAST = '(prefers-contrast: more)';
const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

/** Sets settings as the hub's values would. */
function set(values: Record<string, unknown>) {
  useSettings.setState((s) => ({
    values: {
      ...s.values,
      ...Object.fromEntries(Object.entries(values).map(([k, v]) => [k, { value: v as never, source: 'global' as const }])),
    },
  }));
}

const html = () => document.documentElement.dataset;

// Node's file system, without its types in the browser project; the tests
// run in the web UI's directory.
const fsModule = 'node:fs';
const { readFileSync } = (await import(/* @vite-ignore */ fsModule)) as { readFileSync(p: string, enc: 'utf8'): string };

beforeAll(() => initAppearance());

beforeEach(() => {
  useSettings.setState({ values: {} });
  system.set(MORE_CONTRAST, false);
  system.set(REDUCED_MOTION, false);
});

describe('contrast and motion', () => {
  it('follow the system only when asked to', () => {
    expect(resolveContrast('system', true)).toBe('high');
    expect(resolveContrast('system', false)).toBe('standard');
    expect(resolveContrast('standard', true)).toBe('standard');
    expect(resolveContrast('high', false)).toBe('high');
    expect(resolveMotion('system', true)).toBe('reduced');
    expect(resolveMotion('system', false)).toBe('full');
    expect(resolveMotion('full', true)).toBe('full');
    expect(resolveMotion('reduced', false)).toBe('reduced');
  });
});

describe('<html> attributes', () => {
  // The base tokens need no attribute: compact rows, standard contrast,
  // full motion.
  it('are absent by default', () => {
    expect([html().density, html().contrast, html().motion]).toEqual([undefined, undefined, undefined]);
  });

  it('select the comfortable density', () => {
    set({ 'appearance.density': 'comfortable' });
    expect(html().density).toBe('comfortable');
    set({ 'appearance.density': 'compact' });
    expect(html().density).toBeUndefined();
  });

  it('select high contrast, also when the system asks for more', () => {
    set({ 'appearance.contrast': 'high' });
    expect(html().contrast).toBe('high');
    set({ 'appearance.contrast': 'system' });
    expect(html().contrast).toBeUndefined();
    system.set(MORE_CONTRAST, true);
    expect(html().contrast).toBe('high');
    // Standard keeps the standard contrast whatever the system asks.
    set({ 'appearance.contrast': 'standard' });
    expect(html().contrast).toBeUndefined();
    set({ 'appearance.contrast': 'system' });
    expect(html().contrast).toBe('high');
    system.set(MORE_CONTRAST, false);
    expect(html().contrast).toBeUndefined();
  });

  it('reduce motion, also when the system asks to', () => {
    set({ 'appearance.motion': 'reduced' });
    expect(html().motion).toBe('reduced');
    set({ 'appearance.motion': 'system' });
    expect(html().motion).toBeUndefined();
    system.set(REDUCED_MOTION, true);
    expect(html().motion).toBe('reduced');
    set({ 'appearance.motion': 'full' });
    expect(html().motion).toBeUndefined();
    set({ 'appearance.motion': 'system' });
    expect(html().motion).toBe('reduced');
    system.set(REDUCED_MOTION, false);
    expect(html().motion).toBeUndefined();
  });

  // Each value set selects a block of the generated tokens.
  it('name blocks of tokens.css', () => {
    const css = readFileSync('../packages/ui/src/tokens.css', 'utf8');
    for (const s of [":root[data-density='comfortable'] {", ":root[data-contrast='high'] {", ":root[data-motion='reduced'] {"])
      expect(css).toContain(s);
  });
});

describe('wheel stepping', () => {
  it('is on by default and follows the setting', async () => {
    expect(wheelStepsEnabled()).toBe(true);
    const seen: boolean[] = [];
    const Probe = () => {
      seen.push(useWheelSteps());
      return null;
    };
    const root = createRoot(document.createElement('div'));
    await act(async () => root.render(createElement(Probe)));
    await act(async () => set({ 'appearance.wheelSteps': false }));
    expect(wheelStepsEnabled()).toBe(false);
    expect(seen.at(-1)).toBe(false);
    await act(async () => root.unmount());
  });
});

describe('localStorage appearance mirror', () => {
  it('applies cached appearance before UI settings load, ignores early backend catalog loads, and reconciles when catalog.ui loads', () => {
    setHostForTest(createDesktopHost({ materials: ['glass'] }));
    useSettings.setState({ loaded: false, catalog: {}, values: {} });
    storage.set(
      APPEARANCE_CACHE_KEY,
      JSON.stringify({
        theme: 'light',
        colorTheme: 'amber',
        material: 'glass',
        windowOpacity: 72,
        uiFontSize: 15,
        density: 'comfortable',
      }),
    );

    const stop = initAppearance();
    try {
      const root = document.documentElement;
      expect(root.dataset.theme).toBe('light');
      expect(root.dataset.accent).toBe('amber');
      expect(root.dataset.material).toBe('glass');
      expect(root.style.getPropertyValue('--window-opacity')).toBe('0.72');
      expect(root.style.fontSize).toBe('15px');
      expect(root.dataset.density).toBe('comfortable');

      // Backend settings loading first sets loaded=true while catalog.ui is still absent:
      // must preserve cached appearance and localStorage without flashing defaults.
      useSettings.setState({ loaded: true, catalog: { backend: { sections: [], defsRev: 1 } } });
      expect(root.dataset.theme).toBe('light');
      expect(root.dataset.accent).toBe('amber');
      expect(root.dataset.material).toBe('glass');
      expect(root.style.fontSize).toBe('15px');
      expect(root.dataset.density).toBe('comfortable');
      expect(readCachedAppearance()).toMatchObject({
        theme: 'light',
        colorTheme: 'amber',
        material: 'glass',
        uiFontSize: 15,
        density: 'comfortable',
      });

      // Once catalog.ui arrives, reconciles cleanly back to authoritative hub settings
      // (even when hub values match builtin defaults and prefs references don't change).
      useSettings.setState({
        loaded: true,
        catalog: { backend: { sections: [], defsRev: 1 }, ui: { sections: [], defsRev: 1 } },
      });
      expect(root.dataset.material).toBeUndefined();
      expect(root.dataset.density).toBeUndefined();
      expect(root.style.fontSize).toBe('13px');
      expect(readCachedAppearance()).toMatchObject({
        material: 'opaque',
        density: 'compact',
        uiFontSize: 13,
      });
    } finally {
      stop();
      setHostForTest(undefined);
      useSettings.setState({ loaded: false, catalog: {}, values: {} });
    }
  });

  it('mirrors appearance changes and degrades safely on malformed JSON or storage errors', () => {
    storage.set(APPEARANCE_CACHE_KEY, '{corrupt');
    expect(readCachedAppearance()).toBeUndefined();
    storage.set(APPEARANCE_CACHE_KEY, JSON.stringify({ theme: 'invalid', windowOpacity: 500, uiFontSize: 99 }));
    expect(readCachedAppearance()).toBeUndefined();

    const setSpy = vi.spyOn(Storage.prototype, 'setItem');
    writeCachedAppearance({
      theme: 'light',
      colorTheme: 'default',
      material: 'opaque',
      windowOpacity: 80,
      uiFontSize: 14,
      density: 'comfortable',
    });
    expect(setSpy).toHaveBeenCalledTimes(1);
    // Identical snapshot skips redundant localStorage write.
    writeCachedAppearance({
      theme: 'light',
      colorTheme: 'default',
      material: 'opaque',
      windowOpacity: 80,
      uiFontSize: 14,
      density: 'comfortable',
    });
    expect(setSpy).toHaveBeenCalledTimes(1);

    setSpy.mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    expect(() =>
      writeCachedAppearance({
        theme: 'dark',
        colorTheme: 'default',
        material: 'opaque',
        windowOpacity: 80,
        uiFontSize: 13,
        density: 'compact',
      }),
    ).not.toThrow();

    const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    expect(readCachedAppearance()).toBeUndefined();
    getSpy.mockRestore();
    setSpy.mockRestore();
  });
});
