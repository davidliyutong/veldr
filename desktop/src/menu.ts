// The application menu, built from the keybindings in effect. An item of a
// command has the command's name (command.<id>, as the command palette, the
// keyboard shortcuts and tooltips name it) and shows the first single-stroke
// key the keybindings give it; chords have none, the page matches them.
// Menus and Electron's own items are titled with desktop.menu.*. The page
// tells the shell which commands cannot run now (menuState), and their
// items are disabled.
//
// On macOS the application's menu (About, Settings, Hide, Quit) comes
// first; on Windows and Linux a File menu holds Settings and Quit (Exit on
// Windows) and Help holds About.
//
// The page sees a key before the menu and cancels the keys it runs
// (renderer/src/keymap.ts), so a key runs once: on macOS the menu gets only keys
// the page leaves, while a text field, VS Code or another window has the
// keyboard. macOS offers keys without Cmd to a menu before the page, so the
// menu only shows those and leaves them to the page. On Windows and Linux
// the menu registers no key at all, only shows them: every key goes to the
// page and its terminals (Ctrl+C, Ctrl+M, Ctrl+Q are programs' keys there),
// and Chromium's text fields edit with Ctrl keys by themselves.
//
// Edit's Undo, Redo, Cut, Copy, Paste and Select All are the standard
// roles: text fields in Chromium on macOS edit with Cmd keys only through
// the menu.

import type { MenuItemConstructorOptions } from 'electron';
import { decodeEndpointParams } from '@workspace/desktop-contract';
import type { ShellKey } from '@workspace/desktop-contract/shell';
import { acceleratorKey, gestureOf, parseKeys, shiftedChar, type Stroke } from '@workspace/input/keys';
import type { Platform } from './platform';

export interface Binding {
  key: string;
  command: string;
  when: string;
}

/** A title: desktop.menu.<title> in the shell's strings. */
export type Title = { [K in ShellKey]: K extends `desktop.menu.${infer T}` ? T : never }[ShellKey];

/** A command the menu lists: command.<id> in the shell's strings. */
export type MenuCommand = { [K in ShellKey]: K extends `command.${infer C}` ? C : never }[ShellKey];

export type Role =
  | 'about'
  | 'hide'
  | 'hideOthers'
  | 'unhide'
  | 'quit'
  | 'undo'
  | 'redo'
  | 'cut'
  | 'copy'
  | 'paste'
  | 'selectAll'
  | 'minimize'
  | 'zoom'
  | 'front'
  | 'togglefullscreen';

/** An item: a command of the keybindings, one Electron implements, the
 * shell's look for an update, or a separator. */
export type Item = { command: MenuCommand } | { title: Title; role: Role } | { title: 'checkForUpdates' } | '-';

/** A menu; the Window menu is macOS's (it lists the windows). */
export type Menu = { title: Title | 'app'; items: Item[]; role?: 'windowMenu' };

/** The titles of Electron's items whose role names them otherwise. */
const roleTitles: Partial<Record<Role, Title>> = { zoom: 'zoomWindow' };

/** The menus on macOS: the application's (titled with its name), then the
 * others. */
export const menus: Menu[] = [
  {
    title: 'app',
    items: [
      { title: 'about', role: 'about' },
      { title: 'checkForUpdates' },
      '-',
      { command: 'app.settings' },
      { command: 'app.keyboardShortcuts' },
      '-',
      { title: 'hide', role: 'hide' },
      { title: 'hideOthers', role: 'hideOthers' },
      { title: 'unhide', role: 'unhide' },
      '-',
      { title: 'quit', role: 'quit' },
    ],
  },
  {
    title: 'shell',
    items: [
      { command: 'tab.new' },
      { command: 'pane.splitRight' },
      { command: 'pane.splitDown' },
      '-',
      { command: 'workspace.new' },
      { command: 'workspace.edit' },
      { command: 'workspace.close' },
      '-',
      { command: 'tab.rename' },
      { command: 'pane.close' },
      { command: 'tab.close' },
      { command: 'pane.undoClose' },
      '-',
      { command: 'app.addMachine' },
    ],
  },
  {
    title: 'edit',
    items: [
      { title: 'undo', role: 'undo' },
      { title: 'redo', role: 'redo' },
      { command: 'app.undoHistory' },
      '-',
      { title: 'cut', role: 'cut' },
      { title: 'copy', role: 'copy' },
      { title: 'paste', role: 'paste' },
      { title: 'selectAll', role: 'selectAll' },
      '-',
      { command: 'find.open' },
      { command: 'find.next' },
      { command: 'find.previous' },
    ],
  },
  {
    title: 'view',
    items: [
      { command: 'app.commandPalette' },
      { command: 'workspace.switch' },
      { command: 'app.agentAttention' },
      '-',
      { command: 'view.toggleSidebar' },
      { command: 'view.togglePanel' },
      { command: 'view.toggleDock' },
      { command: 'code.open' },
      { command: 'pane.zoom' },
      '-',
      { command: 'tab.next' },
      { command: 'tab.previous' },
      { command: 'workspace.next' },
      { command: 'workspace.previous' },
      '-',
      { command: 'pane.back' },
      { command: 'pane.forward' },
      { command: 'pane.leave' },
      { command: 'pane.focusNext' },
      { command: 'pane.focusPrevious' },
      { command: 'pane.focusLeft' },
      { command: 'pane.focusRight' },
      { command: 'pane.focusUp' },
      { command: 'pane.focusDown' },
      '-',
      { command: 'view.zoomIn' },
      { command: 'view.zoomOut' },
      { command: 'view.zoomReset' },
      '-',
      { title: 'togglefullscreen', role: 'togglefullscreen' },
    ],
  },
  {
    title: 'window',
    role: 'windowMenu',
    items: [{ title: 'minimize', role: 'minimize' }, { title: 'zoomWindow', role: 'zoom' }, '-', { title: 'front', role: 'front' }],
  },
];

