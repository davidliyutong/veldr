// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const connMock = vi.hoisted(() => ({ setTheme: () => {}, retry: vi.fn(), stop: vi.fn() }));
vi.mock('../lib/conn', () => ({ conn: connMock }));

import { useStore } from '../state/store';
import { insertSlot, near } from '../workbench/reorderDrag';
import { dragBegins, edgeScroll, trackDrag } from '../workbench/drag';
import type { MachineState } from '../lib/machine';
import { FakeHub, settle } from './fakeTerms';
import { closeMenu, isItem, openMenu, stepIndex, tidy, useMenu, type MenuEntry, type MenuItem } from '../contextMenu';
import { machineMenu, paneMenu, sidebarMenu, surfaceMenu, tabMenu, tabsMenu, workspaceMenu } from '../commands/menus';
import type * as L from '../workbench/layout';
import { rememberWorkspaceMachine } from '../state/recentDirs';
import { actions } from '../actions';
import { restartArgv } from '../agentTerminal';
import { useKeys } from '../commands/keybindings';
import { commandEnabled, keyHint, runCommand } from '../commands/keymap';
import '../commands/commands';
import { useDialog } from '../dialog';
import { ContextMenu } from '../ui/Menu';
import { vscodePlugin } from '../plugins/vscode';
import { vscodeOn } from './fakeSettings';
import { expectConsole } from './consoleGuard';
import { withPlugins } from './fixtures';

// VS Code is a plugin, off by default: these tests have it on.
withPlugins([vscodePlugin]);
beforeEach(() => vscodeOn());

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const box = (left: number, width: number) => ({ left, top: 10, width, height: 20 });

describe('insertSlot', () => {
  // Three tabs at 0-100, 100-200, 200-300.
  const boxes = [box(0, 100), box(100, 100), box(200, 100)];
  it('maps a position to the slot nearest to it', () => {
    expect(insertSlot(boxes, 2, 20, 20, 'x')?.index).toBe(0);
    expect(insertSlot(boxes, 2, 120, 20, 'x')?.index).toBe(1);
    expect(insertSlot(boxes, 0, 260, 20, 'x')?.index).toBe(3);
    expect(insertSlot(boxes, 0, 900, 20, 'x')?.index).toBe(3);
    expect(insertSlot(boxes, 2, -50, 20, 'x')?.index).toBe(0);
  });
  it('has no slot on either side of the dragged item', () => {
    expect(insertSlot(boxes, 1, 120, 20, 'x')).toBeUndefined();
    expect(insertSlot(boxes, 1, 180, 20, 'x')).toBeUndefined();
    expect(insertSlot(boxes, 0, 20, 20, 'x')).toBeUndefined();
    expect(insertSlot(boxes, 2, 260, 20, 'x')).toBeUndefined();
    expect(insertSlot([], 0, 5, 20, 'x')).toBeUndefined();
  });
  it('puts the bar on the boundary', () => {
    expect(insertSlot(boxes, 2, 120, 20, 'x')?.box).toEqual({ left: 99, top: 10, width: 2, height: 20 });
    expect(insertSlot(boxes, 0, 290, 20, 'x')?.box).toEqual({ left: 299, top: 10, width: 2, height: 20 });
    const rows = [
      { left: 0, top: 0, width: 200, height: 30 },
      { left: 0, top: 34, width: 200, height: 30 },
    ];
    expect(insertSlot(rows, 1, 100, 5, 'y')).toEqual({ index: 0, box: { left: 0, top: -1, width: 200, height: 2 } });
    expect(insertSlot(rows, 0, 100, 60, 'y')).toEqual({ index: 2, box: { left: 0, top: 63, width: 200, height: 2 } });
  });
  it('picks the row under the pointer when tabs wrap', () => {
    // Tabs 0-2 on a first row, 3-4 on a second.
    const at = (left: number, top: number) => ({ left, top, width: 100, height: 28 });
    const wrapped = [at(0, 0), at(100, 0), at(200, 0), at(0, 31), at(100, 31)];
    // Within the second row, indexes count the whole list.
    expect(insertSlot(wrapped, 0, 120, 40, 'x')).toEqual({ index: 4, box: { left: 99, top: 31, width: 2, height: 28 } });
    expect(insertSlot(wrapped, 0, 5, 40, 'x')).toEqual({ index: 3, box: { left: -1, top: 31, width: 2, height: 28 } });
    expect(insertSlot(wrapped, 0, 290, 40, 'x')).toEqual({ index: 5, box: { left: 199, top: 31, width: 2, height: 28 } });
    // The end of the first row is the same slot, drawn on that row.
    expect(insertSlot(wrapped, 4, 290, 10, 'x')).toEqual({ index: 3, box: { left: 299, top: 0, width: 2, height: 28 } });
    expect(insertSlot(wrapped, 2, 290, 10, 'x')).toBeUndefined();
    expect(insertSlot(wrapped, 2, 5, 40, 'x')).toBeUndefined();
    // Outside the rows, the nearest row counts.
    expect(insertSlot(wrapped, 0, 120, 300, 'x')?.index).toBe(4);
    expect(insertSlot(wrapped, 4, 120, -50, 'x')?.index).toBe(1);
  });
});

