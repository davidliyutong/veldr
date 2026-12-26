// What the UI reads from the settings (settings.ts), typed and named for its
// users: `usePrefs((s) => s.prefs.theme)` in components, `getPrefs()`
// elsewhere. The values are the hub's (shared by every client of the hub);
// setPref saves one there. Pure per-device state (the sidebar, the selected
// machine, transfer history) stays in the browser (state/store.ts).

import { create } from 'zustand';
import { setSetting, settingValue, useSettings, type SettingValue } from './settings';
import { schemeColors } from './schemes';
import type { TermColors } from '@workspace/terminal/vt/appearance';

/** Which way a swipe goes through its items: "standard" picks the next one
 * where a page would scroll down or right; "auto" is standard on macOS only. */
export type SwipeDirection = 'auto' | 'standard' | 'reversed';

export type { TermColors };

/** The settings each field reads. */
export const prefKeys = {
  locale: 'appearance.language',
  theme: 'appearance.theme',
  contrast: 'appearance.contrast',
  colorTheme: 'appearance.colorTheme',
  density: 'appearance.density',
  motion: 'appearance.motion',
  wheelSteps: 'appearance.wheelSteps',
  material: 'window.material',
  windowOpacity: 'window.opacity',
  uiFontSize: 'appearance.uiFontSize',
  uiFontFamily: 'appearance.uiFontFamily',
  uiCjkFontFamily: 'appearance.uiCjkFontFamily',
  termFontFamily: 'terminal.fontFamily',
  termCjkFontFamily: 'terminal.cjkFontFamily',
  termFontSize: 'terminal.fontSize',
  termFontWeight: 'terminal.fontWeight',
  termLineHeight: 'terminal.lineHeight',
  cursorStyle: 'terminal.cursorStyle',
  cursorWidth: 'terminal.cursorWidth',
  cursorBlink: 'terminal.cursorBlink',
  scrollback: 'terminal.scrollback',
  copyOnSelect: 'terminal.copyOnSelect',
  bell: 'terminal.bell',
  boldIsBright: 'terminal.boldIsBright',
  optionIsMeta: 'terminal.optionIsMeta',
  programClipboard: 'terminal.programClipboard',
  mathHover: 'terminal.mathHover',
  undoClose: 'layout.undoClose',
  wrapTabs: 'layout.wrapTabs',
  swipeTools: 'layout.swipeTools',
  swipeTabs: 'layout.swipeTabs',
  keptTerminals: 'performance.keptTerminals',
  notifySound: 'notifications.sound',
  notifySystem: 'notifications.system',
  notifyBadge: 'notifications.badge',
  notifySoundMuted: 'notifications.mutedAgents',
  notifyMobileWhenDesktop: 'notifications.mobileWhenDesktop',
} as const;

export type PrefKey = keyof typeof prefKeys;

export interface Prefs {
  locale: 'auto' | 'en' | 'zh-CN';
  theme: 'system' | 'dark' | 'light';
  /** appearance.contrast: "system" follows (prefers-contrast: more). */
  contrast: 'system' | 'standard' | 'high';
  colorTheme: string;
  /** appearance.density: the rows' height (core/sizes.ts). */
  density: 'compact' | 'comfortable';
  /** appearance.motion: "system" follows (prefers-reduced-motion: reduce). */
  motion: 'system' | 'full' | 'reduced';
  /** appearance.wheelSteps: the wheel over a closed choice steps through
   * its options (wheelStepsEnabled). */
  wheelSteps: boolean;
  /** window.material: the desktop app's windows' material (materials.ts). */
  material: string;
  /** window.opacity: how opaque, in percent, a see-through material leaves
   * the terminals' background. */
  windowOpacity: number;
  uiFontSize: number;
  uiFontFamily: string;
  uiCjkFontFamily: string;
  termFontFamily: string;
  termCjkFontFamily: string;
  termFontSize: number;
  termFontWeight: 'regular' | 'medium';
  termLineHeight: number;
  cursorStyle: 'block' | 'bar' | 'underline';
  /** The bar's and underline's thickness, CSS pixels. */
  cursorWidth: number;
  cursorBlink: boolean;
  scrollback: number;
  copyOnSelect: boolean;
  bell: 'none' | 'sound' | 'visual';
  boldIsBright: boolean;
  optionIsMeta: boolean;
  programClipboard: 'auto' | 'ask' | 'off';
  mathHover: boolean;
  /** layout.undoClose: seconds a close can be undone. */
  undoClose: number;
  /** layout.wrapTabs: the tab bar's tabs wrap onto more rows (Workspace.tsx). */
  wrapTabs: boolean;
  /** layout.swipeTools and layout.swipeTabs: which way a swipe goes (swipe.ts). */
  swipeTools: SwipeDirection;
  swipeTabs: SwipeDirection;
  /** performance.keptTerminals: terminals kept attached while not shown. */
  keptTerminals: number;
  notifySound: boolean;
  notifySystem: boolean;
  notifyBadge: boolean;
  notifySoundMuted: string[];
  notifyMobileWhenDesktop: 'suppress_active' | 'suppress_open' | 'always';
  colors: { dark: TermColors; light: TermColors };
}

