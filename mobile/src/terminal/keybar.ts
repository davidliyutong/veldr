// The keys over the phone's keyboard (ui/KeyBar.tsx), as data: a fixed first
// row and pages of a second one, each key the key events a keyboard would
// send for it, which the terminal's encoder (web/src/vt/input.ts keyInput,
// then libghostty-vt) turns into the bytes the program's modes ask for. No
// key carries bytes of its own; web/src/__tests__/testdata/vt-keys.json pins
// what each one sends, and mobile/src/__tests__/keybar.test.ts checks every
// key here against it. A later version can let the user arrange them.
import type { MessageKey } from '../i18n/index.ts';

/** A modifier the bar holds for the next key (or until released). */
export type Modifier = 'ctrl' | 'alt' | 'shift';

/** A key event as a keyboard sends it: what keyInput reads of one. */
export interface BarKeyEvent {
  readonly key: string;
  readonly code: string;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
}

/** The icons a key can show instead of a label (lucide's). */
export type BarIcon = 'left' | 'down' | 'up' | 'right' | 'hideKeyboard' | 'paste';

interface BarKeyBase {
  readonly id: string;
  /** What the key shows; absent: its icon. */
  readonly label?: string;
  readonly icon?: BarIcon;
  /** What a screen reader says (the key's name). */
  readonly aria: MessageKey;
}

/** A key that sends key events, in order. */
export interface BarSendKey extends BarKeyBase {
  readonly kind: 'key';
  readonly events: readonly BarKeyEvent[];
  /** Held, it repeats, as a keyboard's key does. */
  readonly repeat?: boolean;
}

/** A modifier held on screen: once for the next key, or locked. */
export interface BarModifierKey extends BarKeyBase {
  readonly kind: 'modifier';
  readonly mod: Modifier;
}

/** A key that does something of the page's: paste the clipboard, close
 * the keyboard. */
export interface BarActionKey extends BarKeyBase {
  readonly kind: 'action';
  readonly action: 'paste' | 'hideKeyboard';
}

export type BarKey = BarSendKey | BarModifierKey | BarActionKey;

/** A page of the second row. */
export interface BarPage {
  readonly id: string;
  /** Its name, for the page indicator and a screen reader. */
  readonly label: MessageKey;
  readonly keys: readonly BarKey[];
}

const ev = (key: string, code: string, mods: Omit<BarKeyEvent, 'key' | 'code'> = {}): BarKeyEvent => ({ key, code, ...mods });

const send = (id: string, label: string | undefined, events: readonly BarKeyEvent[], extra: Partial<BarSendKey> = {}): BarSendKey => ({
  id,
  kind: 'key',
  ...(label !== undefined ? { label } : {}),
  aria: `terminal.key.${id}` as MessageKey,
  events,
  ...extra,
});

const ESC = ev('Escape', 'Escape');

/** Ctrl and a letter, as `^C` shows it. */
const ctrl = (letter: string) =>
  send(`ctrl-${letter}`, `^${letter.toUpperCase()}`, [ev(letter, `Key${letter.toUpperCase()}`, { ctrlKey: true })]);

/** A character of a US layout's key, shifted or not. */
const char = (id: string, ch: string, code: string, shiftKey = false) => send(id, ch, [ev(ch, code, shiftKey ? { shiftKey } : {})]);

/** The first row, always shown. */
export const FIXED_ROW: readonly BarKey[] = [
  send('esc', 'Esc', [ESC]),
  send('tab', 'Tab', [ev('Tab', 'Tab')]),
  { id: 'ctrl', kind: 'modifier', mod: 'ctrl', label: 'Ctrl', aria: 'terminal.key.ctrl' },
  { id: 'alt', kind: 'modifier', mod: 'alt', label: 'Alt', aria: 'terminal.key.alt' },
  { id: 'shift', kind: 'modifier', mod: 'shift', label: 'Shift', aria: 'terminal.key.shift' },
  send('left', undefined, [ev('ArrowLeft', 'ArrowLeft')], { icon: 'left', repeat: true }),
  send('down', undefined, [ev('ArrowDown', 'ArrowDown')], { icon: 'down', repeat: true }),
  send('up', undefined, [ev('ArrowUp', 'ArrowUp')], { icon: 'up', repeat: true }),
  send('right', undefined, [ev('ArrowRight', 'ArrowRight')], { icon: 'right', repeat: true }),
  { id: 'hideKeyboard', kind: 'action', action: 'hideKeyboard', icon: 'hideKeyboard', aria: 'terminal.key.hideKeyboard' },
];

/** The second row's pages, swiped through. A page of ten keys fits the
 * screen when each label fits a key of the first row (ui/terminal.css
 * `--key-w`): Shift+Tab is ⇧⇥, as ⇧Tab would push the tenth past the edge. */
export const PAGES: readonly BarPage[] = [
  {
    id: 'combos',
    label: 'terminal.keys.combos',
    keys: [...['c', 'd', 'z', 'r', 'l', 'a', 'e', 'w', 'u'].map(ctrl), send('shift-tab', '⇧⇥', [ev('Tab', 'Tab', { shiftKey: true })])],
  },
  {
    id: 'navigation',
    label: 'terminal.keys.navigation',
    keys: [
      send('home', 'Home', [ev('Home', 'Home')]),
      send('end', 'End', [ev('End', 'End')]),
      send('pgup', 'PgUp', [ev('PageUp', 'PageUp')], { repeat: true }),
      send('pgdn', 'PgDn', [ev('PageDown', 'PageDown')], { repeat: true }),
      send('ins', 'Ins', [ev('Insert', 'Insert')]),
      send('del', 'Del', [ev('Delete', 'Delete')], { repeat: true }),
    ],
  },
  {
    id: 'symbols',
    label: 'terminal.keys.symbols',
    keys: [
      char('pipe', '|', 'Backslash', true),
      char('tilde', '~', 'Backquote', true),
      char('slash', '/', 'Slash'),
      char('backslash', '\\', 'Backslash'),
      char('minus', '-', 'Minus'),
      char('underscore', '_', 'Minus', true),
      char('backtick', '`', 'Backquote'),
      char('quote', "'", 'Quote'),
      char('dquote', '"', 'Quote', true),
      char('colon', ':', 'Semicolon', true),
      char('semicolon', ';', 'Semicolon'),
      char('lt', '<', 'Comma', true),
      char('gt', '>', 'Period', true),
      char('lbrace', '{', 'BracketLeft', true),
      char('rbrace', '}', 'BracketRight', true),
      char('lbracket', '[', 'BracketLeft'),
      char('rbracket', ']', 'BracketRight'),
      char('lparen', '(', 'Digit9', true),
      char('rparen', ')', 'Digit0', true),
      char('dollar', '$', 'Digit4', true),
      char('amp', '&', 'Digit7', true),
      char('star', '*', 'Digit8', true),
      char('equals', '=', 'Equal'),
    ],
  },
  {
    id: 'agent',
    label: 'terminal.keys.agent',
    keys: [
      char('y', 'y', 'KeyY'),
      char('n', 'n', 'KeyN'),
      char('1', '1', 'Digit1'),
      char('2', '2', 'Digit2'),
      char('3', '3', 'Digit3'),
      send('esc-esc', 'Esc Esc', [ESC, ESC]),
      send('enter', '⏎', [ev('Enter', 'Enter')]),
      { id: 'paste', kind: 'action', action: 'paste', icon: 'paste', aria: 'terminal.key.paste' },
    ],
  },
];

/** Every key of the bar. */
export const ALL_KEYS: readonly BarKey[] = [...FIXED_ROW, ...PAGES.flatMap((p) => p.keys)];
