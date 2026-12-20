// The commands keys can run, with their default keys per platform. Labels
// are not here: the UIs translate command.<id> and command.section.<id>.

import { gestureOf, normalize } from './keys.ts';

import { WHENS, PLATFORMS } from '#shared/plugins/manifest.ts';
export { WHENS, PLATFORMS };
export type When = (typeof WHENS)[number];
export type Platform = (typeof PLATFORMS)[number];

/** Groups commands on the keyboard shortcuts page. */
export interface Section {
  id: string;
  order: number;
}

/** A command's default key, on platforms (empty: all). */
export interface Default {
  key: string;
  platforms: readonly Platform[];
}

/** Something a key can run. */
export interface Command {
  id: string;
  section: string;
  when: When;
  defaults: readonly Default[];
  /** A command held down (push-to-talk): its keys may also be a
   * modifier gesture (keys.ts), "alt" held alone or "alt alt" tapped twice. */
  gestures?: boolean;
}

/** The keyboard page's sections, in order. */
export const coreSections: readonly Section[] = [
  { id: 'app', order: 10 },
  { id: 'workspace', order: 20 },
  { id: 'tab', order: 30 },
  { id: 'pane', order: 40 },
  { id: 'view', order: 50 },
  { id: 'find', order: 60 },
];

export function assembleSections(additions: readonly Section[]): Section[] {
  const sections = [...coreSections, ...additions];
  if (new Set(sections.map((s) => s.id)).size !== sections.length) throw Error('duplicate keyboard section');
  return sections.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
}

const macApp: Platform[] = ['mac'];
const winApp: Platform[] = ['windows'];
const linuxApp: Platform[] = ['linux'];
const winLinuxApp: Platform[] = ['windows', 'linux'];

const on = (platforms: readonly Platform[], key: string): Default => ({ key, platforms });

const cmd = (id: string, section: string, ...defaults: Default[]): Command => ({ id, section, when: 'terminal', defaults });

/** A command that does not run while a terminal has the keyboard. */
const editor = (id: string, section: string, ...defaults: Default[]): Command => ({ id, section, when: 'editor', defaults });

/** A command that also runs while a dialog has the keyboard. */
const always = (id: string, section: string, ...defaults: Default[]): Command => ({ id, section, when: 'always', defaults });

/** Every command, with the desktop app's direct shortcuts as defaults: on
 * macOS the Cmd keys of Terminal.app, iTerm, Chrome and VS Code (Cmd+T,
 * Cmd+1…9, Cmd+Option+arrows, Cmd+Shift+Enter…); on Windows and Linux
 * Ctrl+Shift keys (as terminal emulators use, since Ctrl+W is a key of
 * shells; New Tab's Ctrl+T is a browser's, below), Ctrl+Tab and Alt with a digit (as GNOME Terminal,
 * Konsole and Windows Terminal switch tabs), platform-native splits and
 * workspace switches (Alt+Shift++/Alt+Shift+- on Windows Terminal;
 * Ctrl+Shift+D/O and Ctrl+Alt+Up/Down on Linux), Alt+Left/Right for pane
 * history navigation, and Ctrl with +, - or 0 for the zoom. Ctrl+B escapes
 * focus from the active editor or VS Code pane to its pane header on every
 * platform (and returns focus when already there), but is left to the
 * program of a terminal that has the keyboard; no other default is a
 * chord, Ctrl or Alt with a letter alone, or a function key (Option/Alt held
 * alone, push-to-talk's gesture, leaves every key to the terminal). Browsers get
 * only keys they leave to pages: find, the command palette on macOS (Cmd+K;
 * Cmd+Shift+P opens a private window in Firefox, as Ctrl+Shift+P does
 * elsewhere, where no key is left for it and the status bar opens it), the
 * keyboard shortcuts and Ctrl+B focus escape. A command without a key runs
 * from the menus, the command palette or its button, and the user can bind
 * any key or chord to it. */
