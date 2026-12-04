// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, api: () => Promise.resolve({}) } }));

import parseVectors from '../../../spec/vectors/keys/parse.json';
import eventVectors from '../../../spec/vectors/keys/events.json';
import sequenceVectors from '../../../spec/vectors/keys/sequences.json';
import defaultVectors from '../../../spec/vectors/keys/defaults.json';
import registry from '../../../spec/generated/registry.json';
import { altOnly, gestureOf, KeyError, keyLabel, normalizeKeys, strokeOf } from '../keys';
import {
  bindingLabel,
  commandEnabled,
  feedStroke,
  handleKey,
  handleEditorKey,
  installPageKeys,
  keyHint,
  REPEATING_COMMANDS,
  withKey,
  type KeyContext,
} from '../keymap';
import { commands } from '../commands';
import { actions } from '../actions';
import { registerFindTarget, resetFindTargets } from '../findTarget';
import { useStore } from '../state/store';
import { useTerms } from '../state/terms';
import type { Layout } from '../term/layout';
import { keysOf, platform, resetRules, rulesFor, useKeys, type Binding, type Platform } from '../keybindings';
import { conflictsOf } from '../components/KeyboardShortcuts';

// The vectors of spec/vectors/keys; backend/kernel/config/keybindings runs parse.json
// too.
describe('key sequences', () => {
  it('normalizes as the hub does', () => {
    expect(parseVectors.cases.length).toBeGreaterThan(30);
    for (const c of parseVectors.cases as { input: string; key?: string; error?: string }[]) {
      if (c.error) {
        let code = '';
        try {
          normalizeKeys(c.input);
        } catch (e) {
          code = e instanceof KeyError ? e.code : String(e);
        }
        expect(code, c.input).toBe(c.error);
      } else {
        expect(normalizeKeys(c.input), c.input).toBe(c.key);
        expect(normalizeKeys(c.key!), c.key).toBe(c.key);
      }
    }
  });

  it('names pressed keys', () => {
    for (const c of eventVectors.cases) {
      const ev = {
        key: c.key,
        code: c.code,
        metaKey: c.mods.includes('cmd'),
        ctrlKey: c.mods.includes('ctrl'),
        altKey: c.mods.includes('alt'),
        shiftKey: c.mods.includes('shift'),
      };
      expect(strokeOf(ev) ?? null, c.description).toBe(c.stroke);
    }
  });

  it('runs strokes against bindings, chords included', () => {
    const bindings = sequenceVectors.bindings as Binding[];
    for (const c of sequenceVectors.cases) {
      let pending = '';
      const got = c.strokes.map((s) => {
        const step = feedStroke(bindings, pending, s, c.context as KeyContext);
        pending = step.pending;
        return step.result.kind === 'run' ? `run:${step.result.command}` : step.result.kind;
      });
      expect(got, c.description).toEqual(c.results);
    }
  });

  it('runs strokes against every platform’s defaults: no key waits for another', () => {
    const defaults = registry.keybindings as Record<Platform, Binding[]>;
    for (const p of ['mac', 'mac-browser', 'windows', 'windows-browser', 'linux', 'linux-browser'] as Platform[]) {
      expect(defaults[p].length, p).toBeGreaterThan(0);
      for (const b of defaults[p]) expect(b.key, `${p} ${b.command}`).not.toContain(' ');
    }
    expect(defaultVectors.cases.length).toBeGreaterThan(4);
    for (const c of defaultVectors.cases) {
      for (const p of c.platforms as Platform[]) {
        let pending = '';
        const got = c.strokes.map((s) => {
          const step = feedStroke(defaults[p], pending, s, c.context as KeyContext);
          pending = step.pending;
          return step.result.kind === 'run' ? `run:${step.result.command}` : step.result.kind;
        });
        expect(got, `${p}: ${c.description}`).toEqual(c.results);
      }
    }
  });

  it('shows keys as they are typed', () => {
    expect(keyLabel('ctrl+b shift+slash', false)).toBe('Ctrl+B ?');
    expect(keyLabel('ctrl+b comma', false)).toBe('Ctrl+B ,');
    expect(keyLabel('ctrl+b minus', false)).toBe('Ctrl+B -');
    expect(keyLabel('ctrl+b shift+g', false)).toBe('Ctrl+B Shift+G');
    expect(keyLabel('ctrl+shift+equal', false)).toBe('Ctrl++');
    expect(keyLabel('ctrl+b space', false)).toBe('Ctrl+B Space');
    expect(keyLabel('ctrl+shift+tab', false)).toBe('Ctrl+Shift+Tab');
    expect(keyLabel('alt+1', false)).toBe('Alt+1');
    // macOS shows its menus' symbols, modifiers in their order.
    expect(keyLabel('cmd+shift+bracketright', true)).toBe('⌘}');
    expect(keyLabel('cmd+shift+p', true)).toBe('⇧⌘P');
    expect(keyLabel('cmd+alt+left', true)).toBe('⌥⌘←');
    expect(keyLabel('cmd+ctrl+down', true)).toBe('⌃⌘↓');
    expect(keyLabel('cmd+shift+enter', true)).toBe('⇧⌘↩');
    expect(keyLabel('ctrl+k ctrl+s', true)).toBe('⌃K ⌃S');
    expect(altOnly('alt+t')).toBe(true);
    expect(altOnly('cmd+alt+t')).toBe(false);
    // A modifier alone (a gesture) is its symbol or name, said held or
    // tapped twice where bindings are shown.
    expect(keyLabel('alt', true)).toBe('⌥');
    expect(keyLabel('alt alt', true)).toBe('⌥ ⌥');
    expect(keyLabel('ctrl', false)).toBe('Ctrl');
    expect(altOnly('alt')).toBe(false);
    expect(bindingLabel('alt')).toBe(`Hold ${keyLabel('alt')}`);
    expect(bindingLabel('shift shift')).toBe(`Double-tap ${keyLabel('shift')}`);
    expect(bindingLabel('ctrl+k c')).toBe(keyLabel('ctrl+k c'));
    expect(gestureOf('cmd cmd')).toEqual({ modifier: 'cmd', double: true });
    expect(gestureOf('cmd+k')).toBeUndefined();
  });

  it('never runs a gesture from a stroke: push-to-talk listens for those itself', () => {
    const bindings: Binding[] = [
      { key: 'alt', command: 'ai.pushToTalk', when: 'always' },
      { key: 'alt alt', command: 'ai.pushToTalk', when: 'always' },
    ];
    for (const stroke of ['alt+a', 'alt+left', 'ctrl+alt+t']) {
      expect(feedStroke(bindings, '', stroke, 'shell'), stroke).toEqual({ result: { kind: 'none' }, pending: '' });
    }
    // Its default is Option/Alt held alone, shown as such.
    expect(keysOf(registry.keybindings['linux-browser'] as Binding[], 'ai.pushToTalk')).toEqual(['alt']);
    expect(keyHint('ai.pushToTalk')).toBe(`Hold ${keyLabel('alt')}`);
  });
});

