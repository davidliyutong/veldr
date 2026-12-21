// What the phone's terminals draw with (packages/terminal/src/vt/appearance.ts): the
// design tokens' terminal palette of the theme in use, whose background is
// the page's, the bundled terminal font, and the desktop app's defaults for
// the rest of the terminal settings (spec/generated/session.json); the text
// size is the phone's own (Appearance's terminal text size, or the size that
// fits a terminal another client sizes, zoomed by the user).
import registry from '../../../spec/generated/session.json';
import tokens from '../../../spec/tokens.json';
import type { Appearance, ThemeKind } from '@workspace/terminal/vt/appearance';
import type { TerminalFontSize } from '../app/appearance.ts';

/** The terminal text sizes the Appearance page offers, in CSS pixels. */
export const TERMINAL_FONT_PX: Readonly<Record<TerminalFontSize, number>> = { sm: 11, md: 13, lg: 15 };

/** The lines the emulator keeps above the screen: as many as the history
 * the phone ever asks for (HISTORY_STEPS). */
export const SCROLLBACK_LINES = 5000;

const defaults = registry.settings as Record<string, unknown>;
const setting = <T extends string | number | boolean>(name: string, fallback: T): T => {
  const v = defaults[name];
  return typeof v === typeof fallback ? (v as T) : fallback;
};

/** The terminal's appearance in a theme at a text size (CSS pixels). */
export function phoneAppearance(theme: ThemeKind, fontSize: number): Appearance {
  const cursor = setting<string>('terminal.cursorStyle', 'bar');
  return {
    theme,
    colors: tokens.terminal[theme],
    fontFamily: '',
    cjkFontFamily: '',
    fontSize,
    fontWeight: setting<string>('terminal.fontWeight', 'regular') === 'medium' ? 500 : 400,
    lineHeight: setting<number>('terminal.lineHeight', 1.05),
    optionIsMeta: setting<boolean>('terminal.optionIsMeta', false),
    boldIsBright: setting<boolean>('terminal.boldIsBright', false),
    cursorStyle: cursor === 'block' || cursor === 'underline' ? cursor : 'bar',
    cursorWidth: setting<number>('terminal.cursorWidth', 1),
    cursorBlink: setting<boolean>('terminal.cursorBlink', true),
    backgroundAlpha: 1,
  };
}
