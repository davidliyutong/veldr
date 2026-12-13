// @vitest-environment jsdom
//
// Multi-select batch tab close: Shift+Click range selection, Cmd/Ctrl+Click
// toggle selection, detached-tab exclusion, context menu shortcut hint,
// keyboard shortcut (tab.close / tab.closeSelected), single Undo restoration,
// and EN + zh-CN i18n coverage.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { actions } from '../actions';
import { resetClosed } from '../workbench/closedPanes';
import { commands } from '../commands/commands';
import { isItem } from '../contextMenu';
import { useDetachedTabs } from '../workbench/detachedWindow';
import { en } from '../i18n/en';
import { zhCN } from '../i18n/zh-CN';
import { tabsMenu } from '../commands/menus';
import { clearMulti, useMulti } from '../state/multiSelect';
import { useStore } from '../state/store';
import {
  clearTabSelection,
  clickTabSelection,
  closeSelectedTabs,
  hasMultiSelectedTabs,
  isTabSelected,
  selectAllTabs,
  selectedTabKeys,
  selectTabRange,
  toggleTabSelection,
  visibleTabKeys,
} from '../state/tabSelection';
import type { MachineState } from '../lib/machine';
import { FakeHub, settle } from './fakeTerms';
import { answerConfirm } from './answerDialog';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, retry: vi.fn() } }));

const makeLayout = () => ({
  version: 2,
  workspaces: [
    {
      id: 'ws1',
      name: 'main',
      cwd: '/src',
      tabs: [
        { root: { terminal: 't1' }, focused: 't1', name: 'one' },
        { root: { terminal: 't2' }, focused: 't2', name: 'two' },
        { root: { terminal: 't3' }, focused: 't3', name: 'three' },
        { root: { terminal: 't4' }, focused: 't4', name: 'four' },
      ],
      selected: 0,
    },
  ],
  selected: 0,
});

let hub: FakeHub;

beforeEach(async () => {
  resetClosed();
  clearMulti();
  useDetachedTabs.setState({ records: {} });
  hub = new FakeHub();
  hub.machine(
    'm',
    ['t1', 't2', 't3', 't4'].map((a) => FakeHub.term(a, { cwd: '/src' })),
    makeLayout(),
  );
  hub.install();
  const s = useStore.getState();
  s.setViewOnly(false);
  s.openSettings(false);
  s.setMachines([{ id: 'm', label: 'box', kind: 'local', status: 'ready' } as unknown as MachineState]);
  s.selectMachine('m');
  hub.model.subscribe('m');
  await settle();
});

afterEach(() => {
  clearTabSelection();
  useDetachedTabs.setState({ records: {} });
});

const tabNames = () => hub.layout('m')!.workspaces[0].tabs.map((t) => t.name);

