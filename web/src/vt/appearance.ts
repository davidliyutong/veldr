// What a terminal's pane (vt/pane.ts) draws with: colors, font, cursor and
// opacity, as a client gives them. The desktop app's come from its settings
// (appearance.ts appearanceOf), the Mobile PWA's from the design tokens and
// its own choices; nothing here reads either.

import type { Display } from '../term/connection';
import type { TermFontWeight } from '../terminal/fonts';

export type ThemeKind = 'dark' | 'light';

/** A theme's terminal colors: the 16 ANSI colors are black to white, then
 * their bright variants. */
export interface TermColors {
  foreground: string;
  background: string;
  cursor: string;
  selection: string;
  palette: string[];
}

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
