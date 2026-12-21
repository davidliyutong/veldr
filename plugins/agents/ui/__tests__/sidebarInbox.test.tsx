// @vitest-environment jsdom
// Exercise the resident inbox with the workspace tree that shares its swipe.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { closeMenu, isItem, useMenu } from '@workspace/ui/contextMenu';
import { resetUndoHistory } from '@workspace/ui/undoHistory';
import { key, wheelEvent } from '@workspace/ui/testing';
import { isMac } from '@workspace/input/keys';
import { useStore } from '@host/windowState';
import { useSettings } from '@host/settings';
import { t } from '@host/i18n';
import * as L from '@host/layout';
import { agentKey, followSwipe, useSwipe, workspaceKey } from '@host/swipe';
import { type FakeHub, readyMachine, settle } from '@test/hub';
import { hoverText } from '@test/hover';
import { withPlugins } from '@test/plugins';
import { withTestRoot } from '@test/teardown';
import {
  dummyPlugin,
  mountAttention,
  seenCalls,
  seenOpts,
  setUnopenedAgents,
  setViewStatus,
} from '../../../../renderer/src/__tests__/viewStatusPlugin';
import { Sidebar } from '../../../../renderer/src/components/Sidebar';
import { mountResidents } from '../../../../renderer/src/plugin-host/platform/resident';
import { install } from '../window';

