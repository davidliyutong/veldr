// @vitest-environment jsdom
//
// Menu items built from the command registry (commandItem.ts): a command
// given targets acts on them, without on what is focused; its item's key
// shows only where the key acts on the item's object; a disabled item says
// why (ContextMenu draws it under the label while the item is the active
// one); held items run as held. The commands a menu of objects offers
// (commandsFor), plugin commands with targets, and plugins' menu items by
// the kind of object, also before a lazy plugin loads.

import { mountResidents } from '../../plugin-host/platform/resident';
import { installProgramMenu } from '../../../../plugins/terminals/ui/programMenu';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, isValidElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Files } from 'lucide-react';

vi.mock('../../lib/conn', () => ({ conn: { setTheme: () => {}, retry: vi.fn(), stop: vi.fn() } }));

import { useSettings } from '../../core/settings';
import { useStore } from '../../state/store';
import type { MachineState } from '../../lib/machine';
import { FakeHub, settle } from '../fakeTerms';
import { commandItem, commandsFor } from '../../commands/commandItem';
import { commandDisabledReason, commandEnabled, runCommand, takesTargets, commandDef } from '../../commands/keymap';
import { commands } from '../../commands/commands';
import { useKeys } from '../../commands/keybindings';
import { openMenu, useMenu, type MenuItem } from '@workspace/ui/contextMenu';
import { ContextMenu } from '@workspace/ui/Menu';
import { definePlugins, pluginMenuEntries } from '../../plugin-host/registry';
import { lazyPlugin } from '../../plugin-host/lazy';
import type { PluginDef } from '../../plugin-host/api';
import type { ObjectRef } from '@workspace/ui/objects';
import { extendTo, tabScope, clearMulti } from '../../workbench/multiSelect';
import { useDialog } from '@workspace/ui/dialogState';
import { t } from '../../i18n';

const W1 = 'w1w1w1w1';
const W2 = 'w2w2w2w2';
const layout = () => ({
  version: 2,
  workspaces: [
    {
      id: W1,
      name: 'one',
      cwd: '/src',
      tabs: [
        { root: { terminal: 'p1' }, focused: 'p1', name: 'a' },
        { root: { terminal: 'p2' }, focused: 'p2', name: 'b' },
        { root: { terminal: 'p3' }, focused: 'p3', name: 'd' },
      ],
      selected: 0,
    },
    { id: W2, name: 'two', cwd: '', tabs: [{ root: { terminal: 'p4' }, focused: 'p4' }], selected: 0 },
  ],
  selected: 0,
});

const pane = (p: string): ObjectRef[] => [{ kind: 'pane', m: 'm', pane: p }];
const tab = (...keys: string[]): ObjectRef[] => keys.map((k) => ({ kind: 'tab', m: 'm', ws: W1, tab: k }));
const iconName = (icon: unknown) => (isValidElement(icon) ? ((icon.type as { displayName?: string }).displayName ?? '') : '');

let hub: FakeHub;
const tabNames = () => hub.layout('m')!.workspaces[0].tabs.map((t) => t.name);

beforeAll(() => mountResidents(installProgramMenu));
beforeEach(async () => {
  clearMulti();
  hub = new FakeHub();
  const term = (a: string, cwd: string) => FakeHub.term(a, { cwd });
  hub.machine('m', [term('p1', '/src'), term('p2', '/work'), term('p3', '/src'), term('p4', '/tmp')], layout());
  hub.install();
  const s = useStore.getState();
  s.setMachines([
    { id: 'm', label: 'm', kind: 'local', status: 'ready' } as unknown as MachineState,
    { id: 'gpu', label: 'gpu', kind: 'ssh', status: 'connecting' } as unknown as MachineState,
  ]);
  s.selectMachine('m');
  hub.model.subscribe('m');
  await settle();
});

