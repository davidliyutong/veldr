// @vitest-environment jsdom
//
// The guards before panes close (docs/features/52-ui-components.md): what
// a closing ends is counted, a closing of several terminals or of agents at
// work asks first while one that ends nothing does not, a held menu item
// answers, each Undo toast brings back its own closing, a tab closed by a
// detached window can be undone here, and a terminal that could not be
// ended is said.
import { installMachineSidebar } from '../../../../plugins/machines/ui/sidebar';
import { mountResidents } from '../../plugin-host/platform/resident';
import { installProgramMenu } from '../../../../plugins/terminals/ui/programMenu';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAccess } from '../../platform/access';
import { FakeHub, readyMachine, seedMachines, settle } from '../fakeTerms';
import { layoutOf, termTab, viewTab, workspaceOf } from '../layoutFixtures';
import { answerConfirm } from '../answerDialog';
import { actions, closeCount, confirmBulkClose, holdFor, lostText } from '../../actions';
import '../../commands/commands';
import { rememberClosed, resetClosed } from '../../workbench/closedPanes';
import { useDialog } from '@workspace/ui/dialogState';
import { resetDismissed } from '../../state/dismissedAttention';
import { machineMenu } from '../../plugin-host/machineSidebar';
import { paneMenu, tabMenu, tabsMenu, workspaceMenu } from '../../commands/menus';
import { isItem, type MenuEntry } from '@workspace/ui/contextMenu';
import { TOAST_PAUSE_MAX, pauseToasts, resumeToasts, useStore } from '../../state/store';
import { useSettings } from '../../core/settings';
import { t } from '../../i18n';
import * as L from '../../core/layout';

const layout = (): L.Layout =>
  layoutOf([
    workspaceOf([termTab('p1', { name: 'a' }), termTab('p2', { name: 'b' }), termTab('p3', { name: 'c' })], {
      id: 'w1w1w1w1',
      name: 'one',
      cwd: '/src',
    }),
    workspaceOf([viewTab({ id: 'v1', plugin: 'none', kind: 'k' }, { name: 'v' })], { id: 'w2w2w2w2', name: 'two' }),
  ]);

let hub: FakeHub;
const tabNames = (ws = 0) => hub.layout('m')!.workspaces[ws]?.tabs.map((t) => t.name);
const toasts = () => useStore.getState().toasts;
const find = (e: MenuEntry[], label: string) => e.filter(isItem).find((i) => i.label.startsWith(label));

beforeAll(() => mountResidents(installMachineSidebar, installProgramMenu));
beforeEach(async () => {
  localStorage.clear();
  resetClosed(30_000);
  resetDismissed();
  useStore.setState({ toasts: [] });
  useDialog.setState({ current: undefined });
  hub = new FakeHub();
  hub.machine(
    'm',
    [
      FakeHub.term('p1', { cwd: '/src', foreground: { pid: 1, name: 'zsh', cwd: '/src' } }),
      FakeHub.term('p2', { cwd: '/src', agent: 'claude', agent_status: 'working' }),
      FakeHub.term('p3', { cwd: '/src', foreground: { pid: 3, name: 'vim', cwd: '/src' } }),
      // In no pane: started outside this UI.
      FakeHub.term('x9', { cwd: '/tmp' }),
    ],
    layout(),
  );
  hub.install();
  seedMachines([readyMachine('m', { kind: 'local' })], 'm');
  hub.model.subscribe('m');
  await settle();
});