describe("the sidebar's agents", () => {
  let hub: FakeHub;
  withPlugins([dummyPlugin]);
  beforeAll(() => mountResidents(install));
  afterEach(() => {
    closeMenu(false);
    resetUndoHistory();
    useSettings.setState({ values: {} });
    vi.unstubAllGlobals();
  });
  const ui = withTestRoot();
  beforeEach(async () => {
    vi.stubGlobal('fetch', async () => Response.json({}));
    hub = await mountAttention();
    await ui.renderAsync(<Sidebar />);
  });

  const find = (selector: string) => ui.host.querySelector<HTMLElement>(selector)!;
  const rows = () => [...ui.host.querySelectorAll<HTMLElement>('.inbox-item')];
  const item = (id: string) => find(`.inbox-item[data-pane="${id}"]`);
  const focused = () => L.selectedTab(hub.model.layout('m')!)?.focused;
  const menuAt = async (el: Element) => {
    await act(
      async () => void el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })),
    );
    const items = (useMenu.getState().menu?.entries ?? []).filter(isItem);
    act(() => closeMenu(false));
    return items;
  };

  it('lists placed agents by status, follows changes and focuses a clicked pane', async () => {
    expect(rows().map((r) => r.querySelector('.inbox-title')?.textContent)).toEqual([
      `thing one · ${t('status.blocked')}`,
      `claude · ${t('status.done')}`,
      `thing two · ${t('status.done')}`,
    ]);
    expect(item('d').querySelector('.muted')?.textContent).toBe('api · 1 · ✳ Fix the tests · gpu');
    expect(item('view:v1').querySelector('.muted')?.textContent).toBe('api · 2 · gpu');
    expect(hoverText(item('view:v1'))).toBe('api · 2 · gpu\n/srv/thing');
    await act(async () => setViewStatus('v2', 'working'));
    expect(rows()).toHaveLength(2);
    expect(find('.inbox-head').textContent).toContain(t('agents.inbox.working', { n: 2 }));
    await act(async () => item('view:v1').click());
    await act(settle);
    expect(focused()).toBe('view:v1');
  });

  it('hides disconnected machines and restores their rows when ready', async () => {
    const machine = readyMachine('m', { label: 'gpu' });
    await act(async () => useStore.getState().setMachines([{ ...machine, status: 'error', recovery: 'retrying' }]));
    const inbox = find('.inbox');
    expect(inbox.dataset.idle).toBe('true');
    expect(inbox.textContent).toBe(t('agents.inbox.title') + t('agents.inbox.nothingPending'));
    expect(inbox.querySelector('[role="grid"]')).toBeNull();
    await act(async () => useStore.getState().setMachines([machine]));
    expect(rows()).toHaveLength(3);
  });

  it('previews the agents above the workspace on a swipe and focuses the pick at release', async () => {
    await act(async () => useSettings.setState({ values: { 'layout.swipeTools': { value: 'standard', source: 'global' } } }));
    const off = followSwipe();
    const notch = () => wheelEvent(find('.ws-item'), -1, { deltaMode: 1, metaKey: isMac, altKey: !isMac });
    const picked = () => find('.inbox-item.swipe-pick .inbox-title').textContent;
    const hint = () => find('.sidebar-switcher').textContent;
    const modifier = { key: isMac ? '⌘' : 'Alt' };
    try {
      notch();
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
      expect(picked()).toBe(`thing two · ${t('status.done')}`);
      expect(hint()).toContain(t('sidebar.agentSwitcher', { n: 3, total: 3 }));
      expect(hint()).toContain(t('sidebar.agentSwipeHint', modifier));
      notch();
      notch();
      expect(picked()).toBe(`thing one · ${t('status.blocked')}`);
      expect(hint()).toContain(t('app.swipeHint', modifier));
      expect(focused()).toBe('d');
      await act(async () => window.dispatchEvent(new KeyboardEvent('keyup', { key: isMac ? 'Meta' : 'Alt' })));
      await act(settle);
      expect(focused()).toBe('view:v1');
      expect(find('.swipe-pick, .sidebar-switcher')).toBeNull();
    } finally {
      off();
    }
  });

  it('leaves the keyboard with the pane on a plain press and takes it on a selection press', () => {
    const press = (o: MouseEventInit = {}) => {
      const ev = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, ...o });
      rows()[0].dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    expect(press()).toBe(true);
    expect(press({ ctrlKey: true })).toBe(false);
    expect(press({ shiftKey: true })).toBe(false);
  });

  it('counts split panes once for Mute in both the selection bar and its menu', async () => {
    await act(async () => {
      hub.event('m', 'agent', 'w', { agent_status: 'done' });
      await settle();
    });
    const toggle = find('.inbox [data-select-toggle]');
    await act(async () => toggle.click());
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    const pick = (id: string) => act(async () => item(id).click());
    await pick('w');
    expect(item('w').closest('[role="row"]')?.getAttribute('aria-selected')).toBe('true');
    await pick('view:v2');
    expect(focused()).toBe('d');
    const bar = () => find('.inbox .ui-selection-bar');
    expect(bar().textContent).toContain(t('ui.selection.count', { n: 2 }));
    expect(bar().textContent).toContain(t('agents.inbox.openN', { n: 2 }));
    expect(bar().textContent).toContain(t('agents.inbox.mutePane'));
    const labels = async () => (await menuAt(item('w'))).map((entry) => entry.label);
    expect(await labels()).toEqual([t('agents.inbox.openN', { n: 2 }), t('agents.inbox.markReadN', { n: 2 }), t('agents.inbox.mutePane')]);
    await pick('view:v1');
    await pick('d');
    const buttons = () => [...bar().querySelectorAll('button')];
    const mute = t('agents.inbox.mutePanesN', { n: 3 });
    expect(buttons().map((b) => b.textContent)).toContain(mute);
    expect(await labels()).toContain(mute);
    await act(async () =>
      buttons()
        .find((b) => b.textContent === t('agents.inbox.dismissN', { n: 4 }))!
        .click(),
    );
    expect(rows()).toHaveLength(0);
    expect(find('.inbox').textContent).toContain(t('agents.inbox.nothingPending'));
  });

  it('selects ranges without opening them and lets the menu and keyboard act on the selection', async () => {
    const open = vi.fn();
    await act(async () => setUnopenedAgents('m', [{ id: 'chat:u1', title: 'Background chat', status: 'done', seq: 3, open }]));
    const picked = () => ui.host.querySelectorAll('.inbox [role="row"][aria-selected="true"]').length;
    const pick = (index: number, mods: MouseEventInit = { ctrlKey: true }) =>
      act(async () => void rows()[index].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...mods })));
    await pick(0);
    await pick(3, { shiftKey: true });
    expect(picked()).toBe(4);
    expect(open).not.toHaveBeenCalled();
    expect(focused()).toBe('d');
    await pick(1);
    expect(picked()).toBe(3);
    const single = await menuAt(rows()[1]);
    expect(picked()).toBe(0);
    expect(single.map((i) => i.label)).toEqual([
      t('agents.inbox.focus'),
      t('agents.inbox.markRead'),
      t('agents.inbox.mutePane'),
      t('ui.selection.select'),
    ]);
    await pick(0);
    await pick(3);
    const entries = await menuAt(rows()[0]);
    expect(entries.map((i) => i.label)).toEqual([
      t('agents.inbox.openN', { n: 2 }),
      t('agents.inbox.dismissN', { n: 2 }),
      t('agents.inbox.mutePane'),
      t('ui.selection.select'),
    ]);
    expect(picked()).toBe(2);
    const grid = find('.inbox [role="grid"]');
    key('Escape', {}, grid);
    expect(picked()).toBe(0);
    key('a', { ctrlKey: true }, grid);
    expect(picked()).toBe(4);
    key('Delete', {}, grid);
    expect(rows()).toHaveLength(0);
  });

  it('opens a background conversation and binds Mute to the original tab across reorders', async () => {
    const open = vi.fn();
    const update = (directory: string) =>
      act(async () => setUnopenedAgents('m', [{ id: 'chat:u1', title: 'Background chat', directory, status: 'blocked', seq: 4, open }]));
    await update('/srv/bg');
    const bg = item('chat:u1');
    expect(bg.querySelector('.muted')?.textContent).toBe('gpu');
    expect(hoverText(bg)).toBe('gpu\n/srv/bg');
    await update('/srv/moved');
    expect(hoverText(item('chat:u1'))).toBe('gpu\n/srv/moved');
    const labels = (await menuAt(item('chat:u1'))).map((i) => i.label);
    expect(labels).toEqual([t('agents.inbox.open'), t('agents.inbox.dismiss'), t('ui.selection.select')]);
    await act(async () => item('chat:u1').click());
    expect(open).toHaveBeenCalledTimes(1);
    const entries = await menuAt(item('view:v1'));
    expect(entries.map((i) => i.label)).toEqual([
      t('agents.inbox.focus'),
      t('agents.inbox.dismiss'),
      t('agents.inbox.mutePane'),
      t('ui.selection.select'),
    ]);
    await act(async () => hub.model.mutate('m', (l) => L.moveTab(l, 'aaaaaaaa', 1, 0)));
    await act(async () => entries[2].run!());
    await act(settle);
    expect(L.paneMuted(hub.layout('m')!, 'd')).toBe(false);
    expect(L.paneMuted(hub.layout('m')!, 'view:v1')).toBe(true);
    expect(item('view:v1')).toBeNull();
  });

  it('dismisses a row without opening it, shows the next turn, and defers bulk acknowledgements', async () => {
    const open = vi.fn(),
      dismiss = vi.fn();
    const notify = (seq: number) =>
      act(async () => setUnopenedAgents('m', [{ id: 'chat:u1', title: 'Done chat', status: 'done', seq, open, dismiss }]));
    const remove = (id: string) =>
      act(async () => item(id).closest('[role="row"]')!.querySelector<HTMLButtonElement>('[data-dismiss]')!.click());
    await notify(10);
    expect(rows()).toHaveLength(4);
    await remove('chat:u1');
    expect(open).not.toHaveBeenCalled();
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(item('chat:u1')).toBeNull();
    await remove('view:v2');
    expect(focused()).toBe('d');
    expect(seenCalls).toEqual(['m:v2']);
    expect(seenOpts).toEqual([{ force: true }]);
    expect(item('view:v2')).toBeNull();
    await notify(11);
    expect(item('chat:u1')).not.toBeNull();
    const [clear] = await menuAt(find('.inbox-head'));
    await act(async () => clear.run!());
    expect(seenCalls).toEqual(['m:v2']);
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(rows()).toHaveLength(0);
    const inbox = find('.inbox');
    expect(inbox.dataset.idle).toBe('true');
    expect(inbox.querySelector('[role="grid"], .empty-note')).toBeNull();
    expect(inbox.textContent).toBe(t('agents.inbox.title') + t('agents.inbox.working', { n: 1 }));
    expect(inbox.querySelector(`[aria-label="${t('ui.more')}"]`)).not.toBeNull();
  });

  it('offers the waiting filter and Mark All as Read on the title and the empty space', async () => {
    const head = find('.inbox-head');
    const entries = [t('agents.inbox.markAllRead'), t('agents.inbox.waitingOnly')];
    const options = await menuAt(head);
    expect(options.map((i) => i.label)).toEqual(entries);
    await act(async () => options[1].run!());
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain(t('status.blocked'));
    expect(localStorage.getItem(Object.keys(localStorage).find((k) => k.includes('sidebar.inbox.waitingOnly'))!)).toBe('true');
    const filtered = await menuAt(find('.inbox [data-collection-rows]'));
    expect(filtered.map((i) => i.label)).toEqual(entries);
    expect(filtered[1].icon).toBeTruthy();
    await act(async () => filtered[0].run!());
    expect(rows()).toHaveLength(0);
    expect(find('.inbox').textContent).toContain(t('agents.inbox.noneWaiting'));
    const [clear] = await menuAt(head);
    expect(clear.disabled).toBe(true);
    expect(clear.disabledReason).toEqual({ text: t('agents.inbox.noPending') });
  });
});
