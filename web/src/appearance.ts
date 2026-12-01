// Applies the appearance settings: light/dark theme (also sent to the hub,
// which switches VS Code windows to match), the color theme, the desktop
// app's window material and the UI font. Terminals follow
// the terminal settings themselves (components/TerminalView.tsx); the
// desktop app's shell reads the theme from the hub itself.

import { create } from 'zustand';
import { getPrefs, usePrefs, type Prefs, type TermColors } from './prefs';
import { conn } from './lib/conn';
import { addBundledFaces, monoCssFontFamily, namesBundledFont, uiCssFontFamily, type TermFontWeight } from './terminal/fonts';
import type { Display } from './term/connection';
import { accentAttribute } from './themes';
import { backgroundAlpha, materialAttribute } from './materials';

export type ThemeKind = 'dark' | 'light';

/** What terminals take from the settings. */
export interface Appearance {
  theme: ThemeKind;
  /** The resolved theme's terminal colors. */
  colors: TermColors;
  fontFamily: string;
  cjkFontFamily: string;
  fontSize: number;
  fontWeight: TermFontWeight;
  /** Rows are this many times the font's own line height. */
  lineHeight: number;
  optionIsMeta: boolean;
  boldIsBright: boolean;
  cursorStyle: 'block' | 'bar' | 'underline';
  /** The bar's and underline's thickness, CSS pixels. */
  cursorWidth: number;
  cursorBlink: boolean;
  /** How opaque the terminal's own background is drawn: below 1 while the
   * desktop app draws a see-through material behind the page. */
  backgroundAlpha: number;
}

const darkQuery = typeof matchMedia === 'undefined' ? undefined : matchMedia('(prefers-color-scheme: dark)');

/** Whether the system asks for a dark theme, which the "system" setting
 * follows. In the desktop app it is Electron's nativeTheme.themeSource,
 * which the setting itself changes (apply): after switching from "dark" to
 * "system" it turns light only once the shell has been told. Components
 * that draw with the theme (terminals) subscribe to it, as they do
 * to the settings. */
export const useSystemDark = create<{ dark: boolean }>(() => ({ dark: darkQuery?.matches ?? true }));

export function resolveTheme(pref: Prefs['theme'], systemDark = useSystemDark.getState().dark): ThemeKind {
  if (pref === 'dark' || pref === 'light') return pref;
  return systemDark ? 'dark' : 'light';
}

/** The theme kind in use, for components: it changes with the setting and,
 * for "system", with the system's theme. */
export function useThemeKind(): ThemeKind {
  const pref = usePrefs((s) => s.prefs.theme);
  const dark = useSystemDark((s) => s.dark);
  return resolveTheme(pref, dark);
}

/** A color setting as the terminal core takes it (`#rrggbb`). */
function coreColor(css: string): string | undefined {
  const m = /^#?([0-9a-f]{6})/i.exec(css.trim());
  return m ? `#${m[1].toLowerCase()}` : undefined;
}

/** The colors the terminal core answers programs with: the theme's
 * terminal colors (term/connection.ts Display). */
export function displayColors(colors: TermColors): Display {
  const out: Display = {};
  const fg = coreColor(colors.foreground);
  const bg = coreColor(colors.background);
  const cursor = coreColor(colors.cursor);
  if (fg) out.fg = fg;
  if (bg) out.bg = bg;
  if (cursor) out.cursor = cursor;
  return out;
}

/** The display of the current theme, for terminals started before a pane
 * shows them. */
export function currentDisplay(): Display {
  return displayColors(appearanceOf(getPrefs()).colors);
}

export function appearanceOf(p: Prefs): Appearance {
  const theme = resolveTheme(p.theme);
  return {
    theme,
    colors: p.colors[theme],
    fontFamily: p.termFontFamily,
    cjkFontFamily: p.termCjkFontFamily,
    fontSize: p.termFontSize,
    fontWeight: p.termFontWeight === 'medium' ? 500 : 400,
    lineHeight: p.termLineHeight,
    optionIsMeta: p.optionIsMeta,
    boldIsBright: p.boldIsBright,
    cursorStyle: p.cursorStyle,
    cursorWidth: p.cursorWidth,
    cursorBlink: p.cursorBlink,
    backgroundAlpha: backgroundAlpha(p.material, p.windowOpacity),
  };
}