const core: readonly Command[] = [
  cmd('app.commandPalette', 'app', on(macApp, 'cmd+shift+p'), on(winLinuxApp, 'ctrl+shift+p')),
  cmd('app.keyboardShortcuts', 'app', on(macApp, 'cmd+slash'), on(winLinuxApp, 'ctrl+shift+slash')),
  cmd('app.settings', 'app', on(macApp, 'cmd+comma'), on(winLinuxApp, 'ctrl+comma')),
  cmd('app.agentAttention', 'app', on(macApp, 'cmd+shift+a'), on(winLinuxApp, 'ctrl+shift+a')),
  // The window's undo history (packages/ui/src/ui/undoHistory.ts): the newest of the
  // app's own actions that can still be undone (a closing, a move, a bulk
  // action, a removal). Not while a terminal has the keyboard (Ctrl+Z is
  // the program's suspend), and the page leaves the key to fields and
  // editors, which undo their own text.
  editor('app.undo', 'app', on(macApp, 'cmd+z'), on(winLinuxApp, 'ctrl+z')),
  cmd('app.undoHistory', 'app'),
  cmd('workspace.switch', 'workspace', on(macApp, 'cmd+p'), on(winLinuxApp, 'ctrl+shift+k')),
  cmd('workspace.next', 'workspace', on(macApp, 'cmd+ctrl+down'), on(winApp, 'ctrl+shift+pagedown'), on(linuxApp, 'ctrl+alt+down')),
  cmd('workspace.previous', 'workspace', on(macApp, 'cmd+ctrl+up'), on(winApp, 'ctrl+shift+pageup'), on(linuxApp, 'ctrl+alt+up')),
  cmd('workspace.new', 'workspace', on(macApp, 'cmd+n'), on(winLinuxApp, 'ctrl+shift+n')),
  cmd('workspace.edit', 'workspace'),
  cmd('workspace.mute', 'workspace'),
  cmd('workspace.unmute', 'workspace'),
  cmd('workspace.close', 'workspace'),
  // Every other workspace of the machine, asking once as Close Workspace
  // does.
  cmd('workspace.closeOthers', 'workspace'),

  // Browsers' keys on every system: ctrl+t is then no shell's (readline's
  // transpose, fzf's file search) in the desktop app on Windows and Linux.
  cmd('tab.new', 'tab', on(macApp, 'cmd+t'), on(winLinuxApp, 'ctrl+t')),
  cmd('tab.rename', 'tab'),
  cmd(
    'tab.next',
    'tab',
    on(macApp, 'cmd+shift+bracketright'),
    on(macApp, 'ctrl+tab'),
    on(winApp, 'ctrl+tab'),
    on(linuxApp, 'ctrl+tab'),
    on(linuxApp, 'ctrl+pagedown'),
  ),
  cmd(
    'tab.previous',
    'tab',
    on(macApp, 'cmd+shift+bracketleft'),
    on(macApp, 'ctrl+shift+tab'),
    on(winApp, 'ctrl+shift+tab'),
    on(linuxApp, 'ctrl+shift+tab'),
    on(linuxApp, 'ctrl+pageup'),
  ),
  // Cmd+1…8 select a tab and Cmd+9 the last one, as in browsers.
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => cmd(`tab.select${i}`, 'tab', on(macApp, `cmd+${i}`), on(winLinuxApp, `alt+${i}`))),
  cmd('tab.close', 'tab', on(macApp, 'cmd+shift+w'), on(winLinuxApp, 'ctrl+shift+w')),
  // As browsers offer them; at once, with one Undo, as Close Tab.
  cmd('tab.closeOthers', 'tab'),
  cmd('tab.closeRight', 'tab'),
  // Closes tabs selected together via Shift+Click or Cmd/Ctrl+Click (one Undo).
  cmd('tab.closeSelected', 'tab'),
  // Pinned tabs stay first and Close Others and Close to the Right leave
  // them; as VS Code and browsers offer, without a key.
  cmd('tab.pin', 'tab'),
  cmd('tab.unpin', 'tab'),
  cmd('tab.mute', 'tab'),
  cmd('tab.unmute', 'tab'),
  cmd('pane.splitRight', 'pane', on(macApp, 'cmd+d'), on(winApp, 'alt+shift+equal'), on(linuxApp, 'ctrl+shift+d')),
  cmd('pane.splitDown', 'pane', on(macApp, 'cmd+shift+d'), on(winApp, 'alt+shift+minus'), on(linuxApp, 'ctrl+shift+o')),
  cmd('pane.close', 'pane', on(macApp, 'cmd+w')),
  cmd('pane.zoom', 'pane', on(macApp, 'cmd+shift+enter'), on(winLinuxApp, 'ctrl+shift+enter')),
  // Switches focus between the active pane (an editor, a VS Code pane) and
  // its header so app shortcuts run without the editor's interception. Not
  // in a terminal, whose programs (tmux) get ctrl+b.
  editor('pane.leave', 'pane', { key: 'ctrl+b', platforms: [] }),
  // Renames the focused terminal's pane in its header. No default: F2 and
  // the like belong to the programs in the terminals.
  cmd('pane.rename', 'pane'),
  // The focused pane's menu (its header's), at its header: every command of
  // the pane from the keyboard.
  cmd('pane.actions', 'pane'),
  cmd('pane.focusLeft', 'pane', on(macApp, 'cmd+alt+left'), on(winLinuxApp, 'alt+shift+left')),
  cmd('pane.focusDown', 'pane', on(macApp, 'cmd+alt+down'), on(winLinuxApp, 'alt+shift+down')),
  cmd('pane.focusUp', 'pane', on(macApp, 'cmd+alt+up'), on(winLinuxApp, 'alt+shift+up')),
  cmd('pane.focusRight', 'pane', on(macApp, 'cmd+alt+right'), on(winLinuxApp, 'alt+shift+right')),
  cmd('pane.focusNext', 'pane'),
  cmd('pane.focusPrevious', 'pane'),
  // Back and forward through the panes focused, with the keys of Safari,
  // Finder and Xcode on macOS and Explorer/VS Code elsewhere.
  cmd('pane.back', 'pane', on(macApp, 'cmd+bracketleft'), on(winLinuxApp, 'alt+left')),
  cmd('pane.forward', 'pane', on(macApp, 'cmd+bracketright'), on(winLinuxApp, 'alt+right')),
  // Brings back what Close Pane or Close Tab closed in the last seconds,
  // with browsers' key for reopening a closed tab.
  cmd('pane.undoClose', 'pane', on(macApp, 'cmd+shift+t'), on(winLinuxApp, 'ctrl+shift+t')),
  cmd('view.toggleSidebar', 'view', on(macApp, 'cmd+b'), on(winLinuxApp, 'ctrl+shift+b')),
  // The right sidebar: the plugins' panels (renderer/src/plugin-host), with VS
  // Code's key for its secondary sidebar.
  cmd('view.togglePanel', 'view', on(macApp, 'cmd+alt+b'), on(winLinuxApp, 'alt+shift+b')),
  // The dock under the panes (the panels placed at the bottom), with VS
  // Code's key for its panel on macOS; ctrl+shift+j on Windows and Linux,
  // where ctrl+j is a terminal's newline. Inside VS Code its own cmd+j
  // (its panel) runs instead.
  cmd('view.toggleDock', 'view', on(macApp, 'cmd+j'), on(winLinuxApp, 'ctrl+shift+j')),
  // The right sidebar's next or previous tool in the rail's order (also
  // Cmd/Alt held with a vertical swipe, renderer/src/panelSwipe.ts); no keys.
  cmd('view.panel.next', 'view'),
  cmd('view.panel.previous', 'view'),
  // The desktop app's zoom (the window.zoom setting), with the keys
  // browsers zoom pages with, which they keep for themselves; also in
  // dialogs and VS Code, as the window's zoom is. Ctrl+= is Zoom In too, as
  // it is in terminal emulators and browsers on Windows and Linux.
  always(
    'view.zoomIn',
    'view',
    on(macApp, 'cmd+shift+equal'),
    on(macApp, 'cmd+equal'),
    on(winLinuxApp, 'ctrl+shift+equal'),
    on(winLinuxApp, 'ctrl+equal'),
  ),
  always('view.zoomOut', 'view', on(macApp, 'cmd+minus'), on(winLinuxApp, 'ctrl+minus')),
  always('view.zoomReset', 'view', on(macApp, 'cmd+0'), on(winLinuxApp, 'ctrl+0')),
  cmd('find.open', 'find', on(macApp, 'cmd+f'), on(winLinuxApp, 'ctrl+shift+f')),
  cmd('find.next', 'find', on(macApp, 'cmd+g')),
  cmd('find.previous', 'find', on(macApp, 'cmd+shift+g')),
];