afterEach(() => {
  resumeToasts();
  resetClosed();
  useStore.setState({ toasts: [] });
  useDialog.setState({ current: undefined });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('what a closing ends', () => {
  it('counts terminals, agents at work and programs in front of a shell, and names them', () => {
    expect(closeCount('m', ['p1', 'p2', 'p3', 'view:v1'])).toEqual({ terminals: 3, working: 1, running: 1 });
    expect(lostText({ terminals: 3, working: 1, running: 1 })).toBe('3 terminals, 1 working agent, 1 running program');
    expect(lostText({ terminals: 1, working: 0, running: 0 })).toBe('1 terminal');
    expect(lostText({ terminals: 0, working: 0, running: 0 })).toBe('');
    // A menu item is held when terminals end, not when nothing ends, and
    // not when an agent at work is among them: that asks.
    expect(holdFor('m', ['p1', 'p3'])).toBe('Ends 2 terminals, 1 running program.');
    expect(holdFor('m', ['view:v1'])).toBeUndefined();
    expect(holdFor('m', ['p1', 'p2'])).toBeUndefined();
  });

  it('asks before several terminals end, with the keyboard on Cancel, and not when nothing ends', async () => {
    expect(await confirmBulkClose('m', ['view:v1'])).toBe(true);
    expect(await confirmBulkClose('m', ['p1'], { bulk: false })).toBe(true);
    expect(await confirmBulkClose('m', ['p1', 'p3'], { held: true })).toBe(true);
    expect(useDialog.getState().current).toBeUndefined();
    const asked = confirmBulkClose('m', ['p1', 'p3'], { title: 'Close 2 tabs?' });
    const req = await answerConfirm(false);
    expect(req).toMatchObject({ title: 'Close 2 tabs?', danger: true });
    expect(req.message).toBe('This ends 2 terminals, 1 running program. Undo Close brings them back for 30 seconds.');
    expect(await asked).toBe(false);
  });

  it('stops asking before several terminals end when told not to, though an agent at work always asks', async () => {
    const asked = confirmBulkClose('m', ['p1', 'p3']);
    const req = await vi.waitFor(() => {
      const cur = useDialog.getState().current;
      if (cur?.kind !== 'confirm') throw new Error('no confirmation is shown');
      return cur;
    });
    expect(req.check).toBe(t('dialog.dontAsk'));
    useDialog.setState({ current: undefined });
    req.resolve(true, true);
    expect(await asked).toBe(true);
    expect(useSettings.getState().values['layout.confirmBulkClose']?.value).toBe(false);
    expect(toasts().at(-1)?.action?.label).toBe(t('dialog.openSetting'));
    // Not asked again; an agent at work (p2) still is.
    expect(await confirmBulkClose('m', ['p1', 'p3'])).toBe(true);
    expect(useDialog.getState().current).toBeUndefined();
    const working = confirmBulkClose('m', ['p1', 'p2']);
    expect((await answerConfirm(false)).check).toBeUndefined();
    expect(await working).toBe(false);
    useSettings.setState((st) => {
      const values = { ...st.values };
      delete values['layout.confirmBulkClose'];
      return { values };
    });
  });

  it('asks before one pane closes only when its agent is at work', async () => {
    void actions.closePane('m', 'p2');
    const req = await answerConfirm(false);
    expect(req.message).toContain('1 terminal, 1 working agent');
    expect(req.message).toContain('does not resume');
    await settle();
    expect(tabNames()).toEqual(['a', 'b', 'c']);
    // A program in front of a shell closes at once: Undo brings it back.
    await actions.closeTab('m', 'w1w1w1w1', 2);
    await settle();
    expect(useDialog.getState().current).toBeUndefined();
    expect(tabNames()).toEqual(['a', 'b']);
    expect(toasts().at(-1)?.action?.label).toBe('Undo');
  });

  it('closes several tabs after the question, or at once when their menu item was held', async () => {
    void actions.closeTabs('m', ['p1', 'p3']);
    expect((await answerConfirm(false)).title).toBe('Close 2 tabs?');
    await settle();
    expect(tabNames()).toEqual(['a', 'b', 'c']);
    await actions.closeTabs('m', ['p1', 'p3'], { held: true });
    await settle();
    expect(useDialog.getState().current).toBeUndefined();
    expect(tabNames()).toEqual(['b']);
  });

  it('names the workspaces several of which close, and asks for one only when an agent in it is at work', async () => {
    void actions.closeWorkspaces('m', ['w1w1w1w1', 'w2w2w2w2']);
    const req = await answerConfirm(false);
    expect(req.title).toBe('Close 2 workspaces?');
    expect(req.message).toContain('Workspaces: “one”, “two”.');
    expect(req.message).toContain('3 terminals, 1 working agent, 1 running program');
    // One workspace of views only: at once.
    await actions.closeWorkspace('m', 'w2w2w2w2');
    await settle();
    expect(useDialog.getState().current).toBeUndefined();
    expect(hub.layout('m')!.workspaces.map((w) => w.name)).toEqual(['one']);
    // One with an agent at work: it asks.
    void actions.closeWorkspace('m', 'w1w1w1w1');
    expect((await answerConfirm(false)).title).toBe('Close workspace “one”?');
  });
});

describe('Undo toasts', () => {
  it('each bring back their own closing, the older one too', async () => {
    await actions.closeTab('m', 'w1w1w1w1', 0);
    await settle();
    await actions.closeTab('m', 'w1w1w1w1', 1);
    await settle();
    expect(tabNames()).toEqual(['b']);
    const [first, second] = toasts();
    expect([first.msg, second.msg]).toEqual(['Tab closed.', 'Tab closed.']);
    // The first toast's Undo restores the first closing (a), not the newest (c).
    first.action!.run();
    await settle();
    expect(tabNames()).toEqual(['a', 'b']);
    expect(toasts().map((x) => x.id)).toEqual([second.id]);
    second.action!.run();
    await settle();
    // Back at the index it had when it closed.
    expect([...tabNames()].sort()).toEqual(['a', 'b', 'c']);
    expect(toasts()).toEqual([]);
  });

  it('keep a closed pane’s terminal while the pointer is on them', async () => {
    vi.useFakeTimers();
    resetClosed(5000);
    await actions.closeTab('m', 'w1w1w1w1', 0);
    await vi.advanceTimersByTimeAsync(0);
    const label = () => hub.calls.filter((c) => c.method === 'terminal.label' && c.params.terminal === 'p1').at(-1)?.params.labels;
    const at = Number(Object.values(label() as Record<string, string>)[0]);
    pauseToasts();
    // The terminal's end moved with the toast.
    expect(Number(Object.values(label() as Record<string, string>)[0])).toBe(at + TOAST_PAUSE_MAX);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hub.calls.some((c) => c.method === 'terminal.kill')).toBe(false);
    expect(toasts()).toHaveLength(1);
    // Undo still works after the time the closing had at first.
    toasts()[0].action!.run();
    await vi.advanceTimersByTimeAsync(0);
    expect(tabNames()).toEqual(['a', 'b', 'c']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hub.calls.some((c) => c.method === 'terminal.kill')).toBe(false);
  });
});

describe('a tab closed by a detached window', () => {
  it('can be undone in the main window, from the record handed over', async () => {
    const record = rememberClosed('m', hub.layout('m')!, ['p1'])!;
    const { group: _group, ...handed } = record;
    resetClosed(30_000);
    hub.model.mutate('m', (l) => ({ ...l, workspaces: l.workspaces.map((w, i) => (i ? w : { ...w, tabs: w.tabs.slice(1) })) }));
    await settle();
    expect(tabNames()).toEqual(['b', 'c']);
    actions.adoptClosedTab(handed);
    expect(toasts().at(-1)).toMatchObject({ msg: 'Tab closed.', action: { label: 'Undo' } });
    toasts().at(-1)!.action!.run();
    await settle();
    expect(tabNames()).toEqual(['a', 'b', 'c']);
    // A record whose time is over offers nothing.
    useStore.setState({ toasts: [] });
    actions.adoptClosedTab({ ...handed, deadline: Date.now() - 1 });
    expect(toasts()).toEqual([]);
  });

  it('says which of its terminals still run, and shows them again', async () => {
    vi.useFakeTimers();
    // x9 is in no pane and is not about to end; p1 is in a pane.
    actions.reportUnended('m', ['x9', 'p1', 'gone']);
    await vi.advanceTimersByTimeAsync(2000);
    const toast = toasts().at(-1)!;
    expect(toast).toMatchObject({ kind: 'error', msg: 'A terminal of the closed window could not be ended and is still running.' });
    toast.action!.run();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.layout('m')!.workspaces[0].tabs.some((t) => t.focused === 'x9')).toBe(true);
  });
});

