import { windowLocal, mainWindow, inWindow, commandWindow, isTag, useWindow } from '@workspace/ui/window';
// @state keyboard-chord | Current window and binding set | Next stroke, focus loss, cancellation or binding change | Start a new sequence | Release the timer and candidate bindings on completion | Effective shortcuts and typed prefix
// @state-input keybindings | A revised binding must not inherit strokes typed for its predecessor
import { create } from 'zustand';
import { useEffect } from 'react';
import { hasMessage, t } from '../i18n';
import { gestureOf, keyLabel, strokeOf } from '@workspace/input/keys';
import { useWindowUI } from '../state/store';
import { useKeys, type Binding, type When } from './keybindings';
import { takesTargets, type CommandDef, type CommandTargets, type RunOptions } from '../plugin-host/api';
export { takesTargets };
import { isDetachedCommandAllowed, commandOfOffPlugin, isCommandCapturedInEditor, pluginCommand } from '../plugin-host/registry';
import { CLOSE_COMMANDS, closeTopDialog, openDialogs } from '@workspace/ui/dialogClose';
import { useDialog } from '@workspace/ui/dialogState';
import type { DisabledReason } from '@workspace/ui/disabled';

/** Where a key is pressed: the main UI (terminal), a terminal of it
 * (shell), a VS Code pane, or a dialog. */
export type KeyContext = 'terminal' | 'shell' | 'vscode' | 'dialog';

type Prefix = { prefix: string; choices: readonly Binding[] };
type StrokeResult = { kind: 'none' | 'literal' | 'swallow' } | ({ kind: 'pending' } & Prefix) | { kind: 'run'; command: string };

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

// A repeated, unmatched first stroke goes to the terminal's own encoder.
export function feedStroke(bindings: readonly Binding[], pending: string, stroke: string, ctx: KeyContext): StrokeResult {
  const prefix = pending ? `${pending} ${stroke}` : stroke;
  const choices: Binding[] = [];
  for (const b of bindings) {
    if (!applies(b.when, ctx)) continue;
    if (b.key === prefix) return { kind: 'run', command: b.command };
    if (b.key.startsWith(prefix + ' ')) choices.push(b);
  }
  if (choices.length) return { kind: 'pending', prefix, choices };
  if (!pending) return { kind: 'none' };
  return { kind: stroke === pending && !pending.includes(' ') ? 'literal' : 'swallow' };
}

function bindings(): Binding[] {
  const all = useKeys.getState().effective;
  return commandWindow() === mainWindow() ? all : all.filter((b) => isDetachedCommandAllowed(b.command));
}

/** Whether a key press is a single-stroke binding of a command. */
export function isCommandKey(ev: KeyboardEvent, command: string): boolean {
  const stroke = strokeOf(ev);
  return !!stroke && bindings().some((b) => b.command === command && b.key === stroke);
}

/** How long a chord waits for its next stroke. */
export const CHORD_MS = 3000;

export const WHICH_KEY_DELAY_MS = 400;
export const WHICH_KEY_WAIT_MS = 10_000;

type Chord = Prefix & { phase: 'typing' | 'shown'; timer: number };
const chordFor = windowLocal(() => create<Chord | null>(() => null));

function transition(next: Prefix | null, phase: Chord['phase'] = 'typing') {
  const prev = chordFor().getState();
  if (prev) commandWindow().clearTimeout(prev.timer);
  if (!next) {
    if (prev) chordFor().setState(null, true);
    return;
  }
  const owner = commandWindow();
  const timer = owner.setTimeout(() => inWindow(owner, cancelChord), phase === 'shown' ? WHICH_KEY_WAIT_MS : CHORD_MS);
  chordFor().setState({ prefix: next.prefix, choices: next.choices, phase, timer }, true);
}

function advance(stroke: string, ctx: KeyContext, candidates?: readonly Binding[]) {
  const current = chordFor().getState();
  const step = feedStroke(candidates ?? current?.choices ?? bindings(), current?.prefix ?? '', stroke, ctx);
  transition(step.kind === 'pending' ? step : null, current?.phase);
  return step;
}

export function pendingChord(): string {
  const chord = chordFor().getState();
  return chord ? keyLabel(chord.prefix) : '';
}

export function useChordLabel() {
  const useChord = chordFor(useWindow());
  return useChord((c) => (c ? keyLabel(c.prefix) : ''));
}