export const commandId = /^-?[A-Za-z0-9_.:-]{1,128}$/;
export function validateCommands(commands: readonly Command[]) {
  const byId = new Map<string, Command>();
  for (const c of commands) {
    if (byId.has(c.id) || !commandId.test(c.id) || c.id.startsWith('-') || !WHENS.includes(c.when)) {
      throw new Error(`keybindings: invalid command ${c.id}`);
    }
    for (const d of c.defaults) {
      let canonical: string;
      try {
        canonical = normalize(d.key);
      } catch (e) {
        throw new Error(`keybindings: ${c.id}: default ${JSON.stringify(d.key)}: ${(e as Error).message}`);
      }
      if (canonical !== d.key) throw new Error(`keybindings: ${c.id}: default ${JSON.stringify(d.key)} is not canonical (${canonical})`);
      if (gestureOf(d.key) && !c.gestures) throw new Error(`keybindings: ${c.id}: default ${JSON.stringify(d.key)} is a gesture`);
    }
    byId.set(c.id, c);
  }
  return byId;
}

export interface Shortcut {
  owner: string;
  order: number;
  before?: string;
  command: Command;
}

export function pluginShortcuts(
  owner: string,
  additions: readonly (Command & { order: number; before?: string })[],
  simple: readonly string[],
  section?: Section,
): Shortcut[] {
  const result: Shortcut[] = [];
  for (const { order, before, ...command } of additions) {
    if (!coreSections.some((s) => s.id === command.section) && section?.id !== command.section)
      throw Error('unknown shortcut section: ' + command.section);
    result.push({ order, owner, before, command });
  }
  for (const id of simple) result.push({ order: 100, owner, command: { id, section: 'view', when: 'terminal', defaults: [] } });
  return result;
}

