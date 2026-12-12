// @vitest-environment jsdom
//
// The undo history with a terminal core: Undo (app.undo) takes back the
// newest closing, then the one before; moving tabs to another workspace
// offers Undo, which puts them back at their places (and takes away a
// workspace made for them), and fails, saying why, once they moved on.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { FakeHub } from './fakeTerms';
import { useStore } from '../state/store';
import type { MachineState } from '../lib/machine';
import { actions } from '../actions';
import { runCommand } from '../keymap';
import '../commands';
import { resetClosed } from '../closedPanes';
import { resetHistory } from '../paneHistory';
import { t } from '../i18n';
import * as L from '../term/layout';
import { resetUndoHistory, undoEntries, undoEntry, undoLatest } from '../ui/undoHistory';

describe('the undo history with a terminal core', () => {
  let hub: FakeHub;
  const term = (address: string) => FakeHub.term(address, { pid: 10, cwd: '/srv' });
  const tab = (terminal: string): L.Tab => ({ root: { terminal }, focused: terminal });
  const layout = () => hub.layout('m')!;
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
    s.setViewOnly(false);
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
});
