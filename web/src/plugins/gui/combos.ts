// Key combinations sent to a program window from its toolbar
// (GuiToolbar.tsx): the ones this computer or the browser takes for
// itself (Alt+Tab, the Super key, Alt+F4, Ctrl+Space switching input
// sources on macOS) and keys its keyboard may lack (Insert, Print Screen,
// the function keys on a Mac). A combination is physical keys
// (KeyboardEvent.code, keycodes.ts): its modifiers are pressed in order,
// then its key, and released in reverse. A combination typed in the menu
// ("ctrl+shift+p") is parsed by parseCombo and kept among the recent ones.

import { storage } from '../../brand';
import { t, type MessageKey } from '../../i18n';
import { xKeycode } from './keycodes';

export interface Combo {
  /** Modifier keys, in the order they are pressed. */
  mods: string[];
  /** The key pressed with them; none for modifiers alone (Super). */
  key?: string;
}

/** The modifiers' codes, in the order a combination presses them, and
 * their names. */
const MODS: [code: string, name: string][] = [
  ['ControlLeft', 'Ctrl'],
  ['AltLeft', 'Alt'],
  ['ShiftLeft', 'Shift'],
  ['MetaLeft', 'Super'],
];
const MOD_NAMES: Record<string, string> = {
  ctrl: 'ControlLeft',
  control: 'ControlLeft',
  ctl: 'ControlLeft',
  alt: 'AltLeft',
  option: 'AltLeft',
  opt: 'AltLeft',
  shift: 'ShiftLeft',
  super: 'MetaLeft',
  win: 'MetaLeft',
  windows: 'MetaLeft',
  meta: 'MetaLeft',
  cmd: 'MetaLeft',
  command: 'MetaLeft',
};

/** Keys by the names a combination may give them, and the name each is
 * shown with. */
const NAMED: [code: string, label: string, ...names: string[]][] = [
  ['Escape', 'Esc', 'esc', 'escape'],
  ['Tab', 'Tab', 'tab'],
  ['Enter', 'Enter', 'enter', 'return'],
  ['Space', 'Space', 'space', 'spacebar'],
  ['Backspace', 'Backspace', 'backspace', 'bksp'],
  ['Delete', 'Delete', 'delete', 'del'],
  ['Insert', 'Insert', 'insert', 'ins'],
  ['Home', 'Home', 'home'],
  ['End', 'End', 'end'],
  ['PageUp', 'Page Up', 'pageup', 'pgup'],
  ['PageDown', 'Page Down', 'pagedown', 'pgdn'],
  ['ArrowUp', '↑', 'up', 'arrowup', '↑'],
  ['ArrowDown', '↓', 'down', 'arrowdown', '↓'],
  ['ArrowLeft', '←', 'left', 'arrowleft', '←'],
  ['ArrowRight', '→', 'right', 'arrowright', '→'],
  ['PrintScreen', 'Print Screen', 'print', 'printscreen', 'prtsc', 'prtscr', 'sysrq'],
  ['ScrollLock', 'Scroll Lock', 'scrolllock', 'scrlk'],
  ['Pause', 'Pause', 'pause', 'break'],
  ['ContextMenu', 'Menu', 'menu', 'contextmenu', 'apps'],
  ['Minus', '-', '-', 'minus'],
  ['Equal', '=', '=', 'equal', 'equals'],
  ['BracketLeft', '[', '['],
  ['BracketRight', ']', ']'],
  ['Backslash', '\\', '\\', 'backslash'],
  ['Semicolon', ';', ';', 'semicolon'],
  ['Quote', "'", "'", 'quote'],
  ['Backquote', '`', '`', 'backquote', 'grave'],
  ['Comma', ',', ',', 'comma'],
  ['Period', '.', '.', 'period', 'dot'],
  ['Slash', '/', '/', 'slash'],
];
const BY_NAME = new Map<string, string>();
const LABEL = new Map<string, string>();
for (const [code, label, ...names] of NAMED) {
  LABEL.set(code, label);
  for (const n of names) BY_NAME.set(n, code);
}

/** The code of a key named in a combination, undefined for none. */
function keyCode(name: string): string | undefined {
  if (/^[a-z]$/.test(name)) return `Key${name.toUpperCase()}`;
  if (/^[0-9]$/.test(name)) return `Digit${name}`;
  const f = /^f([1-9]|1[0-2])$/.exec(name);
  if (f) return `F${f[1]}`;
  return BY_NAME.get(name);
}

/** The name a key is shown with. */
export function keyLabel(code: string): string {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  const mod = MODS.find(([c]) => c === code);
  if (mod) return mod[1];
  return LABEL.get(code) ?? code;
}

/** A combination as it is kept and parsed: "Ctrl+Shift+P". */
export function formatCombo(c: Combo): string {
  return [...c.mods, ...(c.key ? [c.key] : [])].map(keyLabel).join('+');
}

