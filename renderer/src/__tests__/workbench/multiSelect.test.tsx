// @vitest-environment jsdom
//
// Several tabs, workspaces or machines selected together and acted on at
// once: ⌘/Ctrl- and Shift-clicks, the keyboard of the tab bar and the
// sidebar, the menus of a selection, one confirmation naming what goes and
// one Undo for tabs, and dragging a block of rows.

import { installMachineSidebar } from '../../../../plugins/machines/ui/sidebar';
import { mountResidents } from '../../plugin-host/platform/resident';
import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';

vi.mock('../../lib/conn', () => ({ conn: { setTheme: () => {}, retry: vi.fn() } }));
// The panes are not what these tests are about.
vi.mock('../../terminal/desktopView', () => ({ registerTerminalRenderer: () => () => {}, TerminalView: () => null }));

import { useStore } from '../../state/store';
import { FakeHub, machineState, seedMachines, settle } from '../fakeTerms';
import { layoutOf, termTab, workspaceOf } from '../layoutFixtures';
import { answerConfirm } from '../answerDialog';
import type { MachineState } from '../../lib/machine';
import { Workspace } from '../../components/Workspace';
import { Sidebar } from '../../components/Sidebar';
import { ContextMenu } from '@workspace/ui/Menu';
import { useMenu, isItem, type MenuItem } from '@workspace/ui/contextMenu';
import { useDialog } from '@workspace/ui/dialogState';
import { clearMulti, clickRow, ofWsKey, selectedIds, useMulti, WORKSPACES, wsKey } from '../../workbench/multiSelect';
import { blockSlot } from '../../workbench/reorderDrag';
import { actions } from '../../actions';
import { resetClosed } from '../../workbench/closedPanes';
import { conn } from '../../lib/conn';
// The menus' items are the commands', which the app defines at its start.
import '../../commands/commands';

/** The workspaces selected, of machine m (the sidebar's selection spans machines). */
const wsIds = (m = 'm') =>
  selectedIds(WORKSPACES)
    .map(ofWsKey)
    .filter(([x]) => x === m)
    .map(([, id]) => id);

const layout = () =>
  layoutOf([
    workspaceOf([termTab('p1', { name: 'a' }), termTab('p2', { name: 'b' }), termTab('p3', { name: 'c' }), termTab('p4', { name: 'd' })], {
      id: 'w1w1w1w1',
      name: 'one',
      cwd: '/src',
    }),
    workspaceOf([termTab('p5')], { id: 'w2w2w2w2', name: 'two', cwd: '/tmp' }),
    workspaceOf([termTab('p6')], { id: 'w3w3w3w3', name: 'three', cwd: '/var' }),
  ]);

let hub: FakeHub;
const ui = withTestRoot();
const fetchMock = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(new Response('{}', { status: 200 })));

const machine = (id: string, kind: MachineState['kind'] = 'ssh', status: MachineState['status'] = 'ready') =>
  machineState(id, { label: id === 'm' ? 'box' : id, kind, status, target: `u@${id}`, info: null });

beforeAll(() => mountResidents(installMachineSidebar));
beforeEach(async () => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
  resetClosed();
  clearMulti();
  hub = new FakeHub();
  const terms = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map((a) => FakeHub.term(a, { cwd: '/src' }));
  hub.machine('m', terms, layout());
  hub.install();
  useStore.getState().setConnected(true);
  seedMachines([machine('m', 'local'), machine('gpu'), machine('db'), machine('web', 'ssh', 'disabled')], 'm');
  hub.model.subscribe('m');
  await settle();
});

afterEach(async () => {
  await ui.unmount();
  useMenu.setState({ menu: undefined });
  useDialog.setState({ current: undefined });
  vi.unstubAllGlobals();
});

const render = (c: () => React.ReactNode) =>
  ui.renderAsync(
    createElement(() => (
      <>
        {c()}
        <ContextMenu />
      </>
    )),
  );