describe('drag start', () => {
  it('counts pointer movement on the screen, not in the page', () => {
    const at = { screenX: 100, screenY: 5 };
    expect(dragBegins(at, { screenX: 103, screenY: 8 })).toBe(false);
    expect(dragBegins(at, { screenX: 106, screenY: 5 })).toBe(true);
  });

  it('starts no drag when the page moves under a pointer standing still', () => {
    // macOS full screen: the menu bar slides down and moves the page.
    const find = vi.fn(() => 1);
    trackDrag(
      { clientX: 100, clientY: 5, screenX: 100, screenY: 5, pointerId: 1 },
      {
        label: 'tab',
        find,
        marker: () => ({ box: { left: 0, top: 0, width: 1, height: 1 }, zone: 'slot' }),
        drop: () => Promise.resolve(),
      },
    );
    const move = (clientY: number, screenY: number) =>
      window.dispatchEvent(Object.assign(new Event('pointermove'), { pointerId: 1, clientX: 100, clientY, screenX: 100, screenY }));
    move(-24, 5);
    expect(document.querySelector('.drag-ghost')).toBeNull();
    move(-24, 40);
    expect(document.querySelector('.drag-ghost')).not.toBeNull();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(document.querySelector('.drag-ghost')).toBeNull();
  });

  it('scrolls the sidebar while the pointer is held near its top or bottom edge', () => {
    const rect = { left: 0, right: 200, top: 100, bottom: 500 };
    expect(edgeScroll(rect, 50, 300)).toBe(0);
    expect(edgeScroll(rect, 300, 490)).toBe(0);
    expect(edgeScroll(rect, 50, 499)).toBeGreaterThan(0);
    expect(edgeScroll(rect, 50, 101)).toBeLessThan(0);
    // Nearer the edge (or beyond it) is faster.
    expect(edgeScroll(rect, 50, 520)).toBeGreaterThan(edgeScroll(rect, 50, 480));

    vi.useFakeTimers();
    const list = document.createElement('div');
    list.className = 'sidebar-scroll';
    list.getBoundingClientRect = () => ({ ...rect, x: 0, y: 100, width: 200, height: 400, toJSON() {} });
    let top = 0;
    Object.defineProperty(list, 'scrollTop', { get: () => top, set: (v: number) => (top = v) });
    document.body.append(list);
    const find = vi.fn(() => 1);
    trackDrag(
      { clientX: 50, clientY: 300, screenX: 50, screenY: 300, pointerId: 1 },
      { label: 'ws', find, marker: () => ({ box: { left: 0, top: 0, width: 1, height: 1 }, zone: 'slot' }), drop: () => Promise.resolve() },
    );
    const move = (y: number) =>
      window.dispatchEvent(Object.assign(new Event('pointermove'), { pointerId: 1, clientX: 50, clientY: y, screenX: 50, screenY: y }));
    move(495);
    vi.advanceTimersByTime(160);
    expect(top).toBeGreaterThan(50);
    // The marker follows what scrolls into view.
    expect(find.mock.calls.length).toBeGreaterThan(5);
    const held = top;
    move(300);
    vi.advanceTimersByTime(160);
    expect(top).toBe(held);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    list.remove();
    vi.useRealTimers();
  });

  it('scrolls the tab bar’s strip sideways while the pointer is held near either end', () => {
    const rect = { left: 100, right: 500, top: 0, bottom: 30 };
    expect(edgeScroll(rect, 300, 15, 'x')).toBe(0);
    expect(edgeScroll(rect, 499, 15, 'x')).toBeGreaterThan(0);
    expect(edgeScroll(rect, 101, 15, 'x')).toBeLessThan(0);
    // Only over the strip's own height: a pane under it scrolls nothing.
    expect(edgeScroll(rect, 499, 60, 'x')).toBe(0);
    // Just past its end (over New Tab) is faster still.
    expect(edgeScroll(rect, 520, 15, 'x')).toBeGreaterThan(edgeScroll(rect, 480, 15, 'x'));

    vi.useFakeTimers();
    const bar = document.createElement('div');
    bar.className = 'tabbar';
    const strip = document.createElement('div');
    strip.className = 'tabs';
    strip.getBoundingClientRect = () => ({ ...rect, x: 100, y: 0, width: 400, height: 30, toJSON() {} });
    let left = 200;
    Object.defineProperty(strip, 'scrollLeft', { get: () => left, set: (v: number) => (left = v) });
    bar.append(strip);
    document.body.append(bar);
    const find = vi.fn(() => 1);
    trackDrag(
      { clientX: 300, clientY: 15, screenX: 300, screenY: 15, pointerId: 1 },
      {
        label: 'tab',
        find,
        marker: () => ({ box: { left: 0, top: 0, width: 1, height: 1 }, zone: 'slot' }),
        drop: () => Promise.resolve(),
      },
    );
    const move = (x: number) =>
      window.dispatchEvent(Object.assign(new Event('pointermove'), { pointerId: 1, clientX: x, clientY: 15, screenX: x, screenY: 15 }));
    move(495);
    vi.advanceTimersByTime(160);
    expect(left).toBeGreaterThan(250);
    // The marker follows the tabs that scroll into view.
    expect(find.mock.calls.length).toBeGreaterThan(5);
    move(105);
    vi.advanceTimersByTime(160);
    expect(left).toBeLessThan(250);
    const held = left;
    move(300);
    vi.advanceTimersByTime(160);
    expect(left).toBe(held);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    bar.remove();
    vi.useRealTimers();
  });
});

