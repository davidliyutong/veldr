// Keys of the page: every keydown the app sees (terminals route theirs
// through handleKey, the window the others, installPageKeys; editors and
// fields keep theirs but for a few) is matched against the bindings
// in effect on this platform (keybindings.ts), chords included: "ctrl+k c"
// is ctrl+k, then c within 3 s. A key no binding takes is left to the
// terminal; so is the second press of a chord's first stroke, which the
// terminal encodes as any other key. No default binding is a chord. In the
// desktop app the page sees a key before the application menu, which gets
// only the keys the page leaves (desktop.ts). What a command does is not
// here: plugins bring their commands' handlers, commands.ts the others'.

import { actions } from './actions';
import * as L from './term/layout';
import { hasMessage, t } from './i18n';
import { gestureOf, keyLabel, strokeOf } from './keys';
import { platform, useKeys, type Binding, type When } from './keybindings';
import { fullDiskAccessAvailable } from './fullDiskAccess';
import type { CommandDef } from './plugins/api';
import { commandOfOffPlugin, pluginCommand } from './plugins/registry';
import { BrowserCommand } from './plugins/browser/view';
import { setNativeFocused, useFrames, windowFocused } from './codeFrames';
import { terms } from './state/terms';
import { CLOSE_COMMANDS, closeTopDialog } from './dialogClose';

/** Where a key is pressed: the main UI (terminal), a terminal of it
 * (shell), a VS Code pane, or a dialog. */
export type KeyContext = 'terminal' | 'shell' | 'vscode' | 'dialog';

/** What a stroke did: nothing (the key is not the app's), a chord goes on,
 * a command ran, the chord's first stroke was pressed again (this press
 * goes on to the terminal), or an unmatched chord ended and the key is
 * dropped. */
export type StrokeResult =
  { kind: 'none' } | { kind: 'pending' } | { kind: 'run'; command: string } | { kind: 'literal' } | { kind: 'swallow' };

/** Whether a binding for when runs where the key was pressed. A VS Code pane
 * and a terminal are panes of the main UI: the main UI's bindings run there
 * too, for the keys VS Code leaves (those it takes never reach the app);
 * those for outside terminals (editor) everywhere in it but a terminal,
 * whose program gets the key. */
export function applies(when: When, ctx: KeyContext): boolean {
  switch (when) {
    case 'always':
      return true;
    case 'terminal':
      return ctx === 'terminal' || ctx === 'shell' || ctx === 'vscode';
    case 'editor':
      return ctx === 'terminal' || ctx === 'vscode';
    default:
      return when === ctx;
  }
}

/** One step of the matcher: the result of `stroke` after the strokes of an
 * unfinished chord (`pending`, "" for none), and the chord that goes on. */
export function feedStroke(
  bindings: readonly Binding[],
  pending: string,
  stroke: string,
  ctx: KeyContext,
): { result: StrokeResult; pending: string } {
  const live = bindings.filter((b) => applies(b.when, ctx));
  const seq = pending ? `${pending} ${stroke}` : stroke;
  const exact = live.find((b) => b.key === seq);
  if (exact) return { result: { kind: 'run', command: exact.command }, pending: '' };
  if (live.some((b) => b.key.startsWith(seq + ' '))) return { result: { kind: 'pending' }, pending: seq };
  if (!pending) return { result: { kind: 'none' }, pending: '' };
  if (!pending.includes(' ') && stroke === pending) return { result: { kind: 'literal' }, pending: '' };
  return { result: { kind: 'swallow' }, pending: '' };
}

function bindings(): Binding[] {
  return useKeys.getState().effective;
}

/** Whether a key press is a single-stroke binding of a command. */
export function isCommandKey(ev: KeyboardEvent, command: string): boolean {
  const stroke = strokeOf(ev);
  return !!stroke && bindings().some((b) => b.command === command && b.key === stroke);
}

let pending = '';
let pendingTimer: number | undefined;
const listeners = new Set<(active: boolean) => void>();