const tabs = () => [...ui.host.querySelectorAll<HTMLElement>('.tab')];
const tabNames = () => hub.layout('m')!.workspaces[0].tabs.map((t) => t.name);
// jsdom is no Mac: Ctrl toggles a row.
const press = (el: HTMLElement, o: PointerEventInit = {}) =>
  act(async () => void el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, ...o })));
const key = (el: Element, k: string, o: KeyboardEventInit = {}) =>
  act(async () => void el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...o })));
const menuOf = async (el: HTMLElement) => {
  await act(async () => void el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })));
  return useMenu.getState().menu?.entries.filter(isItem) ?? [];
};
const item = (items: MenuItem[], label: string) => items.find((i) => i.label === label)!;
const flush = () => act(async () => void (await settle()));
const until = async (cond: () => boolean) => {
  for (let i = 0; i < 60 && !cond(); i++) await flush();
  expect(cond()).toBe(true);
};

describe('tabs selected together', () => {
  it('selects with Ctrl and Shift, starting from the tab shown, and acts on them from their menu', async () => {
    await render(() => <Workspace />);
    // Ctrl adds a tab without showing it; the tab shown is part of the selection.
    await press(tabs()[2], { ctrlKey: true });
    expect(hub.model.layout('m')!.workspaces[0].selected).toBe(0);
    expect(tabs().map((t) => t.classList.contains('multi'))).toEqual([true, false, true, false]);
    // Shift selects the tabs from the last one clicked; Ctrl adds more.
    await press(tabs()[3], { shiftKey: true });
    expect(selectedIds({ kind: 'tab', m: 'm', ws: 'w1w1w1w1' })).toEqual(['p3', 'p4']);
    await press(tabs()[0], { ctrlKey: true });
    expect(selectedIds({ kind: 'tab', m: 'm', ws: 'w1w1w1w1' })).toEqual(['p1', 'p3', 'p4']);
    // A right click on one of them: the selection's menu.
    const items = await menuOf(tabs()[3]);
    expect(items.map((i) => i.label)).toEqual(['Move to Workspace', 'Close 3 Tabs']);
    expect(
      item(items, 'Move to Workspace')
        .submenu!.filter(isItem)
        .map((i) => i.label),
    ).toEqual(['two', 'three', 'New Workspace…']);
    // Moving them: to the end of the other workspace, which is shown with the last of them.
    await act(async () => {
      item(item(items, 'Move to Workspace').submenu!.filter(isItem), 'three').run!();
      await settle();
    });
    const l = hub.model.layout('m')!;
    expect(l.workspaces[0].tabs.map((t) => t.name)).toEqual(['b']);
    expect(l.workspaces[2].tabs.map((t) => t.focused)).toEqual(['p6', 'p1', 'p3', 'p4']);
    expect(l.selected).toBe(2);
    expect(l.workspaces[2].selected).toBe(3);
  });

  it('closes them at once, and one Undo brings them all back in their places', async () => {
    await render(() => <Workspace />);
    await press(tabs()[1], { ctrlKey: true });
    await press(tabs()[3], { ctrlKey: true });
    // A right click on a tab outside the selection is that tab's menu, and clears it.
    expect((await menuOf(tabs()[2])).map((i) => i.label)).toContain('Rename Tab');
    expect(useMulti.getState().sel).toBeUndefined();
    await press(tabs()[1], { ctrlKey: true });
    await press(tabs()[3], { ctrlKey: true });
    const items = await menuOf(tabs()[1]);
    await act(async () => {
      item(items, 'Close 3 Tabs').run!();
      await settle();
    });
    expect(tabNames()).toEqual(['c']);
    expect(useStore.getState().toasts.at(-1)?.msg).toBe('3 tabs closed.');
    await act(async () => {
      actions.undoClose();
      await settle();
    });
    expect(tabNames()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('closes its own tab with any ×, one of the selection too, whose other tabs stay selected', async () => {
    await render(() => <Workspace />);
    const closeOf = (i: number) => tabs()[i].querySelector<HTMLButtonElement>('.tab-close')!;
    await press(tabs()[1], { ctrlKey: true });
    await press(tabs()[3], { shiftKey: true });
    expect(selectedIds({ kind: 'tab', m: 'm', ws: 'w1w1w1w1' })).toEqual(['p2', 'p3', 'p4']);
    // Every × names its own tab.
    expect(closeOf(2).getAttribute('aria-label')).toBe('Close Tab');
    expect(closeOf(0).getAttribute('aria-label')).toBe('Close Tab');
    // The × of a tab outside the selection closes it alone.
    await act(async () => closeOf(0).click());
    await flush();
    expect(tabNames()).toEqual(['b', 'c', 'd']);
    expect(selectedIds({ kind: 'tab', m: 'm', ws: 'w1w1w1w1' })).toEqual(['p2', 'p3', 'p4']);
    await act(async () => {
      actions.undoClose();
      await settle();
    });
    expect(tabNames()).toEqual(['a', 'b', 'c', 'd']);
    // The × of one of them closes that one; the others stay selected.
    await act(async () => closeOf(2).click());
    await flush();
    expect(tabNames()).toEqual(['a', 'b', 'd']);
    expect(selectedIds({ kind: 'tab', m: 'm', ws: 'w1w1w1w1' })).toEqual(['p2', 'p4']);
    await act(async () => {
      actions.undoClose();
      await settle();
    });
    expect(tabNames()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('is kept by the keyboard: arrows, Shift, Ctrl+A, Delete, Escape, F2 and the menu key', async () => {
    await render(() => <Workspace />);
    // The tab shown is the bar's tab stop, until the keyboard chooses one.
    expect(tabs().map((t) => t.tabIndex)).toEqual([0, -1, -1, -1]);
    await act(async () => actions.selectTab('m', 'w1w1w1w1', 2));
    await act(settle);
    expect(tabs().map((t) => t.tabIndex)).toEqual([-1, -1, 0, -1]);
    await act(async () => actions.selectTab('m', 'w1w1w1w1', 0));
    await act(settle);
    act(() => tabs()[0].focus());
    await key(tabs()[0], 'ArrowRight');
    expect(document.activeElement).toBe(tabs()[1]);
    expect(tabs().map((t) => t.tabIndex)).toEqual([-1, 0, -1, -1]);
    await key(tabs()[1], 'ArrowRight', { shiftKey: true });
    expect(selectedIds({ kind: 'tab', m: 'm', ws: 'w1w1w1w1' })).toEqual(['p2', 'p3']);
    await key(tabs()[2], 'Escape');
    expect(useMulti.getState().sel).toBeUndefined();
    await key(tabs()[2], 'a', { ctrlKey: true });
    expect(selectedIds({ kind: 'tab', m: 'm', ws: 'w1w1w1w1' })).toHaveLength(4);
    await key(tabs()[2], 'Escape');
    // Enter shows the tab; F2 renames it; the menu key opens its menu.
    await key(tabs()[2], 'Enter');
    await flush();
    expect(hub.model.layout('m')!.workspaces[0].selected).toBe(2);
    await key(tabs()[2], 'F2');
    expect(useStore.getState().renaming).toMatchObject({ kind: 'tab', m: 'm', ws: 'w1w1w1w1', id: 'p3' });
    await act(async () => useStore.getState().setRenaming(undefined));
    await key(tabs()[2], 'F10', { shiftKey: true });
    expect(useMenu.getState().menu?.entries.filter(isItem)[0].label).toBe('Rename Tab');
    await act(async () => useMenu.setState({ menu: undefined }));
    // Ctrl+Space adds a tab to the one shown; Delete closes the tab, or
    // the tabs selected with it.
    await key(tabs()[3], ' ', { ctrlKey: true });
    expect(selectedIds({ kind: 'tab', m: 'm', ws: 'w1w1w1w1' })).toEqual(['p3', 'p4']);
    await key(tabs()[3], 'Delete');
    await act(async () => {
      await answerConfirm();
      await settle();
    });
    expect(tabNames()).toEqual(['a', 'b']);
  });
});

describe('workspaces and machines selected together', () => {
  const rows = () => [...ui.host.querySelectorAll<HTMLElement>('.ws-item[data-ws-id]')];
  const heads = () => [...ui.host.querySelectorAll<HTMLElement>('.machine-head')];

  it('closes several workspaces at once, and one Undo brings them back with their terminals', async () => {
    await render(() => <Sidebar />);
    await act(async () => rows()[2].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })));
    expect(rows().map((r) => r.classList.contains('multi'))).toEqual([true, false, true]);
    // A plain click shows a workspace and clears the selection.
    await act(async () => rows()[1].click());
    await flush();
    expect(useMulti.getState().sel).toBeUndefined();
    expect(hub.model.layout('m')!.selected).toBe(1);
    await act(async () => rows()[2].dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })));
    expect(wsIds()).toEqual(['w2w2w2w2', 'w3w3w3w3']);
    const items = await menuOf(rows()[2]);
    expect(items.map((i) => i.label)).toEqual(['Mute 2 Workspaces', 'Close 2 Workspaces']);
    const before = hub.layout('m')!.workspaces;
    await act(async () => {
      items[1].run!();
      await settle();
    });
    expect(useDialog.getState().current).toBeUndefined();
    expect(hub.layout('m')!.workspaces.map((w) => w.name)).toEqual(['one']);
    expect(useMulti.getState().sel).toBeUndefined();
    expect(useStore.getState().toasts.at(-1)?.msg).toBe('2 workspaces closed.');
    // Their terminals run until the time to undo is over.
    expect(hub.calls.filter((c) => c.method === 'terminal.kill')).toEqual([]);
    await act(async () => {
      actions.undoClose();
      await settle();
    });
    expect(hub.layout('m')!.workspaces).toEqual(before);
    expect(useMulti.getState().sel).toBeUndefined();
  });

  it('selects workspaces of several machines, mutes them, and closes them asking once, with one Undo', async () => {
    hub.machine(
      'gpu',
      [FakeHub.term('g1', { cwd: '/srv' })],
      layoutOf(workspaceOf([termTab('g1')], { id: 'g1g1g1g1', name: 'train', cwd: '/srv' })),
    );
    hub.model.subscribe('gpu');
    await settle();
    await render(() => <Sidebar />);
    const rowOf = (m: string, ws: string) => ui.host.querySelector<HTMLElement>(`.ws-item[data-m="${m}"][data-ws-id="${ws}"]`)!;
    await act(async () => rowOf('m', 'w2w2w2w2').dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })));
    await act(async () => rowOf('gpu', 'g1g1g1g1').dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })));
    // The workspace shown started the selection.
    expect(selectedIds(WORKSPACES)).toEqual([wsKey('m', 'w1w1w1w1'), wsKey('m', 'w2w2w2w2'), wsKey('gpu', 'g1g1g1g1')]);
    expect(rowOf('gpu', 'g1g1g1g1').classList.contains('multi')).toBe(true);
    let items = await menuOf(rowOf('gpu', 'g1g1g1g1'));
    expect(items.map((i) => i.label)).toEqual(['Mute 3 Workspaces', 'Close 3 Workspaces']);
    await act(async () => items[0].run!());
    await flush();
    expect([hub.layout('m')!.workspaces[1].muted, hub.layout('gpu')!.workspaces[0].muted]).toEqual([true, true]);
    items = await menuOf(rowOf('m', 'w2w2w2w2'));
    expect(items[0].label).toBe('Unmute 3 Workspaces');
    // The menu's item is held when terminals end; Delete asks, once for
    // both machines' terminals, and one Undo brings them back.
    expect(items[1].hold).toBe('Ends 6 terminals.');
    await key(rowOf('gpu', 'g1g1g1g1'), 'Delete');
    const req = await act(async () => {
      const r = await answerConfirm(true);
      await settle();
      return r;
    });
    expect(req.message).toContain('“one”, “two”, “train”');
    expect(hub.layout('m')!.workspaces.map((w) => w.name)).toEqual(['three']);
    expect(hub.layout('gpu')!.workspaces).toEqual([]);
    expect(useMulti.getState().sel).toBeUndefined();
    expect(useStore.getState().toasts.filter((x) => x.msg === '3 workspaces closed.')).toHaveLength(1);
    await act(async () => {
      actions.undoClose();
      await settle();
    });
    expect(hub.layout('m')!.workspaces.map((w) => w.name)).toEqual(['one', 'two', 'three']);
    expect(hub.layout('gpu')!.workspaces.map((w) => w.name)).toEqual(['train']);
    expect(useMulti.getState().sel).toBeUndefined();
  });

  it('acts on several machines from their menu, asking once, and removes the SSH ones', async () => {
    await render(() => <Sidebar />);
    await act(async () => heads()[1].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })));
    await act(async () => heads()[3].dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })));
    expect(selectedIds({ kind: 'machine' })).toEqual(['gpu', 'db', 'web']);
    // Selecting does not fold or unfold.
    expect(heads().map((h) => h.getAttribute('aria-expanded'))).toEqual(['true', 'true', 'true', 'false']);
    const items = await menuOf(heads()[2]);
    expect(items.map((i) => i.label)).toEqual(['Enable Machine', 'Disable 2 Machines…', 'Remove 3 Machines…']);
    await act(async () => item(items, 'Remove 3 Machines…').run!());
    await until(() => useDialog.getState().current !== undefined);
    const req = useDialog.getState().current!;
    expect(req).toMatchObject({ title: 'Remove 3 machines?', message: expect.stringContaining('“gpu”, “db”, “web”') });
    await act(async () => {
      if (req.kind === 'confirm') req.resolve(true);
    });
    await until(() => fetchMock.mock.calls.filter(([, i]) => i?.method === 'DELETE').length === 3);
    expect(fetchMock.mock.calls.map(([u]) => u)).toEqual(['/api/m/gpu', '/api/m/db', '/api/m/web']);
    await until(() => useStore.getState().toasts.at(-1)?.msg === 'Removed 3 machines.');
  });

  it('disables several machines once, and retries those that failed', async () => {
    await act(async () =>
      useStore.getState().setMachines([machine('m', 'local'), machine('gpu', 'ssh', 'error'), machine('db'), machine('web')]),
    );
    await render(() => <Sidebar />);
    await act(async () => heads()[1].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })));
    await act(async () => heads()[2].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })));
    const items = await menuOf(heads()[1]);
    expect(items.map((i) => i.label)).toEqual(['Retry', 'Disable 2 Machines…', 'Remove 2 Machines…']);
    await act(async () => item(items, 'Retry').run!());
    expect(conn.retry).toHaveBeenCalledExactlyOnceWith('gpu');
    await act(async () => item(items, 'Disable 2 Machines…').run!());
    await until(() => useDialog.getState().current !== undefined);
    const req = useDialog.getState().current!;
    // One of them is connected: its terminal service may be stopped too.
    expect(req).toMatchObject({ title: 'Disable 2 machines?', check: expect.any(String), checked: false });
    await act(async () => {
      if (req.kind === 'confirm') req.resolve(true, false);
    });
    await until(() => fetchMock.mock.calls.length === 2);
    expect(fetchMock.mock.calls.map(([u, i]) => [u, i?.body])).toEqual([
      ['/api/m/gpu/enabled', '{"before":true,"after":false}'],
      ['/api/m/db/enabled', '{"before":true,"after":false}'],
    ]);
  });

  it('disables several already-offline machines directly without asking', async () => {
    await act(async () =>
      useStore.getState().setMachines([machine('m', 'local'), machine('gpu', 'ssh', 'error'), machine('db', 'ssh', 'auth_required')]),
    );
    await render(() => <Sidebar />);
    await act(async () => heads()[1].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })));
    await act(async () => heads()[2].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })));
    const items = await menuOf(heads()[1]);
    await act(async () => item(items, 'Disable 2 Machines…').run!());
    await until(() => fetchMock.mock.calls.length === 2);
    expect(useDialog.getState().current).toBeUndefined();
    expect(fetchMock.mock.calls.map(([u, i]) => [u, i?.body])).toEqual([
      ['/api/m/gpu/enabled', '{"before":true,"after":false}'],
      ['/api/m/db/enabled', '{"before":true,"after":false}'],
    ]);
  });

  it('moves through the rows with the keyboard, folds machines and selects workspaces', async () => {
    await render(() => <Sidebar />);
    const list = ui.host.querySelector<HTMLElement>('.sidebar-scroll')!;
    // The workspace shown is the list's tab stop.
    const stop = () => [...list.querySelectorAll<HTMLElement>('[data-nav]')].filter((e) => e.tabIndex === 0);
    expect(stop()).toEqual([rows()[0]]);
    // A press of the mouse leaves the keyboard where it is (the terminal), on rows and tabs alike.
    for (const el of [rows()[1], heads()[0]]) {
      const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      el.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
    }
    rows()[0].focus();
    await key(rows()[0], 'ArrowDown');
    expect(document.activeElement).toBe(rows()[1]);
    await key(rows()[1], 'ArrowDown', { shiftKey: true });
    expect(wsIds()).toEqual(['w2w2w2w2', 'w3w3w3w3']);
    // ← goes to the machine, ← again folds it, → unfolds it.
    await key(rows()[2], 'ArrowLeft');
    expect(document.activeElement).toBe(heads()[0]);
    await key(heads()[0], 'ArrowLeft');
    expect(rows()).toHaveLength(0);
    await key(heads()[0], 'ArrowRight');
    expect(rows()).toHaveLength(3);
    // Letters go to a row by its name; F2 renames; Enter shows.
    await key(heads()[0], 't');
    expect(document.activeElement).toBe(rows()[1]);
    await key(rows()[1], 'F2');
    expect(useStore.getState().renaming).toMatchObject({ kind: 'workspace', m: 'm', id: 'w2w2w2w2' });
    await act(async () => useStore.getState().setRenaming(undefined));
    await key(rows()[1], 'Enter');
    await flush();
    expect(hub.model.layout('m')!.selected).toBe(1);
    // Ctrl+A on a machine selects the machines.
    await key(heads()[1], 'a', { ctrlKey: true });
    expect(selectedIds({ kind: 'machine' })).toEqual(['m', 'gpu', 'db', 'web']);
  });
});

