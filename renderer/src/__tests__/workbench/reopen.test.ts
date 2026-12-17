// @vitest-environment jsdom
// Closing with a way back (pane.undoClose) and going back and forward
// through the panes focused (pane.back, pane.forward).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FakeHub, readyMachine, seedMachines } from '../fakeTerms';
import { layoutOf, splitLayout, splitTab, termTab, workspaceOf } from '../layoutFixtures';
import { useStore } from '../../state/store';
import { actions, followShown } from '../../actions';
import { commandEnabled, runCommand } from '../../commands/keymap';
import '../../commands/commands';
import { hasClosed, MAX_REOPEN, resetClosed, takeClosed } from '../../workbench/closedPanes';
import { resetUndoHistory } from '@workspace/ui/undoHistory';
import { readPersistent } from '@workspace/ui/persistentState';
import { useDialog } from '@workspace/ui/dialogState';
import {
  canGo,
  go,
  isSettingsSpot,
  isWorkspaceSpot,
  noteFocus,
  recentPanes,
  recentSpots,
  resetHistory,
  type Place,
} from '../../core/paneHistory';
import * as L from '../../core/layout';

const t = (terminal: string, extra = {}) => ({ terminal, ...extra });
const split = (axis: L.Axis, ratio: number, a: L.Node, b: L.Node): L.Split => ({ split: axis, ratio, children: [a, b] });
const layoutWith = (...tabs: L.Tab[]): L.Layout => layoutOf(workspaceOf(tabs));

