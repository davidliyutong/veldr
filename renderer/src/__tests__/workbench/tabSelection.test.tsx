// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { actions } from '../../actions';
import { resetClosed } from '../../workbench/closedPanes';
import { commands } from '../../commands/commands';
import { isItem } from '@workspace/ui/contextMenu';
import { useDetachedTabs } from '../../workbench/detachedWindow';
import { tabsMenu } from '../../commands/menus';
import { clearMulti, useMulti, extendTo, tabScope, selectedIds, clickRow } from '../../workbench/multiSelect';
import { useStore } from '../../state/store';
import type { MachineState } from '../../lib/machine';
import { FakeHub, settle } from '../fakeTerms';
import { answerConfirm } from '../answerDialog';

vi.mock('../../lib/conn', () => ({ conn: { setTheme: () => {}, retry: vi.fn() } }));

const scope = tabScope('m', 'ws1');
const makeLayout = () => ({
  version: 2,
  workspaces: [
    {
      id: 'ws1',
      name: 'main',
      cwd: '/src',
      tabs: [
        { id: 't1', root: { terminal: 't1' }, focused: 't1', name: 'one' },
        { id: 't2', root: { terminal: 't2' }, focused: 't2', name: 'two' },
        { id: 't3', root: { terminal: 't3' }, focused: 't3', name: 'three' },
        { id: 't4', root: { terminal: 't4' }, focused: 't4', name: 'four' },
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
  s.openSettings(false);
  s.setMachines([{ id: 'm', label: 'box', kind: 'local', status: 'ready' } as unknown as MachineState]);
  s.selectMachine('m');
  hub.model.subscribe('m');
  await settle();
});

afterEach(() => {
  clearMulti();
  useDetachedTabs.setState({ records: {} });
});

const tabNames = () => hub.layout('m')!.workspaces[0].tabs.map((t) => t.name);

describe('tabSelection multi-select and batch close', () => {
  it('closes all selected tabs via tab.close (Cmd/Ctrl+Shift+W) and tab.closeSelected with one Undo and clears selection', async () => {
    // Without multi-selection, tab.closeSelected is disabled and tab.close closes only the active tab.
    expect(commands['tab.closeSelected'].enabled?.()).toBe(false);

    // Select t1, t2, t3 via Shift+Click and press tab.close.
    extendTo(scope, 't1', 't3');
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
    for (const key of ['t2', 't4']) clickRow({ shiftKey: false, ctrlKey: true, metaKey: false }, scope, key);
    expect(selectedIds(scope)).toEqual(['t2', 't4']);
    commands['tab.closeSelected'].run();
    await answerConfirm(false);
    await settle();
    expect(selectedIds(scope)).toEqual(['t2', 't4']);
    commands['tab.closeSelected'].run();
    expect((await answerConfirm()).message).toContain('2 terminals');
    await settle();
    expect(tabNames()).toEqual(['one', 'three']);
    expect(useMulti.getState().sel).toBeUndefined();
  });

  it('does not touch a detached tab during batch close and shows the affected terminal count', async () => {
    useDetachedTabs.setState({ records: { w1: { winId: 'w1', m: 'm', panes: ['t2'] } } });
    extendTo(scope, 't1', 't3'); // visible range: [t1, t3] (t2 skipped)
    const menu = tabsMenu('m', 'ws1', selectedIds(scope)).filter(isItem);
    const closeItem = menu.find((i) => i.label === 'Close 2 Tabs');
    expect(closeItem).toBeDefined();

    // Held in the menu while terminals end; from the keyboard it asks.
    expect(closeItem?.hold).toBe('Ends 2 terminals.');
    commands['tab.closeSelected'].run();
    await answerConfirm();
    await settle();
    // Detached tab 'two' and unselected tab 'four' remain intact.
    expect(tabNames()).toEqual(['two', 'four']);
    expect(useMulti.getState().sel).toBeUndefined();
  });
});
