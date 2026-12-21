// @vitest-environment jsdom
import { dispatchInput, fillInput } from '@workspace/ui/testing/input';
import { mountResidents } from '../../plugin-host/platform/resident';
import { installProgramMenu } from '../../../../plugins/terminals/ui/programMenu';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

import { useStore } from '../../state/store';
import * as detached from '../../workbench/detachedWindow';
import { FakeHub, readyMachine, seedMachines, settle } from '../fakeTerms';
import { layoutOf, termTab, workspaceOf } from '../layoutFixtures';
import { closeMenu, isItem, openMenu, stepIndex, tidy, useMenu, type MenuEntry, type MenuItem } from '@workspace/ui/contextMenu';
import { allTabsMenu, paneMenu, sidebarMenu, surfaceMenu, tabMenu, tabsMenu, workspaceMenu } from '../../commands/menus';
import { rememberWorkspaceMachine } from '../../state/recentDirs';
import { actions } from '../../actions';
import { useKeys } from '../../commands/keybindings';
import { commandEnabled, keyHint, runCommand } from '../../commands/keymap';
import '../../commands/commands';
import { useDialog } from '@workspace/ui/dialogState';
import { ContextMenu } from '@workspace/ui/Menu';
import { vscodePlugin } from '../../../../plugins/vscode/ui';
import { vscodeOn } from '../fakeSettings';
import { withPlugins } from '../fixtures';

// VS Code is a plugin, off by default: these tests have it on.
beforeAll(() => mountResidents(installProgramMenu));
withPlugins([vscodePlugin]);
beforeEach(() => vscodeOn());

describe('menu entries', () => {
  const item = (label: string, disabled = false): MenuItem => ({ label, disabled, run: () => {} });
  it('drops stray separators', () => {
    const [a, b] = [item('a'), item('b')];
    expect(tidy(['sep', a, 'sep', 'sep', b, 'sep'])).toEqual([a, 'sep', b]);
    expect(tidy(['sep', 'sep'])).toEqual([]);
  });
  it('steps over separators and disabled items, wrapping around', () => {
    const e: MenuEntry[] = [item('a'), 'sep', item('b', true), item('c'), 'sep', item('d')];
    expect(stepIndex(e, -1, 1)).toBe(0);
    expect(stepIndex(e, 0, 1)).toBe(3);
    expect(stepIndex(e, 3, 1)).toBe(5);
    expect(stepIndex(e, 5, 1)).toBe(0);
    expect(stepIndex(e, 0, -1)).toBe(5);
    expect(stepIndex(e, e.length, -1)).toBe(5);
    expect(stepIndex([item('x', true), 'sep'], -1, 1)).toBe(-1);
  });
});

const layout = () =>
  layoutOf([
    workspaceOf([termTab('p1', { name: 'a' }), termTab('p2', { name: 'b' }), termTab('p3', { name: 'd' })], {
      id: 'w1w1w1w1',
      name: 'one',
      cwd: '/src',
    }),
    workspaceOf([termTab('p4')], { id: 'w2w2w2w2', name: 'two' }),
  ]);

const labels = (e: MenuEntry[]) => e.filter(isItem).map((i) => i.label);
const find = (e: MenuEntry[], label: string) => e.filter(isItem).find((i) => i.label === label)!;