describe('layout.reopen', () => {
  const root = split('horizontal', 0.3, t('t1'), split('vertical', 0.7, t('t2', { name: 'logs' }), t('t3')));
  const tab: L.Tab = { root, focused: 't2' };
  const closed: L.Closed = { ws: 'wwwwwwww', index: 0, tab, closed: ['t2'] };

  it('restores only the recorded views from session history, never terminal undo state', () => {
    expect(L.savedClosedViews(closed)).toBeUndefined();
    const mixed = split('horizontal', 0.5, t('t1'), { view: { plugin: 'files', kind: 'editor', id: 'file1', path: '/doc' } });
    const saved = { ...closed, tab: { root: mixed, focused: 't1' }, closed: ['t1', 'view:file1', 'missing'] };
    expect(L.savedClosedViews(saved)?.closed).toEqual(['view:file1']);
    expect(L.savedClosedViews({ ...saved, tab: {} })).toBeUndefined();
  });

  it('puts a pane back where it was, with the splits’ shares, in a tab unchanged since', () => {
    const after = L.closePane(layoutWith(tab), 't2');
    const back = L.reopen(after, closed, new Map([['t2', t('t9', { name: 'logs' })]]));
    expect(back.workspaces[0].tabs[0]).toEqual({
      root: split('horizontal', 0.3, t('t1'), split('vertical', 0.7, t('t9', { name: 'logs' }), t('t3'))),
      focused: 't9',
    });
  });

  it('splits a pane in beside its neighbor of then in a tab that changed', () => {
    let after = L.closePane(layoutWith(tab), 't2');
    after = L.splitPane(after, 't1', 'vertical', t('t4'));
    const back = L.reopen(after, closed, new Map([['t2', t('t9')]]));
    const r = back.workspaces[0].tabs[0].root;
    expect(L.panesOf(r)).toEqual(['t1', 't4', 't9', 't3']);
    // Above t3, as it was.
    expect(L.isSplit(r) && r.children[1]).toEqual(split('vertical', 0.5, t('t9'), t('t3')));
    expect(back.workspaces[0].tabs[0].focused).toBe('t9');
  });

  it('brings a closed tab back at its place, pane by pane', () => {
    const other: L.Tab = { root: t('t5'), focused: 't5' };
    const code = { code: { id: 'c1', folder: '/srv' } };
    const named: L.Tab = { name: 'build', root: split('horizontal', 0.6, t('t1'), code), focused: 'code:c1' };
    const all: L.Closed = { ws: 'wwwwwwww', index: 0, tab: named, closed: ['t1', 'code:c1'] };
    const after = L.closeTab(layoutWith(named, other), 'wwwwwwww', 0);
    const one = L.reopen(after, all, new Map([['t1', t('t7')]]));
    expect(one.workspaces[0].tabs.map((x) => x.root)).toEqual([t('t7'), t('t5')]);
    const both = L.reopen(
      one,
      all,
      new Map<string, L.Leaf>([
        ['t1', t('t7')],
        ['code:c1', code],
      ]),
    );
    expect(both.workspaces[0].tabs[0]).toEqual({ name: 'build', root: split('horizontal', 0.6, t('t7'), code), focused: 'code:c1' });
    expect(both.workspaces[0].selected).toBe(0);
  });

  it('puts a closed workspace back at its place, empty, for its tabs to follow', () => {
    const one: L.Workspace = workspaceOf([termTab('t1')], { id: 'aaaaaaaa', name: 'one', cwd: '/srv' });
    const two: L.Workspace = workspaceOf([], { id: 'bbbbbbbb', name: 'two', extra: 1 });
    const three: L.Workspace = { ...one, id: 'cccccccc', name: 'three' };
    const after = L.closeWorkspace(layoutOf([one, two, three], 2), 'bbbbbbbb');
    const back = L.restoreWorkspace(after, two, 1);
    expect(back.workspaces.map((w) => w.name)).toEqual(['one', 'two', 'three']);
    expect(back.workspaces[1]).toEqual({ ...two, tabs: [] });
    expect(back.selected).toBe(1);
    // Past the end: at the end; one there already: as it is.
    expect(L.restoreWorkspace(after, two, 9).workspaces.map((w) => w.name)).toEqual(['one', 'three', 'two']);
    expect(L.restoreWorkspace(back, { ...two, name: 'again' }, 0)).toBe(back);
    // The blank one a layout got when its last workspace closed goes.
    const blank: L.Workspace = workspaceOf([], { id: 'dddddddd', name: '' });
    const alone = L.restoreWorkspace(layoutOf(blank), one, 0, ['aaaaaaaa']);
    expect(alone.workspaces.map((w) => w.id)).toEqual(['aaaaaaaa']);
    // One that was there when it closed stays.
    const known = L.restoreWorkspace(layoutOf(blank), one, 0, ['aaaaaaaa', 'dddddddd']);
    expect(known.workspaces.map((w) => w.id)).toEqual(['aaaaaaaa', 'dddddddd']);
  });

  it('brings a tab of a workspace that is gone to the selected one', () => {
    const all: L.Closed = { ws: 'gone', index: 3, tab: { root: t('t1'), focused: 't1' }, closed: ['t1'] };
    const back = L.reopen(layoutWith({ root: t('t5'), focused: 't5' }), all, new Map([['t1', t('t8')]]));
    expect(back.workspaces[0].tabs.map((x) => x.root)).toEqual([t('t5'), t('t8')]);
    expect(back.workspaces[0].selected).toBe(1);
  });
});

describe('layout.showRecentTab', () => {
  const tab = (a: string): L.Tab => ({ root: t(a), focused: a });
  const four = { ...layoutWith(tab('a'), tab('b'), tab('c'), tab('d')) };
  const shown = (l: L.Layout, i: number): L.Layout => L.selectTab(l, 'wwwwwwww', i);

  it('a closed tab that was shown gives way to the tab seen before it, not its neighbor', () => {
    const before = shown(four, 1);
    const after = L.closeTab(before, 'wwwwwwww', 1);
    expect(after.workspaces[0].selected).toBe(1); // c, its next
    const back = L.showRecentTab(before, after, ['b', 'd', 'a']);
    expect(L.tabPanes(back.workspaces[0].tabs[back.workspaces[0].selected])).toEqual(['d']);
  });

  it('keeps the selection when the closed tab was not shown, when nothing seen is left, and when no tab went', () => {
    const before = shown(four, 2);
    const other = L.closeTab(before, 'wwwwwwww', 0);
    expect(L.showRecentTab(before, other, ['c', 'd'])).toBe(other);
    const shownGone = L.closeTab(before, 'wwwwwwww', 2);
    expect(L.showRecentTab(before, shownGone, ['c', 'zz'])).toBe(shownGone);
    // The shown tab's terminal got another address: no tab closed.
    const moved = L.mapTerminals(before, (leaf) => (leaf.terminal === 'c' ? { ...leaf, terminal: 'c2' } : leaf));
    expect(L.showRecentTab(before, moved, ['d'])).toBe(moved);
  });
});

