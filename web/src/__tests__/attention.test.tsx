// @vitest-environment jsdom
//
// The agents that need the user, with plugins' panes that have a status (a
// chat's; plugins/api.ts ViewStatusDef) among the terminals' agents: their
// order, Go to Agent Needing Attention, the sidebar's Agents section (and
// a swipe up over the sidebar into it) and the palette's agents.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, retry: () => {} } }));

import { useStore } from '../state/store';
import { useSettings } from '../settings';
import { actions, attentionList, attentionName, attentionTitle, focusAttention } from '../actions';
import { resetDismissed } from '../attention/dismissedAttention';
import { useDetachedTabs } from '../workbench/detachedWindow';
import { closeMenu, isItem, useMenu, type MenuItem } from '../contextMenu';
import { Sidebar } from '../components/Sidebar';
import { Palette } from '../components/Palette';
import type { MachineState } from '../lib/machine';
import * as L from '../workbench/layout';
import { t } from '../i18n';
import { isMac } from '../commands/keys';
import { agentKey, followSwipe, useSwipe, workspaceKey } from '../commands/swipe';
import { FakeHub, settle } from './fakeTerms';
import { hoverText } from './hoverText';
import { withPlugins } from './fixtures';
import { dummyPlugin, resetViewStatuses, seenCalls, seenOpts, setUnopenedAgents, setViewStatus, thing } from './viewStatusPlugin';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

withPlugins([dummyPlugin]);
let hub: FakeHub;

beforeEach(async () => {
  vi.stubGlobal('fetch', () => Promise.resolve(new Response('{}', { status: 200 })));
  resetDismissed();
  useDetachedTabs.setState({ records: {} });
  closeMenu(false);
  resetViewStatuses();
  useSettings.setState({ values: {} });
  hub = new FakeHub();
  hub.machine(
    'm',
    [
      FakeHub.term('d', { agent: 'claude', agent_status: 'done' }),
      FakeHub.term('w', { agent: 'codex', agent_status: 'working' }),
      // A terminal of the core in none of the panes: another app's (an
      // herdr app run in a terminal) or one `hc run` started.
      FakeHub.term('elsewhere', { agent: 'claude', agent_status: 'done' }),
    ],
    {
      version: 2,
      workspaces: [
        {
          id: 'aaaaaaaa',
          name: 'api',
          cwd: '',
          tabs: [
            { root: { terminal: 'd' }, focused: 'd' },
            { root: thing('v1', 'one'), focused: 'view:v1' },
            { root: { split: 'horizontal', ratio: 0.5, children: [{ terminal: 'w' }, thing('v2', 'two')] }, focused: 'w' },
          ],
          selected: 0,
        },
        {
          id: 'bbbbbbbb',
          name: 'web',
          cwd: '',
          tabs: [{ root: { split: 'vertical', ratio: 0.5, children: [thing('v3', 'three'), thing('v4', 'four')] }, focused: 'view:v3' }],
          selected: 0,
        },
      ],
      selected: 0,
    },
  );
  hub.install();
  const s = useStore.getState();
  s.setViewOnly(true);
  s.setMachines([{ id: 'm', label: 'gpu', kind: 'ssh', status: 'ready' } as unknown as MachineState]);
  s.selectMachine('m');
  hub.model.subscribe('m');
  await settle();
  setViewStatus('v1', 'blocked');
  setViewStatus('v2', 'done');
  setViewStatus('v3', 'idle');
});
afterEach(() => {
  resetDismissed();
  useDetachedTabs.setState({ records: {} });
  closeMenu(false);
  useStore.getState().setPalette(undefined);
  vi.unstubAllGlobals();
});