describe('menus', () => {
  let hub: FakeHub;
  const tabNames = () => hub.layout('m')!.workspaces[0].tabs.map((t) => t.name);
  beforeEach(async () => {
    hub = new FakeHub();
    const term = (a: string, cwd: string) => FakeHub.term(a, { cwd });
    hub.machine('m', [term('p1', '/src'), term('p2', '/src'), term('p3', '/src'), term('p4', '/tmp')], layout());
    hub.install();
    seedMachines([readyMachine('m', { kind: 'local' })], 'm');
    hub.model.subscribe('m');
    await settle();
  });

  it('offers the pane commands, which act on that pane', async () => {
    expect(labels(paneMenu('m', 'p1'))).toEqual([
      'Rename Pane',
      'Copy Directory',
      'New Workspace Here',
      'Split Right',
      'Split Down',
      'Maximize Pane',
      'Move to Workspace',
      'Interrupt (Ctrl+C)',
      'End Program',
      'Restart Program',
      'Open in VS Code',
      'Show Changes in VS Code',
      'Open Git Graph',
      'Close Pane',
    ]);
    // Ending a terminal's program is held, and says what ends.
    expect(find(paneMenu('m', 'p1'), 'End Program').hold).toBe('Ends 1 terminal.');
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    useStore.setState({ toasts: [] });
    find(paneMenu('m', 'p1'), 'Copy Directory').run!();
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith('/src');
    expect(useStore.getState().toasts.at(-1)?.msg).toBe('Copied /src');
    find(paneMenu('m', 'p1'), 'Maximize Pane').run!();
    expect(labels(paneMenu('m', 'p1'))).toContain('Restore Pane');
    useStore.getState().setZoomed(undefined);
    find(paneMenu('m', 'p1'), 'Split Down').run!();
    await vi.waitFor(() => expect(hub.calls.some((c) => c.method === 'terminal.run')).toBe(true));
    // The new terminal starts in the split one's folder and goes below it.
    expect(hub.calls.find((c) => c.method === 'terminal.run')?.params).toEqual({
      keep: true,
      cwd: '/src',
      workspace: 'w1w1w1w1',
      display: expect.any(Object),
    });
    await settle();
    expect(hub.model.layout('m')!.workspaces[0].tabs[0]).toMatchObject({
      root: { split: 'vertical', children: [{ terminal: 'p1' }, { terminal: 't1' }] },
      focused: 't1',
    });
  });

  it('moves a pane to another workspace, or into a new one', async () => {
    const sub = find(paneMenu('m', 'p1'), 'Move to Workspace').submenu!;
    expect(labels(sub)).toEqual(['two', 'New Workspace…']);
    find(sub, 'two').run!();
    await settle();
    let l = hub.model.layout('m')!;
    expect(l.selected).toBe(1);
    expect(l.workspaces[0].tabs.map((t) => t.name)).toEqual(['b', 'd']);
    expect(l.workspaces[1].tabs.map((t) => t.focused)).toEqual(['p4', 'p1']);
    expect(l.workspaces[1].selected).toBe(1);
    // A new workspace's dialog asks for its folder, the pane's to begin with.
    const moving = actions.movePaneToNewWorkspace('m', 'p4');
    const req = useDialog.getState().current!;
    expect(req).toMatchObject({ kind: 'workspace', m: 'm', cwd: '/tmp' });
    if (req.kind !== 'workspace') throw new Error('no workspace dialog');
    expect(req.pickMachine).toBeUndefined();
    req.resolve({ cwd: '/tmp', label: 'three' });
    await moving;
    await settle();
    l = hub.model.layout('m')!;
    expect(l.workspaces.map((w) => w.name)).toEqual(['one', 'two', 'three']);
    expect(l.workspaces[2]).toMatchObject({ cwd: '/tmp', tabs: [{ root: { terminal: 'p4' }, focused: 'p4' }] });
    expect(l.workspaces[1].tabs.map((t) => t.focused)).toEqual(['p1']);
    expect(l.selected).toBe(2);
  });

  it('moves tabs and shows key hints only for the current tab', async () => {
    // No default binding renames a tab; a user's does.
    expect(find(tabMenu('m', 'w1w1w1w1', 0), 'Rename Tab').hint).toBeUndefined();
    const effective = useKeys.getState().effective;
    useKeys.setState({ effective: [...effective, { key: 'ctrl+k r', command: 'tab.rename', when: 'terminal' }] });
    const first = tabMenu('m', 'w1w1w1w1', 0);
    expect(find(first, 'Move Left').disabled).toBe(true);
    expect(find(first, 'Move Right').disabled).toBe(false);
    expect(find(first, 'Rename Tab').hint).toBe('Ctrl+K R');
    const last = tabMenu('m', 'w1w1w1w1', 2);
    expect(find(last, 'Move Right').disabled).toBe(true);
    expect(find(last, 'Rename Tab').hint).toBeUndefined();
    useKeys.setState({ effective });
    find(first, 'Move Right').run!();
    await settle();
    expect(tabNames()).toEqual(['b', 'a', 'd']);
    // The selection stays with its tab.
    expect(hub.model.layout('m')!.workspaces[0].selected).toBe(1);
  });

  it('moves from where the item is when the menu item runs', async () => {
    const menu = tabMenu('m', 'w1w1w1w1', 1);
    const select = find(allTabsMenu('m', 'w1w1w1w1', 0), 'b');
    const group = tabsMenu('m', 'w1w1w1w1', ['p1', 'p2']);
    const down = find(workspaceMenu('m', 'w1w1w1w1'), 'Move Down');
    // Another client moves "d" to the front and "one" to the end meanwhile.
    const l = layout();
    l.workspaces[0].tabs = [l.workspaces[0].tabs[2], l.workspaces[0].tabs[0], l.workspaces[0].tabs[1]];
    l.workspaces.reverse();
    const fm = hub.machines.get('m')!;
    fm.layout = l;
    fm.version++;
    hub.event('m', 'doc', '', { name: 'layout', version: fm.version });
    await settle();
    // The old hold named just "a"; it cannot now include "d".
    find(menu, 'Close Tabs to the Left').run!();
    select.run!();
    await settle();
    expect(hub.model.layout('m')!.workspaces[1].selected).toBe(2);
    const open = vi.spyOn(detached, 'openDetachedTab').mockResolvedValue(true);
    try {
      find(menu, 'Move to New Window').run!();
      expect(open).toHaveBeenCalledWith('m', 'w1w1w1w1', 2, expect.anything());
    } finally {
      open.mockRestore();
    }
    find(menu, 'Move Left').run!();
    down.run!();
    await settle();
    expect(hub.layout('m')!.workspaces.map((w) => w.name)).toEqual(['two', 'one']);
    expect(hub.layout('m')!.workspaces[1].tabs.map((t) => t.name)).toEqual(['d', 'b', 'a']);
    const connected = useStore.getState().connected;
    useStore.getState().setConnected(!connected);
    useStore.getState().setConnected(connected);
    find(menu, 'Move Right').run!();
    find(find(group, 'Move to Workspace').submenu!, 'two').run!();
    await settle();
    expect(hub.layout('m')!.workspaces[1].tabs.map((t) => t.name)).toEqual(['d', 'b', 'a']);
  });

  it('moves workspaces', async () => {
    const w2 = workspaceMenu('m', 'w2w2w2w2');
    expect(find(w2, 'Move Down').disabled).toBe(true);
    expect(find(w2, 'Close Workspace').hint).toBeUndefined();
    // No default binding closes a workspace: the current one's item shows none either.
    expect(find(workspaceMenu('m', 'w1w1w1w1'), 'Close Workspace').hint).toBeUndefined();
    find(w2, 'Move Up').run!();
    await settle();
    expect(hub.layout('m')!.workspaces.map((w) => w.name)).toEqual(['two', 'one']);
  });

  it('closes the other tabs or those to the right, and the other workspaces, at once with one Undo', async () => {
    const second = tabMenu('m', 'w1w1w1w1', 1);
    expect(labels(second).slice(-4)).toEqual(['Close Tab', 'Close Other Tabs', 'Close Tabs to the Right', 'Close Tabs to the Left']);
    // Closing several tabs is held, and says what ends; one tab closes at once.
    expect(find(second, 'Close Tabs to the Right').hold).toBe('Ends 1 terminal.');
    expect(find(second, 'Close Other Tabs').hold).toBe('Ends 2 terminals.');
    expect(find(second, 'Close Tab').hold).toBeUndefined();
    expect(find(tabMenu('m', 'w1w1w1w1', 2), 'Close Tabs to the Right').disabled).toBe(true);
    find(second, 'Close Tabs to the Right').run!();
    await settle();
    expect(tabNames()).toEqual(['a', 'b']);
    actions.undoClose();
    await settle();
    expect(tabNames()).toEqual(['a', 'b', 'd']);
    find(tabMenu('m', 'w1w1w1w1', 1), 'Close Other Tabs').run!();
    await settle();
    expect(tabNames()).toEqual(['b']);
    expect(useStore.getState().toasts.at(-1)?.msg).toBe('2 tabs closed.');
    // The commands act on the tab shown.
    expect(commandEnabled('tab.closeOthers')).toBe(false);
    expect(commandEnabled('tab.closeRight')).toBe(false);
    // One other workspace: closed at once, as Close Workspace closes, with Undo.
    expect(commandEnabled('workspace.closeOthers')).toBe(true);
    find(workspaceMenu('m', 'w2w2w2w2'), 'Close Other Workspaces').run!();
    await settle();
    expect(useDialog.getState().current?.kind).not.toBe('confirm');
    expect(hub.layout('m')!.workspaces.map((w) => w.name)).toEqual(['two']);
    expect(useStore.getState().toasts.at(-1)?.msg).toBe('Workspace “one” closed.');
    expect(find(workspaceMenu('m', 'w2w2w2w2'), 'Close Other Workspaces').disabled).toBe(true);
    actions.undoClose();
    await settle();
    expect(hub.layout('m')!.workspaces.map((w) => w.name)).toEqual(['one', 'two']);
  });

  it('pins a tab: it goes first, Close Others and Close to the Right leave it, Unpin takes it back', async () => {
    // The tabs are a, b, d; b is shown.
    expect(commandEnabled('tab.pin')).toBe(true);
    expect(commandEnabled('tab.unpin')).toBe(false);
    find(tabMenu('m', 'w1w1w1w1', 2), 'Pin Tab').run!();
    await settle();
    expect(tabNames()).toEqual(['d', 'a', 'b']);
    expect(hub.layout('m')!.workspaces[0].tabs[0].pinned).toBe(true);
    // The pinned tab's menu unpins it; a tab moved before it stops after it.
    expect(labels(tabMenu('m', 'w1w1w1w1', 0))).toContain('Unpin Tab');
    find(tabMenu('m', 'w1w1w1w1', 1), 'Move Left').run!();
    await settle();
    expect(tabNames()).toEqual(['d', 'a', 'b']);
    // Close Others from the last tab keeps the pinned one.
    find(tabMenu('m', 'w1w1w1w1', 2), 'Close Other Tabs').run!();
    await settle();
    expect(tabNames()).toEqual(['d', 'b']);
    // Only pinned tabs besides it: nothing to close.
    expect(find(tabMenu('m', 'w1w1w1w1', 1), 'Close Other Tabs').disabled).toBe(true);
    expect(find(tabMenu('m', 'w1w1w1w1', 0), 'Close Tabs to the Right').disabled).toBe(false);
    find(tabMenu('m', 'w1w1w1w1', 0), 'Unpin Tab').run!();
    await settle();
    expect(hub.layout('m')!.workspaces[0].tabs.some((t) => t.pinned)).toBe(false);
  });

  it('renames the focused pane and opens its menu from commands, which take no key', async () => {
    expect(keyHint('pane.rename')).toBe('');
    expect(commandEnabled('pane.rename')).toBe(true);
    runCommand('pane.rename');
    expect(useStore.getState().renaming).toMatchObject({ kind: 'pane', m: 'm', id: 'p1' });
    useStore.getState().setRenaming(undefined);
    runCommand('pane.actions');
    expect(useMenu.getState().menu?.entries.filter(isItem)[0].label).toBe('Rename Pane');
    closeMenu(false);
  });

  it("creates a tab in its workspace's folder, else the focused terminal's", async () => {
    await actions.newTab('m', 'w2w2w2w2');
    expect(hub.calls.filter((c) => c.method === 'terminal.run').pop()?.params).toEqual({
      keep: true,
      cwd: '/tmp',
      workspace: 'w2w2w2w2',
      display: expect.any(Object),
    });
    await actions.newTab('m', 'w1w1w1w1');
    expect(hub.calls.filter((c) => c.method === 'terminal.run').pop()?.params).toEqual({
      keep: true,
      cwd: '/src',
      workspace: 'w1w1w1w1',
      display: expect.any(Object),
    });
    await settle();
    expect(hub.layout('m')!.workspaces[0].tabs.length).toBe(4);
  });

  it("groups a terminal's text menu as terminals do, with its pane's items", () => {
    const shape = (e: MenuEntry[]) => e.map((x) => (isItem(x) ? x.label : '-'));
    const ctx = { m: 'm', pane: 'p1', cwd: '/src' };
    const own = { copy: vi.fn(), paste: vi.fn(), find: vi.fn(), selectAll: vi.fn(), clear: vi.fn() };
    const entries = surfaceMenu({ ctx, ...own });
    const list = shape(entries).filter((l) => l !== 'Download files…');
    expect(list.filter((l, i) => !(l === '-' && list[i - 1] === '-'))).toEqual([
      'Copy',
      'Paste',
      'Select All',
      'Find…',
      '-',
      'Split Right',
      'Split Down',
      '-',
      'Rename Pane',
      'Copy Directory',
      'New Workspace Here',
      '-',
      'Interrupt (Ctrl+C)',
      'End Program',
      'Restart Program',
      '-',
      'Close Pane',
      '-',
      'Clear Screen',
    ]);
    find(entries, 'Select All').run!();
    find(entries, 'Clear Screen').run!();
    expect(own.selectAll).toHaveBeenCalled();
    expect(own.clear).toHaveBeenCalled();
    expect(find(entries, 'Restart Program').hold).toBe('Ends 1 terminal and starts its program again.');
    find(entries, 'Rename Pane').run!();
    expect(useStore.getState().renaming).toMatchObject({ kind: 'pane', m: 'm', id: 'p1' });
    useStore.getState().setRenaming(undefined);
    // A terminal in no pane (the ssh login's) has none of its pane's items.
    expect(labels(surfaceMenu({ ctx: { m: 'm', cwd: '/src' }, ...own }))).not.toContain('Close Pane');
    // On the alternate screen the view gives no Clear.
    expect(labels(surfaceMenu({ ctx, ...own, clear: undefined }))).not.toContain('Clear Screen');
  });

  it('lets a new workspace from no machine’s menu choose its machine, the last one used first', async () => {
    localStorage.clear();
    rememberWorkspaceMachine('m');
    const making = actions.newWorkspace();
    const req = useDialog.getState().current!;
    expect(req).toMatchObject({ kind: 'workspace', m: 'm', cwd: '/src' });
    if (req.kind !== 'workspace') throw new Error('no workspace dialog');
    expect(req.pickMachine?.('m')).toBe('/src');
    req.resolve({ m: 'm', cwd: '/tmp', label: 'three' });
    await making;
    await settle();
    expect(hub.layout('m')!.workspaces.map((w) => w.name)).toEqual(['one', 'two', 'three']);
    // A machine's own menu makes it on that machine.
    void actions.newWorkspace('m');
    const own = useDialog.getState().current!;
    expect(own).toMatchObject({ kind: 'workspace', m: 'm' });
    expect(own.kind === 'workspace' && own.pickMachine).toBeFalsy();
    useDialog.setState({ current: undefined });
  });
});

