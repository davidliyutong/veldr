// The phone's appearance: light or dark, the color theme (the accent), the
// language and the terminals' text size, each the user's choice in the
// menu's Appearance page, kept on this phone (localStorage, written only when
// changed). The design tokens draw everything else
// (docs/features/24-design-tokens.md): <html data-theme data-accent> select
// them, and the status bar and the browser's bar (`theme-color`) take the
// theme's bars' grey, the page's top bar's (app/manifest.ts).
//
// The desktop app's appearance settings (`appearance.theme`,
// `appearance.colorTheme`) are kept on each desktop's own host and reach the
// phone through no operation of its set, so the phone follows the system's
// light or dark and the default color theme until the user chooses.
import { create } from 'zustand';
import { accentAttribute, colorThemes } from '../../../web/src/themes.ts';
import { APP_SLUG } from '../brand.ts';
import { barColor } from './manifest.ts';

export type ThemeChoice = 'system' | 'light' | 'dark';
export type ThemeKind = 'dark' | 'light';
export type LanguageChoice = 'auto' | 'en' | 'zh-CN';
export type TerminalFontSize = 'sm' | 'md' | 'lg';

export interface Appearance {
  readonly theme: ThemeChoice;
  /** A color theme's id; null: the default. */
  readonly colorTheme: string | null;
  readonly language: LanguageChoice;
  readonly terminalFont: TerminalFontSize;
}

export const DEFAULT_APPEARANCE: Appearance = { theme: 'system', colorTheme: null, language: 'auto', terminalFont: 'md' };

/** Where the choices are kept on this phone. */
export const APPEARANCE_KEY = `${APP_SLUG}.mobile.appearance`;

const THEMES: readonly ThemeChoice[] = ['system', 'light', 'dark'];
const LANGUAGES: readonly LanguageChoice[] = ['auto', 'en', 'zh-CN'];
const TERMINAL_FONTS: readonly TerminalFontSize[] = ['sm', 'md', 'lg'];

const pick = <T extends string>(v: unknown, of: readonly T[], fallback: T): T => (of.includes(v as T) ? (v as T) : fallback);

/** The choices as kept, each unknown one its default. */
export function readAppearance(storage: Pick<Storage, 'getItem'> | null = browserStorage()): Appearance {
  let raw: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(APPEARANCE_KEY) ?? '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
  } catch {
    // unreadable: the defaults
  }
  const colorTheme = typeof raw.colorTheme === 'string' && colorThemes.some((c) => c.id === raw.colorTheme) ? raw.colorTheme : null;
  return {
    theme: pick(raw.theme, THEMES, DEFAULT_APPEARANCE.theme),
    colorTheme,
    language: pick(raw.language, LANGUAGES, DEFAULT_APPEARANCE.language),
    terminalFont: pick(raw.terminalFont, TERMINAL_FONTS, DEFAULT_APPEARANCE.terminalFont),
  };
}

function browserStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

const darkQuery = (): MediaQueryList | null =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;

/** The choices and the system's light or dark. */
export const useAppearance = create<{ readonly appearance: Appearance; readonly systemDark: boolean }>(() => ({
  appearance: readAppearance(),
  systemDark: darkQuery()?.matches ?? true,
}));

/** Light or dark: the choice, else the system's. */
export function resolveTheme(choice: ThemeChoice, systemDark: boolean): ThemeKind {
  return choice === 'system' ? (systemDark ? 'dark' : 'light') : choice;
}

/** The status bar's and the browser's bar's color in a theme: the page's
 * top bar's grey (the `sidebar` token), which they continue. */
export function themeColor(kind: ThemeKind): string {
  return barColor(kind);
}

/** Sets <html data-theme data-accent> and the browser's bar for what is chosen. */
export function applyAppearance(appearance: Appearance, systemDark: boolean, doc: Document = document): ThemeKind {
  const kind = resolveTheme(appearance.theme, systemDark);
  const root = doc.documentElement;
  root.dataset.theme = kind;
  const accent = accentAttribute(appearance.colorTheme ?? undefined);
  if (accent) root.dataset.accent = accent;
  else delete root.dataset.accent;
  // index.html has one per color scheme for the first paint; the theme in
  // use (the user's choice, which may differ from the system's) sets each.
  const metas = Array.from(doc.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'));
  if (metas.length === 0) {
    const meta = doc.createElement('meta');
    meta.name = 'theme-color';
    doc.head.appendChild(meta);
    metas.push(meta);
  }
  for (const meta of metas) meta.content = themeColor(kind);
  return kind;
}

/** Changes a choice: kept on this phone and applied at once. */
export function setAppearance(patch: Partial<Appearance>, storage: Pick<Storage, 'setItem'> | null = browserStorage()): Appearance {
  const next = { ...useAppearance.getState().appearance, ...patch };
  useAppearance.setState({ appearance: next });
  try {
    storage?.setItem(APPEARANCE_KEY, JSON.stringify(next));
  } catch {
    // a private window without storage: the choice holds until the page goes
  }
  return next;
}

/** Applies the choices now and on every change, of a choice or of the
 * system's light or dark; returns the stop. */
export function startAppearance(doc: Document = document): () => void {
  const query = darkQuery();
  const apply = () => {
    const s = useAppearance.getState();
    applyAppearance(s.appearance, s.systemDark, doc);
  };
  const onSystem = (e: MediaQueryListEvent) => useAppearance.setState({ systemDark: e.matches });
  if (query) useAppearance.setState({ systemDark: query.matches });
  apply();
  const off = useAppearance.subscribe(apply);
  query?.addEventListener?.('change', onSystem);
  return () => {
    off();
    query?.removeEventListener?.('change', onSystem);
  };
}