/** Calls fn when a chord starts or ends (the status bar shows it). */
export function onChordChange(fn: (active: boolean) => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function setPending(next: string) {
  const was = pending !== '';
  pending = next;
  clearTimeout(pendingTimer);
  if (next) pendingTimer = window.setTimeout(() => setPending(''), 3000);
  if (was !== (next !== '')) listeners.forEach((l) => l(next !== ''));
}

/** The chord typed so far, as shown ("ctrl+k"). */
export function pendingChord(): string {
  return pending ? keyLabel(pending) : '';
}

let recorders = 0;

/** Keys are being recorded from now (a shortcut recorder or the search by
 * keys has the keyboard, components/KeyboardShortcuts.tsx): what watches
 * keys before them (push-to-talk) leaves the keys alone until the returned
 * function ends it. */
export function recordKeys(): () => void {
  recorders++;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    recorders--;
  };
}

/** Whether keys are being recorded (recordKeys). */
export function keysRecording(): boolean {
  return recorders > 0;
}

const modifierKeys = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'AltGraph', 'Fn']);

/** Where a key event happens: dialogs and the palette take the keyboard. */
export function keyContext(): KeyContext {
  return typeof document !== 'undefined' && document.querySelector('.modal-backdrop, .palette-backdrop') ? 'dialog' : 'terminal';
}

/** Where a key pressed in a terminal of the main UI is: a dialog's, when
 * one is open, else the terminal's (shell). */
export function shellKeyContext(): KeyContext {
  return keyContext() === 'dialog' ? 'dialog' : 'shell';
}

/** Commands a held key repeats, as in browsers and terminals: opening and
 * closing tabs and panes, and stepping through tabs, workspaces, panes and
 * matches. Toggles, dialogs and splits run once per press. */
export const REPEATING_COMMANDS: ReadonlySet<string> = new Set([
  'tab.new',
  'tab.close',
  'tab.next',
  'tab.previous',
  'pane.close',
  'pane.focusLeft',
  'pane.focusRight',
  'pane.focusUp',
  'pane.focusDown',
  'pane.focusNext',
  'pane.back',
  'pane.forward',
  'pane.focusPrevious',
  'workspace.next',
  'workspace.previous',
  'find.next',
  'find.previous',
]);

/** Key handler of the app (panes and the window). Returns true when the key
 * was the app's; the caller cancels it. */
export function handleKey(ev: KeyboardEvent, ctx: KeyContext = keyContext()): boolean {
  if (ev.type !== 'keydown') return pending !== '';
  if (modifierKeys.has(ev.key)) return pending !== '';
  const stroke = strokeOf(ev);
  if (!stroke) return pending !== '';
  const prev = pending;
  const step = feedStroke(bindings(), pending, stroke, ctx);
  setPending(step.pending);
  switch (step.result.kind) {
    case 'none':
    case 'literal':
      // The terminal encodes the key (the same stroke as the chord's first,
      // for literal) as it encodes every key no binding takes.
      return false;
    case 'pending':
    case 'swallow':
      ev.preventDefault();
      return true;
    case 'run':
      if (!commandEnabled(step.result.command)) {
        // Pending chords always swallow their closing stroke, and Close
        // commands (Cmd+W / Cmd+Shift+W) stay swallowed on pinned tabs or
        // view-only pages so they never leak to close the window.
        if (!prev && !CLOSE_COMMANDS.has(step.result.command)) return false;
        ev.preventDefault();
        return true;
      }
      ev.preventDefault();
      // A held key repeats only some commands; a chord's last stroke runs.
      if (ev.repeat && !prev && !REPEATING_COMMANDS.has(step.result.command)) return true;
      runCommand(step.result.command);
      return true;
  }
}

/** While a dialog is open, closes it on a key of Close Pane or Close Tab
 * (dialogClose.ts), wherever in the dialog it is pressed, a field
 * included: used in the capture phase, before the dialog's own handlers. */
export function handleDialogKey(ev: KeyboardEvent): boolean {
  if (ev.type !== 'keydown' || pending || modifierKeys.has(ev.key) || keyContext() !== 'dialog') return false;
  const stroke = strokeOf(ev);
  if (!stroke || !bindings().some((b) => b.key === stroke && CLOSE_COMMANDS.has(b.command) && applies(b.when, 'terminal'))) return false;
  if (!closeTopDialog()) return false;
  ev.preventDefault();
  ev.stopPropagation();
  return true;
}