// Without a hint strip the normal timeout applies. Once visible, the strip
// stays open through later strokes and gives the reader more time.
export function useChordHints() {
  const window = useWindow();

  const useChord = chordFor(window);
  const chord = useChord();
  useEffect(() => {
    if (chord?.phase !== 'typing') return;
    const timer = window.setTimeout(() => {
      if (useChord.getState() === chord) inWindow(window, () => transition(chord, 'shown'));
    }, WHICH_KEY_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [chord]);
  return chord?.phase === 'shown' ? chord : null;
}

export function cancelChord() {
  transition(null);
}

/** A stroke that can follow the chord typed so far: the command it runs,
 * and how many commands longer chords that go on from it run. */
export interface ChordNext {
  /** The stroke ("c", "ctrl+shift+t"). */
  key: string;
  command?: string;
  more: number;
}

/** What can follow the chord typed so far, where it was typed, in the
 * bindings' order; none without a chord. */
export function chordNext(chord: Prefix | null = chordFor().getState()): ChordNext[] {
  if (!chord) return [];
  const prefix = chord.prefix + ' ';
  const out = new Map<string, ChordNext>();
  for (const b of chord.choices) {
    const rest = b.key.slice(prefix.length);
    const space = rest.indexOf(' ');
    const key = space < 0 ? rest : rest.slice(0, space);
    const next = out.get(key) ?? { key, more: 0 };
    if (space >= 0) next.more++;
    else next.command ??= b.command;
    out.set(key, next);
  }
  return [...out.values()];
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

/** Requests take the keyboard before the view mounts. The overlay stack
 * releases it as soon as the exit animation begins. */
export function keyContext(): KeyContext {
  return useWindowUI.getState().mode || useDialog.getState().current || openDialogs() ? 'dialog' : 'terminal';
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
  const prev = chordFor().getState();
  if (ev.type !== 'keydown' || modifierKeys.has(ev.key)) return !!prev;
  const stroke = strokeOf(ev);
  if (!stroke) return !!prev;
  const step = advance(stroke, ctx);
  switch (step.kind) {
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
      if (!commandEnabled(step.command)) {
        // Pending chords always swallow their closing stroke, and Close
        // commands (Cmd+W / Cmd+Shift+W) stay swallowed on pinned tabs or
        // disabled targets so they never leak to close the window.
        if (!prev && !CLOSE_COMMANDS.has(step.command)) return false;
        ev.preventDefault();
        return true;
      }
      ev.preventDefault();
      // A held key repeats only some commands; a chord's last stroke runs.
      if (ev.repeat && !prev && !REPEATING_COMMANDS.has(step.command)) return true;
      runCommand(step.command);
      return true;
  }
}

/** While a dialog is open, closes it on a key of Close Pane or Close Tab
 * (dialogClose.ts), wherever in the dialog it is pressed, a field
 * included: used in the capture phase, before the dialog's own handlers. */
export function handleDialogKey(ev: KeyboardEvent): boolean {
  if (ev.type !== 'keydown' || chordFor().getState() || modifierKeys.has(ev.key) || keyContext() !== 'dialog') return false;
  const stroke = strokeOf(ev);
  if (!stroke || !bindings().some((b) => b.key === stroke && CLOSE_COMMANDS.has(b.command) && applies(b.when, 'terminal'))) return false;
  // Consume Close even while the requested dialog is still loading.
  closeTopDialog();
  ev.preventDefault();
  ev.stopPropagation();
  return true;
}

function passwordField(target: EventTarget | null): boolean {
  return isTag(target, 'input') && target.type.toLowerCase() === 'password';
}

// Global gesture commands own their single strokes. Only their enabled
// multi-stroke shortcuts may start inside an editor or a composer.
export function handleFieldChord(ev: KeyboardEvent, ctx: KeyContext = keyContext()): boolean {
  if (ev.type !== 'keydown' || ev.defaultPrevented || modifierKeys.has(ev.key) || keysRecording() || passwordField(ev.target)) return false;
  const stroke = strokeOf(ev);
  if (!stroke) return false;
  const current = chordFor().getState();
  const prefix = (current?.prefix ?? stroke) + ' ';
  const { commands, effective } = useKeys.getState();
  const live = (current?.choices ?? effective).filter(
    (b) =>
      b.key.startsWith(prefix) &&
      !gestureOf(b.key) &&
      applies(b.when, ctx) &&
      commands.some((c) => c.id === b.command && c.when === 'always' && c.gestures) &&
      commandEnabled(b.command),
  );
  if (!live.length) return false;
  const step = advance(stroke, ctx, live);
  switch (step.kind) {
    case 'none':
    case 'literal':
      return false;
    case 'run':
      // A chord's last stroke: it runs.
      runCommand(step.command);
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
 * global gesture chords go on from editors and fields
 * (handleFieldChord), and Ctrl+B (leave), Go Back/Forward and Go to Tab
 * 1…9 reach the app from editors and pane inputs before they consume the
 * keys (handleEditorKey), and all but Ctrl+B from the settings tab's fields;
 * in the bubble phase every key left elsewhere goes to handleKey. Returns a
 * function that removes them. */
export function installPageKeys(target: Window = commandWindow()): () => void {
  const onCaptureKey = (ev: KeyboardEvent) => {
    if (handleDialogKey(ev)) return;
    const el = ev.target as HTMLElement | null;
    if (!el?.closest || el.closest('.term-host')) return;
    if (el.closest(OWN_KEYS) && handleFieldChord(ev)) return;
    if (el.closest('.pane-header') || el.closest('.inline-edit')) return;
    const allowFind = !el.closest('iframe, .find-bar');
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
  const off = useKeys.subscribe((next, prev) => {
    if (next.effective !== prev.effective) inWindow(target, cancelChord);
  });
  const capture = (e: KeyboardEvent) => inWindow(target, () => onCaptureKey(e));
  const bubble = (e: KeyboardEvent) => inWindow(target, () => onKey(e));
  target.addEventListener('keydown', capture, true);
  target.addEventListener('keydown', bubble);
  return () => {
    off();
    inWindow(target, cancelChord);
    target.removeEventListener('keydown', capture, true);
    target.removeEventListener('keydown', bubble);
  };
}

/** Runs an app shortcut forwarded from an embedded native browser view
 * (`host().browser.onShortcut`) through the same keybinding matcher as window
 * keydown events. */
export function handleForwardedShortcut(stroke: string, ctx: KeyContext = keyContext()): boolean {
  if (!stroke) return false;
  const step = advance(stroke, ctx);
  if (step.kind === 'run') {
    if (!commandEnabled(step.command)) return false;
    runCommand(step.command);
    return true;
  }
  return step.kind === 'pending' || step.kind === 'swallow';
}

/** The core commands whose keys the app takes before Monaco editors and pane
 * inputs see them (handleEditorKey): leaving the pane (Ctrl+B), Go Back and
 * Go Forward (Cmd+[ and Cmd+] on macOS, since editors indent with Tab and
 * Shift+Tab), and switching tabs by position (Cmd+1…9 on macOS, Alt+1…9 on
 * Windows and Linux, which are not registered in the application menu). Active
 * plugin commands with `captureInEditor: true` (e.g. browser address bar focus)
 * are matched alongside these. */
const EDITOR_COMMANDS: ReadonlySet<string> = new Set([
  'pane.leave',
  'pane.back',
  'pane.forward',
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
const SETTINGS_FIELD_COMMANDS: ReadonlySet<string> = new Set([...EDITOR_COMMANDS].filter((c) => c !== 'pane.leave'));

/** Find commands routed from pane/panel/settings inputs and Monaco editors
 * when a FindTarget is active (an editor's is the app's find bar,
 * editor/monacoFind.tsx); iframes keep their own native Find, and the find
 * bar takes its own keys. */
const FIND_COMMANDS: ReadonlySet<string> = new Set(['find.open', 'find.next', 'find.previous']);

/** Runs one of EDITOR_COMMANDS (or an active plugin command with
 * `captureInEditor: true`) when `ev` matches a single-stroke binding for it in
 * the terminal context (used in capture phase inside Monaco editors and pane
 * inputs, so the key reaches the app before the editor consumes it); `only`
 * narrows the commands (the settings tab's fields). */
export function handleEditorKey(ev: KeyboardEvent, only: ReadonlySet<string> = EDITOR_COMMANDS): boolean {
  if (ev.type !== 'keydown' || modifierKeys.has(ev.key)) return false;
  if (keyContext() === 'dialog') return false;
  const stroke = strokeOf(ev);
  if (!stroke) return false;
  const includePlugin = only === EDITOR_COMMANDS;
  const match = bindings().find(
    (b) =>
      applies(b.when, 'terminal') && b.key === stroke && (only.has(b.command) || (includePlugin && isCommandCapturedInEditor(b.command))),
  );
  if (!match) return false;
  if ((isCommandCapturedInEditor(match.command) || FIND_COMMANDS.has(match.command)) && !commandEnabled(match.command)) return false;
  ev.preventDefault();
  ev.stopPropagation();
  if (!ev.repeat || REPEATING_COMMANDS.has(match.command)) runCommand(match.command);
  return true;
}

/** The label of a command, e.g. "New Tab": its own (CommandDef.label),
 * else command.<id>, which the application menu names it by; on several
 * targets the name that counts them when it has one (CommandDef.labelMany,
 * "Close 3 Tabs"). */
export function commandLabel(id: string, targets?: CommandTargets, def = commandDef(id, targets)): string {
  if (targets && targets.length > 1 && def?.labelMany) return t(def.labelMany, { n: targets.length });
  const own = def?.label;
  if (own) return t(own);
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

/** The key shown for a command: its direct shortcut when it has one, else
 * its first key ("cmd+t", "ctrl+k c", "Hold ⌥"); "" when it has none. */
export function keyHint(command: string, effective = useKeys.getState().effective): string {
  const keys = effective.filter((b) => b.command === command).map((b) => b.key);
  const key = keys.find((k) => !k.includes(' ') || gestureOf(k)) ?? keys[0];
  return key ? bindingLabel(key) : '';
}

/** A label with the command's key, as tooltips show it ("Split right
 * (cmd+d)"), or the label alone when the command has no key. */
export function withKey(label: string, command: string): string {
  const key = keyHint(command);
  return key ? t('app.withKey', { label, key }) : label;
}

/** Keep temporarily disabled commands discoverable in keyboard settings. */
export function commandShown(id: string, targets?: CommandTargets): boolean {
  return commandDef(id, targets)?.shown?.() ?? true;
}

/** The handlers of the commands that are no plugin's, by id. */
const builtins = new Map<string, CommandDef>();

/** Adds handlers of commands that are no plugin's (commands.ts defines the
 * app's at its start). A plugin's handler of the same id comes first. */
export function defineCommands(table: Record<string, CommandDef>) {
  for (const [id, def] of Object.entries(table)) builtins.set(id, def);
}

/** What runs a command now: a plugin's that is on (which comes first), else
 * the app's; none for one of a plugin that is off, or one nothing handles. */
export function commandDef(id: string, targets?: CommandTargets): CommandDef | undefined {
  return pluginCommand(id, targets) ?? (commandOfOffPlugin(id, targets) ? undefined : builtins.get(id));
}

/** Whether a command can run now: a pane, tab or workspace for it to act
 * on, something to switch to, a page that may change things. The desktop
 * app's menu shows the others disabled, the palette leaves them out. A
 * command of a plugin that is off cannot; one nothing handles can, without
 * targets. With targets: whether it can act on them (takesTargets). */
export function commandEnabled(id: string, targets?: CommandTargets): boolean {
  return available(id, commandDef(id, targets), targets);
}

function available(id: string, def: CommandDef | undefined, targets?: CommandTargets) {
  if (targets && !takesTargets(def, targets)) return false;
  return def ? (def.enabled?.(targets) ?? true) : !commandOfOffPlugin(id, targets);
}

function invoke(id: string, def: CommandDef | undefined, targets?: CommandTargets, opts?: RunOptions) {
  if (!def || !available(id, def, targets)) return;
  if (targets || opts) def.run(targets, opts);
  else def.run();
}

/** Keep the handler whose label and hold prompt the user saw. Resolving
 * again by name could transfer a confirmation to a replacement plugin. */
export function bindCommand(id: string, targets?: CommandTargets) {
  const target = commandWindow();
  const def = commandDef(id, targets);
  const enabled = available(id, def, targets);
  const reason = () => (!enabled && (!targets || takesTargets(def, targets)) ? def?.disabledReason?.(targets) : undefined);
  const builtin = def && builtins.get(id) === def;
  const run = (opts?: RunOptions) => {
    if (!enabled || (builtin && commandDef(id, targets) !== def)) return;
    inWindow(target, () => invoke(id, def, targets, opts));
  };
  return { def, enabled, reason, run };
}

/** Why a command cannot run now (on the targets when given), when it says;
 * undefined while it can. */
export function commandDisabledReason(id: string, targets?: CommandTargets): DisabledReason | undefined {
  return bindCommand(id, targets).reason();
}

/** Immediate invocation uses the same target and availability policy. */
export function runCommand(id: string, targets?: CommandTargets, opts?: RunOptions) {
  invoke(id, commandDef(id, targets), targets, opts);
}