describe('commandItem', () => {
  it('names the command, shows its icon and key, and acts on its target, not the focused pane', async () => {
    const item = commandItem('pane.splitRight', pane('p3'));
    expect(item).toMatchObject({ label: 'Split Right', disabled: false });
    expect(item.hint).toBeTruthy();
    expect(iconName(item.icon)).toBe('Columns2');
    item.run!();
    await vi.waitFor(() => expect(hub.calls.some((c) => c.method === 'terminal.run')).toBe(true));
    await settle();
    // p3 was split, p1 (focused) was not.
    expect(hub.layout('m')!.workspaces[0].tabs[2].root).toMatchObject({ children: [{ terminal: 'p3' }, { terminal: 't1' }] });
    expect(hub.layout('m')!.workspaces[0].tabs[0].root).toEqual({ terminal: 'p1' });
  });

  it('acts on the focused pane or the tab shown without targets, as its key does', async () => {
    commandItem('tab.rename').run!();
    expect(useStore.getState().renaming).toMatchObject({ kind: 'tab', m: 'm', ws: W1, id: 'p1' });
    commandItem('tab.rename', tab('p3')).run!();
    expect(useStore.getState().renaming).toMatchObject({ kind: 'tab', m: 'm', ws: W1, id: 'p3' });
    useStore.getState().setRenaming(undefined);
    commandItem('pane.rename').run!();
    expect(useStore.getState().renaming).toMatchObject({ kind: 'pane', m: 'm', id: 'p1' });
    useStore.getState().setRenaming(undefined);
  });

  it('shows the key only where the key acts on the item’s object', () => {
    const effective = useKeys.getState().effective;
    useKeys.setState({ effective: [...effective, { key: 'ctrl+k r', command: 'tab.rename', when: 'terminal' }] });
    try {
      expect(commandItem('tab.rename').hint).toBe('Ctrl+K R');
      expect(commandItem('tab.rename', tab('p1')).hint).toBe('Ctrl+K R');
      expect(commandItem('tab.rename', tab('p2')).hint).toBeUndefined();
      // A command whose key acts on no object of its kind: a machine's item has none.
      expect(commandItem('workspace.new').hint).toBeTruthy();
      expect(commandItem('workspace.new', [{ kind: 'machine', m: 'm' }]).hint).toBeUndefined();
      // The pane commands say nothing of their key's pane: shown with any.
      expect(commandItem('pane.splitDown', pane('p4')).hint).toBeTruthy();
    } finally {
      useKeys.setState({ effective });
    }
  });

  it('is disabled with the reason its command gives', () => {
    // A machine that is connecting: no workspace can be made there.
    const gpu = commandItem('workspace.new', [{ kind: 'machine', m: 'gpu' }]);
    expect(gpu).toMatchObject({ disabled: true, disabledReason: 'offline' });
    expect(commandItem('workspace.new', [{ kind: 'machine', m: 'm' }]).disabledReason).toBeUndefined();
    // Nothing to close: disabled, with a reason of its own.
    const last = commandItem('tab.closeRight', tab('p3'));
    expect(last.disabled).toBe(true);
    expect(last.disabledReason).toEqual({ text: t('menu.disabled.noTabsRight') });
    expect(commandDisabledReason('pane.close')).toBeUndefined();
  });

  it('holds what closes several things and runs held, and closes one at once', async () => {
    const two = commandItem('tab.close', tab('p2', 'p3'));
    expect(two).toMatchObject({ danger: true, hold: 'Ends 2 terminals.' });
    expect(commandItem('tab.close', tab('p2')).hold).toBeUndefined();
    two.run!();
    await settle();
    // Held: no question asked, both closed with one Undo.
    expect(useDialog.getState().current).toBeUndefined();
    expect(tabNames()).toEqual(['a']);
    expect(useStore.getState().toasts.at(-1)?.msg).toBe('2 tabs closed.');
  });

  it('runs no command on targets of a kind it does not take, nor on several where it takes one', () => {
    expect(commandEnabled('pane.splitRight', tab('p1'))).toBe(false);
    expect(commandEnabled('tab.rename', tab('p1', 'p2'))).toBe(false);
    expect(commandEnabled('tab.close', tab('p1', 'p2'))).toBe(true);
    expect(commandEnabled('app.settings', pane('p1'))).toBe(false);
    expect(commandEnabled('pane.splitRight', [])).toBe(false);
    expect(takesTargets(commandDef('tab.close'), [...tab('p1'), ...pane('p1')])).toBe(false);
    runCommand('tab.rename', tab('p1', 'p2'));
    expect(useStore.getState().renaming).toBeUndefined();
    // Without targets, as always.
    expect(commandEnabled('app.settings')).toBe(true);
  });

  it('keeps what a command declares when the detached window’s gate wraps it', () => {
    expect(commands['tab.pin'].targets).toEqual(['tab']);
    expect(commands['tab.pin'].keyTargets?.()).toEqual(tab('p1'));
    expect(commands['workspace.close'].multiple).toBe(true);
  });

  it('acts on the selection with the key when tabs are selected together', () => {
    extendTo(tabScope('m', W1), 'p2', 'p3');
    expect(commands['tab.close'].keyTargets?.()).toEqual(tab('p2', 'p3'));
    // The selection's menu shows Close Tab's key; a tab's alone does not.
    expect(commandItem('tab.close', tab('p2', 'p3')).hint).toBeTruthy();
    expect(commandItem('tab.close', tab('p1')).hint).toBeUndefined();
  });
});