/** Commands whose keys work wherever the keyboard is: push-to-talk, whose
 * single keys and gestures its plugin takes on the window's capture phase
 * (plugins/ai/pushToTalk.ts). A chord of theirs reaches the matcher from
 * editors, fields and composers too (handleFieldChord), where the page's
 * other keys are theirs. */
const EVERYWHERE_COMMANDS: ReadonlySet<string> = new Set(['ai.pushToTalk']);

function passwordField(target: EventTarget | null): boolean {
  return target instanceof HTMLInputElement && target.type.toLowerCase() === 'password';
}

/** Used in the capture phase where the page's matcher leaves keys to a
 * Monaco editor, a field or a composer: the strokes of a chord of one of
 * EVERYWHERE_COMMANDS are the app's there too. A chord starts only for a
 * command that can run now (commandEnabled), goes on against those
 * commands' bindings alone, and runs as handleKey's do. Nothing in a
 * password field or while keys are recorded. Returns true when the key was
 * the app's. */
export function handleFieldChord(ev: KeyboardEvent, ctx: KeyContext = keyContext()): boolean {
  if (ev.type !== 'keydown' || ev.defaultPrevented || modifierKeys.has(ev.key) || keysRecording() || passwordField(ev.target)) return false;
  const stroke = strokeOf(ev);
  if (!stroke) return false;
  // Their chords: single strokes and gestures are their plugin's.
  const live = bindings().filter(
    (b) =>
      EVERYWHERE_COMMANDS.has(b.command) && b.key.includes(' ') && !gestureOf(b.key) && applies(b.when, ctx) && commandEnabled(b.command),
  );
  // A chord of theirs: one that starts here, or goes on from here.
  const prefix = pending || stroke;
  if (!live.some((b) => b.key.startsWith(prefix + ' '))) return false;
  const step = feedStroke(live, pending, stroke, ctx);
  setPending(step.pending);
  switch (step.result.kind) {
    case 'none':
    case 'literal':
      return false;
    case 'run':
      // A chord's last stroke: it runs.
      runCommand(step.result.command);
      break;
  }
  ev.preventDefault();
  ev.stopPropagation();
  return true;
}

/** Where the page's matcher (installPageKeys' window listener) leaves the
 * keys alone: editors, fields and frames take their own; terminals route
 * theirs to handleKey themselves (TerminalView's appKey). */
const OWN_KEYS = '.monaco-editor, input, textarea, iframe, [contenteditable]';

/** The page's keys on a window (the main UI's, App.tsx): in the capture
 * phase, Close Pane's and Close Tab's keys close a dialog (handleDialogKey),
 * chords of EVERYWHERE_COMMANDS go on from editors and fields
 * (handleFieldChord), and Ctrl+B (leave), Go Back/Forward and Go to Tab
 * 1…9 reach the app from editors and pane inputs before they consume the
 * keys (handleEditorKey), and all but Ctrl+B from the settings tab's fields;
 * in the bubble phase every key left elsewhere goes to handleKey. Returns a
 * function that removes them. */
export function installPageKeys(target: Window = window): () => void {
  const onCaptureKey = (ev: KeyboardEvent) => {
    if (handleDialogKey(ev)) return;
    const el = ev.target as HTMLElement | null;
    if (!el?.closest || el.closest('.term-host')) return;
    if (el.closest(OWN_KEYS) && handleFieldChord(ev)) return;
    if (el.closest('.pane-header') || el.closest('.inline-edit')) return;
    const allowFind = !el.closest('.monaco-editor, iframe, .find-bar');
    if (el.closest('.pane, .monaco-editor') || (el.closest('.panel') && el.closest('input, textarea, [contenteditable]'))) {
      if (handleEditorKey(ev)) return;
      if (allowFind && el.closest(OWN_KEYS)) handleEditorKey(ev, FIND_COMMANDS);
    } else if (el.closest('.settings-panel') && el.closest(OWN_KEYS)) {
      if (handleEditorKey(ev, SETTINGS_FIELD_COMMANDS)) return;
      if (allowFind) handleEditorKey(ev, FIND_COMMANDS);
    }
  };
  const onKey = (ev: KeyboardEvent) => {
    const el = ev.target as HTMLElement | null;
    if (el?.closest?.('.term-host') || el?.closest?.(OWN_KEYS)) return;
    handleKey(ev);
  };
  target.addEventListener('keydown', onCaptureKey, true);
  target.addEventListener('keydown', onKey);
  return () => {
    target.removeEventListener('keydown', onCaptureKey, true);
    target.removeEventListener('keydown', onKey);
  };
}