describe('a selection made with the mouse', () => {
  const rows = () => [...ui.host.querySelectorAll<HTMLElement>('.ws-item[data-ws-id]')];
  const mouse = (el: HTMLElement, o: MouseEventInit = {}) =>
    act(async () => {
      el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 1, ...o }));
      el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, ...o }));
      // The press ends: a drag it may have started is over.
      el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, pointerId: 1, ...o }));
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...o }));
    });
  // What has the keyboard before the click: the terminal, in the app.
  let terminal: HTMLTextAreaElement;
  beforeEach(() => {
    terminal = document.createElement('textarea');
    document.body.append(terminal);
    terminal.focus();
  });
  afterEach(() => terminal.remove());

  it("moves the keyboard to the row, so Escape, Ctrl+A and Delete are the list's and not the terminal's", async () => {
    await render(() => <Sidebar />);
    await mouse(rows()[1], { ctrlKey: true });
    expect(wsIds()).toEqual(['w1w1w1w1', 'w2w2w2w2']);
    expect(document.activeElement).toBe(rows()[1]);
    await key(document.activeElement!, 'a', { ctrlKey: true });
    expect(wsIds()).toHaveLength(3);
    await key(document.activeElement!, 'Escape');
    expect(useMulti.getState().sel).toBeUndefined();
    // A plain press still leaves the keyboard where it was.
    terminal.focus();
    await mouse(rows()[2]);
    expect(document.activeElement).toBe(terminal);
  });

  it('moves the keyboard to a tab selected with Shift or Ctrl', async () => {
    await render(() => <Workspace />);
    await mouse(tabs()[2], { shiftKey: true });
    expect(selectedIds({ kind: 'tab', m: 'm', ws: 'w1w1w1w1' })).toEqual(['p1', 'p2', 'p3']);
    expect(document.activeElement).toBe(tabs()[2]);
    await key(document.activeElement!, 'Escape');
    expect(useMulti.getState().sel).toBeUndefined();
  });

  it('is cleared by a press outside the rows, but not by one in a menu or a dialog', async () => {
    await render(() => <Sidebar />);
    const down = (el: Element) =>
      act(async () => void el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1 })));
    await mouse(rows()[1], { ctrlKey: true });
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    document.body.append(menu);
    await down(menu);
    menu.remove();
    expect(wsIds()).toHaveLength(2);
    // The sidebar's empty space, or the terminal.
    await down(ui.host.querySelector('.sidebar-scroll')!);
    expect(useMulti.getState().sel).toBeUndefined();
    await mouse(rows()[1], { ctrlKey: true });
    await down(terminal);
    expect(useMulti.getState().sel).toBeUndefined();
  });

  it('removes the capture-phase pointerdown listener when selection becomes empty', () => {
    const addSpy = vi.spyOn(document, 'addEventListener');
    const removeSpy = vi.spyOn(document, 'removeEventListener');
    try {
      const k1 = wsKey('m', 'w1w1w1w1');
      // Toggle one row on: capture-phase pointerdown listener attaches.
      clickRow({ shiftKey: false, metaKey: false, ctrlKey: true }, WORKSPACES, k1);
      expect(addSpy).toHaveBeenCalledWith('pointerdown', expect.any(Function), true);
      const handler = addSpy.mock.calls.find(([type, , capture]) => type === 'pointerdown' && capture === true)?.[1];
      expect(handler).toBeTypeOf('function');

      // Toggle the last selected row off: selection clears and listener detaches.
      clickRow({ shiftKey: false, metaKey: false, ctrlKey: true }, WORKSPACES, k1);
      expect(useMulti.getState().sel).toBeUndefined();
      expect(removeSpy).toHaveBeenCalledWith('pointerdown', handler, true);

      // Even a direct empty selection state detaches the capture-phase listener.
      addSpy.mockClear();
      removeSpy.mockClear();
      useMulti.setState({ sel: { kind: 'workspace', selection: [k1] } });
      expect(addSpy).toHaveBeenCalledWith('pointerdown', handler, true);
      useMulti.setState({ sel: { kind: 'workspace', selection: [] } });
      expect(removeSpy).toHaveBeenCalledWith('pointerdown', handler, true);
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });
});