describe('commandsFor', () => {
  it('lists the commands that act on the objects, several only where they take several', () => {
    expect(commandsFor(pane('p1'))).toEqual(['pane.splitRight', 'pane.splitDown', 'pane.close', 'pane.zoom', 'pane.rename']);
    expect(commandsFor(tab('p1'))).toEqual([
      'tab.rename',
      'tab.close',
      'tab.closeOthers',
      'tab.closeRight',
      'tab.pin',
      'tab.unpin',
      'tab.mute',
      'tab.unmute',
    ]);
    expect(commandsFor(tab('p1', 'p2'))).toEqual(['tab.close']);
    expect(commandsFor([{ kind: 'workspace', m: 'm', ws: W1 }])).toEqual([
      'workspace.edit',
      'workspace.mute',
      'workspace.unmute',
      'workspace.close',
      'workspace.closeOthers',
      'tab.new',
    ]);
    expect(commandsFor([{ kind: 'machine', m: 'm' }])).toEqual(['workspace.new']);
    expect(commandsFor([...pane('p1'), ...tab('p1')])).toEqual([]);
    expect(commandsFor([])).toEqual([]);
  });

  it('binds a held menu choice to all its machines and its original command provider', () => {
    const run = vi.fn();
    const replacement = vi.fn();
    const key = 'plugins.scoped.enabled';
    const switches = (gpu: boolean) =>
      useSettings.setState({ values: { [key]: { value: false, source: 'global', machines: { gpu, other: true } } } });
    const ref: ObjectRef[] = [{ kind: 'machine', m: 'gpu' }];
    const install = (handler: () => void) =>
      definePlugins([
        {
          id: 'scoped',
          title: 'plugins.gui.title',
          icon: Files,
          commands: { 'scoped.open': { targets: ['machine'], multiple: true, hold: () => 'Confirm', run: handler } },
        },
      ]);
    switches(true);
    install(run);
    expect(commandEnabled('scoped.open')).toBe(false);
    expect(commandEnabled('scoped.open', ref)).toBe(true);
    expect(commandEnabled('scoped.open', [...ref, { kind: 'machine', m: 'm' }])).toBe(false);
    const stale = commandItem('scoped.open', ref);
    switches(false);
    switches(true);
    stale.run?.();
    expect(run).not.toHaveBeenCalled();
    const held = commandItem('scoped.open', ref);
    install(replacement);
    held.run?.();
    expect(replacement).not.toHaveBeenCalled();
    commandItem('scoped.open', ref).run?.();
    expect(replacement).toHaveBeenCalledWith(ref, { held: true });
  });

  it('rechecks the target while a shortcut is loading its plugin', async () => {
    const run = vi.fn();
    const base = { id: 'cold', title: 'plugins.gui.title' as const, icon: Files };
    let release!: (p: PluginDef) => void;
    const loading = new Promise<PluginDef>((done) => {
      release = done;
    });
    definePlugins([lazyPlugin({ ...base, commands: { 'cold.run': {} } }, () => loading)]);
    runCommand('cold.run');
    useStore.getState().selectMachine('gpu');
    useStore.getState().selectMachine('m');
    release({ ...base, commands: { 'cold.run': { run } } });
    await settle();
    expect(run).not.toHaveBeenCalled();
    runCommand('cold.run');
    expect(run).toHaveBeenCalledOnce();
  });

  it('never falls through to an application command shadowed by a disabled plugin', () => {
    const run = vi.fn();
    definePlugins([{ id: 'shadow', title: 'plugins.gui.title', icon: Files, commands: { 'tab.rename': { run } } }]);
    useSettings.setState({ values: { 'plugins.shadow.enabled': { value: false, source: 'global' } } });
    expect(commandEnabled('tab.rename')).toBe(false);
    runCommand('tab.rename');
    expect(run).not.toHaveBeenCalled();
    expect(useStore.getState().renaming).toBeUndefined();
  });

  it('includes a plugin’s commands that take the objects, which run on them', () => {
    const run = vi.fn();
    const plugin: PluginDef = {
      id: 'opener',
      title: 'plugins.gui.title',
      icon: Files,
      enableSetting: null,
      commands: {
        'opener.open': {
          targets: ['file', 'dir'],
          multiple: true,
          icon: Files,
          danger: true,
          enabled: (targets) => !targets || targets.length < 3,
          disabledReason: () => ({ text: 'Too many' }),
          hold: (targets) => (targets && targets.length > 1 ? 'Opens them all.' : undefined),
          run,
        },
      },
    };
    definePlugins([plugin]);
    const commandsBefore = useKeys.getState().commands;
    useKeys.setState({ commands: [...commandsBefore, { id: 'opener.open', section: 'app', when: 'terminal' }] });
    try {
      const files: ObjectRef[] = [
        { kind: 'file', m: 'm', path: '/a' },
        { kind: 'dir', m: 'm', path: '/b' },
      ];
      expect(commandsFor(files)).toEqual(['opener.open']);
      const item = commandItem('opener.open', files);
      expect(item).toMatchObject({ danger: true, hold: 'Opens them all.', disabled: false });
      expect(iconName(item.icon)).toBe('Files');
      item.run!();
      expect(run).toHaveBeenCalledWith(files, { held: true });
      const three = commandItem('opener.open', [...files, { kind: 'file', m: 'm', path: '/c' }]);
      expect(three).toMatchObject({ disabled: true, disabledReason: { text: 'Too many' } });
      expect(three.hold).toBeUndefined();
      // Without targets it runs as its key does.
      runCommand('opener.open');
      expect(run).toHaveBeenLastCalledWith();
    } finally {
      useKeys.setState({ commands: commandsBefore });
    }
  });
});