/** A theme's terminal colors: its scheme's, each replaced by the user's
 * own color when one is set. */
export function colors(theme: 'dark' | 'light'): TermColors {
  const base = schemeColors(String(settingValue(`terminal.colorScheme.${theme}`) ?? 'default'), theme);
  const values = useSettings.getState().values;
  const own = <T>(name: keyof TermColors, fallback: T): T => {
    const v = values[`terminal.colors.${theme}.${name}`];
    return v && v.source !== 'default' ? (v.value as T) : fallback;
  };
  return {
    foreground: own('foreground', base.foreground),
    background: own('background', base.background),
    cursor: own('cursor', base.cursor),
    selection: own('selection', base.selection),
    palette: own('palette', base.palette),
  };
}

/** The UI's view of the current values. */
export function readPrefs(): Prefs {
  const out = {} as Record<string, unknown>;
  for (const [field, key] of Object.entries(prefKeys)) out[field] = settingValue(key);
  out.colors = { dark: colors('dark'), light: colors('light') };
  return out as unknown as Prefs;
}

interface PrefState {
  prefs: Prefs;
  /** Saves a setting; the value applies at once. */
  setPref<K extends PrefKey>(key: K, value: Prefs[K]): void;
}

export const usePrefs = create<PrefState>(() => ({
  prefs: readPrefs(),
  setPref(key, value) {
    const done = setSetting(prefKeys[key], value as SettingValue);
    // The language is read once, when the page starts.
    if (key === 'locale') void done.then((error) => !error && location.reload());
  },
}));

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a === b || (a.length === b.length && a.every((v, i) => v === b[i]));
}

function sameTermColors(a: TermColors, b: TermColors): boolean {
  return (
    a === b ||
    (a.foreground === b.foreground &&
      a.background === b.background &&
      a.cursor === b.cursor &&
      a.selection === b.selection &&
      sameStringArray(a.palette, b.palette))
  );
}

function reconcilePrefs(prev: Prefs, next: Prefs): Prefs {
  const dark = sameTermColors(prev.colors.dark, next.colors.dark) ? prev.colors.dark : next.colors.dark;
  const light = sameTermColors(prev.colors.light, next.colors.light) ? prev.colors.light : next.colors.light;
  const nextColors = dark === prev.colors.dark && light === prev.colors.light ? prev.colors : { dark, light };
  const muted =
    Array.isArray(prev.notifySoundMuted) &&
    Array.isArray(next.notifySoundMuted) &&
    sameStringArray(prev.notifySoundMuted, next.notifySoundMuted)
      ? prev.notifySoundMuted
      : next.notifySoundMuted;
  let changed = nextColors !== prev.colors || muted !== prev.notifySoundMuted;
  if (!changed) {
    for (const field of Object.keys(prefKeys) as PrefKey[]) {
      if (field === 'notifySoundMuted') continue;
      if (!Object.is(prev[field], next[field])) {
        changed = true;
        break;
      }
    }
  }
  if (!changed) return prev;
  return { ...next, notifySoundMuted: muted, colors: nextColors };
}

useSettings.subscribe((s, prev) => {
  if (s.values === prev.values) return;
  const cur = usePrefs.getState().prefs;
  const next = reconcilePrefs(cur, readPrefs());
  if (next !== cur) usePrefs.setState({ prefs: next });
});

export function getPrefs(): Prefs {
  return usePrefs.getState().prefs;
}

/** Whether the scroll wheel over a closed choice (a dropdown, a segmented
 * control, a tab strip, the rail, a scope selector) steps through its
 * options, read when the wheel turns. */
export function wheelStepsEnabled(): boolean {
  return getPrefs().wheelSteps;
}

/** wheelStepsEnabled for components: it changes with the setting. */
export function useWheelSteps(): boolean {
  return usePrefs((s) => s.prefs.wheelSteps);
}