/** Runs an app shortcut forwarded from an embedded native browser view
 * (`host().browser.onShortcut`) through the same keybinding matcher as window
 * keydown events. */
export function handleForwardedShortcut(stroke: string, ctx: KeyContext = keyContext()): boolean {
  if (!stroke) return false;
  const step = feedStroke(bindings(), pending, stroke, ctx);
  setPending(step.pending);
  if (step.result.kind === 'run') {
    if (!commandEnabled(step.result.command)) return false;
    runCommand(step.result.command);
    return true;
  }
  return step.result.kind === 'pending' || step.result.kind === 'swallow';
}

/** The commands whose keys the app takes before Monaco editors and pane
 * inputs see them (handleEditorKey): leaving the pane (Ctrl+B), Go Back and
 * Go Forward (Cmd+[ and Cmd+] on macOS, since editors indent with Tab and
 * Shift+Tab), browser address bar focus (Cmd/Ctrl+L when a browser pane is
 * focused), and switching tabs by position (Cmd+1…9 on macOS, Alt+1…9 on
 * Windows and Linux, which are not registered in the application menu). */
const EDITOR_COMMANDS: ReadonlySet<string> = new Set([
  'pane.leave',
  'pane.back',
  'pane.forward',
  BrowserCommand.FocusAddress,
  'tab.select1',
  'tab.select2',
  'tab.select3',
  'tab.select4',
  'tab.select5',
  'tab.select6',
  'tab.select7',
  'tab.select8',
  'tab.select9',
]);

/** The keys the settings tab's fields (its search, which has the keyboard
 * once the tab is shown, and its rows' fields) give up: Go Back and Go
 * Forward, so the settings tab is a place they leave and come back to, and
 * Go to Tab 1…9. Ctrl+B leaves a pane, and there is none: the fields keep
 * it (a caret moved back on macOS). */
const SETTINGS_FIELD_COMMANDS: ReadonlySet<string> = new Set(
  [...EDITOR_COMMANDS].filter((c) => c !== 'pane.leave' && c !== BrowserCommand.FocusAddress),
);

/** Find commands routed from non-Monaco pane/panel/settings inputs when a
 * FindTarget is active (Monaco and iframes keep their own native Find). */
const FIND_COMMANDS: ReadonlySet<string> = new Set(['find.open', 'find.next', 'find.previous']);

/** Runs one of EDITOR_COMMANDS when `ev` matches a single-stroke binding for
 * it in the terminal context (used in capture phase inside Monaco editors
 * and pane inputs, so the key reaches the app before the editor consumes
 * it); `only` narrows the commands (the settings tab's fields). */
export function handleEditorKey(ev: KeyboardEvent, only: ReadonlySet<string> = EDITOR_COMMANDS): boolean {
  if (ev.type !== 'keydown' || modifierKeys.has(ev.key)) return false;
  if (keyContext() === 'dialog') return false;
  const stroke = strokeOf(ev);
  if (!stroke) return false;
  const match = bindings().find((b) => applies(b.when, 'terminal') && b.key === stroke && only.has(b.command));
  if (!match) return false;
  if ((match.command === BrowserCommand.FocusAddress || FIND_COMMANDS.has(match.command)) && !commandEnabled(match.command)) return false;
  ev.preventDefault();
  ev.stopPropagation();
  if (!ev.repeat || REPEATING_COMMANDS.has(match.command)) runCommand(match.command);
  return true;
}

/** VS Code's key for closing, pressed in a window without editors
 * (bridge.close; the extension binds it there, as VS Code closes such a
 * window): closes the VS Code pane showing that window, when this page has
 * the keyboard there, as pane.close would (not the last pane of a pinned
 * tab). Every other key in a VS Code pane is VS Code's first. */