describe('ContextMenu', () => {
  it('runs items from the keyboard and gives focus back', async () => {
    const host = document.createElement('div');
    const before = document.createElement('button');
    document.body.append(host, before);
    before.focus();
    const root = createRoot(host);
    await act(async () => root.render(createElement(ContextMenu)));

    const ran: string[] = [];
    const item = (label: string, disabled = false): MenuItem => ({ label, disabled, run: () => ran.push(label) });
    const ev = { clientX: 10, clientY: 10, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    await act(async () => openMenu(ev, [item('a'), 'sep', item('b', true), item('c')]));
    expect(ev.preventDefault).toHaveBeenCalled();
    const menu = () => host.querySelector<HTMLElement>('[role=menu]');
    expect(document.activeElement).toBe(menu());

    const key = (k: string) => act(async () => void menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })));
    const outer = vi.fn();
    window.addEventListener('keydown', outer);
    await key('ArrowDown');
    await key('ArrowDown');
    expect(host.querySelector('.context-item.sel')?.textContent).toBe('c');
    await key('Enter');
    expect(ran).toEqual(['c']);
    expect(outer).not.toHaveBeenCalled();
    window.removeEventListener('keydown', outer);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(before);

    await act(async () => openMenu(ev, [item('a')]));
    await key('Escape');
    expect(menu()).toBeNull();
    expect(ran).toEqual(['c']);

    // A click elsewhere closes it without stealing focus back.
    await act(async () => openMenu(ev, [item('a')]));
    await act(async () => void document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
    expect(useMenu.getState().menu).toBeUndefined();

    // So does scrolling a list, which scroll events reach without bubbling.
    await act(async () => openMenu(ev, [item('a')]));
    await act(async () => void before.dispatchEvent(new Event('scroll')));
    expect(useMenu.getState().menu).toBeUndefined();
    closeMenu(false);

    // A submenu opens with → (or by pointing at its item), its items run, ← goes back.
    const sub: MenuItem = { label: 'more', submenu: [item('x'), item('y')] };
    await act(async () => openMenu(ev, [item('a'), sub]));
    await key('ArrowDown');
    await key('ArrowDown');
    await key('ArrowRight');
    const menus = () => [...host.querySelectorAll<HTMLElement>('[role=menu]')];
    expect(menus()).toHaveLength(2);
    expect(document.activeElement).toBe(menus()[1]);
    await act(async () => void menus()[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })));
    expect(menus()).toHaveLength(1);
    await key('ArrowRight');
    await act(async () => void menus()[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
    await act(async () => void menus()[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
    await act(async () => void menus()[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(ran).toEqual(['c', 'y']);
    expect(menus()).toHaveLength(0);
    await act(async () => root.unmount());
  });

  it('draws inline items beside each other as one row of tiles: ← and → move along it, ↓ and ↑ leave it', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(ContextMenu)));
    const ran: string[] = [];
    const item = (label: string, inline = false): MenuItem => ({ label, inline, hint: '⌘T', run: () => ran.push(label) });
    const ev = { clientX: 10, clientY: 10, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    await act(async () => openMenu(ev, [item('terminal', true), item('browser', true), item('monitor', true), 'sep', item('claude')]));
    const menu = () => host.querySelector<HTMLElement>('[role=menu]')!;
    const row = menu().querySelector('.context-row')!;
    // A tile is its icon over its label, without a hint.
    expect([...row.querySelectorAll('.context-tile')].map((e) => e.textContent)).toEqual(['terminal', 'browser', 'monitor']);
    const active = () => menu().querySelector('.context-item.sel .ellipsis')?.textContent;
    const key = (k: string) => act(async () => void menu().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })));
    await key('ArrowDown');
    expect(active()).toBe('terminal');
    await key('ArrowRight');
    await key('ArrowRight');
    expect(active()).toBe('monitor');
    // The row's end: → does nothing more; ← goes back along it.
    await key('ArrowRight');
    expect(active()).toBe('monitor');
    await key('ArrowLeft');
    expect(active()).toBe('browser');
    // ↓ leaves the row, ↑ comes back into it.
    await key('ArrowDown');
    expect(active()).toBe('claude');
    await key('ArrowUp');
    expect(active()).toBe('monitor');
    await key('ArrowLeft');
    await key('Enter');
    expect(ran).toEqual(['browser']);
    await act(async () => root.unmount());
    host.remove();
  });

  it('filters its items as one types: Backspace widens, Escape clears, then closes', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(ContextMenu)));
    const ran: string[] = [];
    const item = (label: string, more: Partial<MenuItem> = {}): MenuItem => ({ label, run: () => ran.push(label), ...more });
    const ev = { clientX: 10, clientY: 10, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    await act(async () =>
      openMenu(ev, [
        item('Rename Tab'),
        'sep',
        item('New Tab'),
        item('Close Tab', { disabled: true }),
        item('website', { keywords: 'gpu' }),
      ]),
    );
    const menu = () => host.querySelector<HTMLElement>('[role=menu]');
    const field = () => host.querySelector<HTMLInputElement>('.context-filter input');
    const shown = () => [...host.querySelectorAll('.context-item')].map((e) => e.textContent);
    const key = (k: string, target: HTMLElement = (document.activeElement as HTMLElement) ?? menu()!) =>
      act(async () => void target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })));
    // A short menu shows no field until a key is typed.
    expect(field()).toBeNull();
    await key('t');
    expect(field()?.value).toBe('t');
    expect(document.activeElement).toBe(field());
    // Matched characters are marked; separators go; disabled items stay.
    expect(shown()).toEqual(['Rename Tab', 'New Tab', 'Close Tab', 'website']);
    const type = (v: string) =>
      act(async () => {
        const f = field()!;
        dispatchInput(f, v);
      });
    await type('tab');
    expect(shown()).toEqual(['Rename Tab', 'New Tab', 'Close Tab']);
    expect(host.querySelector('.context-item.sel')?.textContent).toBe('Rename Tab');
    expect(host.querySelector('.context-item.sel mark.match')?.textContent).toBe('Tab');
    await type('na');
    expect(shown()).toEqual(['Rename Tab']);
    // Letters that start words.
    await type('nt');
    expect(shown()).toEqual(['New Tab']);
    // Keywords match too, without marks.
    await type('gpu');
    expect(shown()).toEqual(['website']);
    await type('zz');
    expect(shown()).toEqual([]);
    expect(host.querySelector('.context-empty')?.textContent).toBe('No matching items');
    // Escape clears the filter, then closes the menu.
    await key('Escape', field()!);
    expect(field()?.value).toBe('');
    expect(shown()).toHaveLength(4);
    await key('Escape', field()!);
    expect(menu()).toBeNull();

    // Typing on the menu itself filters, and Backspace there widens.
    await act(async () => openMenu(ev, [item('alpha'), item('beta')]));
    menu()!.focus();
    await key('b', menu()!);
    expect(shown()).toEqual(['beta']);
    await key('Enter', field()!);
    expect(ran).toEqual(['beta']);
    await act(async () => root.unmount());
  });

  it('keeps long menus usable: a field from the start, pages, scrolling inside', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(ContextMenu)));
    const ran: string[] = [];
    const many: MenuItem[] = Array.from({ length: 300 }, (_, i) => ({ label: `workspace ${i}`, run: () => ran.push(String(i)) }));
    const ev = { clientX: 10, clientY: 10, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    await act(async () => openMenu(ev, [{ label: 'Move to Workspace', submenu: many }]));
    const menus = () => [...host.querySelectorAll<HTMLElement>('[role=menu]')];
    const key = (k: string) =>
      act(
        async () => void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })),
      );
    await key('ArrowDown');
    await key('ArrowRight');
    expect(menus()).toHaveLength(2);
    // The submenu of many items has its field, which has the keyboard.
    const field = menus()[1].querySelector<HTMLInputElement>('.context-filter input')!;
    expect(document.activeElement).toBe(field);
    expect(menus()[1].querySelectorAll('.context-item')).toHaveLength(300);
    await key('End');
    expect(menus()[1].querySelector('.context-item.sel')?.textContent).toBe('workspace 299');
    expect(scrolled).toHaveBeenCalled();
    await key('PageUp');
    expect(menus()[1].querySelector('.context-item.sel')?.textContent).toBe('workspace 291');
    // Scrolling the menu's own list keeps it open.
    await act(async () => void menus()[1].querySelector('.context-list')!.dispatchEvent(new Event('scroll')));
    expect(menus()).toHaveLength(2);
    // Typing narrows it; ← (in an empty field) goes back to the parent.
    await fillInput(field, '42');
    // In the menu's order.
    expect([...menus()[1].querySelectorAll('.context-item')].map((e) => e.textContent)).toEqual([
      'workspace 42',
      'workspace 142',
      'workspace 242',
    ]);
    await key('Enter');
    expect(ran).toEqual(['42']);
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    await act(async () => root.unmount());
  });
});

describe('sidebarMenu', () => {
  it("offers to add a machine in the sidebar's free space", () => {
    const entries = sidebarMenu();
    expect(entries.map((e) => (isItem(e) ? e.label : '-'))).toEqual(['New Workspace…', 'Add Machine…']);
  });
});
