// The portal's look, kept in this browser: the theme (System, Light or
// Dark, as the desktop app's), drawn with the design tokens by
// <html data-theme>; the system's increased contrast and reduced motion
// followed as the Mobile PWA follows them (data-contrast, data-motion,
// docs/features/24-design-tokens.md). The browser's bar takes the top bar's
// grey of the theme shown (theme-color).
import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { storage } from '../brand.ts';

export type ThemeChoice = 'system' | 'light' | 'dark';
export type Theme = 'light' | 'dark';

export const THEME_CHOICES: readonly ThemeChoice[] = ['system', 'light', 'dark'];

const media = (q: string): MediaQueryList | null =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(q) : null;

const LIGHT = '(prefers-color-scheme: light)';
const MORE_CONTRAST = '(prefers-contrast: more)';
const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

/** The theme this browser keeps ('system' when it keeps none). */
export function readThemeChoice(): ThemeChoice {
  const saved = storage.get('theme');
  return saved === 'light' || saved === 'dark' ? saved : 'system';
}

function subscribeMedia(fn: () => void): () => void {
  const lists = [LIGHT, MORE_CONTRAST, REDUCED_MOTION].map(media).filter((m): m is MediaQueryList => m !== null);
  for (const m of lists) m.addEventListener('change', fn);
  return () => {
    for (const m of lists) m.removeEventListener('change', fn);
  };
}

/** What the system asks for, as one string so it compares by value. */
const systemSnapshot = () => [LIGHT, MORE_CONTRAST, REDUCED_MOTION].map((q) => (media(q)?.matches ? '1' : '0')).join('');

/** The theme shown for a choice. */
export function resolveTheme(choice: ThemeChoice, systemLight = media(LIGHT)?.matches ?? false): Theme {
  return choice === 'system' ? (systemLight ? 'light' : 'dark') : choice;
}

interface AppearanceValue {
  choice: ThemeChoice;
  theme: Theme;
  setChoice(next: ThemeChoice): void;
}

const AppearanceContext = createContext<AppearanceValue | null>(null);

export function AppearanceProvider({ children }: { children: ReactNode }) {
  const [choice, setChoiceState] = useState<ThemeChoice>(readThemeChoice);
  const system = useSyncExternalStore(subscribeMedia, systemSnapshot, () => '000');
  const theme = resolveTheme(choice, system[0] === '1');

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    if (system[1] === '1') root.dataset.contrast = 'high';
    else delete root.dataset.contrast;
    if (system[2] === '1') root.dataset.motion = 'reduced';
    else delete root.dataset.motion;
    // The bar of the browser (and of an installed page) in the top bar's grey.
    const bar = getComputedStyle(root).getPropertyValue('--ds-color-sidebar').trim();
    if (bar) for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) meta.content = bar;
  }, [theme, system]);

  const setChoice = useCallback((next: ThemeChoice) => {
    setChoiceState(next);
    if (next === 'system') storage.remove('theme');
    else storage.set('theme', next);
  }, []);

  const value = useMemo<AppearanceValue>(() => ({ choice, theme, setChoice }), [choice, theme, setChoice]);
  return <AppearanceContext.Provider value={value}>{children}</AppearanceContext.Provider>;
}

export function useAppearance(): AppearanceValue {
  const ctx = useContext(AppearanceContext);
  if (!ctx) throw new Error('useAppearance must be used within AppearanceProvider');
  return ctx;
}