describe('plugin menus by kind', () => {
  it('asks a lazy plugin’s items of a kind once it has loaded, and loads it on the first ask', async () => {
    let loads = 0;
    const real: PluginDef = {
      id: 'lazymenu',
      title: 'plugins.gui.title',
      icon: Files,
      enableSetting: null,
      menus: {
        file: (ref, ctx) => [{ label: `open ${ref.path} at ${ctx.line}` }],
        machine: (ref) => [{ label: `on ${ref.m}` }],
      },
    };
    const stub = lazyPlugin({ id: 'lazymenu', title: 'plugins.gui.title', icon: Files, enableSetting: null, hasMenus: ['file'] }, () => {
      loads++;
      return Promise.resolve(real);
    });
    definePlugins([stub]);
    const file: ObjectRef = { kind: 'file', m: 'm', path: '/a.ts' };
    expect(pluginMenuEntries(file, { line: 3 })).toEqual([]);
    await vi.waitFor(() => expect(loads).toBe(1));
    await settle();
    expect(pluginMenuEntries(file, { line: 3 })).toMatchObject([{ label: 'open /a.ts at 3' }]);
    expect(pluginMenuEntries({ kind: 'machine', m: 'gpu' })).toMatchObject([{ label: 'on gpu' }]);
    expect(pluginMenuEntries({ kind: 'dir', m: 'm', path: '/' })).toEqual([]);
  });
});

describe('ContextMenu', () => {
  it('says why the active item is disabled, under its label, for the pointer and the keyboard', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(ContextMenu)));
    const ran: string[] = [];
    const item = (label: string, more: Partial<MenuItem> = {}): MenuItem => ({ label, run: () => ran.push(label), ...more });
    const ev = { clientX: 10, clientY: 10, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    await act(async () =>
      openMenu(ev, [
        item('Open'),
        item('New Workspace…', { disabled: true, disabledReason: 'offline' }),
        item('Move Up', { disabled: true }),
        item('Close'),
      ]),
    );
    const menu = () => host.querySelector<HTMLElement>('[role=menu]')!;
    const items = () => [...host.querySelectorAll<HTMLElement>('[role=menuitem]')];
    const key = (k: string) => act(async () => void menu().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })));
    const reason = (el: HTMLElement) => {
      const id = el.getAttribute('aria-describedby');
      return id ? document.getElementById(id)?.textContent : undefined;
    };
    await key('ArrowDown');
    expect(items()[0].classList.contains('sel')).toBe(true);
    expect(reason(items()[0])).toBeUndefined();
    // The keyboard stops at a disabled item that says why, and shows it.
    await key('ArrowDown');
    expect(items()[1].classList.contains('sel')).toBe(true);
    expect(reason(items()[1])).toBe('The machine is offline.');
    // Enter on it runs nothing and leaves the menu open.
    await key('Enter');
    expect(ran).toEqual([]);
    expect(useMenu.getState().menu).toBeDefined();
    // One that gives no reason is passed over, as before.
    await key('ArrowDown');
    expect(items()[3].classList.contains('sel')).toBe(true);
    expect(host.textContent).not.toContain('The machine is offline.');
    // The pointer on it shows the reason too.
    await act(async () => void items()[1].dispatchEvent(new MouseEvent('mouseover', { bubbles: true })));
    expect(reason(items()[1])).toBe('The machine is offline.');
    await act(async () => void items()[2].dispatchEvent(new MouseEvent('mouseover', { bubbles: true })));
    expect(host.textContent).not.toContain('The machine is offline.');
    expect(items().some((el) => el.classList.contains('sel'))).toBe(false);
    await act(async () => root.unmount());
    host.remove();
    useMenu.setState({ menu: undefined });
  });
});