export function closeWindowPane(m: string, window: string, folders?: string[]) {
  const k = windowFocused(m, window, folders);
  const fr = k ? useFrames.getState().frames[k] : undefined;
  if (!fr || keyContext() === 'dialog' || !commandEnabled('pane.close')) return;
  const pane = L.codeKey(fr.id);
  const layout = terms.layout(fr.m);
  if (layout && L.onlyPaneOfPinnedTab(layout, pane)) return;
  void actions.closePane(fr.m, pane);
}

/** The extension's key for leaving VS Code, pressed in a window
 * (bridge.leave): when this page has the keyboard in that window's pane,
 * it moves to the pane's header, where the page's keys work (code.open
 * then hides VS Code again). */
export function leaveWindowPane(m: string, window: string, folders?: string[]) {
  const k = windowFocused(m, window, folders);
  const fr = k ? useFrames.getState().frames[k] : undefined;
  if (!fr || keyContext() === 'dialog') return;
  setNativeFocused(undefined);
  const pane = L.codeKey(fr.id);
  const header = document.querySelector<HTMLElement>(`.pane-header[data-m="${CSS.escape(fr.m)}"][data-pane="${CSS.escape(pane)}"]`);
  header?.focus({ preventScroll: true });
}

/** The label of a command, e.g. "New Tab". */
export function commandLabel(id: string): string {
  const k = `command.${id}`;
  return hasMessage(k) ? t(k) : id;
}

/** How a binding is shown: its keys (keys.ts keyLabel), a modifier gesture
 * as held or tapped twice ("Hold ⌥", "Double-tap ⌥"). */
export function bindingLabel(seq: string): string {
  const g = gestureOf(seq);
  if (!g) return keyLabel(seq);
  return t(g.double ? 'keys.gesture.double' : 'keys.gesture.hold', { key: keyLabel(g.modifier) });
}

/** The key shown for a command: in the desktop app its direct shortcut when
 * it has one, else its first key ("cmd+t", "ctrl+k c", "Hold ⌥"); "" when
 * it has none. */
export function keyHint(command: string): string {
  const keys = useKeys
    .getState()
    .effective.filter((b) => b.command === command)
    .map((b) => b.key);
  const direct =
    platform() === 'mac' || platform() === 'windows' || platform() === 'linux'
      ? keys.find((k) => !k.includes(' ') || gestureOf(k))
      : undefined;
  const key = direct ?? keys[0];
  return key ? bindingLabel(key) : '';
}

/** A label with the command's key, as tooltips show it ("Split right
 * (cmd+d)"), or the label alone when the command has no key. */
export function withKey(label: string, command: string): string {
  const key = keyHint(command);
  return key ? t('app.withKey', { label, key }) : label;
}

/** Whether a command exists on this page at all: Open Full Disk Access
 * Settings… only in the desktop app on macOS. The keyboard shortcuts page
 * lists the others. */
export function commandShown(id: string): boolean {
  return id !== 'app.fullDiskAccess' || fullDiskAccessAvailable();
}

/** The handlers of the commands that are no plugin's, by id. */
const builtins = new Map<string, CommandDef>();

/** Adds handlers of commands that are no plugin's (commands.ts defines the
 * app's at its start). A plugin's handler of the same id comes first. */
export function defineCommands(table: Record<string, CommandDef>) {
  for (const [id, def] of Object.entries(table)) builtins.set(id, def);
}

/** Whether a command can run now: a pane, tab or workspace for it to act
 * on, something to switch to, a page that may change things. The desktop
 * app's menu shows the others disabled, the palette leaves them out. A
 * command of a plugin that is off cannot; one nothing handles can. */
export function commandEnabled(id: string): boolean {
  const plugin = pluginCommand(id);
  if (plugin) return plugin.enabled?.() ?? true;
  if (commandOfOffPlugin(id)) return false;
  return builtins.get(id)?.enabled?.() ?? true;
}

/** Runs a command; unknown ones do nothing. */
export function runCommand(id: string) {
  (pluginCommand(id) ?? builtins.get(id))?.run();
}
