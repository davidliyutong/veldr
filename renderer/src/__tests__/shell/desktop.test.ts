// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import registry from '../../../../spec/generated/registry.json';
import { keyName } from '@workspace/input/keys';
import { disabledCommands, followMenuState, runMenuCommand } from '../../shell/desktop';
import { handleDialogKey, handleKey } from '../../commands/keymap';
import { useKeys, type Binding } from '../../commands/keybindings';
import '../../commands/commands';
import { useDialog } from '@workspace/ui/dialogState';
import { useStore } from '../../state/store';
import * as L from '../../core/layout';
import { splitLayout as layout } from '../layoutFixtures';
import { FakeHub, readyMachine, settle } from '../fakeTerms';
import { resetClosed } from '../../workbench/closedPanes';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { useClosable } from '@workspace/ui/dialogClose';

describe('keyName', () => {
  it('names a key after its character on the current layout', () => {
    expect(keyName({ key: 't', code: 'KeyT' })).toBe('t');
    expect(keyName({ key: 'T', code: 'KeyT' })).toBe('t');
    // AZERTY: Z where QWERTY has W; Dvorak: comma at KeyW.
    expect(keyName({ key: 'z', code: 'KeyW' })).toBe('z');
    expect(keyName({ key: ',', code: 'KeyW' })).toBe('comma');
    expect(keyName({ key: ' ', code: 'Space' })).toBe('space');
  });
  it('falls back to the physical key', () => {
    expect(keyName({ key: '!', code: 'Digit1' })).toBe('1');
    expect(keyName({ key: 'ц', code: 'KeyW' })).toBe('w');
    expect(keyName({ key: '†', code: 'KeyT' })).toBe('t');
    expect(keyName({ key: 'ArrowLeft', code: 'ArrowLeft' })).toBe('left');
    expect(keyName({ key: 'F5', code: 'F5' })).toBe('f5');
    expect(keyName({ key: 'Meta', code: 'MetaLeft' })).toBeUndefined();
  });
});

/** A terminal whose shell (pid 10) waits at its prompt, or runs a program in front. */
const shell = (address: string, extra: Record<string, unknown> = {}) =>
  FakeHub.term(address, { pid: 10, foreground: { pid: 10, name: 'zsh', argv: ['-zsh'], cwd: '/srv/app' }, ...extra });
const running = (address: string, name: string, extra: Record<string, unknown> = {}) =>
  FakeHub.term(address, { pid: 10, foreground: { pid: 20, name, argv: [name], cwd: '/srv/app' }, ...extra });

