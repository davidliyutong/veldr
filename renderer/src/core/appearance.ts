import { mainWindow } from '@workspace/ui/window';
// @state renderer-appearance | Renderer window | Settings or system change | Reapply current preferences | Drop subscriptions on disposal | Rendered desktop appearance
// @state-input system-appearance | Resolve automatic settings
// @state-input effective-settings | Apply explicit desktop overrides
import { applySystemAccess, applyThemeAttributes, resolveTheme as themeFor, systemAppearance } from '@workspace/ui/appearance';
// Applies the appearance settings: light/dark theme (also sent to the hub,
// which switches VS Code windows to match), the color theme, the desktop
// app's window material, the UI font, the density, the contrast and
// reduced motion (as <html> attributes that select tokens). Terminals follow
// the terminal settings themselves (plugins/terminals/ui/TerminalView.tsx); the
// desktop app's shell reads the theme from the hub itself.

import tokens from '../../../spec/tokens.json';
import { storage } from '@workspace/client-core/brand';
import { create } from 'zustand';
import { getPrefs, usePrefs, type Prefs } from './prefs';
import { useSettings } from './settings';
import { conn } from '../lib/conn';
import { addBundledFaces, monoCssFontFamily, namesBundledFont, uiCssFontFamily } from '@workspace/terminal/fonts';
import type { Display } from '@workspace/terminal/connection';
import { backgroundAlpha, materialAttribute } from '../platform/materials';
import { displayColors, type Appearance, type ThemeKind } from '@workspace/terminal/vt/appearance';

// What terminals draw with, and its pure helpers, are the emulator's own
// (vt/appearance.ts), which other clients give it too.
export { displayColors, sameAppearanceVisual, type Appearance, type ThemeKind } from '@workspace/terminal/vt/appearance';

const media = systemAppearance();
export const useSystemAppearance = create(media.read);

export function resolveTheme(pref: Prefs['theme'], systemDark = useSystemAppearance.getState().dark): ThemeKind {
  return themeFor(pref, systemDark);
}

/** The theme kind in use, for components: it changes with the setting and,
 * for "system", with the system's theme. */
export function useThemeKind(): ThemeKind {
  const pref = usePrefs((s) => s.prefs.theme);
  const dark = useSystemAppearance((s) => s.dark);
  return resolveTheme(pref, dark);
}

export function resolveContrast(pref: Prefs['contrast'], systemMore = useSystemAppearance.getState().moreContrast): 'standard' | 'high' {
  if (pref === 'standard' || pref === 'high') return pref;
  return systemMore ? 'high' : 'standard';
}