describe('keybindings', () => {
  const withTwoTabs = () => {
    const layout: Layout = {
      version: 2,
      selected: 0,
      workspaces: [
        {
          id: 'ws1',
          name: 'main',
          cwd: '',
          selected: 0,
          tabs: [
            { focused: 't1', root: { terminal: 't1' } },
            { focused: 't2', root: { terminal: 't2' } },
          ],
        },
      ],
    };
    useStore.setState({ machineId: 'local', settingsTab: undefined });
    useTerms.setState({ machines: { local: { status: 'ready', terminals: {}, layout } as never } });
  };

  afterEach(() => {
    resetFindTargets();
    useStore.setState({ machineId: undefined, settingsTab: undefined });
    useTerms.setState({ machines: {} });
    useKeys.setState({ effective: registry.keybindings['linux-browser'] as Binding[], user: [] });
  });

  it('takes its platform’s defaults', () => {
    expect(platform('mac', true)).toBe('mac');
    expect(platform('mac', false)).toBe('mac-browser');
    expect(platform('windows', true)).toBe('windows');
    expect(platform('windows', false)).toBe('windows-browser');
    expect(platform('linux', true)).toBe('linux');
    expect(platform('linux', false)).toBe('linux-browser');
    expect(platform(true, true)).toBe('mac');
    expect(platform(false, false)).toBe('linux-browser');
    // jsdom: desktop on Linux by default.
    expect(keyHint('app.keyboardShortcuts')).toBe('Ctrl+?');
    expect(keyHint('find.open')).toBe('Ctrl+Shift+F');
    expect(keyHint('pane.leave')).toBe('Ctrl+B');
    expect(keyHint('tab.new')).toBe('Ctrl+T');
    expect(keyHint('app.commandPalette')).toBe('Ctrl+Shift+P');
    expect(withKey('Find', 'find.open')).toBe('Find (Ctrl+Shift+F)');
    // Unbound commands show no key.
    useKeys.setState({ effective: registry.keybindings['linux-browser'] as Binding[] });
    expect(keyHint('tab.new')).toBe('');
    expect(withKey('New tab', 'tab.new')).toBe('New tab');
  });

  it('runs pane.leave on ctrl+b outside terminals and leaves every key without a binding to the terminal on every platform', () => {
    withTwoTabs();
    const leaveSpy = vi.spyOn(commands['pane.leave'], 'run').mockImplementation(() => {});
    const key = (init: KeyboardEventInit) => new KeyboardEvent('keydown', { cancelable: true, ...init });
    try {
      for (const p of ['mac', 'mac-browser', 'windows', 'windows-browser', 'linux', 'linux-browser'] as Platform[]) {
        useKeys.setState({ effective: (registry.keybindings as Record<Platform, Binding[]>)[p] });
        const leaveEv = key({ key: 'b', code: 'KeyB', ctrlKey: true });
        expect(handleKey(leaveEv, 'terminal'), `${p} ctrl+b`).toBe(true);
        expect(leaveEv.defaultPrevented, `${p} ctrl+b`).toBe(true);
        // In a terminal ctrl+b is its program's (tmux).
        const inTerminal = key({ key: 'b', code: 'KeyB', ctrlKey: true });
        expect(handleKey(inTerminal, 'shell'), `${p} ctrl+b in a terminal`).toBe(false);
        expect(inTerminal.defaultPrevented).toBe(false);
        for (const init of [
          { key: 'c', code: 'KeyC' },
          { key: 'a', code: 'KeyA', ctrlKey: true },
          { key: 'k', code: 'KeyK', ctrlKey: true },
          { key: 'b', code: 'KeyB', altKey: true },
          { key: 'F1', code: 'F1' },
        ]) {
          const ev = key(init);
          expect(handleKey(ev, 'terminal'), `${p} ${init.code}`).toBe(false);
          expect(ev.defaultPrevented, `${p} ${init.code}`).toBe(false);
        }
      }
    } finally {
      leaveSpy.mockRestore();
    }
  });

  it('runs pane.leave in a terminal when the user binds it there (when: terminal)', () => {
    withTwoTabs();
    useKeys.setState({ effective: [{ key: 'ctrl+b', command: 'pane.leave', when: 'terminal' }] });
    const leaveSpy = vi.spyOn(commands['pane.leave'], 'run').mockImplementation(() => {});
    try {
      const ev = new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', ctrlKey: true, cancelable: true });
      expect(handleKey(ev, 'shell')).toBe(true);
      expect(leaveSpy).toHaveBeenCalledTimes(1);
    } finally {
      leaveSpy.mockRestore();
    }
  });

  it('escapes focus from pane inputs via handleEditorKey unless a dialog is open', () => {
    useKeys.setState({ effective: registry.keybindings.mac as Binding[] });
    const leaveSpy = vi.spyOn(commands['pane.leave'], 'run').mockImplementation(() => {});
    try {
      const ev = new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', ctrlKey: true, cancelable: true });
      expect(handleEditorKey(ev)).toBe(true);
      expect(ev.defaultPrevented).toBe(true);
      expect(leaveSpy).toHaveBeenCalledTimes(1);

      // Other keys (Cmd+D in Monaco) are left alone.
      const nextMatch = new KeyboardEvent('keydown', { key: 'd', code: 'KeyD', metaKey: true, cancelable: true });
      expect(handleEditorKey(nextMatch)).toBe(false);
      expect(nextMatch.defaultPrevented).toBe(false);

      // Dialogs keep Ctrl+B.
      const backdrop = document.createElement('div');
      backdrop.className = 'modal-backdrop';
      document.body.append(backdrop);
      const inDialog = new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', ctrlKey: true, cancelable: true });
      expect(handleEditorKey(inDialog)).toBe(false);
      backdrop.remove();
    } finally {
      leaveSpy.mockRestore();
    }
  });

  it('Cmd+[ and Cmd+] go back and forward from editors instead of outdenting and indenting, also held', () => {
    useKeys.setState({ effective: registry.keybindings.mac as Binding[] });
    const back = vi.spyOn(commands['pane.back'], 'run').mockImplementation(() => {});
    const forward = vi.spyOn(commands['pane.forward'], 'run').mockImplementation(() => {});
    try {
      const outdent = new KeyboardEvent('keydown', { key: '[', code: 'BracketLeft', metaKey: true, cancelable: true });
      expect(handleEditorKey(outdent)).toBe(true);
      expect(outdent.defaultPrevented).toBe(true);
      const held = new KeyboardEvent('keydown', { key: '[', code: 'BracketLeft', metaKey: true, cancelable: true, repeat: true });
      expect(handleEditorKey(held)).toBe(true);
      expect(back).toHaveBeenCalledTimes(2);
      expect(handleEditorKey(new KeyboardEvent('keydown', { key: ']', code: 'BracketRight', metaKey: true, cancelable: true }))).toBe(true);
      expect(forward).toHaveBeenCalledTimes(1);
    } finally {
      back.mockRestore();
      forward.mockRestore();
    }
  });

  it("Cmd+[ and Cmd+] go back and forward from the settings tab's fields, which keep Ctrl+B", () => {
    useKeys.setState({ effective: registry.keybindings.mac as Binding[] });
    const back = vi.spyOn(commands['pane.back'], 'run').mockImplementation(() => {});
    const forward = vi.spyOn(commands['pane.forward'], 'run').mockImplementation(() => {});
    const leave = vi.spyOn(commands['pane.leave'], 'run').mockImplementation(() => {});
    const tab1 = vi.spyOn(commands['tab.select1'], 'run').mockImplementation(() => {});
    const off = installPageKeys();
    // The settings tab's search, which has the keyboard once the tab is shown.
    const panel = document.createElement('div');
    panel.className = 'settings-panel';
    const search = document.createElement('input');
    panel.append(search);
    document.body.append(panel);
    const press = (init: KeyboardEventInit) => {
      const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      search.dispatchEvent(ev);
      return ev;
    };
    try {
      expect(press({ key: '[', code: 'BracketLeft', metaKey: true }).defaultPrevented).toBe(true);
      expect(press({ key: ']', code: 'BracketRight', metaKey: true }).defaultPrevented).toBe(true);
      expect(press({ key: '1', code: 'Digit1', metaKey: true }).defaultPrevented).toBe(true);
      expect([back.mock.calls.length, forward.mock.calls.length, tab1.mock.calls.length]).toEqual([1, 1, 1]);
      // Ctrl+B moves the caret back in a macOS field: no pane to leave here.
      expect(press({ key: 'b', code: 'KeyB', ctrlKey: true }).defaultPrevented).toBe(false);
      expect(leave).not.toHaveBeenCalled();
    } finally {
      off();
      panel.remove();
      for (const s of [back, forward, leave, tab1]) s.mockRestore();
    }
  });

  it('Cmd+1…9 and Alt+1…9 switch tabs from Monaco editors and pane inputs, leaving browsers and dialogs alone', () => {
    const spies = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => vi.spyOn(commands[`tab.select${n}`], 'run').mockImplementation(() => {}));
    try {
      // macOS desktop: Cmd+1..9 run tab.select1..9 and cancel the event before Monaco sees it.
      useKeys.setState({ effective: registry.keybindings.mac as Binding[] });
      for (let i = 0; i < 9; i++) {
        const n = i + 1;
        const ev = new KeyboardEvent('keydown', { key: String(n), code: `Digit${n}`, metaKey: true, cancelable: true });
        expect(handleEditorKey(ev), `mac cmd+${n}`).toBe(true);
        expect(ev.defaultPrevented, `mac cmd+${n}`).toBe(true);
        expect(spies[i]).toHaveBeenCalledTimes(1);
      }

      // Windows / Linux desktop: Alt+1..9 run tab.select1..9.
      for (const p of ['windows', 'linux'] as Platform[]) {
        useKeys.setState({ effective: (registry.keybindings as Record<Platform, Binding[]>)[p] });
        const ev = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', altKey: true, cancelable: true });
        expect(handleEditorKey(ev), `${p} alt+2`).toBe(true);
        expect(ev.defaultPrevented, `${p} alt+2`).toBe(true);
      }
      expect(spies[1]).toHaveBeenCalledTimes(3);

      // Browsers keep Cmd+1..9 and Alt+1..9 for browser tabs.
      for (const p of ['mac-browser', 'windows-browser', 'linux-browser'] as Platform[]) {
        useKeys.setState({ effective: (registry.keybindings as Record<Platform, Binding[]>)[p] });
        const ev = new KeyboardEvent('keydown', {
          key: '1',
          code: 'Digit1',
          metaKey: p === 'mac-browser',
          altKey: p !== 'mac-browser',
          cancelable: true,
        });
        expect(handleEditorKey(ev), `${p}`).toBe(false);
        expect(ev.defaultPrevented, `${p}`).toBe(false);
      }

      // Dialogs keep focus undisturbed.
      useKeys.setState({ effective: registry.keybindings.mac as Binding[] });
      const backdrop = document.createElement('div');
      backdrop.className = 'modal-backdrop';
      document.body.append(backdrop);
      const inDialog = new KeyboardEvent('keydown', { key: '1', code: 'Digit1', metaKey: true, cancelable: true });
      expect(handleEditorKey(inDialog)).toBe(false);
      backdrop.remove();
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });

  it('switches focus from an active pane or Monaco editor to its pane header on Ctrl+B and returns cleanly', () => {
    useKeys.setState({ effective: registry.keybindings.mac as Binding[] });
    const pane = document.createElement('div');
    pane.className = 'pane';
    const header = document.createElement('div');
    header.className = 'pane-header';
    header.tabIndex = 0;
    header.dataset.m = 'm';
    header.dataset.pane = 'view:e1';
    const monaco = document.createElement('div');
    monaco.className = 'monaco-editor';
    const ta = document.createElement('textarea');
    monaco.append(ta);
    pane.append(header, monaco);
    document.body.append(pane);
    const focusPane = vi.spyOn(actions, 'focusPane').mockImplementation(() => ta.focus());
    try {
      ta.focus();
      expect(document.activeElement).toBe(ta);
      const ev = new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', ctrlKey: true, cancelable: true, bubbles: true });
      Object.defineProperty(ev, 'target', { value: ta });
      expect(handleEditorKey(ev)).toBe(true);
      expect(document.activeElement).toBe(header);

      // On the pane header, Ctrl+B again returns focus to the pane.
      const backEv = new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', ctrlKey: true, cancelable: true, bubbles: true });
      expect(handleKey(backEv, 'terminal')).toBe(true);
      expect(focusPane).toHaveBeenCalledWith('m', 'view:e1');
      expect(document.activeElement).toBe(ta);
    } finally {
      focusPane.mockRestore();
      pane.remove();
    }
  });

  it('enables zoom commands on desktop and respects browser keybinding profiles', () => {
    for (const p of ['mac-browser', 'windows-browser', 'linux-browser'] as Platform[]) {
      useKeys.setState({ effective: (registry.keybindings as Record<Platform, Binding[]>)[p] });
      for (const init of [
        { key: '=', code: 'Equal', metaKey: true },
        { key: '+', code: 'Equal', metaKey: true, shiftKey: true },
        { key: '-', code: 'Minus', ctrlKey: true },
        { key: '0', code: 'Digit0', ctrlKey: true },
      ]) {
        const ev = new KeyboardEvent('keydown', { cancelable: true, ...init });
        expect(handleKey(ev, 'terminal'), `${p} ${init.code}`).toBe(false);
        expect(ev.defaultPrevented).toBe(false);
      }
    }
    // Desktop host supports zoom commands (zoomReset is disabled at 100%).
    for (const id of ['view.zoomIn', 'view.zoomOut']) expect(commandEnabled(id), id).toBe(true);
    expect(commandEnabled('view.zoomReset')).toBe(false);
  });

  it('handles only declared commands, and every one no plugin brings', () => {
    const declared = registry.commands.map((c) => c.id);
    for (const id of Object.keys(commands)) expect(declared, id).toContain(id);
    const plugins = /^(agents|ai|browser|chat|code|databases|git|whiteboard|view\.panel)\./;
    for (const id of declared) if (!plugins.test(id)) expect(commands[id], id).toBeDefined();
  });

  it('turns key changes into the user’s rules', () => {
    const defaults = registry.keybindings.mac as Binding[];
    const user = [{ key: 'ctrl+k x', command: 'pane.close' }];
    expect(rulesFor(user, defaults, 'tab.new', ['ctrl+b c', 'cmd+shift+t'])).toEqual([
      { key: 'ctrl+k x', command: 'pane.close' },
      { key: 'cmd+t', command: '-tab.new' },
      { key: 'ctrl+b c', command: 'tab.new' },
      { key: 'cmd+shift+t', command: 'tab.new' },
    ]);
    expect(resetRules([...user, { key: 'cmd+t', command: '-tab.new' }], 'tab.new')).toEqual(user);
    expect(keysOf(defaults, 'tab.new')).toEqual(['cmd+t']);
    expect(conflictsOf([{ key: 'ctrl+b x', commands: ['pane.close', 'tab.close'] }], 'tab.close', 'ctrl+b x')).toEqual(['pane.close']);
    expect(conflictsOf([{ key: 'ctrl+b', commands: ['a', 'b'], prefix: true }], 'b', 'ctrl+b c')).toEqual(['a']);
  });

  it('runs chords from the page’s keys', () => {
    const run = vi.fn();
    useKeys.setState({ effective: [{ key: 'ctrl+k ctrl+x', command: 'nothing.here', when: 'terminal' }] });
    const key = (init: KeyboardEventInit) => new KeyboardEvent('keydown', { cancelable: true, ...init });
    const first = key({ key: 'k', code: 'KeyK', ctrlKey: true });
    expect(handleKey(first, 'terminal')).toBe(true);
    expect(first.defaultPrevented).toBe(true);
    expect(handleKey(key({ key: 'Control', code: 'ControlLeft', ctrlKey: true }), 'terminal')).toBe(true);
    expect(handleKey(key({ key: 'x', code: 'KeyX', ctrlKey: true }), 'terminal')).toBe(true);
    // Unknown commands do nothing; plain keys go on to the pane.
    expect(handleKey(key({ key: 'x', code: 'KeyX' }), 'terminal')).toBe(false);
    // A dialog's keys are its own.
    expect(handleKey(key({ key: 'k', code: 'KeyK', ctrlKey: true }), 'dialog')).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('repeats tabs and panes while a key is held, toggles and dialogs once', () => {
    withTwoTabs();
    const tab = vi.spyOn(actions, 'switchTab').mockImplementation(() => {});
    const palette = vi.fn();
    useStore.setState({ setPalette: palette } as never);
    useKeys.setState({
      effective: [
        { key: 'ctrl+shift+n', command: 'tab.next', when: 'terminal' },
        { key: 'ctrl+shift+o', command: 'app.commandPalette', when: 'terminal' },
      ],
    });
    const key = (code: string, repeat: boolean) =>
      new KeyboardEvent('keydown', { cancelable: true, key: code.slice(3).toLowerCase(), code, ctrlKey: true, shiftKey: true, repeat });
    for (const repeat of [false, true, true]) {
      expect(handleKey(key('KeyN', repeat), 'terminal')).toBe(true);
      expect(handleKey(key('KeyO', repeat), 'terminal')).toBe(true);
    }
    expect(tab).toHaveBeenCalledTimes(3);
    expect(palette).toHaveBeenCalledTimes(1);
    expect(REPEATING_COMMANDS.has('tab.new') && REPEATING_COMMANDS.has('pane.close')).toBe(true);
    tab.mockRestore();
  });

  it('lets the second press of a chord’s first stroke through to the terminal’s encoder', () => {
    // A user's chords on a first stroke other than ctrl+letter: the second
    // press is not cancelled, so the pane encodes it as any other key.
    useKeys.setState({ effective: [{ key: 'ctrl+shift+space z', command: 'pane.zoom', when: 'terminal' }] });
    const key = (init: KeyboardEventInit) => new KeyboardEvent('keydown', { cancelable: true, ...init });
    const first = key({ key: ' ', code: 'Space', ctrlKey: true, shiftKey: true });
    expect(handleKey(first, 'terminal')).toBe(true);
    expect(first.defaultPrevented).toBe(true);
    const again = key({ key: ' ', code: 'Space', ctrlKey: true, shiftKey: true });
    expect(handleKey(again, 'terminal')).toBe(false);
    expect(again.defaultPrevented).toBe(false);
    // The chord is over: the next key is the terminal's too.
    const next = key({ key: 'z', code: 'KeyZ' });
    expect(handleKey(next, 'terminal')).toBe(false);
  });

  it('does not swallow single-stroke disabled commands, but swallows disabled chord completions', () => {
    const runSpy = vi.spyOn(commands['find.open'], 'run');
    try {
      // No active FindTarget and no terminal -> find.open is disabled.
      expect(commandEnabled('find.open')).toBe(false);
      useKeys.setState({
        effective: [
          { key: 'cmd+f', command: 'find.open', when: 'terminal' },
          { key: 'ctrl+k f', command: 'find.open', when: 'terminal' },
        ],
      });
      const single = new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', metaKey: true, cancelable: true });
      expect(handleKey(single, 'terminal')).toBe(false);
      expect(single.defaultPrevented).toBe(false);
      expect(runSpy).not.toHaveBeenCalled();

      // A pending chord whose completion is disabled still preventsDefault so the second key doesn't leak.
      const first = new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, cancelable: true });
      expect(handleKey(first, 'terminal')).toBe(true);
      expect(first.defaultPrevented).toBe(true);
      const second = new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', cancelable: true });
      expect(handleKey(second, 'terminal')).toBe(true);
      expect(second.defaultPrevented).toBe(true);
      expect(runSpy).not.toHaveBeenCalled();
    } finally {
      runSpy.mockRestore();
    }
  });

  it('routes find.open/next/previous to activeFindTarget and handles Cmd+F from non-Monaco inputs without stealing from Monaco', () => {
    useKeys.setState({ effective: registry.keybindings.mac as Binding[] });
    const open = vi.fn();
    const next = vi.fn();
    const previous = vi.fn();
    const off = installPageKeys();

    const pane = document.createElement('div');
    pane.className = 'pane';
    const paneInput = document.createElement('input');
    pane.append(paneInput);

    const monacoPane = document.createElement('div');
    monacoPane.className = 'pane';
    const monaco = document.createElement('div');
    monaco.className = 'monaco-editor';
    const monacoTa = document.createElement('textarea');
    monaco.append(monacoTa);
    monacoPane.append(monaco);

    document.body.append(pane, monacoPane);
    const dispose = registerFindTarget({ id: 'pane:test', open, next, previous, isActive: () => true }, pane);
    try {
      paneInput.focus();
      expect(commandEnabled('find.open')).toBe(true);
      expect(commandEnabled('find.next')).toBe(true);
      expect(commandEnabled('find.previous')).toBe(true);

      const evOpen = new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', metaKey: true, bubbles: true, cancelable: true });
      paneInput.dispatchEvent(evOpen);
      expect(evOpen.defaultPrevented).toBe(true);
      expect(open).toHaveBeenCalledTimes(1);

      const evNext = new KeyboardEvent('keydown', { key: 'g', code: 'KeyG', metaKey: true, bubbles: true, cancelable: true });
      paneInput.dispatchEvent(evNext);
      expect(evNext.defaultPrevented).toBe(true);
      expect(next).toHaveBeenCalledTimes(1);

      const evPrev = new KeyboardEvent('keydown', {
        key: 'g',
        code: 'KeyG',
        metaKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      paneInput.dispatchEvent(evPrev);
      expect(evPrev.defaultPrevented).toBe(true);
      expect(previous).toHaveBeenCalledTimes(1);

      // Inside .monaco-editor, Cmd+F is NOT stolen by installPageKeys.
      monacoTa.focus();
      const evMonaco = new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', metaKey: true, bubbles: true, cancelable: true });
      monacoTa.dispatchEvent(evMonaco);
      expect(evMonaco.defaultPrevented).toBe(false);
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
      off();
      pane.remove();
      monacoPane.remove();
    }
  });
});
