// @vitest-environment jsdom
//
// The undo history with a terminal core: Undo (app.undo) takes back the
// newest closing, then the one before; moving tabs to another workspace
// offers Undo, which puts them back at their places (and takes away a
// workspace made for them), and fails, saying why, once they moved on.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FakeHub } from '../fakeTerms';
import { useStore } from '../../state/store';
import type { MachineState } from '../../lib/machine';
import { actions } from '../../actions';
import { runCommand } from '../../commands/keymap';
import '../../commands/commands';
import { resetClosed } from '../../workbench/closedPanes';
import { resetHistory } from '../../core/paneHistory';
import { t } from '../../i18n';
import * as L from '../../core/layout';
import { resetUndoHistory, undoEntries, undoEntry, undoLatest } from '@workspace/ui/undoHistory';

describe('the undo history with a terminal core', () => {
  let hub: FakeHub;
  const term = (address: string) => FakeHub.term(address, { pid: 10, cwd: '/srv' });
  const tab = (terminal: string): L.Tab => ({ id: terminal, root: { terminal }, focused: terminal });
  const layout = () => hub.model.layout('m')!;
  const panes = (ws: string) =>
    layout()
      .workspaces.find((w) => w.id === ws)
      ?.tabs.map((x) => L.panesOf(x.root as L.Node)[0]);
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

  beforeEach(async () => {
    vi.useFakeTimers();
    resetClosed(60_000);
    resetHistory();
    resetUndoHistory();
    hub = new FakeHub();
    hub.machine('m', [term('t1'), term('t2'), term('t3'), term('t4')], {
      version: 2,
      workspaces: [
        { id: 'aaaaaaaa', name: 'a', cwd: '', tabs: [tab('t1'), tab('t2'), tab('t3')], selected: 1 },
        { id: 'bbbbbbbb', name: 'b', cwd: '', tabs: [tab('t4')], selected: 0 },
      ],
      selected: 0,
    });
    hub.install();
    const s = useStore.getState();
    s.upsertMachine({ id: 'm', label: 'm', kind: 'local', status: 'ready' } as unknown as MachineState);
    s.selectMachine('m');
    hub.model.subscribe('m');
    useStore.setState({ toasts: [] });
    await tick();
  });

  afterEach(() => {
    resetClosed();
    resetUndoHistory();
    useStore.setState({ toasts: [] });
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('Undo takes back the newest closing, then the one before', async () => {
    await actions.closeTab('m', 'aaaaaaaa', 2);
    await tick();
    await actions.closeTab('m', 'aaaaaaaa', 0);
    await tick();
    expect(panes('aaaaaaaa')).toEqual(['t2']);
    runCommand('app.undo');
    await tick();
    expect(panes('aaaaaaaa')).toEqual(['t1', 't2']);
    runCommand('app.undo');
    await tick();
    expect(panes('aaaaaaaa')).toEqual(['t1', 't2', 't3']);
    expect(undoEntries().map((e) => e.state)).toEqual(['undone', 'undone']);
  });

  it('moving tabs to another workspace offers Undo, which puts them back at their places', async () => {
    actions.moveTabsToWorkspace('m', ['t1', 't3'], 'bbbbbbbb');
    await tick();
    expect(panes('aaaaaaaa')).toEqual(['t2']);
    expect(panes('bbbbbbbb')).toEqual(['t4', 't1', 't3']);
    expect(undoEntries()[0]).toMatchObject({ label: t('moved.tabs', { n: 2, workspace: 'b' }), state: 'ready' });
    expect(await undoLatest()).toBe(true);
    await tick();
    expect(panes('aaaaaaaa')).toEqual(['t1', 't2', 't3']);
    expect(panes('bbbbbbbb')).toEqual(['t4']);
    // The tab shown there before is shown again.
    expect(layout().workspaces[0].selected).toBe(1);
  });

  it('takes away a workspace made for them, left empty', async () => {
    actions.moveTabsToWorkspace('m', ['t2'], 'cccccccc', { name: 'c', cwd: '/srv' });
    await tick();
    expect(panes('cccccccc')).toEqual(['t2']);
    expect(undoEntries()[0].label).toBe(t('moved.tab', { workspace: 'c' }));
    expect(await undoLatest()).toBe(true);
    await tick();
    expect(layout().workspaces.map((w) => w.id)).toEqual(['aaaaaaaa', 'bbbbbbbb']);
    expect(panes('aaaaaaaa')).toEqual(['t1', 't2', 't3']);
  });

  it('fails, saying why, once they moved on', async () => {
    actions.moveTabsToWorkspace('m', ['t1'], 'bbbbbbbb');
    await tick();
    actions.moveTabsToWorkspace('m', ['t1'], 'aaaaaaaa');
    await tick();
    // The newest move goes back; the first is no longer what it was.
    expect(await undoLatest()).toBe(true);
    await tick();
    expect(panes('bbbbbbbb')).toEqual(['t4', 't1']);
    actions.moveTabsToWorkspace('m', ['t1'], 'aaaaaaaa');
    await tick();
    const [, , first] = undoEntries();
    expect(first.label).toBe(t('moved.tab', { workspace: 'b' }));
    // The first move's entry: t1 is no longer in b.
    expect(await undoEntry(first.id)).toBe(false);
    expect(undoEntries().find((e) => e.id === first.id)).toMatchObject({ state: 'failed', error: t('moved.gone') });
  });

  it('moving a pane out of a split tab offers Undo, restoring its split, sibling and ratio', async () => {
    hub.model.mutate('m', (l) => {
      const a = l.workspaces[0];
      const split: L.Node = { id: 'split', split: 'horizontal', ratio: 0.35, children: [{ terminal: 't1' }, { terminal: 't2' }] };
      const tabs: L.Tab[] = [{ id: 'pair', root: split, focused: 't1' }, tab('t3')];
      return { ...l, workspaces: [{ ...a, tabs, selected: 0 }, l.workspaces[1]], selected: 0 };
    });
    await tick();

    actions.movePaneToWorkspace('m', 't1', 'bbbbbbbb');
    await tick();
    expect(L.tabPanes(layout().workspaces[0].tabs[0])).toEqual(['t2']);
    expect(panes('bbbbbbbb')).toEqual(['t4', 't1']);
    expect(undoEntries()[0]).toMatchObject({ label: t('moved.pane', { workspace: 'b' }), state: 'ready' });

    expect(await undoLatest()).toBe(true);
    await tick();
    expect(layout().selected).toBe(0);
    expect(layout().workspaces[0].tabs[0]).toEqual({
      id: 'pair',
      root: { id: 'split', split: 'horizontal', ratio: 0.35, children: [{ terminal: 't1' }, { terminal: 't2' }] },
      focused: 't1',
    });
    expect(panes('bbbbbbbb')).toEqual(['t4']);
  });

  it('moving a single-pane tab into a new workspace undoes back to its place and removes the empty workspace', async () => {
    actions.movePaneToWorkspace('m', 't2', 'cccccccc', { name: 'c', cwd: '/srv' });
    await tick();
    expect(panes('cccccccc')).toEqual(['t2']);
    expect(undoEntries()[0].label).toBe(t('moved.pane', { workspace: 'c' }));

    expect(await undoLatest()).toBe(true);
    await tick();
    expect(layout().workspaces.map((w) => w.id)).toEqual(['aaaaaaaa', 'bbbbbbbb']);
    expect(panes('aaaaaaaa')).toEqual(['t1', 't2', 't3']);
    expect(layout().workspaces[0].selected).toBe(1);
    expect(L.focusedPane(layout())).toBe('t2');
  });

  it('fails to undo a pane move once the pane moved on, and keeps a pane in its original workspace if its sibling moved away', async () => {
    // Move t1 from split [t1, t2] in a to b, then move t2 to a new workspace c:
    // undoing t1's move puts t1 back in a rather than pulling it into c.
    hub.model.mutate('m', (l) => {
      const a = l.workspaces[0];
      const split: L.Node = { id: 'split', split: 'vertical', ratio: 0.5, children: [{ terminal: 't1' }, { terminal: 't2' }] };
      return { ...l, workspaces: [{ ...a, tabs: [{ id: 'pair', root: split, focused: 't1' }, tab('t3')], selected: 0 }, l.workspaces[1]] };
    });
    await tick();
    actions.movePaneToWorkspace('m', 't1', 'bbbbbbbb');
    await tick();
    const firstId = undoEntries()[0].id;
    actions.movePaneToWorkspace('m', 't2', 'cccccccc', { name: 'c', cwd: '/srv' });
    await tick();
    expect(await undoEntry(firstId)).toBe(true);
    await tick();
    expect(panes('aaaaaaaa')).toEqual(['t1', 't3']);
    expect(panes('cccccccc')).toEqual(['t2']);

    // Once t1 moves on to c, undoing an earlier move to b fails cleanly.
    actions.movePaneToWorkspace('m', 't1', 'bbbbbbbb');
    await tick();
    const toB = undoEntries()[0].id;
    actions.movePaneToWorkspace('m', 't1', 'cccccccc');
    await tick();
    expect(await undoEntry(toB)).toBe(false);
    expect(undoEntries().find((e) => e.id === toB)).toMatchObject({ state: 'failed', error: t('moved.paneGone') });
  });
});