export function resolveMotion(pref: Prefs['motion'], systemReduced = useSystemAppearance.getState().reducedMotion): 'full' | 'reduced' {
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

interface AppliedAppearance {
  root: HTMLElement;
  kind: ThemeKind;
  colorTheme: string;
  material: string | undefined;
  windowOpacity: string;
  density: string | undefined;
  highContrast: boolean;
  reducedMotion: boolean;
  uiFontSize: string;
  uiFont: string;
  bundled: boolean;
  monoFont: string;
}

let lastApplied: AppliedAppearance | undefined;

function apply(p: Prefs) {
  const kind = resolveTheme(p.theme);
  const doc = mainWindow()?.document;
  const root = doc?.documentElement;
  if (!root) return;
  const material = materialAttribute(p.material);
  const windowOpacity = material ? String(backgroundAlpha(p.material, p.windowOpacity)) : '';
  const density = p.density === 'comfortable' ? 'comfortable' : undefined;
  const highContrast = resolveContrast(p.contrast) === 'high';
  const reducedMotion = resolveMotion(p.motion) === 'reduced';
  const uiFontSize = `${p.uiFontSize}px`;
  const uiFont = uiCssFontFamily(p.uiFontFamily, p.uiCjkFontFamily) || '';
  const bundled = namesBundledFont(p.uiFontFamily) || namesBundledFont(p.uiCjkFontFamily);
  const monoFont = monoCssFontFamily(p.termFontFamily, p.termCjkFontFamily) || '';
  const prev = lastApplied?.root === root ? lastApplied : undefined;

  if (!prev || prev.kind !== kind || prev.colorTheme !== p.colorTheme) {
    applyThemeAttributes(kind, p.colorTheme, doc);
  }
  // A material the desktop app draws behind the page: the page's window
  // surfaces let it through (styles/material.css), the terminals as much as
  // the opacity says (backgroundAlpha).
  if (!prev || prev.material !== material || prev.windowOpacity !== windowOpacity) {
    if (material) {
      root.dataset.material = material;
      root.style.setProperty('--window-opacity', windowOpacity);
    } else {
      delete root.dataset.material;
      root.style.removeProperty('--window-opacity');
    }
  }
  // What the base tokens are without an attribute: compact rows, standard
  // contrast, full motion (tokens.css).
  if (!prev || prev.density !== density) setData(root, 'density', density);
  if (!prev || prev.highContrast !== highContrast || prev.reducedMotion !== reducedMotion) {
    applySystemAccess(highContrast, reducedMotion);
  }
  if (!prev || prev.uiFontSize !== uiFontSize) root.style.fontSize = uiFontSize;
  // The bundled family is the page's own: its faces must be there to use it.
  if (bundled && (!prev || !prev.bundled)) addBundledFaces();
  if (!prev || prev.uiFont !== uiFont) {
    if (uiFont) root.style.fontFamily = uiFont;
    else root.style.removeProperty('font-family');
  }
  if (!prev || prev.monoFont !== monoFont) {
    if (monoFont) root.style.setProperty('--mono', monoFont);
    else root.style.removeProperty('--mono');
  }
  if (!prev || prev.kind !== kind) {
    doc.querySelector('meta[name="theme-color"]')?.setAttribute('content', tokens.color.background[kind]);
    conn.setTheme(kind);
  }
  lastApplied = {
    root,
    kind,
    colorTheme: p.colorTheme,
    material,
    windowOpacity,
    density,
    highContrast,
    reducedMotion,
    uiFontSize,
    uiFont,
    bundled,
    monoFont,
  };
}

/** Storage key (prefixed with `<slug>.` via brand storage) for the synchronous
 * cold-start appearance mirror read by initAppearance() before hub settings load. */
export const APPEARANCE_CACHE_KEY = 'appearance';

export interface AppearanceCache {
  theme: Prefs['theme'];
  colorTheme: string;
  material: string;
  windowOpacity: number;
  uiFontSize: number;
  density: Prefs['density'];
}

const MIRRORED_SETTING_KEYS = [
  'appearance.theme',
  'appearance.colorTheme',
  'window.material',
  'window.opacity',
  'appearance.uiFontSize',
  'appearance.density',
] as const;

const MATERIAL_RE = /^[a-zA-Z0-9]{1,32}$/;

/** Reads and validates the synchronous appearance mirror from localStorage.
 * Guarded against malformed JSON and storage access failures. */
export function readCachedAppearance(): Partial<AppearanceCache> | undefined {
  let raw: string | null;
  try {
    raw = storage.get(APPEARANCE_CACHE_KEY);
  } catch {
    return undefined;
  }
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const rec = parsed as Record<string, unknown>;
  const out: Partial<AppearanceCache> = {};
  if (rec.theme === 'system' || rec.theme === 'dark' || rec.theme === 'light') out.theme = rec.theme;
  if (typeof rec.colorTheme === 'string' && rec.colorTheme.length <= 64) out.colorTheme = rec.colorTheme;
  if (typeof rec.material === 'string' && MATERIAL_RE.test(rec.material)) out.material = rec.material;
  if (typeof rec.windowOpacity === 'number' && Number.isFinite(rec.windowOpacity) && rec.windowOpacity >= 0 && rec.windowOpacity <= 100) {
    out.windowOpacity = rec.windowOpacity;
  }
  if (typeof rec.uiFontSize === 'number' && Number.isFinite(rec.uiFontSize) && rec.uiFontSize >= 11 && rec.uiFontSize <= 20) {
    out.uiFontSize = rec.uiFontSize;
  }
  if (rec.density === 'compact' || rec.density === 'comfortable') out.density = rec.density;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Mirrors key visual appearance settings to localStorage so the next cold
 * start applies the exact theme, material, opacity, font size, and density
 * synchronously in initAppearance() without inline scripts. */
export function writeCachedAppearance(p: Pick<Prefs, keyof AppearanceCache>): void {
  const snapshot: AppearanceCache = {
    theme: p.theme,
    colorTheme: p.colorTheme,
    material: p.material,
    windowOpacity: p.windowOpacity,
    uiFontSize: p.uiFontSize,
    density: p.density,
  };
  try {
    const serialized = JSON.stringify(snapshot);
    if (storage.get(APPEARANCE_CACHE_KEY) === serialized) return;
    storage.set(APPEARANCE_CACHE_KEY, serialized);
  } catch {
    // Storage unavailable (private mode or quota).
  }
}

function hasAuthoritativeSettings(): boolean {
  const state = useSettings.getState();
  if (state.catalog.ui) return true;
  return MIRRORED_SETTING_KEYS.some((key) => {
    const row = state.values[key];
    return row !== undefined && row.source !== 'default';
  });
}

/** Applies the current settings (seeded synchronously from the localStorage
 * mirror before hub settings arrive) and follows later changes. */
export function initAppearance() {
  lastApplied = undefined;
  const offMedia = media.follow(useSystemAppearance.setState);
  let cached = hasAuthoritativeSettings() ? undefined : readCachedAppearance();
  const effective = () => (cached ? { ...getPrefs(), ...cached } : getPrefs());
  apply(effective());
  if (!cached && hasAuthoritativeSettings()) writeCachedAppearance(getPrefs());
  const offPrefs = usePrefs.subscribe((s, prev) => {
    if (s.prefs !== prev.prefs) {
      if (hasAuthoritativeSettings()) {
        cached = undefined;
        apply(s.prefs);
        writeCachedAppearance(s.prefs);
      } else {
        apply(effective());
      }
    }
  });
  const offSettings = useSettings.subscribe((s, prev) => {
    if (Boolean(s.catalog.ui) && !prev.catalog.ui) {
      cached = undefined;
      const prefs = getPrefs();
      apply(prefs);
      writeCachedAppearance(prefs);
    }
  });
  const offSystem = useSystemAppearance.subscribe(() => apply(effective()));
  return () => {
    offSystem();
    offSettings();
    offPrefs();
    offMedia();
    lastApplied = undefined;
  };
}