describe('the attention list', () => {
  it("orders plugins' panes among the terminals' agents, terminals first within a status, the terminals of none of the panes left out", () => {
    const list = attentionList();
    expect(list.map((i) => [i.terminal, i.status])).toEqual([
      ['view:v1', 'blocked'],
      ['d', 'done'],
      ['view:v2', 'done'],
      ['w', 'working'],
      ['view:v3', 'idle'],
    ]);
    expect(list[0].view?.id).toBe('v1');
    expect(list[0].record).toBeUndefined();
    expect(list[1].record?.address).toBe('d');
    // A pane goes by its title, a terminal by its agent.
    expect([attentionName(list[0]), attentionTitle(list[0])]).toEqual(['thing one', 'thing one']);
    expect(attentionName(list[1])).toBe('claude');
  });

  it('goes to the pane that most needs the user, a blocked one of a plugin', async () => {
    actions.openAttention();
    await settle();
    const layout = hub.layout('m')!;
    expect(L.selectedTab(layout)?.focused).toBe('view:v1');
    setViewStatus('v1', 'idle');
    // Then the done terminal, before the done pane.
    actions.openAttention();
    await settle();
    expect(L.selectedTab(hub.layout('m')!)?.focused).toBe('d');
  });
});

describe('views', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it("lists plugins' panes in the sidebar's agents, follows their statuses and shows one when clicked", async () => {
    await act(async () => root.render(createElement(Sidebar)));
    const rows = () => [...host.querySelectorAll<HTMLElement>('.inbox-item')];
    expect(rows().map((r) => r.querySelector('.inbox-title')?.textContent)).toEqual([
      `thing one · ${t('status.blocked')}`,
      `claude · ${t('status.done')}`,
      `thing two · ${t('status.done')}`,
    ]);
    // Its place and machine, its directory in the tooltip; its title only once.
    expect(rows()[0].querySelector('.muted')?.textContent).toBe('api · 2 · gpu');
    expect(hoverText(rows()[0])).toBe('api · 2 · gpu\n/srv/thing');
    await act(async () => setViewStatus('v2', 'working'));
    expect(rows().length).toBe(2);
    expect(host.querySelector('.inbox .section-title')?.textContent).toContain(t('sidebar.working', { n: 2 }));
    await act(async () => rows()[0].click());
    await act(settle);
    expect(L.selectedTab(hub.layout('m')!)?.focused).toBe('view:v1');
  });

  it('includes unopened conversations in the inbox, attention list, palette, and openAttention, and opens them on click', async () => {
    const open = vi.fn();
    await act(async () => root.render(createElement(Sidebar)));
    await act(async () =>
      setUnopenedAgents('m', [{ id: 'chat:u1', title: 'Background chat', directory: '/srv/bg', status: 'blocked', open }]),
    );
    const list = attentionList();
    expect(list.some((i) => i.terminal === 'chat:u1' && i.status === 'blocked')).toBe(true);
    const rows = [...host.querySelectorAll<HTMLElement>('.inbox-item')];
    const bg = rows.find((r) => r.textContent?.includes('Background chat'))!;
    expect(bg).toBeTruthy();
    expect(bg.querySelector('.muted')?.textContent).toBe('gpu');
    expect(hoverText(bg)).toBe('gpu\n/srv/bg');
    await act(async () => bg.click());
    expect(open).toHaveBeenCalledTimes(1);

    // openAttention opens highest-priority unopened chat when pane v1 is idle
    await act(async () => {
      setViewStatus('v1', 'idle');
      actions.openAttention();
    });
    expect(open).toHaveBeenCalledTimes(2);

    // Palette lists unopened chat and invokes open()
    await act(async () => root.render(createElement(Palette)));
    await act(async () => useStore.getState().setPalette('workspaces'));
    await act(settle);
    const item = [...host.querySelectorAll<HTMLElement>('.palette-item')].find((e) => e.textContent?.includes('Background chat'))!;
    expect(item).toBeTruthy();
    await act(async () => item.click());
    expect(open).toHaveBeenCalledTimes(3);
  });

  it("a swipe up over the sidebar goes from the workspace shown into the Agents section; the key's release shows the agent picked", async () => {
    useSettings.setState({ values: { 'layout.swipeTools': { value: 'standard', source: 'global' } } });
    const off = followSwipe();
    try {
      await act(async () => root.render(createElement(Sidebar)));
      const mod = isMac ? { metaKey: true } : { altKey: true };
      // A notch of a wheel up, with the key held.
      const notch = () =>
        act(async () => {
          host
            .querySelector('.ws-item')!
            .dispatchEvent(new WheelEvent('wheel', { deltaY: -1, deltaMode: 1, bubbles: true, cancelable: true, ...mod }));
        });
      await notch();
      expect(useSwipe.getState()).toMatchObject({
        ids: [
          agentKey('m', 'view:v1'),
          agentKey('m', 'd'),
          agentKey('m', 'view:v2'),
          workspaceKey('m', 'aaaaaaaa'),
          workspaceKey('m', 'bbbbbbbb'),
        ],
        index: 2,
      });
      const picked = () => host.querySelector('.inbox-item.swipe-pick .inbox-title')?.textContent;
      expect(picked()).toBe(`thing two · ${t('status.done')}`);
      const note = host.querySelector('.sidebar-switcher')?.textContent;
      expect(note).toContain(t('sidebar.agentSwitcher', { n: 3, total: 3 }));
      expect(note).toContain(t('sidebar.agentSwipeHint', { key: isMac ? '⌘' : 'Alt' }));
      await notch();
      await notch();
      expect(picked()).toBe(`thing one · ${t('status.blocked')}`);
      expect(host.querySelector('.sidebar-switcher')?.textContent).toContain(t('app.swipeHint', { key: isMac ? '⌘' : 'Alt' }));
      // Only a preview until then: the workspace's tab shown keeps its focus.
      expect(L.selectedTab(hub.layout('m')!)?.focused).toBe('d');
      await act(async () => window.dispatchEvent(new KeyboardEvent('keyup', { key: isMac ? 'Meta' : 'Alt' })));
      await act(settle);
      expect(L.selectedTab(hub.layout('m')!)?.focused).toBe('view:v1');
      expect(host.querySelector('.swipe-pick, .sidebar-switcher')).toBeNull();
    } finally {
      off();
    }
  });

  it("names plugins' panes in the palette's agents", async () => {
    await act(async () => root.render(createElement(Palette)));
    await act(async () => useStore.getState().setPalette('workspaces'));
    await act(settle);
    const texts = [...host.querySelectorAll<HTMLElement>('.palette-item')].map((e) => e.textContent ?? '');
    expect(texts.some((x) => x.includes('thing one · api · 2'))).toBe(true);
    expect(texts.some((x) => x.includes('claude · api · 1'))).toBe(true);
    expect(texts.some((x) => x.includes('view:'))).toBe(false);
  });

  it('dismisses individual Inbox items via × button (including blocked, unopened, and viewOnly) and clears all at once', async () => {
    const open = vi.fn();
    const dismiss = vi.fn();
    useStore.getState().setViewOnly(false);
    await act(async () => root.render(createElement(Sidebar)));
    await act(async () => setUnopenedAgents('m', [{ id: 'chat:u1', title: 'Done chat', status: 'done', seq: 10, open, dismiss }]));
    const rows = () => [...host.querySelectorAll<HTMLElement>('.inbox-item')];
    // A row's × (the kit's List draws the row; its content carries the pane).
    const dismissOf = (r: HTMLElement) => r.closest('[role="row"]')!.querySelector<HTMLButtonElement>('[data-dismiss]')!;
    expect(rows()).toHaveLength(4);

    // Dismissing unopened done chat calls dismiss() without invoking open() and vanishes immediately.
    const bgRow = rows().find((r) => r.dataset.pane === 'chat:u1')!;
    await act(async () => dismissOf(bgRow).click());
    expect(open).not.toHaveBeenCalled();
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(rows().some((r) => r.dataset.pane === 'chat:u1')).toBe(false);

    // Dismissing a placed done view forces backend seen without stealing focus, and hides it.
    const focusBefore = L.selectedTab(hub.layout('m')!)?.focused;
    const v2Row = rows().find((r) => r.dataset.pane === 'view:v2')!;
    await act(async () => dismissOf(v2Row).click());
    expect(L.selectedTab(hub.layout('m')!)?.focused).toBe(focusBefore);
    expect(seenCalls).toEqual(['m:v2']);
    expect(seenOpts).toEqual([{ force: true }]);
    expect(rows().some((r) => r.dataset.pane === 'view:v2')).toBe(false);

    // A genuinely new seq on the dismissed unopened chat automatically resurfaces it!
    await act(async () => setUnopenedAgents('m', [{ id: 'chat:u1', title: 'Done chat', status: 'done', seq: 11, open, dismiss }]));
    expect(rows().some((r) => r.dataset.pane === 'chat:u1')).toBe(true);

    // Even in viewOnly mode, Mark All as Read (the section's menu: its title's
    // right click, its "⋯") dismisses all remaining blocked/done items
    // locally without backend calls.
    seenCalls.length = 0;
    dismiss.mockClear();
    await act(async () => useStore.getState().setViewOnly(true));
    await act(
      async () =>
        void host
          .querySelector('.inbox-head')!
          .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })),
    );
    const markAll = (useMenu.getState().menu?.entries ?? []).filter(isItem).find((e) => e.label === t('sidebar.inbox.markAllRead'))!;
    await act(async () => markAll.run!());
    useMenu.setState({ menu: undefined });
    expect(seenCalls).toEqual([]);
    expect(dismiss).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(0);
    // Nothing waits: the section is its title alone, which keeps the working
    // count, and draws no empty state.
    const inbox = host.querySelector<HTMLElement>('.inbox')!;
    expect(inbox.dataset.idle).toBe('true');
    expect(inbox.querySelector('[role="grid"]')).toBeNull();
    expect(inbox.querySelector('.empty-note')).toBeNull();
    expect(inbox.textContent).toBe(`${t('sidebar.agents')}${t('sidebar.working', { n: 1 })}`);
    // Its menus stay: the title's, its "⋯".
    expect(inbox.querySelector(`[aria-label="${t('ui.more')}"]`)).not.toBeNull();
  });

  it('says nothing waits in its title alone when no agent works either', async () => {
    await act(async () => useStore.getState().setMachines([]));
    await act(async () => root.render(createElement(Sidebar)));
    const inbox = host.querySelector<HTMLElement>('.inbox')!;
    expect(inbox.dataset.idle).toBe('true');
    expect(inbox.textContent).toBe(`${t('sidebar.agents')}${t('sidebar.nothingPending')}`);
    expect(inbox.querySelector('[role="grid"]')).toBeNull();
  });

  it('selects agents together with Ctrl and Shift without showing them; their menu and Delete act on all, counted', async () => {
    const open = vi.fn();
    useStore.getState().setViewOnly(false);
    await act(async () => root.render(createElement(Sidebar)));
    await act(async () => setUnopenedAgents('m', [{ id: 'chat:u1', title: 'Background chat', status: 'done', seq: 3, open }]));
    const rows = () => [...host.querySelectorAll<HTMLElement>('.inbox-item')];
    const picked = () => rows().filter((r) => r.closest('[role="row"]')?.getAttribute('aria-selected') === 'true').length;
    const click = (el: HTMLElement, o: MouseEventInit = {}) =>
      act(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...o })));
    const n = rows().length;
    expect(n).toBeGreaterThanOrEqual(3);
    const focusBefore = L.selectedTab(hub.layout('m')!)?.focused;
    // jsdom is no Mac: Ctrl toggles. A click with a modifier shows no agent.
    await click(rows()[0], { ctrlKey: true });
    await click(rows()[n - 1], { shiftKey: true });
    expect(picked()).toBe(n);
    expect(open).not.toHaveBeenCalled();
    expect(L.selectedTab(hub.layout('m')!)?.focused).toBe(focusBefore);
    await click(rows()[1], { ctrlKey: true });
    expect(picked()).toBe(n - 1);
    // A right click on a row outside the selection is that row's menu, and ends the selection.
    await act(
      async () => void rows()[1].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })),
    );
    expect(picked()).toBe(0);
    // Its items and the list's Select (its selection mode).
    expect((useMenu.getState().menu?.entries ?? []).filter(isItem)).toHaveLength(rows()[1].dataset.pane === 'chat:u1' ? 3 : 4);
    useMenu.setState({ menu: undefined });
    // On one of several selected: the selection's menu, with how many each item acts on.
    await click(rows()[0], { ctrlKey: true });
    await click(rows()[n - 1], { ctrlKey: true });
    await act(
      async () => void rows()[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })),
    );
    const labels = (useMenu.getState().menu?.entries ?? []).filter(isItem).map((e) => e.label);
    expect(labels[0]).toBe(t('sidebar.inbox.openN', { n: 2 }));
    expect([t('sidebar.inbox.dismissN', { n: 2 }), t('sidebar.inbox.markReadN', { n: 2 })]).toContain(labels[1]);
    useMenu.setState({ menu: undefined });
    expect(picked()).toBe(2);
    // Escape clears; Ctrl+A takes every agent; Delete dismisses them.
    const box = host.querySelector<HTMLElement>('.inbox [role="grid"]')!;
    const key = (k: string, o: KeyboardEventInit = {}) =>
      act(async () => void box.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...o })));
    await key('Escape');
    expect(picked()).toBe(0);
    await key('a', { ctrlKey: true });
    expect(picked()).toBe(n);
    await key('Delete');
    expect(rows()).toHaveLength(0);
  });

  it('offers Open/Focus, Dismiss/Mark Read, and Mute Pane in the Inbox row context menu', async () => {
    const open = vi.fn();
    useStore.getState().setViewOnly(false);
    await act(async () => root.render(createElement(Sidebar)));
    await act(async () => setUnopenedAgents('m', [{ id: 'chat:u1', title: 'Background chat', status: 'blocked', open }]));

    // Placed blocked pane context menu includes Focus Pane, Dismiss, and Mute Pane.
    const v1Row = host.querySelector<HTMLElement>('.inbox-item[data-pane="view:v1"]')!;
    await act(async () => {
      v1Row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    });
    const entries = useMenu.getState().menu?.entries ?? [];
    const labels = entries.filter(isItem).map((e) => e.label);
    expect(labels).toEqual([t('sidebar.inbox.focus'), t('sidebar.inbox.dismiss'), t('sidebar.inbox.mutePane'), t('ui.selection.select')]);

    // Invoking Mute Pane mutes the tab and removes v1 from the inbox.
    const muteItem = entries.find((e): e is MenuItem => isItem(e) && e.label === t('sidebar.inbox.mutePane'))!;
    await act(async () => muteItem.run!());
    await act(settle);
    expect(L.paneMuted(hub.layout('m')!, 'view:v1')).toBe(true);
    expect(host.querySelector('.inbox-item[data-pane="view:v1"]')).toBeNull();

    // Unopened chat context menu has Open and Dismiss (no Mute Pane).
    const uRow = host.querySelector<HTMLElement>('.inbox-item[data-pane="chat:u1"]')!;
    await act(async () => {
      uRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    });
    const uLabels = (useMenu.getState().menu?.entries ?? []).filter(isItem).map((e) => e.label);
    expect(uLabels).toEqual([t('sidebar.inbox.open'), t('sidebar.inbox.dismiss'), t('ui.selection.select')]);
  });

  it('excludes offline/disabled machines from attentionList and Inbox, and forces viewSeen on focusAttention click', async () => {
    useStore.getState().setViewOnly(false);
    await act(async () => root.render(createElement(Sidebar)));
    expect(host.querySelectorAll('.inbox-item')).toHaveLength(3);

    // Clicking a done view hosted in a detached window still forces viewSeen({ force: true }).
    await act(async () => {
      useDetachedTabs.setState({ records: { w1: { winId: 'w1', m: 'm', initialPane: 'view:v2', panes: ['w', 'view:v2'] } } });
    });
    const v2Item = attentionList().find((i) => i.terminal === 'view:v2')!;
    await act(async () => focusAttention(v2Item));
    expect(seenCalls).toEqual(['m:v2']);
    expect(seenOpts).toEqual([{ force: true }]);

    // Machine transitions offline (error / disabled) -> items immediately disappear from Inbox & attentionList.
    await act(async () =>
      useStore.getState().setMachines([{ id: 'm', label: 'gpu', kind: 'ssh', status: 'error' } as unknown as MachineState]),
    );
    expect(attentionList()).toEqual([]);
    expect(host.querySelectorAll('.inbox-item')).toHaveLength(0);

    await act(async () =>
      useStore.getState().setMachines([{ id: 'm', label: 'gpu', kind: 'ssh', status: 'disabled' } as unknown as MachineState]),
    );
    expect(attentionList()).toEqual([]);

    // Reconnecting back to ready restores live items cleanly.
    await act(async () =>
      useStore.getState().setMachines([{ id: 'm', label: 'gpu', kind: 'ssh', status: 'ready' } as unknown as MachineState]),
    );
    expect(host.querySelectorAll('.inbox-item')).toHaveLength(3);
  });
});