/** Stable primitive key covering ONLY settings that affect terminal visual appearance.
 * TerminalView subscribes to this key so unrelated setting changes never re-render
 * terminals, flush the glyph atlas, or redraw screens. */
export function terminalAppearanceKey(p: Prefs, theme: ThemeKind): string {
  const c = p.colors[theme];
  const alpha = backgroundAlpha(p.material, p.windowOpacity);
  return [
    theme,
    c.foreground,
    c.background,
    c.cursor,
    c.selection,
    c.palette.join(','),
    p.termFontFamily,
    p.termCjkFontFamily,
    p.termFontSize,
    p.termFontWeight,
    p.termLineHeight,
    p.boldIsBright ? 1 : 0,
    p.cursorStyle,
    p.cursorWidth,
    p.cursorBlink ? 1 : 0,
    alpha,
  ].join('\0');
}

/** True when two Appearances produce identical terminal visuals (ignores optionIsMeta). */
export function sameAppearanceVisual(a: Appearance, b: Appearance): boolean {
  if (a === b) return true;
  if (
    a.theme !== b.theme ||
    a.fontFamily !== b.fontFamily ||
    a.cjkFontFamily !== b.cjkFontFamily ||
    a.fontSize !== b.fontSize ||
    a.fontWeight !== b.fontWeight ||
    a.lineHeight !== b.lineHeight ||
    a.boldIsBright !== b.boldIsBright ||
    a.cursorStyle !== b.cursorStyle ||
    a.cursorWidth !== b.cursorWidth ||
    a.cursorBlink !== b.cursorBlink ||
    a.backgroundAlpha !== b.backgroundAlpha ||
    a.colors.foreground !== b.colors.foreground ||
    a.colors.background !== b.colors.background ||
    a.colors.cursor !== b.colors.cursor ||
    a.colors.selection !== b.colors.selection ||
    a.colors.palette.length !== b.colors.palette.length
  ) {
    return false;
  }
  for (let i = 0; i < a.colors.palette.length; i++) {
    if (a.colors.palette[i] !== b.colors.palette[i]) return false;
  }
  return true;
}

/** The terminal appearance the settings ask for. */
export function currentAppearance(): Appearance {
  return appearanceOf(getPrefs());
}

function apply(p: Prefs) {
  const kind = resolveTheme(p.theme);
  const root = document.documentElement;
  root.dataset.theme = kind;
  const accent = accentAttribute(p.colorTheme);
  if (accent) root.dataset.accent = accent;
  else delete root.dataset.accent;
  // A material the desktop app draws behind the page: the page's window
  // surfaces let it through (styles/material.css), the terminals as much as
  // the opacity says (backgroundAlpha).
  const material = materialAttribute(p.material);
  if (material) {
    root.dataset.material = material;
    root.style.setProperty('--window-opacity', String(backgroundAlpha(p.material, p.windowOpacity)));
  } else {
    delete root.dataset.material;
    root.style.removeProperty('--window-opacity');
  }
  root.style.fontSize = `${p.uiFontSize}px`;
  const uiFont = uiCssFontFamily(p.uiFontFamily, p.uiCjkFontFamily);
  // The bundled family is the page's own: its faces must be there to use it.
  if (namesBundledFont(p.uiFontFamily) || namesBundledFont(p.uiCjkFontFamily)) addBundledFaces();
  if (uiFont) root.style.fontFamily = uiFont;
  else root.style.removeProperty('font-family');
  const monoFont = monoCssFontFamily(p.termFontFamily, p.termCjkFontFamily);
  if (monoFont) root.style.setProperty('--mono', monoFont);
  else root.style.removeProperty('--mono');
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', getComputedStyle(root).getPropertyValue('--bg').trim());
  conn.setTheme(kind);
}

/** Applies the current settings and follows later changes. */
export function initAppearance() {
  apply(getPrefs());
  usePrefs.subscribe((s, prev) => {
    if (s.prefs !== prev.prefs) apply(s.prefs);
  });
  useSystemDark.subscribe((s, prev) => {
    if (s.dark !== prev.dark) apply(getPrefs());
  });
  darkQuery?.addEventListener('change', (e) => useSystemDark.setState({ dark: e.matches }));
}
