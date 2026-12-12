// Applies the appearance settings: light/dark theme (also sent to the hub,
// which switches VS Code windows to match), the color theme, the desktop
// app's window material, the UI font, the density, the contrast and
// reduced motion (as <html> attributes that select tokens). Terminals follow
// the terminal settings themselves (components/TerminalView.tsx); the
// desktop app's shell reads the theme from the hub itself.

import { create } from 'zustand';
import { getPrefs, usePrefs, type Prefs } from './prefs';
import { conn } from './lib/conn';
import { addBundledFaces, monoCssFontFamily, namesBundledFont, uiCssFontFamily } from './terminal/fonts';
import type { Display } from './term/connection';
import { accentAttribute } from './themes';
import { backgroundAlpha, materialAttribute } from './materials';
import { displayColors, type Appearance, type ThemeKind } from './vt/appearance';

// What terminals draw with, and its pure helpers, are the emulator's own
// (vt/appearance.ts), which other clients give it too.
export { displayColors, sameAppearanceVisual, type Appearance, type ThemeKind } from './vt/appearance';

const query = (q: string) => (typeof matchMedia === 'undefined' ? undefined : matchMedia(q));
const darkQuery = query('(prefers-color-scheme: dark)');
const contrastQuery = query('(prefers-contrast: more)');
const motionQuery = query('(prefers-reduced-motion: reduce)');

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

/** Whether the system asks for more contrast and for reduced motion, which
 * the "system" values of the contrast and motion settings follow. */
export const useSystemAccess = create<{ moreContrast: boolean; reducedMotion: boolean }>(() => ({
  moreContrast: contrastQuery?.matches ?? false,
  reducedMotion: motionQuery?.matches ?? false,
}));

export function resolveContrast(pref: Prefs['contrast'], systemMore = useSystemAccess.getState().moreContrast): 'standard' | 'high' {
  if (pref === 'standard' || pref === 'high') return pref;
  return systemMore ? 'high' : 'standard';
}

export function resolveMotion(pref: Prefs['motion'], systemReduced = useSystemAccess.getState().reducedMotion): 'full' | 'reduced' {
  if (pref === 'full' || pref === 'reduced') return pref;
  return systemReduced ? 'reduced' : 'full';
}

/** Sets <html data-name>, or removes it without a value. */
function setData(root: HTMLElement, name: string, value: string | undefined) {
  if (value) root.dataset[name] = value;
  else delete root.dataset[name];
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
  // What the base tokens are without an attribute: compact rows, standard
  // contrast, full motion (tokens.css).
  setData(root, 'density', p.density === 'comfortable' ? 'comfortable' : undefined);
  setData(root, 'contrast', resolveContrast(p.contrast) === 'high' ? 'high' : undefined);
  setData(root, 'motion', resolveMotion(p.motion) === 'reduced' ? 'reduced' : undefined);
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
  useSystemAccess.subscribe((s, prev) => {
    if (s.moreContrast !== prev.moreContrast || s.reducedMotion !== prev.reducedMotion) apply(getPrefs());
  });
  darkQuery?.addEventListener('change', (e) => useSystemDark.setState({ dark: e.matches }));
  contrastQuery?.addEventListener('change', (e) => useSystemAccess.setState({ moreContrast: e.matches }));
  motionQuery?.addEventListener('change', (e) => useSystemAccess.setState({ reducedMotion: e.matches }));
}