/** The menus of a platform: macOS's, or on Windows and Linux File first
 * and Help last. */
export function menusFor(p: Platform): Menu[] {
  if (p === 'darwin') return menus;
  const file: Menu = {
    title: 'file',
    items: [
      { command: 'app.settings' },
      { command: 'app.keyboardShortcuts' },
      '-',
      { title: p === 'win32' ? 'exit' : 'quit', role: 'quit' },
    ],
  };
  // Zoom and Bring All to Front are macOS's.
  const window: Menu = { title: 'window', items: [{ title: 'minimize', role: 'minimize' }] };
  return [file, ...menus.slice(1, 4), window, { title: 'help', items: [{ title: 'checkForUpdates' }, { title: 'about', role: 'about' }] }];
}

/** The Electron accelerator of a single stroke and whether it holds Cmd
 * ("Super+T", "Super+}" for cmd+shift+bracketright, as macOS menus name a
 * shifted key); undefined for chords, modifier gestures and invalid keys. */
export function accelerator(key: string): { accelerator: string; cmd: boolean } | undefined {
  if (gestureOf(key)) return;
  let seq: Stroke[];
  try {
    seq = parseKeys(key);
  } catch {
    return;
  }
  if (seq.length !== 1) return;
  const s = seq[0];
  const shifted = s.shift ? shiftedChar(s.key) : undefined;
  const name = shifted === '+' ? 'Plus' : (shifted ?? acceleratorKey(s.key));
  const mods = [s.cmd && 'Super', s.ctrl && 'Control', s.alt && 'Alt', s.shift && !shifted && 'Shift'].filter(Boolean);
  return { accelerator: [...mods, name].join('+'), cmd: s.cmd };
}

/** The commands of the menu's items. */
export function menuCommands(): string[] {
  return [...new Set(menus.flatMap((m) => m.items.flatMap((it) => (it !== '-' && 'command' in it ? [it.command] : []))))];
}

/** A page's list of commands that cannot run, as the shell takes it: at
 * most 200 command ids, of which those of the menu's items count; undefined
 * for anything else. */
export function parseDisabled(value: unknown): Set<string> | undefined {
  const decoded = decodeEndpointParams('menu.setDisabled', value);
  if (!decoded.ok) return undefined;
  const known = new Set(menuCommands());
  return new Set(decoded.value.filter((v) => known.has(v)));
}

/** Keys of text fields and editors (Monaco, VS Code) on macOS: the menu
 * item shows the key, while the page takes it in terminals and app chrome
 * and editors keep it for editing (Cmd+D next match, Cmd+F/G find, Cmd+/
 * toggle comment, Cmd+Z/X/C/V/A edit). Cmd+[ and Cmd+] are not among them:
 * they only go back and forward, editors indent with Tab. */
const EDIT_KEYS: ReadonlySet<string> = new Set([
  'cmd+z',
  'cmd+shift+z',
  'cmd+x',
  'cmd+c',
  'cmd+v',
  'cmd+a',
  'cmd+d',
  'cmd+f',
  'cmd+g',
  'cmd+shift+g',
  'cmd+slash',
]);

/** The menu's template of a platform for the bindings in effect: titles
 * from text (with the application's name for {app}), commands run through
 * run, the disabled commands' items disabled. A build that has no release to
 * update from has no update and no item for it. */
export function menuTemplate(
  bindings: readonly Binding[],
  appName: string,
  text: (key: ShellKey, vars?: Record<string, string>) => string,
  run: (command: string) => MenuItemConstructorOptions['click'],
  platform: Platform,
  disabled: ReadonlySet<string> = new Set(),
  update?: () => void,
  restartWorkspace?: () => void,
): MenuItemConstructorOptions[] {
  const mac = platform === 'darwin';
  const item = (it: Item): MenuItemConstructorOptions => {
    if (it === '-') return { type: 'separator' };
    if ('role' in it)
      return {
        role: it.role,
        label: text(`desktop.menu.${roleTitles[it.role] ?? it.title}`, { app: appName }),
        ...(!mac && { registerAccelerator: false }),
      };
    if ('title' in it) return { label: text(`desktop.menu.${it.title}`), click: update };
    const bound = bindings.find((b) => b.command === it.command && accelerator(b.key));
    const key = bound && { ...accelerator(bound.key)!, binding: bound.key };
    return {
      id: it.command,
      label: text(`command.${it.command}`),
      click: run(it.command),
      enabled: !disabled.has(it.command),
      // A key an Edit item holds (cmd+z for Undo) is only shown: the page
      // takes it in a terminal, and Edit has it in text fields and VS Code.
      ...(key && { accelerator: key.accelerator, registerAccelerator: mac && key.cmd && !EDIT_KEYS.has(key.binding) }),
    };
  };
  return menusFor(platform).map(({ title, items, role }) => ({
    label: title === 'app' ? appName : text(`desktop.menu.${title}`),
    ...(mac && role && { role }),
    submenu: [
      ...items.filter((it) => update || it === '-' || !('title' in it) || it.title !== 'checkForUpdates').map(item),
      ...(title === 'window' && restartWorkspace ? [{ label: text('desktop.menu.restartWorkspace'), click: restartWorkspace }] : []),
    ],
  }));
}