describe('close identity', () => {
  it.each(['reconnect', 'identity change'])('retires a close question on %s even if the terminal names still match', async (change) => {
    const closing = actions.closeTab('m', 'w1w1w1w1', 1);
    await settle();
    if (change === 'reconnect') {
      hub.push({ t: 'backend', m: 'm', state: 'error', code: 'machine_offline' });
      hub.handle({ t: 'sub', m: 'm' });
      await settle();
      expect(hub.model.layoutSynced('m')).toBe(true);
    } else {
      const prior = useAccess.getState();
      useAccess.setState({ user: 'another' });
      useAccess.setState(prior, true);
    }
    await answerConfirm();
    await closing;
    await settle();
    expect(tabNames()).toEqual(['a', 'b', 'c']);
    expect(hub.model.closingAt('m', 'p2')).toBeUndefined();
    expect(hub.calls.filter((c) => c.method === 'terminal.label')).toHaveLength(0);
  });
  it('follows a confirmed tab across a reorder', async () => {
    const closing = actions.closeTab('m', 'w1w1w1w1', 1);
    await settle();
    hub.model.mutate('m', (l) => L.moveTab(l, 'w1w1w1w1', 1, 0));
    await answerConfirm();
    await closing;
    expect(tabNames()).toEqual(['a', 'c']);
    expect(hub.model.closingAt('m', 'p1')).toBeUndefined();
  });
  it('cancels when more terminals joined the workspace', async () => {
    const closing = actions.closeWorkspaces('m', ['w1w1w1w1']);
    await settle();
    hub.model.mutate('m', (l) => L.openTerminal(l, 'x9'));
    await answerConfirm();
    await closing;
    expect(tabNames()).toHaveLength(4);
    expect(hub.model.closingAt('m', 'x9')).toBeUndefined();
  });
  it('cancels a close whose layout write was refused', async () => {
    vi.useFakeTimers();
    resetClosed(1000);
    hub.refuse.add('doc.set');
    await actions.closeTab('m', 'w1w1w1w1', 0);
    await vi.advanceTimersByTimeAsync(1100);
    expect(hub.calls.filter((c) => c.method === 'terminal.kill')).toHaveLength(0);
    expect(hub.model.closingAt('m', 'p1')).toBeUndefined();
  });
  it.each(['restart', 'newer layout', 'new foreground'])('does not apply a close deadline to a %s', async (change) => {
    vi.useFakeTimers();
    resetClosed(1000);
    await actions.closeTab('m', 'w1w1w1w1', 0);
    await vi.advanceTimersByTimeAsync(0);
    const labels = () => hub.calls.filter((c) => c.method === 'terminal.label' && c.params.terminal === 'p1');
    expect(labels()).toHaveLength(1);
    if (change === 'restart') {
      hub.event('m', 'restarted', 'p1', FakeHub.term('p1'));
      pauseToasts();
      resumeToasts();
    } else if (change === 'newer layout') {
      hub.refuse.add('doc.get');
      hub.event('m', 'doc', '', { name: 'layout', version: hub.machines.get('m')!.version + 1 });
    } else hub.event('m', 'foreground', 'p1', { pid: 1234 });
    await vi.advanceTimersByTimeAsync(1100);
    expect(labels()).toHaveLength(1);
    expect(hub.calls.some((c) => c.method === 'terminal.kill')).toBe(false);
  });
  it('keeps a detached window’s failed handoff from ending a replacement program', async () => {
    hub.refuse.add('terminal.label');
    const done = hub.model.closeLater('m', 'x9', Date.now() + 1000, 'detached');
    hub.event('m', 'restarted', 'x9', FakeHub.term('x9'));
    expect(await done).toBeUndefined();
    expect(hub.calls.some((c) => c.method === 'terminal.kill')).toBe(false);
  });
  it.each(['reopen', 'restart'])('ignores a retry after a %s of the terminal', async (change) => {
    vi.useFakeTimers();
    resetClosed(1000);
    hub.refuse.add('terminal.kill');
    await actions.closeTab('m', 'w1w1w1w1', 0);
    await vi.advanceTimersByTimeAsync(1100);
    const retry = toasts().find((x) => x.kind === 'error')!.action!;
    if (change === 'reopen') await actions.showTerminal('m', 'p1');
    else hub.event('m', 'restarted', 'p1', FakeHub.term('p1'));
    retry.run();
    expect(hub.calls.filter((c) => c.method === 'terminal.kill')).toHaveLength(1);
  });
  it('waits for a layout before acting on an expired closing label', async () => {
    vi.useFakeTimers();
    hub = new FakeHub();
    hub.machine('m', [FakeHub.term('p1', { labels: { closing: '1' } }), FakeHub.term('p2'), FakeHub.term('p3')], layout());
    hub.refuse.add('doc.get');
    hub.install().subscribe('m');
    await vi.advanceTimersByTimeAsync(10);
    expect(hub.calls.filter((c) => c.method === 'terminal.kill')).toHaveLength(0);
    hub.refuse.clear();
    await vi.advanceTimersByTimeAsync(5000);
    expect(hub.calls.filter((c) => c.method === 'terminal.kill')).toHaveLength(0);
  });
  it('a refused close leaves a labeled terminal discoverable', async () => {
    vi.useFakeTimers();
    resetClosed(1000);
    hub.refuse.add('terminal.kill');
    await actions.closeTab('m', 'w1w1w1w1', 0);
    hub.event('m', 'labels', 'p1', { labels: { closing: String(hub.model.closingAt('m', 'p1')) } });
    await vi.advanceTimersByTimeAsync(1100);
    expect(find(machineMenu('m'), 'Other Terminals')?.label).toBe('Other Terminals (2)');
  });
  it('closes original tab and workspace identities after reorder in bulk close and open menus', async () => {
    // Bulk close confirmation survives tab reorder and closes only the confirmed identities.
    const bulk = actions.closeTabs('m', ['p1', 'p3']);
    await settle();
    hub.model.mutate('m', (l) => L.moveTab(L.moveTab(l, 'w1w1w1w1', 0, 2), 'w1w1w1w1', 1, 2));
    expect(tabNames()).toEqual(['b', 'a', 'c']);
    await answerConfirm();
    await bulk;
    await settle();
    expect(tabNames()).toEqual(['b']);
    expect(hub.model.closingAt('m', 'p2')).toBeUndefined();

    // Undo restores a and c at their closed positions, then an open tabMenu('Close Tab') follows tab 'a' across a reorder.
    actions.undoClose();
    await settle();
    expect(tabNames()).toEqual(['b', 'a', 'c']);
    const menuForA = tabMenu('m', 'w1w1w1w1', 1);
    hub.model.mutate('m', (l) => L.moveTab(l, 'w1w1w1w1', 2, 0));
    expect(tabNames()).toEqual(['c', 'b', 'a']);
    find(menuForA, 'Close Tab')!.run!();
    await settle();
    expect(tabNames()).toEqual(['c', 'b']);
    expect(hub.model.closingAt('m', 'p3')).toBeUndefined();

    // Open workspaceMenu('Close Workspace') closes 'two' by id even after workspaces swap order.
    const wsMenuForTwo = workspaceMenu('m', 'w2w2w2w2');
    hub.model.mutate('m', (l) => L.moveWorkspace(l, 'w2w2w2w2', 0));
    expect(hub.layout('m')!.workspaces.map((w) => w.name)).toEqual(['two', 'one']);
    find(wsMenuForTwo, 'Close Workspace')!.run!();
    await settle();
    expect(hub.layout('m')!.workspaces.map((w) => w.name)).toEqual(['one']);
  });
  it.each(['restarted', 'recreated', 'snapshot'])(
    'invalidates a pending close confirmation on %s even when pid and created_ms are reused',
    async (change) => {
      const closing = actions.closeTab('m', 'w1w1w1w1', 1);
      await settle();
      if (change === 'restarted') {
        hub.event('m', 'restarted', 'p2', FakeHub.term('p2', { cwd: '/src', agent: 'claude', agent_status: 'working' }));
      } else if (change === 'recreated') {
        // Terminal removed, recreated with the same address/pid/created_ms, and reopened in the workspace.
        hub.event('m', 'removed', 'p2');
        hub.event('m', 'created', 'p2', FakeHub.term('p2', { cwd: '/src', agent: 'claude', agent_status: 'working' }));
        hub.model.mutate('m', (l) => L.openTerminal(l, 'p2', 'w1w1w1w1'));
      } else {
        // Missed-events snapshot on the same connection repeating every record and layout.
        hub.push({ t: 'snapshot', m: 'm', terminals: hub.machines.get('m')!.terminals });
      }
      await settle();
      await answerConfirm();
      await closing;
      await settle();
      expect(L.workspaceTerminals(hub.layout('m')!.workspaces[0])).toContain('p2');
      expect(hub.model.closingAt('m', 'p2')).toBeUndefined();
      expect(hub.calls.filter((c) => c.method === 'terminal.label' || c.method === 'terminal.kill')).toHaveLength(0);
    },
  );
  it('invalidates open pane, tab, multi-tab and workspace close menus when a terminal restarts or a workspace is added', async () => {
    const closePaneItem = find(paneMenu('m', 'p1'), 'Close Pane')!;
    const closeTabItem = find(tabMenu('m', 'w1w1w1w1', 0), 'Close Tab')!;
    const closeTabsItem = find(tabsMenu('m', 'w1w1w1w1', ['p1', 'p3']), 'Close 2 Tabs')!;
    const closeOtherWsItem = find(workspaceMenu('m', 'w2w2w2w2'), 'Close Other Workspaces')!;
    // Same address, same pid, same created_ms restart invalidates every open close menu for p1.
    hub.event('m', 'restarted', 'p1', FakeHub.term('p1', { cwd: '/src', foreground: { pid: 1, name: 'zsh', cwd: '/src' } }));
    await settle();
    closePaneItem.run!();
    closeTabItem.run!();
    closeTabsItem.run!();
    closeOtherWsItem.run!();
    await settle();
    expect(useDialog.getState().current).toBeUndefined();
    expect(tabNames()).toEqual(['a', 'b', 'c']);
    expect(hub.layout('m')!.workspaces.map((w) => w.name)).toEqual(['one', 'two']);
    expect(hub.calls.filter((c) => c.method === 'terminal.label' || c.method === 'terminal.kill')).toHaveLength(0);

    // Adding a third workspace invalidates an open Close Other Workspaces hold.
    const staleCloseOthers = find(workspaceMenu('m', 'w1w1w1w1'), 'Close Other Workspaces')!;
    hub.model.mutate('m', (l) => L.createWorkspace(l, 'w3w3w3w3', 'three'));
    await settle();
    staleCloseOthers.run!();
    await settle();
    expect(hub.layout('m')!.workspaces.map((w) => w.name)).toEqual(['one', 'two', 'three']);
  });
  it.each(['stale-version', 'partial'])('invalidates a pending close confirmation when a %s layout reply arrives late', async (kind) => {
    const closing = actions.closeTab('m', 'w1w1w1w1', 1);
    await settle();
    const pendingReads: unknown[] = [];
    const handle = hub.handle.bind(hub);
    hub.handle = (msg) => {
      if (msg.t === 'call' && msg.method === 'doc.get') pendingReads.push(msg.rid);
      else handle(msg);
    };
    const fm = hub.machines.get('m')!;
    const oldVersion = fm.version;
    const oldLayout = structuredClone(fm.layout);
    fm.version++;
    hub.event('m', 'doc', '', { name: 'layout', version: fm.version });
    await settle();
    expect(pendingReads).toHaveLength(1);
    if (kind === 'stale-version') {
      // Older layout revision arrives late while the client expects fm.version.
      hub.push({ t: 'res', rid: pendingReads[0], result: { name: 'layout', version: oldVersion, value: oldLayout } });
    } else {
      // Lossy/partial layout document arrives for the new version.
      hub.push({
        t: 'res',
        rid: pendingReads[0],
        result: {
          name: 'layout',
          version: fm.version,
          value: { version: 2, workspaces: [{ id: 'w1w1w1w1', tabs: [termTab('p2'), null] }] },
        },
      });
    }
    await settle();
    const setsBefore = hub.calls.filter((c) => c.method === 'doc.set').length;
    await answerConfirm();
    await closing;
    await settle();
    expect(hub.calls.filter((c) => c.method === 'doc.set')).toHaveLength(setsBefore);
    expect(tabNames()).toEqual(['a', 'b', 'c']);
    expect(hub.model.closingAt('m', 'p2')).toBeUndefined();
  });
  it('refuses to open a close confirmation against an unsynced stale layout', async () => {
    const setsBefore = hub.calls.filter((c) => c.method === 'doc.set' || c.method === 'terminal.label').length;
    const handle = hub.handle.bind(hub);
    hub.handle = (msg) => {
      if (msg.t === 'call' && msg.method === 'doc.get') return;
      handle(msg);
    };
    const fm = hub.machines.get('m')!;
    fm.version++;
    hub.event('m', 'doc', '', { name: 'layout', version: fm.version });
    await settle();
    void actions.closeTab('m', 'w1w1w1w1', 1);
    void actions.closePane('m', 'p2');
    await settle();
    expect(useDialog.getState().current).toBeUndefined();
    expect(hub.calls.filter((c) => c.method === 'doc.set' || c.method === 'terminal.label')).toHaveLength(setsBefore);
  });
});