export function validateShortcuts(shortcuts: readonly Shortcut[], sections: readonly Section[]) {
  const commands = assembleCommands(shortcuts, sections);
  const index = validateCommands(commands);
  for (const platform of PLATFORMS) {
    const [conflict] = conflicts(platformBindings(commands, platform));
    if (conflict)
      throw Error('conflicting default shortcut on ' + platform + ': ' + conflict.key + ' (' + conflict.commands.join(', ') + ')');
  }
  return index;
}

// Preserve established display and default resolution order. An anchor must
// be a host command so removing another plugin cannot strand a contribution.
export function assembleCommands(shortcuts: readonly Shortcut[], sections: readonly Section[]): Command[] {
  const pending = new Map<string, Command[]>();
  for (const { before, command } of [...shortcuts].sort((a, b) => a.order - b.order)) {
    const section = command.section;
    if (!sections.some((s) => s.id === section)) throw Error('unknown shortcut section: ' + section);
    if (before !== undefined && !core.some((c) => c.id === before && c.section === section))
      throw Error('unknown shortcut anchor: ' + before);
    const key = before ?? ':' + section;
    const group = pending.get(key) ?? [];
    group.push(command);
    pending.set(key, group);
  }
  return sections.flatMap(({ id }) => [
    ...core.filter((c) => c.section === id).flatMap((c) => [...(pending.get(c.id) ?? []), c]),
    ...(pending.get(':' + id) ?? []),
  ]);
}

/** A binding: a user's rule, or one in effect. */
export interface Rule {
  key: string;
  command: string;
  when?: When;
}

/** A key that runs more than one command in the same place, or a stroke
 * bound on its own that also starts chords (which then never run). */
export interface Conflict {
  key: string;
  commands: string[];
  prefix?: boolean;
}

/** Whether two bindings can apply at the same time; the main UI's
 * (terminal) also apply in VS Code panes, for the keys VS Code leaves, and
 * wherever outside terminals (editor) does. */
function overlaps(a: When | undefined, b: When | undefined): boolean {
  if (a === b || a === 'always' || b === 'always') return true;
  const main = (w: When | undefined) => w === 'terminal' || w === 'editor' || w === 'vscode';
  return main(a) && main(b);
}

/** The keys that run several commands in the same place, and the strokes
 * bound alone that start chords too. */
export function conflicts(effective: readonly Rule[]): Conflict[] {
  const byKey = new Map<string, Rule[]>();
  for (const r of effective) byKey.set(r.key, [...(byKey.get(r.key) ?? []), r]);
  const keys = [...byKey.keys()].sort();
  const out: Conflict[] = [];
  const add = (key: string, prefix: boolean, rules: Rule[]) => {
    const commands = [...new Set(rules.map((r) => r.command))];
    if (commands.length > 1) out.push(prefix ? { key, commands, prefix } : { key, commands });
  };
  for (const k of keys) {
    const rules = byKey.get(k)!;
    add(
      k,
      false,
      rules.flatMap((a, i) => rules.slice(i + 1).flatMap((b) => (a.command !== b.command && overlaps(a.when, b.when) ? [a, b] : []))),
    );
    // A modifier held starts no tap of it twice: gestures are no chords.
    if (k.includes(' ') || gestureOf(k)) continue;
    // A single stroke that starts chords shadows them where both apply.
    const chords = keys.filter((other) => other.startsWith(k + ' ')).flatMap((other) => byKey.get(other)!);
    add(
      k,
      true,
      rules.flatMap((a) => chords.flatMap((b) => (overlaps(a.when, b.when) ? [a, b] : []))),
    );
  }
  return out;
}

export function platformBindings(commands: readonly Command[], platform: Platform): Rule[] {
  return commands.flatMap((c) =>
    c.defaults
      .filter((d) => d.platforms.length === 0 || d.platforms.includes(platform))
      .map((d) => ({ key: d.key, command: c.id, when: c.when })),
  );
}
