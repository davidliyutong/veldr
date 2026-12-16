// @state mobile-appearance | Mobile origin | preference or system appearance change | restore valid fields and use defaults for the rest | forget on site data removal | Local appearance and system theme
// @state-input browser-preferences | A private window can retain choices in memory
// @state-input system-appearance | Follow display preferences until the user chooses a theme
// The phone's appearance: light or dark, the color theme (the accent), the
// language and the terminals' text size, each the user's choice in the
// menu's Appearance page, kept on this phone (localStorage, written only when
// changed). The design tokens draw everything else
// (docs/features/24-design-tokens.md): <html data-theme data-accent> select
// them, and the status bar and the browser's bar (`theme-color`) take the
// theme's bars' grey, the page's top bar's (app/manifest.ts), dimmed as
// the backdrop dims the page while a dialog or a sheet is open.
//
// The desktop app's appearance settings (`appearance.theme`,
// `appearance.colorTheme`) are kept on each desktop's own host and reach the
// phone through no operation of its set, so the phone follows the system's
// light or dark and the default color theme until the user chooses.
import { browserStorage } from '@workspace/client-core/preferences';
import { create } from 'zustand';
import { openDialogs, watchDialogs } from '@workspace/ui/dialogClose';
import { accentAttribute, colorThemes } from '@workspace/ui/themes';
import { APP_SLUG } from '../brand.ts';
import { barColor } from './manifest.ts';

import {
  applySystemAccess,
  resolveTheme,
  systemAppearance,
  THEME_CHOICES,
  type ThemeChoice,
  type ThemeKind,
} from '@workspace/ui/appearance';
export { resolveTheme, type ThemeChoice, type ThemeKind } from '@workspace/ui/appearance';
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
    theme: pick(raw.theme, THEME_CHOICES, DEFAULT_APPEARANCE.theme),
    colorTheme,
    language: pick(raw.language, LANGUAGES, DEFAULT_APPEARANCE.language),
    terminalFont: pick(raw.terminalFont, TERMINAL_FONTS, DEFAULT_APPEARANCE.terminalFont),
  };
}

/** The choices and the system's light or dark. */
export const useAppearance = create<{ readonly appearance: Appearance; readonly systemDark: boolean }>(() => ({
  appearance: readAppearance(),
  systemDark: systemAppearance().read().dark,
}));

/** The status bar's and the browser's bar's color in a theme: the page's
 * top bar's grey (the `sidebar` token), which they continue. */
export function themeColor(kind: ThemeKind): string {
  return barColor(kind);
}

/** The backdrop under dialogs and sheets in a theme, as packages/ui/src/styles/vars.css
 * sets --backdrop: [r, g, b, alpha]. */
export const BACKDROP: Record<ThemeKind, readonly [number, number, number, number]> = {
  dark: [0, 0, 0, 0.4],
  light: [10, 10, 10, 0.38],
};

/** A #rrggbb color under a translucent one, as the page shows it. */
export function under(hex: string, [r, g, b, a]: readonly [number, number, number, number]): string {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return hex;
  const mix = (base: string, top: number) =>
    Math.round(parseInt(base, 16) * (1 - a) + top * a)
      .toString(16)
      .padStart(2, '0');
  return `#${mix(m[1]!, r)}${mix(m[2]!, g)}${mix(m[3]!, b)}`;
}

/** Sets <html data-theme data-accent> and the browser's bar for what is
 * chosen; dimmed: a dialog or a sheet is open, whose backdrop the bar takes. */
export function applyAppearance(appearance: Appearance, systemDark: boolean, doc: Document = document, dimmed = false): ThemeKind {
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
  const color = dimmed ? under(themeColor(kind), BACKDROP[kind]) : themeColor(kind);
  for (const meta of metas) meta.content = color;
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
  const apply = () => {
    const s = useAppearance.getState();
    applyAppearance(s.appearance, s.systemDark, doc, openDialogs() > 0);
  };
  const offSystem = systemAppearance().follow(({ dark, moreContrast, reducedMotion }) => {
    applySystemAccess(moreContrast, reducedMotion, doc);
    useAppearance.setState({ systemDark: dark });
  });
  apply();
  const off = useAppearance.subscribe(apply);
  const offDialogs = watchDialogs(apply);
  return () => {
    off();
    offDialogs();
    offSystem();
  };
}