/** The names of keys in the user's language. */
const NAMES: Record<string, MessageKey> = {
  Escape: 'gui.key.esc',
  Tab: 'gui.key.tab',
  Enter: 'gui.key.enter',
  Space: 'gui.key.space',
  Backspace: 'gui.key.backspace',
  Delete: 'gui.key.delete',
  Insert: 'gui.key.insert',
  Home: 'gui.key.home',
  End: 'gui.key.end',
  PageUp: 'gui.key.pageUp',
  PageDown: 'gui.key.pageDown',
  PrintScreen: 'gui.key.printScreen',
  ScrollLock: 'gui.key.scrollLock',
  Pause: 'gui.key.pause',
  ContextMenu: 'gui.key.menu',
  CapsLock: 'gui.key.capsLock',
  ShiftLeft: 'gui.key.shift',
  ShiftRight: 'gui.key.shift',
  ControlLeft: 'gui.key.ctrl',
  ControlRight: 'gui.key.ctrl',
  AltLeft: 'gui.key.alt',
  AltRight: 'gui.key.alt',
  MetaLeft: 'gui.key.super',
  MetaRight: 'gui.key.super',
};

/** A key's name as the user reads it. */
export function keyName(code: string): string {
  const k = NAMES[code];
  return k ? t(k) : keyLabel(code);
}

/** A combination as the user reads it: "Ctrl+Shift+P", "Ctrl+空格". */
export function comboLabel(c: Combo): string {
  return [...c.mods, ...(c.key ? [c.key] : [])].map(keyName).join('+');
}

/** The combination text names ("ctrl+shift+p", "Alt + F4", "super"), its
 * modifiers in the order combinations press them; undefined for text that
 * is not one (an unknown key, two keys, nothing). */
export function parseCombo(text: string): Combo | undefined {
  // Names without their spaces ("Page Up").
  const parts = text
    .toLowerCase()
    .split('+')
    .map((p) => p.replace(/\s+/g, ''));
  // "ctrl++" names the key of + (and =) after a modifier.
  if (parts.length > 2 && parts.at(-1) === '' && parts.at(-2) === '') parts.splice(-2, 2, '=');
  const mods = new Set<string>();
  let key: string | undefined;
  for (const p of parts) {
    if (!p) return undefined;
    const mod = MOD_NAMES[p];
    if (mod) {
      mods.add(mod);
      continue;
    }
    const code = keyCode(p);
    if (!code || key) return undefined;
    key = code;
  }
  if (!key && mods.size === 0) return undefined;
  return { mods: MODS.map(([c]) => c).filter((c) => mods.has(c)), ...(key ? { key } : {}) };
}

/** The codes a combination presses, in order (its key last). */
export function comboCodes(c: Combo): string[] {
  return [...c.mods, ...(c.key ? [c.key] : [])].filter((code) => xKeycode(code) !== undefined);
}

export type ComboGroup = 'system' | 'function' | 'editing';

/** The combinations the menu offers, by group. */
export const PRESETS: { group: ComboGroup; combo: string }[] = [
  ...['Super', 'Alt+Tab', 'Alt+Shift+Tab', 'Alt+F4', 'Ctrl+Tab', 'Ctrl+Shift+Tab', 'Ctrl+W', 'Ctrl+Q', 'Ctrl+Space', 'Ctrl+Alt+Delete'].map(
    (combo) => ({ group: 'system' as const, combo }),
  ),
  ...Array.from({ length: 12 }, (_, i) => ({ group: 'function' as const, combo: `F${i + 1}` })),
  ...[
    'Esc',
    'Insert',
    'Delete',
    'Home',
    'End',
    'Page Up',
    'Page Down',
    'Shift+Insert',
    'Ctrl+Insert',
    'Print Screen',
    'Menu',
    'Shift+F10',
  ].map((combo) => ({ group: 'editing' as const, combo })),
];

const RECENT_KEY = 'gui.combos';
const RECENT_MAX = 8;

/** Combinations typed in the menu, the latest first. */
export function recentCombos(): string[] {
  try {
    const v = JSON.parse(storage.get(RECENT_KEY) ?? '[]') as unknown;
    if (!Array.isArray(v)) return [];
    return v.filter((x): x is string => typeof x === 'string' && !!parseCombo(x)).slice(0, RECENT_MAX);
  } catch {
    return [];
  }
}

/** Keeps a combination typed in the menu (shown as formatCombo does). */
export function rememberCombo(c: Combo) {
  const text = formatCombo(c);
  if (PRESETS.some((p) => p.combo === text)) return;
  storage.set(RECENT_KEY, JSON.stringify([text, ...recentCombos().filter((x) => x !== text)].slice(0, RECENT_MAX)));
}