describe('tabSelection multi-select and batch close', () => {
  it('supports Shift+Click range selection, Cmd/Ctrl+Click toggle selection, and excludes detached tabs', () => {
    expect(visibleTabKeys('m', 'ws1')).toEqual(['t1', 't2', 't3', 't4']);

    // Shift+Click from active tab t1 to t3 selects range [t1, t2, t3].
    expect(clickTabSelection({ shiftKey: true, metaKey: false, ctrlKey: false }, 'm', 'ws1', 't3', 't1')).toBe(true);
    expect(selectedTabKeys('m', 'ws1')).toEqual(['t1', 't2', 't3']);
    expect(hasMultiSelectedTabs('m', 'ws1')).toBe(true);
    expect(isTabSelected('m', 'ws1', 't2')).toBe(true);
    expect(isTabSelected('m', 'ws1', 't4')).toBe(false);

    // Cmd/Ctrl+Click toggles t2 off and t4 on.
    toggleTabSelection('m', 'ws1', 't2', 't1');
    toggleTabSelection('m', 'ws1', 't4', 't1');
    expect(selectedTabKeys('m', 'ws1')).toEqual(['t1', 't3', 't4']);

    // Plain click clears selection.
    expect(clickTabSelection({ shiftKey: false, metaKey: false, ctrlKey: false }, 'm', 'ws1', 't1', 't1')).toBe(false);
    expect(hasMultiSelectedTabs('m', 'ws1')).toBe(false);

    // Detaching t2 excludes it from visibleTabKeys and Shift+Click range selections.
    useDetachedTabs.setState({ records: { w1: { winId: 'w1', m: 'm', initialPane: 't2', panes: ['t2'] } } });
    expect(visibleTabKeys('m', 'ws1')).toEqual(['t1', 't3', 't4']);
    selectTabRange('m', 'ws1', 't1', 't4');
    expect(selectedTabKeys('m', 'ws1')).toEqual(['t1', 't3', 't4']);

    selectAllTabs('m', 'ws1', 't1');
    expect(selectedTabKeys('m', 'ws1')).toEqual(['t1', 't3', 't4']);
  });

  it('closes all selected tabs via tab.close (Cmd/Ctrl+Shift+W) and tab.closeSelected with one Undo and clears selection', async () => {
    // Without multi-selection, tab.closeSelected is disabled and tab.close closes only the active tab.
    expect(commands['tab.closeSelected'].enabled?.()).toBe(false);

    // Select t1, t2, t3 via Shift+Click and press tab.close.
    selectTabRange('m', 'ws1', 't1', 't3');
    expect(commands['tab.closeSelected'].enabled?.()).toBe(true);
    commands['tab.close'].run();
    // From the keyboard, several terminals ending ask first.
    expect((await answerConfirm()).title).toBe('Close 3 tabs?');
    await settle();
    expect(tabNames()).toEqual(['four']);
    expect(useMulti.getState().sel).toBeUndefined();
    expect(commands['tab.closeSelected'].enabled?.()).toBe(false);

    // Single Undo restores all 3 closed tabs in their original positions.
    actions.undoClose();
    await settle();
    expect(tabNames()).toEqual(['one', 'two', 'three', 'four']);

    // Select t2 and t4 via Cmd/Ctrl+Click and invoke tab.closeSelected directly.
    toggleTabSelection('m', 'ws1', 't2', 't1'); // selects [t1, t2]
    toggleTabSelection('m', 'ws1', 't1', 't1'); // removes t1 -> [t2]
    toggleTabSelection('m', 'ws1', 't4', 't1'); // adds t4 -> [t2, t4]
    expect(selectedTabKeys('m', 'ws1')).toEqual(['t2', 't4']);
    commands['tab.closeSelected'].run();
    expect((await answerConfirm()).message).toContain('2 terminals');
    await settle();
    expect(tabNames()).toEqual(['one', 'three']);
    expect(useMulti.getState().sel).toBeUndefined();
  });

  it('does not touch a detached tab during batch close and exposes tabsMenu shortcut + i18n keys', async () => {
    useDetachedTabs.setState({ records: { w1: { winId: 'w1', m: 'm', initialPane: 't2', panes: ['t2'] } } });
    selectTabRange('m', 'ws1', 't1', 't3'); // visible range: [t1, t3] (t2 skipped)
    const menu = tabsMenu('m', 'ws1', selectedTabKeys('m', 'ws1')).filter(isItem);
    const closeItem = menu.find((i) => i.label === 'Close 2 Tabs');
    expect(closeItem).toBeDefined();

    // Held in the menu while terminals end; from the keyboard it asks.
    expect(closeItem?.hold).toBe('Ends 2 terminals.');
    const closing = closeSelectedTabs('m', 'ws1');
    await answerConfirm();
    expect(await closing).toBe(true);
    await settle();
    // Detached tab 'two' and unselected tab 'four' remain intact.
    expect(tabNames()).toEqual(['two', 'four']);
    expect(useMulti.getState().sel).toBeUndefined();

    // Verify EN & zh-CN translations exist for batch close & GUI IME keys.
    expect(en['command.tab.closeSelected']).toBeTruthy();
    expect(zhCN['command.tab.closeSelected']).toBeTruthy();
    expect(en['menu.closeTabs']).toBeTruthy();
    expect(zhCN['menu.closeTabs']).toBeTruthy();
    expect(en['gui.ime.keysym']).toBeTruthy();
    expect(zhCN['gui.ime.keysym']).toBeTruthy();
    expect(en['gui.ime.paste']).toBeTruthy();
    expect(zhCN['gui.ime.paste']).toBeTruthy();
  });
});
