// @state portal-appearance | Browser origin | Theme selection | Read the saved choice on mount | Forget on site data removal | Portal theme override
// @state-input system-appearance | Update the portal and browser bars on a system change
import { applySystemAccess, resolveTheme, systemAppearance, type ThemeChoice, type ThemeKind as Theme } from '@workspace/ui/appearance';
export { resolveTheme, THEME_CHOICES, type ThemeChoice, type ThemeKind as Theme } from '@workspace/ui/appearance';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { storage } from '../brand.ts';

/** The theme this browser keeps ('system' when it keeps none). */
export function readThemeChoice(): ThemeChoice {
  const saved = storage.get('theme');
  return saved === 'light' || saved === 'dark' ? saved : 'system';
}

interface AppearanceValue {
  choice: ThemeChoice;
  theme: Theme;
  setChoice(next: ThemeChoice): void;
}

const AppearanceContext = createContext<AppearanceValue | null>(null);

export function AppearanceProvider({ children }: { children: ReactNode }) {
  const [choice, setChoiceState] = useState<ThemeChoice>(readThemeChoice);
  const media = useMemo(systemAppearance, []);
  const [system, setSystem] = useState(media.read);
  useEffect(() => media.follow(setSystem), [media]);
  const theme = resolveTheme(choice, system.dark);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    applySystemAccess(system.moreContrast, system.reducedMotion);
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