describe('closing with a way back, and going back, with a terminal core', () => {
  let hub: FakeHub;
  const running = (address: string, cwd: string, extra = {}) =>
    FakeHub.term(address, { pid: 10, cwd, foreground: { pid: 20, name: 'vim', argv: ['vim'], cwd }, ...extra });
  const tabs = () => hub.layout('m')!.workspaces[0].tabs;

  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

  const setup = async (extra: ReturnType<typeof running>[] = []) => {
    resetUndoHistory();
    resetClosed(300);
    resetHistory();
    hub = new FakeHub();
    hub.machine(
      'm',
      [running('t1', '/srv/a'), running('t2', '/srv/b'), ...extra],
      splitLayout({ terminal: 't1' }, { terminal: 't2' }, { ratio: 0.3, focused: 't2' }),
    );
    hub.install();
    seedMachines([readyMachine('m', { kind: 'local' })], 'm');
    hub.model.subscribe('m');
    await tick();
  };
  beforeEach(() => {
    vi.useFakeTimers();
    return setup();
  });
  afterEach(() => {
    resetUndoHistory();
    resetClosed();
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  const killed = () => hub.calls.filter((c) => c.method === 'terminal.kill').map((c) => c.params.terminal);
  const closing = (a: string) =>
    hub.calls
      .filter((c) => c.method === 'terminal.label' && c.params.terminal === a)
      .map((c) => (c.params.labels as Record<string, string>).closing);

  it('closes a pane at once, its program running until the time to undo is over', async () => {
    await actions.closePane('m', 't2');
    await tick();
    expect(useDialog.getState().current).toBeUndefined();
    expect(tabs()[0].root).toEqual({ terminal: 't1' });
    expect(killed()).toEqual([]);
    expect(Number(closing('t2')[0])).toBeGreaterThan(Date.now());
    await tick(350);
    expect(killed()).toEqual(['t2']);
  });

  it('puts a closed pane back as it was, with the same terminal, which then keeps running', async () => {
    await actions.closePane('m', 't2');
    await tick();
    expect(commandEnabled('pane.undoClose')).toBe(true);
    runCommand('pane.undoClose');
    await tick();
    expect(tabs()[0]).toEqual({
      root: { split: 'horizontal', ratio: 0.3, children: [{ terminal: 't1' }, { terminal: 't2' }] },
      focused: 't2',
    });
    expect(closing('t2').at(-1)).toBe('');
    expect(commandEnabled('pane.undoClose')).toBe(false);
    await tick(500);
    expect(killed()).toEqual([]);
  });

  it('puts a closed tab back with its terminals; nothing to undo once the time is over', async () => {
    await actions.closeTab('m', 'wwwwwwww', 0);
    await tick();
    expect(tabs()).toEqual([]);
    actions.undoClose();
    await tick();
    expect(L.panesOf(tabs()[0].root as L.Node)).toEqual(['t1', 't2']);
    await actions.closeTab('m', 'wwwwwwww', 0);
    await tick(350);
    expect(killed().sort()).toEqual(['t1', 't2']);
    expect(commandEnabled('pane.undoClose')).toBe(false);
  });

  it('reopens closed tabs’ views and the settings tab once the time to undo is over, the newest first', async () => {
    const view = (id: string, path: string) => ({ view: { id, plugin: 'files', kind: 'editor', path } });
    hub.model.mutate('m', (l) => ({
      ...l,
      workspaces: [
        {
          ...l.workspaces[0],
          tabs: [
            { root: split('horizontal', 0.5, t('t1'), view('v1', '/srv/a/x.ts')), focused: 'view:v1', name: 'mixed' },
            { root: view('v2', '/srv/b/y.ts'), focused: 'view:v2', name: 'file' },
            { root: t('t2'), focused: 't2', name: 'term' },
          ],
          selected: 2,
        },
      ],
    }));
    await tick();
    await actions.closeTab('m', 'wwwwwwww', 0);
    await tick(10);
    await actions.closeTab('m', 'wwwwwwww', 0);
    await tick(10);
    useStore.getState().openSettings({ page: 'appearance' });
    useStore.getState().openSettings(false);
    await tick(350);
    // The terminal of the first tab ended; what ended nothing can come back.
    expect(killed()).toEqual(['t1']);
    expect(tabs().map((x) => x.name)).toEqual(['term']);
    expect(commandEnabled('pane.undoClose')).toBe(true);
    runCommand('pane.undoClose');
    expect(useStore.getState().settingsTab?.view).toEqual({ page: 'appearance' });
    runCommand('pane.undoClose');
    await tick();
    expect(tabs().map((x) => x.name)).toEqual(['file', 'term']);
    // A tab whose terminal ended comes back with its views only.
    runCommand('pane.undoClose');
    await tick();
    expect(tabs()[0]).toEqual({ root: view('v1', '/srv/a/x.ts'), focused: 'view:v1', name: 'mixed' });
    expect(commandEnabled('pane.undoClose')).toBe(false);
    expect(killed()).toEqual(['t1']);
  });

  it('keeps the history of closed views in this window’s storage (a reload keeps it), at most MAX_REOPEN of them', async () => {
    const many = Array.from({ length: MAX_REOPEN + 2 }, (_, i) => ({
      root: { view: { id: `v${i}`, plugin: 'files', kind: 'editor', path: `/f${i}` } },
      focused: `view:v${i}`,
      name: `f${i}`,
    }));
    hub.model.mutate('m', (l) => ({ ...l, workspaces: [{ ...l.workspaces[0], tabs: many, selected: 0 }] }));
    await tick();
    for (let i = 0; i < many.length; i++) {
      await actions.closeTab('m', 'wwwwwwww', 0);
      await tick(1);
    }
    await tick(350);
    // Their time is over: a closing taken by its group finds none, and they went into the history.
    expect(takeClosed(Date.now(), 0).tabs).toEqual([]);
    const kept = readPersistent('closedTabs', [], { backing: 'session' });
    expect(kept).toMatchObject(many.slice(2).map(({ name }) => ({ tab: { tab: { name } } })));
  });

  it('persists closed views to session history and keeps hasClosed() consistent immediately on undo expiry', async () => {
    const view = { view: { id: 'v-exp', plugin: 'files', kind: 'editor', path: '/srv/a/readme.md' } };
    hub.model.mutate('m', (l) => ({
      ...l,
      workspaces: [
        {
          ...l.workspaces[0],
          tabs: [
            { root: view, focused: 'view:v-exp', name: 'readme.md' },
            { root: t('t1'), focused: 't1', name: 'term' },
          ],
          selected: 1,
        },
      ],
    }));
    await tick();
    useStore.setState({ toasts: [] });

    await actions.closeTab('m', 'wwwwwwww', 0);
    await tick();
    expect(useStore.getState().toasts).toHaveLength(1);
    expect(readPersistent('closedTabs', [], { backing: 'session' })).toEqual([]);

    // Advance past undo TTL without invoking takeClosed() or closing anything else.
    await tick(350);
    expect(readPersistent('closedTabs', [], { backing: 'session' })).toMatchObject([{ tab: { tab: { name: 'readme.md' } } }]);
    expect(hasClosed()).toBe(true);
    expect(commandEnabled('pane.undoClose')).toBe(true);
    expect(useStore.getState().toasts).toEqual([]);
  });

  it('closing the shown tab shows the tab seen before it', async () => {
    await setup([running('t3', '/srv/c'), running('t4', '/srv/d')]);
    hub.model.mutate('m', (l) => L.openTerminal(L.openTerminal(l, 't3', 'wwwwwwww'), 't4', 'wwwwwwww'));
    await tick();
    // Seen: the third tab, the first, then the second, whose next is the third.
    for (const [i, pane] of [
      [2, 't4'],
      [0, 't2'],
      [1, 't3'],
    ] as const) {
      hub.model.mutate('m', (l) => L.selectTab(l, 'wwwwwwww', i));
      noteFocus({ m: 'm', pane });
    }
    await actions.closeTab('m', 'wwwwwwww', 1);
    await tick();
    const ws = hub.layout('m')!.workspaces[0];
    expect(L.tabPanes(ws.tabs[ws.selected])).toEqual(['t1', 't2']);
  });

  it('closes a workspace at once and puts it back with its tabs and terminals', async () => {
    // A second tab, shown, in the workspace.
    await setup([running('t3', '/srv/c')]);
    hub.model.mutate('m', (l) => L.openTerminal(l, 't3', 'wwwwwwww'));
    await tick();
    const before = hub.layout('m')!;
    const terminals = L.workspaceTerminals(before.workspaces[0]);
    expect(terminals).toHaveLength(3);
    await actions.closeWorkspace('m', 'wwwwwwww');
    await tick();
    expect(useDialog.getState().current).toBeUndefined();
    // The machine's last workspace closes as any other: none is left.
    expect(hub.layout('m')!.workspaces).toEqual([]);
    expect(killed()).toEqual([]);
    for (const a of terminals) expect(Number(closing(a)[0])).toBeGreaterThan(Date.now());
    expect(commandEnabled('pane.undoClose')).toBe(true);
    runCommand('pane.undoClose');
    await tick();
    const back = hub.layout('m')!;
    expect(back.workspaces).toEqual(before.workspaces);
    for (const a of terminals) expect(closing(a).at(-1)).toBe('');
    await tick(500);
    expect(killed()).toEqual([]);
    // Once the time is over, its terminals end.
    await actions.closeWorkspace('m', 'wwwwwwww');
    await tick(350);
    expect(killed().sort()).toEqual([...terminals].sort());
    expect(commandEnabled('pane.undoClose')).toBe(false);
  });

  it('ends a terminal another page closed when its time is over, also without that page', async () => {
    // t3 has no pane: a page closed it and is gone.
    await setup([running('t3', '/srv/c', { labels: { closing: String(Date.now() + 100) } })]);
    expect(killed()).toEqual([]);
    await tick(150);
    expect(killed()).toEqual(['t3']);
  });

  it('goes back and forward through the panes focused, past those closed', async () => {
    const focused = () => L.focusedPane(hub.model.layout('m')!);
    expect(commandEnabled('pane.back')).toBe(false);
    noteFocus({ m: 'm', pane: 't2' });
    actions.focusPane('m', 't1');
    noteFocus({ m: 'm', pane: 't1' });
    expect(commandEnabled('pane.back')).toBe(true);
    runCommand('pane.back');
    expect(focused()).toBe('t2');
    expect(commandEnabled('pane.forward')).toBe(true);
    runCommand('pane.forward');
    expect(focused()).toBe('t1');
    expect(commandEnabled('pane.forward')).toBe(false);
  });
});

/** A place as the tests name it: a pane's key, or settings:<page>[@machine]. */
const named = (p: Place | undefined) =>
  p && (isSettingsSpot(p) ? `settings:${p.settings}${p.machine ? `@${p.machine}` : ''}` : isWorkspaceSpot(p) ? `ws:${p.ws}` : p.pane);

describe('paneHistory', () => {
  beforeEach(resetHistory);
  const open =
    (gone: string[] = []) =>
    (p: Place) =>
      !gone.includes(named(p)!);
  const go_ = (step: -1 | 1, o = open()) => named(go(step, o));

  it('keeps the panes focused as a browser keeps pages', () => {
    for (const pane of ['a', 'b', 'c']) noteFocus({ m: 'm', pane });
    noteFocus({ m: 'm', pane: 'c' });
    expect(go_(-1, open())).toBe('b');
    // Arriving there is not a new step.
    noteFocus({ m: 'm', pane: 'b' });
    expect(go_(-1, open())).toBe('a');
    expect(go(-1, open())).toBeUndefined();
    expect(go_(1, open())).toBe('b');
    // A pane focused otherwise drops what lay ahead.
    noteFocus({ m: 'n', pane: 'd' });
    expect(canGo(1, open())).toBe(false);
    expect(go_(-1, open(['b']))).toBe('a');
  });

  it('passes over a closed pane and the one beside it that took the focus', () => {
    for (const pane of ['a', 'b', 'c']) noteFocus({ m: 'm', pane });
    // c closes and b, beside it, has the focus again.
    noteFocus({ m: 'm', pane: 'b' });
    const left = open(['c']);
    // Back is a, not c (gone) and not b (where the user is).
    expect(go_(-1, left)).toBe('a');
    noteFocus({ m: 'm', pane: 'a' });
    expect(canGo(-1, left)).toBe(false);
    expect(go_(1, left)).toBe('b');
    noteFocus({ m: 'm', pane: 'b' });
    // Ahead are only c and b itself.
    expect(canGo(1, left)).toBe(false);
  });

  it("keeps the settings tab's pages as places, apart from the panes", () => {
    noteFocus({ m: 'm', pane: 'a' });
    noteFocus({ m: 'm', pane: 'b' });
    noteFocus({ settings: 'appearance' });
    noteFocus({ settings: 'appearance' });
    noteFocus({ settings: 'keys' });
    noteFocus({ settings: 'machine', machine: 'm' });
    // Back from the settings tab is the pane shown before it, not the one
    // before that: the pane behind the settings tab is not where the user is.
    expect(go_(-1)).toBe('settings:keys');
    expect(go_(-1)).toBe('settings:appearance');
    expect(go_(-1)).toBe('b');
    expect(go_(1)).toBe('settings:appearance');
    // The panes' own lists (the Files and Git panels', a closed tab's) are panes only.
    expect(recentSpots().map((p) => p.pane)).toEqual(['b', 'a']);
    expect(recentPanes('m')).toEqual(['b', 'a']);
    // A closed settings tab's pages are passed over.
    const closed = (p: Place) => !isSettingsSpot(p);
    expect(go_(1, closed)).toBeUndefined();
    expect(go_(-1, closed)).toBe('b');
  });
});

describe('going back and forward through the settings tab', () => {
  let hub: FakeHub;
  let off: () => void;
  const term = (address: string) => FakeHub.term(address, { pid: 10, cwd: '/srv' });
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  /** What the main window shows: the settings tab's page, the focused pane,
   * else the workspace shown (ws:<id>). */
  const shown = () => {
    const st = useStore.getState().settingsTab;
    if (st?.active) return `settings:${st.view.page ?? ''}${st.view.machine ? `@${st.view.machine}` : ''}`;
    const l = hub.model.layout(useStore.getState().machineId!)!;
    return L.focusedPane(l) ?? `ws:${l.workspaces[l.selected]?.id}`;
  };
  const back = () => {
    expect(commandEnabled('pane.back')).toBe(true);
    runCommand('pane.back');
    return shown();
  };
  const forward = () => {
    expect(commandEnabled('pane.forward')).toBe(true);
    runCommand('pane.forward');
    return shown();
  };

  beforeEach(async () => {
    vi.useFakeTimers();
    resetHistory();
    useStore.getState().openSettings(false);
    // The page the settings showed last is kept by the browser: each test starts without one.
    localStorage.clear();
    hub = new FakeHub();
    // Two tabs on m (t1 | t2, and t3), and a machine n focused on u1.
    hub.machine(
      'm',
      [term('t1'), term('t2'), term('t3')],
      layoutOf(workspaceOf([splitTab({ terminal: 't1' }, { terminal: 't2' }, { focused: 't2' }), termTab('t3')])),
    );
    hub.machine(
      'n',
      [term('u1'), term('u2')],
      splitLayout({ terminal: 'u1' }, { terminal: 'u2' }, { id: 'vvvvvvvv', name: 'v', split: 'vertical', focused: 'u1' }),
    );
    hub.install();
    seedMachines([readyMachine('m', { kind: 'local' }), readyMachine('n')], 'm');
    hub.model.subscribe('m');
    hub.model.subscribe('n');
    await tick();
    off = followShown();
  });
  afterEach(() => {
    off();
    useStore.getState().openSettings(false);
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('returns from the settings tab to the tab shown before it, and forward again', () => {
    actions.focusPane('m', 't3');
    actions.focusPane('m', 't1');
    useStore.getState().openSettings({ page: 'terminal' });
    expect(commandEnabled('pane.forward')).toBe(false);
    expect(back()).toBe('t1');
    expect(back()).toBe('t3');
    expect(forward()).toBe('t1');
    expect(forward()).toBe('settings:terminal');
    expect(commandEnabled('pane.forward')).toBe(false);
  });

  it('takes a workspace without a terminal as a step, as the user showed it', async () => {
    hub.model.mutate('m', (l) => L.createWorkspace(l, 'eeeeeeee', 'empty'));
    await tick();
    actions.focusPane('m', 't3');
    actions.selectWorkspace('m', 'eeeeeeee');
    expect(shown()).toBe('ws:eeeeeeee');
    actions.focusPane('m', 't1');
    // Back lands on the empty workspace, not on the place before it.
    expect(back()).toBe('ws:eeeeeeee');
    expect(back()).toBe('t3');
    expect(forward()).toBe('ws:eeeeeeee');
    expect(forward()).toBe('t1');
  });

  it('takes each page and scope of the settings tab as a step, not a search typed', () => {
    actions.focusPane('m', 't2');
    const s = useStore.getState();
    s.openSettings('global');
    s.setSettingsView({ page: 'keys' });
    s.setSettingsView({ query: 'font' });
    s.setSettingsView({ machine: 'n', page: 'machine' });
    expect(back()).toBe('settings:keys');
    // The page the tab opened at (none asked for: the first) is one.
    expect(back()).toBe('settings:appearance');
    expect(back()).toBe('t2');
    expect(forward()).toBe('settings:appearance');
    expect(forward()).toBe('settings:keys');
    expect(forward()).toBe('settings:machine@n');
  });

  it('records where a move ends, not the places it passes through', () => {
    actions.focusPane('m', 't1');
    useStore.getState().openSettings({ page: 'terminal' });
    // A tab chosen from the settings tab hides it: one step.
    actions.selectTab('m', 'wwwwwwww', 1);
    expect(shown()).toBe('t3');
    // A pane of another machine: neither n's pane focused before (u1) nor
    // m's tab on the way is a step.
    actions.focusPane('n', 'u2');
    expect(shown()).toBe('u2');
    expect(back()).toBe('t3');
    expect(back()).toBe('settings:terminal');
    expect(back()).toBe('t1');
    expect(commandEnabled('pane.back')).toBe(false);
    expect(forward()).toBe('settings:terminal');
    expect(forward()).toBe('t3');
    expect(forward()).toBe('u2');
  });

  it('passes over the settings tab once it is closed', () => {
    actions.focusPane('m', 't3');
    useStore.getState().openSettings({ page: 'terminal' });
    useStore.getState().openSettings(false);
    actions.focusPane('m', 't1');
    expect(back()).toBe('t3');
    expect(commandEnabled('pane.back')).toBe(false);
    expect(forward()).toBe('t1');
  });
});