describe('terminals that could not be ended', () => {
  it('say so, with Retry, when a closed pane’s terminal survives its deadline', async () => {
    vi.useFakeTimers();
    resetClosed(1000);
    hub.refuse.add('terminal.kill');
    await actions.closeTab('m', 'w1w1w1w1', 0);
    await vi.advanceTimersByTimeAsync(1100);
    const toast = toasts().find((x) => x.kind === 'error')!;
    expect(toast.msg).toBe('A closed pane’s terminal could not be ended and is still running.');
    hub.refuse.clear();
    const before = hub.calls.filter((c) => c.method === 'terminal.kill').length;
    toast.action!.run();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.calls.filter((c) => c.method === 'terminal.kill').length).toBe(before + 1);
  });

  it('lists the terminals in no pane in the machine’s menu, opens one, and ends them when held', async () => {
    const item = find(machineMenu('m'), 'Other Terminals')!;
    expect(item.label).toBe('Other Terminals (1)');
    const end = find(item.submenu!, 'End All')!;
    expect(end.hold).toBe('Ends 1 terminal.');
    item.submenu!.filter(isItem)[0].run!();
    await settle();
    expect(find(machineMenu('m'), 'Other Terminals')).toBeUndefined();
    end.run!();
    expect(hub.calls.some((c) => c.method === 'terminal.kill')).toBe(false);
  });
});