describe('near', () => {
  const list = (r: { left: number; top: number; width: number; height: number }) => {
    const el = document.createElement('div');
    el.getBoundingClientRect = () => ({ ...r, right: r.left + r.width, bottom: r.top + r.height }) as DOMRect;
    return el;
  };

  it('takes any position along a tab bar but only near a workspace list', () => {
    const tabs = list({ left: 100, top: 0, width: 300, height: 30 });
    expect(near(tabs, '.tab', 'data-tab-id', 900, 10, 'x')).toBeDefined();
    expect(near(tabs, '.tab', 'data-tab-id', 200, 80, 'x')).toBeUndefined();
    const ws = list({ left: 0, top: 100, width: 200, height: 100 });
    expect(near(ws, '.ws', 'data-ws-id', 50, 210, 'y')).toBeDefined();
    // Over the next machine's list.
    expect(near(ws, '.ws', 'data-ws-id', 50, 400, 'y')).toBeUndefined();
    expect(near(ws, '.ws', 'data-ws-id', 400, 150, 'y')).toBeUndefined();
  });
});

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

const layout = () => ({
  version: 2,
  workspaces: [
    {
      id: 'w1w1w1w1',
      name: 'one',
      cwd: '/src',
      tabs: [
        { root: { terminal: 'p1' }, focused: 'p1', name: 'a' },
        { root: { terminal: 'p2' }, focused: 'p2', name: 'b' },
        { root: { terminal: 'p3' }, focused: 'p3', name: 'd' },
      ],
      selected: 0,
    },
    { id: 'w2w2w2w2', name: 'two', cwd: '', tabs: [{ root: { terminal: 'p4' }, focused: 'p4' }], selected: 0 },
  ],
  selected: 0,
});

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
    const s = useStore.getState();
    s.setViewOnly(false);
    s.setMachines([{ id: 'm', label: 'm', kind: 'local', status: 'ready' } as unknown as MachineState]);
    s.selectMachine('m');
    hub.model.subscribe('m');
    await settle();
  });

  it('keeps only what reads when view only, and the browser menu shows where nothing is left', () => {
    useStore.getState().setViewOnly(true);
    // A pane's and a tab's place can still be copied; nothing changes anything.
    expect(labels(paneMenu('m', 'p1'))).toEqual(['Copy Directory']);
    expect(labels(tabMenu('m', 'w1w1w1w1', 0))).toEqual(['Copy Directory']);
    expect(workspaceMenu('m', 'w1w1w1w1')).toEqual([]);
    expect(tabsMenu('m', 'w1w1w1w1', ['p1', 'p2'])).toEqual([]);
    const ev = { clientX: 1, clientY: 1, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    openMenu(ev, workspaceMenu('m', 'w1w1w1w1'));
    expect(ev.preventDefault).not.toHaveBeenCalled();
    expect(useMenu.getState().menu).toBeUndefined();
  });

  it('offers the pane commands, which act on that pane', async () => {
    expect(labels(paneMenu('m', 'p1'))).toEqual([
      'Rename Pane',
      'Copy Directory',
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
    expect(hub.layout('m')!.workspaces[0].tabs[0]).toMatchObject({
      root: { split: 'vertical', children: [{ terminal: 'p1' }, { terminal: 't1' }] },
      focused: 't1',
    });
  });

  it('moves a pane to another workspace, or into a new one', async () => {
    const sub = find(paneMenu('m', 'p1'), 'Move to Workspace').submenu!;
    expect(labels(sub)).toEqual(['two', 'New Workspace…']);
    find(sub, 'two').run!();
    await settle();
    let l = hub.layout('m')!;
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
    l = hub.layout('m')!;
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
    expect(hub.layout('m')!.workspaces[0].selected).toBe(1);
  });

  it('moves from where the item is when the menu item runs', async () => {
    const left = find(tabMenu('m', 'w1w1w1w1', 2), 'Move Left');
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
    left.run!();
    down.run!();
    await settle();
    expect(hub.layout('m')!.workspaces.map((w) => w.name)).toEqual(['two', 'one']);
    expect(hub.layout('m')!.workspaces[1].tabs.map((t) => t.name)).toEqual(['d', 'a', 'b']);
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
    expect(useStore.getState().renaming).toEqual({ kind: 'pane', m: 'm', id: 'p1' });
    useStore.getState().setRenaming(undefined);
    runCommand('pane.actions');
    expect(useMenu.getState().menu?.entries.filter(isItem)[0].label).toBe('Rename Pane');
    closeMenu(false);
    useStore.getState().setViewOnly(true);
    expect(commandEnabled('pane.rename')).toBe(false);
    expect(commandEnabled('pane.actions')).toBe(false);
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

  it("groups a terminal's text menu as terminals do, with its pane's items, and keeps what reads when view only", () => {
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
    expect(useStore.getState().renaming).toEqual({ kind: 'pane', m: 'm', id: 'p1' });
    useStore.getState().setRenaming(undefined);
    // A terminal in no pane (the ssh login's) has none of its pane's items.
    expect(labels(surfaceMenu({ ctx: { m: 'm', cwd: '/src' }, ...own }))).not.toContain('Close Pane');
    // On the alternate screen the view gives no Clear.
    expect(labels(surfaceMenu({ ctx, ...own, clear: undefined }))).not.toContain('Clear Screen');
    useStore.getState().setViewOnly(true);
    expect(labels(surfaceMenu({ ctx, ...own, paste: undefined })).filter((l) => l !== 'Download files…')).toEqual([
      'Copy',
      'Select All',
      'Find…',
      'Copy Directory',
      'Clear Screen',
    ]);
  });

  it('restarts a terminal’s program in its place when held, with its name, and ends the old one', async () => {
    const split = { split: 'vertical' as const, ratio: 0.3, children: [{ terminal: 'p1' }, { terminal: 'p4' }] as [L.Node, L.Node] };
    hub.model.mutate('m', (l) => ({
      ...l,
      workspaces: l.workspaces.map((w, i) =>
        i ? { ...w, tabs: [] } : { ...w, tabs: w.tabs.map((t, k) => (k ? t : { ...t, root: split })) },
      ),
    }));
    // Started for a command, in /src, and named by the user.
    hub.event('m', 'restarted', 'p1', FakeHub.term('p1', { cwd: '/src', argv: ['make', 'watch'], labels: { name: 'build' } }));
    await settle();
    find(paneMenu('m', 'p1'), 'Restart Program').run!();
    await vi.waitFor(() => expect(hub.calls.some((c) => c.method === 'terminal.kill')).toBe(true));
    expect(hub.calls.find((c) => c.method === 'terminal.run')?.params).toMatchObject({
      argv: ['make', 'watch'],
      cwd: '/src',
      workspace: 'w1w1w1w1',
    });
    expect(hub.calls.find((c) => c.method === 'terminal.label')?.params).toEqual({ terminal: 't1', labels: { name: 'build' } });
    expect(hub.calls.find((c) => c.method === 'terminal.kill')?.params).toEqual({ terminal: 'p1' });
    await settle();
    // The new terminal took the old one's place in the split, which kept its ratio (below).
    expect(hub.layout('m')!.workspaces[0].tabs[0].root).toEqual({
      split: 'vertical',
      ratio: 0.3,
      children: [{ terminal: 't1' }, { terminal: 'p4' }],
    });
  });

  // An agent that is the terminal's own program comes back with the session
  // it ran (else afresh), never with the session arguments it was started
  // with; a shell that runs an agent restarts as the shell.
  it('restarts an agent with its session, not the arguments it was started with', () => {
    const uuid = '0d6e5c3e-6f51-4f6a-9a1d-2b8a4d7f0c11';
    const other = '7a1c0f7e-3b9b-4d7e-8f30-5c9e2d4b6a10';
    const rec = (argv: string[], agent?: string, session?: string) =>
      FakeHub.term('a1', { argv, ...(agent ? { agent } : {}), ...(session ? { agent_session: session } : {}) });
    expect(restartArgv(rec(['claude', '--resume', other], 'claude', uuid), ['claude', '--resume', other])).toEqual([
      'claude',
      '--resume',
      uuid,
    ]);
    expect(
      restartArgv(rec(['/usr/local/bin/claude', '--session-id', other], 'claude'), ['/usr/local/bin/claude', '--session-id', other]),
    ).toEqual(['claude']);
    expect(restartArgv(rec(['zsh'], 'claude', uuid), ['zsh'])).toEqual(['zsh']);
    expect(restartArgv(rec(['make', 'watch']), ['make', 'watch'])).toEqual(['make', 'watch']);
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
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(f, v);
        f.dispatchEvent(new Event('input', { bubbles: true }));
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
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '42');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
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

describe('machineMenu', () => {
  const labels = (entries: MenuEntry[]) => entries.map((e) => (isItem(e) ? e.label : '-'));
  const ssh = (status: string) => ({ id: 'gpu', label: 'gpu', kind: 'ssh', status }) as unknown as MachineState;

  it('moves a machine up or down among the machines, and puts it back when the hub refuses', async () => {
    expectConsole(['warn']);
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(new Response('{}', { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    try {
      useStore.getState().setViewOnly(false);
      useStore.getState().setMachines([{ ...ssh('ready'), id: 'local', kind: 'local' } as MachineState, ssh('ready')]);
      expect(find(machineMenu('local'), 'Move Up').disabled).toBe(true);
      expect(find(machineMenu('gpu'), 'Move Down').disabled).toBe(true);
      find(machineMenu('gpu'), 'Move Up').run!();
      expect(useStore.getState().order).toEqual(['gpu', 'local']);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(fetchMock.mock.calls[0][0]).toBe('/api/machines/order');
      expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'PUT', body: JSON.stringify({ order: ['gpu', 'local'] }) });

      fetchMock.mockImplementation(() => Promise.resolve(new Response('{"error":"invalid"}', { status: 400 })));
      find(machineMenu('gpu'), 'Move Down').run!();
      expect(useStore.getState().order).toEqual(['local', 'gpu']);
      await vi.waitFor(() => expect(useStore.getState().order).toEqual(['gpu', 'local']));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('disables a connected machine after asking, and enables a disabled one', async () => {
    const { useDialog } = await import('../dialog');
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(new Response('{}', { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    try {
      useStore.getState().setViewOnly(false);
      useStore.getState().setMachines([ssh('ready')]);
      const entries = machineMenu('gpu');
      expect(labels(entries)).toEqual([
        'New Workspace…',
        '-',
        'Machine Settings…',
        'Rename Machine',
        'Copy SSH Host',
        '-',
        'Troubleshooting',
        'Disable Machine…',
        '-',
        'Stop VS Code on gpu…',
        '-',
        'Remove Machine…',
      ]);
      (entries[7] as MenuItem).run!();
      const req = useDialog.getState().current;
      expect(req?.kind).toBe('confirm');
      if (req?.kind !== 'confirm') throw new Error('no dialog');
      req.resolve(true);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      expect(fetchMock.mock.calls[0][0]).toBe('/api/m/gpu/enabled');
      expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'PUT', body: JSON.stringify({ enabled: false }) });
      // The dialog offers to stop the terminal core too, unchecked.
      expect(req.check).toBe('Also stop its terminal service (ends every terminal there)');
      expect(req.checked).toBe(false);

      // Checked: the terminal core stops first, then the machine is disabled.
      fetchMock.mockClear();
      useDialog.setState({ current: undefined });
      find(machineMenu('gpu'), 'Disable Machine…').run!();
      const again = useDialog.getState().current;
      if (again?.kind !== 'confirm') throw new Error('no dialog');
      again.resolve(true, true);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(['/api/m/gpu/hc/stop', '/api/m/gpu/enabled']);

      // Already-offline machines disable directly without asking.
      for (const status of ['error', 'auth_required', 'connecting'] as const) {
        fetchMock.mockClear();
        useDialog.setState({ current: undefined });
        useStore.getState().setMachines([ssh(status)]);
        find(machineMenu('gpu'), 'Disable Machine…').run!();
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
        expect(useDialog.getState().current).toBeUndefined();
        expect(fetchMock.mock.calls[0][0]).toBe('/api/m/gpu/enabled');
        expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'PUT', body: JSON.stringify({ enabled: false }) });
      }

      // Connecting machines offer Stop (not Retry); error machines waiting in slow/auto retry offer BOTH Stop and Retry;
      // explicitly stopped machines offer Retry (not Stop).
      connMock.stop.mockClear();
      connMock.retry.mockClear();
      useStore.getState().setMachines([ssh('connecting')]);
      const connectingLabels = labels(tidy(machineMenu('gpu')));
      expect(connectingLabels).toContain('Stop');
      expect(connectingLabels).not.toContain('Retry');

      useStore.getState().setMachines([{ ...ssh('error'), retrying: true }]);
      const retryingLabels = labels(tidy(machineMenu('gpu')));
      expect(retryingLabels).toContain('Stop');
      expect(retryingLabels).toContain('Retry');
      find(machineMenu('gpu'), 'Stop').run!();
      expect(connMock.stop).toHaveBeenCalledWith('gpu');
      find(machineMenu('gpu'), 'Retry').run!();
      expect(connMock.retry).toHaveBeenCalledWith('gpu');

      connMock.retry.mockClear();
      useStore.getState().setMachines([{ ...ssh('error'), stopped: true }]);
      const stoppedLabels = labels(tidy(machineMenu('gpu')));
      expect(stoppedLabels).toContain('Retry');
      expect(stoppedLabels).not.toContain('Stop');
      find(machineMenu('gpu'), 'Retry').run!();
      expect(connMock.retry).toHaveBeenCalledWith('gpu');

      // Enabling does not ask.
      fetchMock.mockClear();
      useDialog.setState({ current: undefined });
      useStore.getState().setMachines([ssh('disabled')]);
      const off = machineMenu('gpu');
      expect(labels(tidy(off))).toEqual([
        'New Workspace…',
        '-',
        'Machine Settings…',
        'Rename Machine',
        'Copy SSH Host',
        '-',
        'Enable Machine',
        '-',
        'Remove Machine…',
      ]);
      expect((off[0] as MenuItem).disabled).toBe(true);
      find(off, 'Enable Machine').run!();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(fetchMock.mock.calls[0][1]).toMatchObject({ body: JSON.stringify({ enabled: true }) });
      expect(useDialog.getState().current).toBeUndefined();

      // A machine whose stored target the hub refuses is never connected:
      // rename and remove only.
      useStore.getState().setMachines([{ ...ssh('error'), code: 'invalid_target' }]);
      expect(labels(tidy(machineMenu('gpu')))).toEqual([
        'New Workspace…',
        '-',
        'Machine Settings…',
        'Rename Machine',
        'Copy SSH Host',
        '-',
        'Remove Machine…',
      ]);
      // Nor is the local machine where no agent runs on it (Windows).
      useStore.getState().setMachines([{ ...ssh('error'), id: 'local', kind: 'local', code: 'local_unsupported' } as MachineState]);
      expect(labels(tidy(machineMenu('local')))).toEqual(['New Workspace…', '-', 'Machine Settings…', 'Rename Machine']);
      // Machine Settings… opens the settings in the machine's scope.
      useStore.getState().setMachines([ssh('ready')]);
      find(machineMenu('gpu'), 'Machine Settings…').run!();
      expect(useStore.getState().settingsTab).toEqual({ view: { machine: 'gpu' }, active: true });
      useStore.getState().openSettings(false);

      useStore.getState().setViewOnly(true);
      expect(machineMenu('gpu')).toEqual([]);
    } finally {
      useStore.getState().setViewOnly(false);
      useDialog.setState({ current: undefined });
      vi.unstubAllGlobals();
    }
  });

  it('starts, restarts and stops the terminal core, asking before ending programs, one action at a time', async () => {
    const { useDialog } = await import('../dialog');
    let release: () => void = () => {};
    const fetchMock = vi.fn(
      (_url: string, _init?: RequestInit) =>
        new Promise<Response>((r) => {
          release = () => r(new Response('{}', { status: 200 }));
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      useStore.getState().setViewOnly(false);
      useStore.getState().setMachines([ssh('ready')]);
      // The terminal service's actions are under Troubleshooting.
      const service = (label: string) => find(find(machineMenu('gpu'), 'Troubleshooting').submenu!, label);
      const start = service('Start Terminal Service');
      expect(start.disabled).toBe(false);
      start.run!();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(fetchMock.mock.calls[0]).toEqual(['/api/m/gpu/hc/start', { method: 'POST' }]);
      // While it runs, the menu's actions are off and another does nothing.
      expect(service('Restart Terminal Service…').disabled).toBe(true);
      release();
      await vi.waitFor(() => expect(useStore.getState().hcBusy.gpu).toBeUndefined());

      service('Stop Terminal Service (Ends All Terminals)…').run!();
      await vi.waitFor(() => expect(useDialog.getState().current?.kind).toBe('confirm'));
      const ask = useDialog.getState().current;
      if (ask?.kind !== 'confirm') throw new Error('no dialog');
      expect(ask.title).toBe('Stop the terminal service of gpu?');
      ask.resolve(false);
      await settle();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      useDialog.setState({ current: undefined });

      service('Restart Terminal Service…').run!();
      await vi.waitFor(() => expect(useDialog.getState().current?.kind).toBe('confirm'));
      const again = useDialog.getState().current;
      if (again?.kind === 'confirm') again.resolve(true);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect(fetchMock.mock.calls[1][0]).toBe('/api/m/gpu/hc/restart');
      release();

      // Not connected: nothing to start there.
      useStore.getState().setMachines([ssh('error')]);
      expect(service('Start Terminal Service').disabled).toBe(true);
    } finally {
      useDialog.setState({ current: undefined });
      vi.unstubAllGlobals();
    }
  });

  it('removes an SSH machine after asking, and reports why it could not', async () => {
    expectConsole(['warn']);
    const { useDialog } = await import('../dialog');
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(new Response('{}', { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    const toast = vi.spyOn(useStore.getState(), 'toast');
    try {
      useStore.getState().setViewOnly(false);
      const saved = (status: string) => ({ ...ssh(status), target: 'u@gpu' }) as unknown as MachineState;
      // The local machine keeps its name and stays.
      useStore.getState().setMachines([{ id: 'local', label: 'mac', kind: 'local', status: 'ready' } as unknown as MachineState]);
      expect(labels(machineMenu('local'))).not.toContain('Remove Machine…');
      expect(labels(machineMenu('local'))).toContain('Rename Machine');

      for (const status of ['ready', 'disabled']) {
        useStore.getState().setMachines([saved(status)]);
        expect(labels(machineMenu('gpu')).slice(-2)).toEqual(['-', 'Remove Machine…']);
        expect(labels(machineMenu('gpu'))).toContain('Rename Machine');
      }
      const remove = machineMenu('gpu').find((e) => isItem(e) && e.label === 'Remove Machine…') as MenuItem;
      expect(remove.danger).toBe(true);

      // Declining sends nothing.
      remove.run!();
      let req = useDialog.getState().current;
      expect(req?.kind === 'confirm' && req.message).toContain('u@gpu');
      if (req?.kind === 'confirm') req.resolve(false);
      await Promise.resolve();
      expect(fetchMock).not.toHaveBeenCalled();

      useDialog.setState({ current: undefined });
      remove.run!();
      req = useDialog.getState().current;
      if (req?.kind === 'confirm') req.resolve(true);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      expect(fetchMock.mock.calls[0][0]).toBe('/api/m/gpu');
      expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'DELETE' });
      await vi.waitFor(() => expect(toast).toHaveBeenLastCalledWith('Removed gpu.'));

      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'save', detail: 'read-only file system' }), { status: 500 }));
      useDialog.setState({ current: undefined });
      remove.run!();
      req = useDialog.getState().current;
      if (req?.kind === 'confirm') req.resolve(true);
      await vi.waitFor(() =>
        expect(toast).toHaveBeenLastCalledWith(
          'Could not remove gpu: the machines file could not be saved (read-only file system).',
          undefined,
          undefined,
          'error',
        ),
      );

      // Every code of the hub is translated.
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'unknown' }), { status: 404 }));
      useDialog.setState({ current: undefined });
      remove.run!();
      req = useDialog.getState().current;
      if (req?.kind === 'confirm') req.resolve(true);
      await vi.waitFor(() =>
        expect(toast).toHaveBeenLastCalledWith('Could not remove gpu: the machine is no longer there.', undefined, undefined, 'error'),
      );
    } finally {
      toast.mockRestore();
      useDialog.setState({ current: undefined });
      vi.unstubAllGlobals();
    }
  });

  it("offers to add a machine in the sidebar's free space, except read-only", () => {
    useStore.getState().setViewOnly(false);
    const entries = sidebarMenu();
    expect(labels(entries)).toEqual(['New Workspace…', 'Add Machine…']);
    (entries[1] as MenuItem).run!();
    expect(useStore.getState().addMachine).toBe(true);
    useStore.getState().openAddMachine(false);
    useStore.getState().setViewOnly(true);
    expect(sidebarMenu()).toEqual([]);
    useStore.getState().setViewOnly(false);
  });

  it('renames an SSH machine in place, and says why it could not', async () => {
    expectConsole(['warn']);
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(new Response('{}', { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    const toast = vi.spyOn(useStore.getState(), 'toast');
    try {
      useStore.getState().setViewOnly(false);
      useStore.getState().setMachines([ssh('ready')]);
      (machineMenu('gpu').find((e) => isItem(e) && e.label === 'Rename Machine') as MenuItem).run!();
      expect(useStore.getState().renaming).toEqual({ kind: 'machine', m: 'gpu', id: 'gpu' });
      useStore.getState().setRenaming(undefined);

      // An unchanged or empty name sends nothing.
      await actions.renameMachine('gpu', 'gpu');
      await actions.renameMachine('gpu', '');
      expect(fetchMock).not.toHaveBeenCalled();
      await actions.renameMachine('gpu', 'GPU box');
      expect(fetchMock.mock.calls[0][0]).toBe('/api/m/gpu/label');
      expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'PUT', body: JSON.stringify({ label: 'GPU box' }) });

      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'label_taken' }), { status: 409 }));
      await actions.renameMachine('gpu', 'robot');
      expect(toast).toHaveBeenLastCalledWith('Could not rename gpu: another machine has this name.', undefined, undefined, 'error');
      // A code without a machine's text: the common one, never the hub's words.
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'forbidden', message: 'not allowed' }), { status: 403 }));
      await actions.renameMachine('gpu', 'robot');
      expect(toast).toHaveBeenLastCalledWith('Could not rename gpu: Your access does not allow this.', undefined, undefined, 'error');
      // A hub it cannot reach.
      fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await actions.renameMachine('gpu', 'robot');
      expect(toast).toHaveBeenLastCalledWith('Could not reach the Hub.', undefined, undefined, 'error');
    } finally {
      toast.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('adds a machine, and opens the authentication terminal when it needs a login', async () => {
    expectConsole(['warn']);
    const reply = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) => reply({ id: 'n1', status: 'connecting' }, 201));
    vi.stubGlobal('fetch', fetchMock);
    const toast = vi.spyOn(useStore.getState(), 'toast');
    try {
      useStore.getState().openAuth(undefined);
      expect(await actions.addMachine({ target: ' u@new ', label: ' New ' })).toBe(true);
      expect(fetchMock.mock.calls[0][0]).toBe('/api/machines');
      expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST', body: JSON.stringify({ target: 'u@new', label: 'New' }) });
      expect(toast).toHaveBeenLastCalledWith('Added New.');
      const st = (status: string) => ({ id: 'n1', label: 'New', kind: 'ssh', status }) as unknown as MachineState;
      useStore.getState().setMachines([st('connecting')]);
      expect(useStore.getState().auth).toBeUndefined();
      useStore.getState().setMachines([st('auth_required')]);
      expect(useStore.getState().auth).toBe('n1');
      useStore.getState().openAuth(undefined);
      // Once handled, later states open nothing.
      useStore.getState().setMachines([st('ready')]);
      useStore.getState().setMachines([st('auth_required')]);
      expect(useStore.getState().auth).toBeUndefined();

      fetchMock.mockReturnValueOnce(reply({ error: 'machine_exists' }, 409));
      expect(await actions.addMachine({ target: 'u@new', label: '' })).toBe(false);
      expect(toast).toHaveBeenLastCalledWith('Could not add u@new: the machine is there already.', undefined, undefined, 'error');
    } finally {
      toast.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