describe('runMenuCommand', () => {
  let hub: FakeHub;
  const setup = async (terminals: Array<Record<string, unknown> & { address: string }>) => {
    hub = new FakeHub();
    hub.machine('m', terminals, layout());
    await hub.mount(readyMachine('m', { kind: 'local' }));
  };
  const undo = 50;
  // The command remembers the last press across windows. Give each fresh
  // chord an idle interval, and run the undo deadline on the same clock.
  let lastPress = 0;
  const closeClock = () => {
    vi.useFakeTimers({ now: Math.max(Date.now(), lastPress) + 1000 });
    return async (ms = 0) => {
      await vi.advanceTimersByTimeAsync(ms);
      lastPress = Date.now();
    };
  };
  const repeats = async (tick: ReturnType<typeof closeClock>) => {
    await tick(400);
    for (let i = 0; i < 10; i++) {
      runMenuCommand('pane.close');
      await tick(30);
    }
  };
  beforeEach(() => {
    resetClosed(undo);
    return setup([shell('t1'), shell('t2')]);
  });
  afterEach(() => {
    resetClosed();
    useDialog.setState({ current: undefined });
    document.body.innerHTML = '';
  });

  const dialog = () => useDialog.getState().current;
  const killed = () => hub.calls.filter((c) => c.method === 'terminal.kill').map((c) => c.params.terminal);

  it('closes a tab at once, without asking, its terminals ending once it can no longer be undone', async () => {
    await setup([shell('t1'), running('t2', 'vim')]);
    const tick = closeClock();
    runMenuCommand('tab.close');
    await tick();
    expect(dialog()).toBeUndefined();
    expect(hub.layout('m')?.workspaces[0].tabs).toEqual([]);
    expect(killed()).toEqual([]);
    await tick(undo);
    expect(killed().sort()).toEqual(['t1', 't2']);
  });

  it('closes a pane at once, without asking, a program running in it or not', async () => {
    await setup([running('t1', 'htop'), shell('t2')]);
    const tick = closeClock();
    runMenuCommand('pane.close');
    await tick();
    expect(dialog()).toBeUndefined();
    expect(hub.layout('m')?.workspaces[0].tabs[0].root).toEqual({ terminal: 't2' });
    await tick(undo);
    expect(killed()).toEqual(['t1']);
  });

  it('closes a workspace with no tab left at the next press of the pane’s key, not while it is held', async () => {
    await setup([shell('t1')]);
    const tick = closeClock();
    runMenuCommand('pane.close');
    await tick();
    expect(hub.layout('m')?.workspaces[0].tabs).toEqual([]);
    expect(disabledCommands()).not.toContain('pane.close');
    await repeats(tick);
    expect(hub.layout('m')?.workspaces.map((w) => w.id)).toEqual(['wwwwwwww']);
    // A fresh press can remove the empty workspace without asking.
    await tick(1300);
    runMenuCommand('pane.close');
    await tick();
    expect(dialog()).toBeUndefined();
    expect(hub.layout('m')?.workspaces.map((w) => w.id)).not.toContain('wwwwwwww');
  });

  it('leaves a pinned tab open: cmd+w closes its panes but not its last one', async () => {
    const keysBefore = useKeys.getState().effective;
    useKeys.setState({ effective: registry.keybindings.mac as Binding[] });
    const cmdW = () => {
      const ev = new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', metaKey: true, cancelable: true });
      expect(handleKey(ev, 'terminal')).toBe(true);
      expect(ev.defaultPrevented).toBe(true);
    };
    const tabs = () => hub.layout('m')!.workspaces[0].tabs;
    try {
      hub.model.mutate('m', (l) => L.pinTab(l, 'wwwwwwww', 0, true));
      await settle();
      // With another pane beside it, the focused pane closes and the tab stays.
      const tick = closeClock();
      cmdW();
      await tick();
      expect(tabs()).toHaveLength(1);
      expect(tabs()[0]).toMatchObject({ pinned: true, root: { terminal: 't2' } });
      // Its last pane stays, from the key (held or pressed again) and the menu.
      expect(disabledCommands()).toContain('pane.close');
      for (const elapsed of [400, 30, 1570]) {
        await tick(elapsed);
        cmdW();
        runMenuCommand('pane.close');
      }
      await tick();
      expect(tabs()).toHaveLength(1);
      expect(tabs()[0]).toMatchObject({ pinned: true, root: { terminal: 't2' } });
      expect(killed()).toEqual(['t1']);
      // Close Tab still closes it.
      runMenuCommand('tab.close');
      await tick();
      expect(tabs()).toEqual([]);
      await tick(undo);
      expect(killed().sort()).toEqual(['t1', 't2']);
    } finally {
      useKeys.setState({ effective: keysBefore });
    }
  });

  it('stops a held cmd+w at a pinned tab it reaches', async () => {
    await setup([shell('t1'), shell('t2'), shell('t3'), shell('t4')]);
    // A pinned tab of two panes, then a tab of two panes, shown.
    hub.model.mutate('m', (l) => {
      const both = L.splitPane(L.openTerminal(l, 't3', 'wwwwwwww'), 't3', 'horizontal', { terminal: 't4' });
      return L.focusPane(L.pinTab(both, 'wwwwwwww', 0, true), 't3');
    });
    await settle();
    expect(hub.model.layout('m')!.workspaces[0].selected).toBe(1);
    const tick = closeClock();
    // Repeats close the second tab, then stop at the pinned one.
    runMenuCommand('pane.close');
    await tick();
    await repeats(tick);
    const tabs = hub.layout('m')!.workspaces[0].tabs;
    expect(tabs).toHaveLength(1);
    expect(tabs[0].pinned).toBe(true);
    expect(L.tabPanes(tabs[0] as L.Tab).sort()).toEqual(['t1', 't2']);
    // A fresh press closes the focused pane of the pinned tab.
    await tick(4300);
    runMenuCommand('pane.close');
    await tick();
    expect(L.tabPanes(hub.layout('m')!.workspaces[0].tabs[0] as L.Tab)).toHaveLength(1);
    await tick(undo);
    expect(killed()).toHaveLength(3);
    expect(killed().slice(0, 2).sort()).toEqual(['t3', 't4']);
  });

  it.each(['m', 'other'])('protects a pinned tab reusing pane addresses in a new layout session on %s', async (m) => {
    const tick = closeClock();
    runMenuCommand('pane.close');
    await tick(400);
    if (m === 'm') hub.model.forget(m);
    else useStore.getState().upsertMachine(readyMachine(m));
    const split = L.splitPane(L.parseLayout(layout()), 't2', 'vertical', { terminal: 't3' });
    hub.machine(m, [shell('t1'), shell('t2'), shell('t3')], L.pinTab(split, 'wwwwwwww', 0, true));
    hub.model.subscribe(m);
    useStore.getState().selectMachine(m);
    await tick();
    expect(hub.model.layoutSynced(m)).toBe(true);
    runMenuCommand('pane.close');
    await tick();
    const panes = () => L.tabPanes(hub.layout(m)!.workspaces[0].tabs[0]);
    expect(panes()).toEqual(['t1', 't2', 't3']);
    // Once a new gesture starts inside the pinned tab, it can continue there.
    await tick(600);
    runMenuCommand('pane.close');
    await tick(400);
    expect(panes()).toHaveLength(2);
    runMenuCommand('pane.close');
    await tick(undo);
    expect(panes()).toHaveLength(1);
  });

  it('asks for a new workspace and blocks tab commands before the dialog mounts', async () => {
    runMenuCommand('workspace.new');
    const request = dialog();
    expect(request).toMatchObject({ kind: 'workspace', m: 'm' });
    expect(disabledCommands()).toContain('tab.new');
    runMenuCommand('tab.close');
    runMenuCommand('tab.new');
    await settle();
    expect(dialog()).toBe(request);
    expect(hub.layout('m')!.workspaces[0].tabs).toHaveLength(1);
    expect(hub.calls.filter((c) => c.method.startsWith('terminal.'))).toEqual([]);
    if (request?.kind === 'workspace') request.resolve(undefined);
  });

  it('closes the dialog on top with Close Pane or Close Tab, from the menu or a key the page sees, and no pane', async () => {
    const keysBefore = useKeys.getState().effective;
    useKeys.setState({ effective: registry.keybindings.mac as Binding[] });
    const closed: string[] = [];
    // A dialog, and a confirmation over it.
    function Dialog({ name }: { name: string }) {
      useClosable(() => void closed.push(name));
      return null;
    }
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(createElement('div', null, createElement(Dialog, { name: 'auth' }), createElement(Dialog, { name: 'confirm' }))),
      );
      expect(disabledCommands()).not.toContain('pane.close');
      expect(disabledCommands()).not.toContain('tab.close');
      expect(disabledCommands()).toContain('tab.new');
      runMenuCommand('pane.close');
      expect(closed).toEqual(['confirm']);
      await act(async () => root.render(createElement('div', null, createElement(Dialog, { name: 'auth' }))));
      runMenuCommand('tab.close');
      expect(closed).toEqual(['confirm', 'auth']);
      // From the page, a field of the dialog included (the menu of Windows
      // and Linux takes no keys).
      const field = document.createElement('input');
      host.append(field);
      const ev = new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', metaKey: true, cancelable: true, bubbles: true });
      Object.defineProperty(ev, 'target', { value: field });
      expect(handleDialogKey(ev)).toBe(true);
      expect(ev.defaultPrevented).toBe(true);
      expect(closed).toEqual(['confirm', 'auth', 'auth']);
      // Other keys are the dialog's.
      const other = new KeyboardEvent('keydown', { key: 't', code: 'KeyT', metaKey: true, cancelable: true });
      expect(handleDialogKey(other)).toBe(false);
      await settle();
      expect(hub.layout('m')!.workspaces[0].tabs[0].root).toMatchObject({ children: [{ terminal: 't1' }, { terminal: 't2' }] });
      expect(killed()).toEqual([]);
    } finally {
      await act(async () => root.unmount());
      useKeys.setState({ effective: keysBefore });
    }
  });

  it('opens the settings tab, and closes it with Close Pane (cmd+w) while it is shown', async () => {
    const tick = closeClock();
    useStore.getState().openSettings(false);
    runMenuCommand('app.settings');
    expect(useStore.getState().settingsTab).toEqual({ view: {}, active: true });
    // A tab, not a dialog: the main UI's commands run.
    expect(disabledCommands()).not.toContain('tab.new');
    expect(disabledCommands()).not.toContain('pane.close');
    runMenuCommand('pane.close');
    expect(useStore.getState().settingsTab).toBeUndefined();
    await repeats(tick);
    expect(L.tabPanes(hub.layout('m')!.workspaces[0].tabs[0] as L.Tab)).toEqual(['t1', 't2']);
    // A backwards clock starts a new gesture. Restore the shared clock on this tick.
    vi.setSystemTime(Date.now() - 100);
    runMenuCommand('pane.close');
    await tick(100);
    expect(hub.layout('m')!.workspaces[0].tabs[0].root).toEqual({ terminal: 't2' });
  });

  it('ignores unknown commands', () => {
    const calls = hub.calls.length;
    runMenuCommand('nope.command');
    expect(useDialog.getState().current).toBeUndefined();
    expect(hub.calls.length).toBe(calls);
  });

  it('publishes the first menu snapshot even under continuous updates and cancels on teardown', () => {
    vi.useFakeTimers();
    const setDisabledCommands = vi.fn();
    const off = followMenuState({ available: true, canSetDisabled: true, onCommand: () => () => {}, setDisabledCommands });
    try {
      vi.advanceTimersByTime(35);
      useStore.getState().openSettings('global');
      vi.advanceTimersByTime(15);
      expect(setDisabledCommands).toHaveBeenCalledWith(expect.arrayContaining(['workspace.next']));
      useStore.getState().openSettings(false);
      off();
      vi.advanceTimersByTime(100);
      expect(setDisabledCommands).toHaveBeenCalledTimes(1);
    } finally {
      off();
      vi.useRealTimers();
    }
  });

  it('names the commands whose menu items cannot run now', async () => {
    // Two panes in one tab, one tab, one workspace.
    let off = disabledCommands();
    for (const id of ['tab.next', 'tab.previous', 'workspace.next', 'tab.select1', 'app.agentAttention']) expect(off, id).toContain(id);
    for (const id of ['tab.new', 'tab.close', 'pane.close', 'pane.zoom', 'pane.focusNext', 'find.open', 'app.settings'])
      expect(off, id).not.toContain(id);
    // The settings tab is no dialog; shown, Next Tab reaches the layout's tab.
    useStore.getState().openSettings('global');
    off = disabledCommands();
    for (const id of ['tab.new', 'tab.next', 'tab.previous', 'tab.close']) expect(off, id).not.toContain(id);
    useStore.getState().openSettings(false);
  });
});