describe('dragging a block', () => {
  // Five rows of 20 pixels from the top.
  const boxes = [0, 1, 2, 3, 4].map((i) => ({ left: 0, top: i * 20, width: 100, height: 20 }));
  const ids = ['a', 'b', 'c', 'd', 'e'];
  it('offers only the slots that change the order', () => {
    // b and d dragged: before a, between them, and at the end change it.
    expect(blockSlot(boxes, ids, ['b', 'd'], 50, 2, 'y')?.index).toBe(0);
    expect(blockSlot(boxes, ids, ['b', 'd'], 50, 98, 'y')?.index).toBe(5);
    expect(blockSlot(boxes, ids, ['b', 'd'], 50, 42, 'y')?.index).toBe(2);
    // b and c, together already, dropped beside themselves: nothing.
    expect(blockSlot(boxes, ids, ['b', 'c'], 50, 22, 'y')).toBeUndefined();
    expect(blockSlot(boxes, ids, ['b', 'c'], 50, 62, 'y')).toBeUndefined();
    expect(blockSlot(boxes, ids, ['b', 'c'], 50, 2, 'y')?.index).toBe(0);
  });

  it('moves workspaces as a block, keeping what is shown', async () => {
    actions.moveWorkspaces('m', ['w1w1w1w1', 'w3w3w3w3'], 2);
    await settle();
    const l = hub.model.layout('m')!;
    expect(l.workspaces.map((w) => w.name)).toEqual(['two', 'one', 'three']);
    expect(l.selected).toBe(1);
  });
});
