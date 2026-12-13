// @vitest-environment jsdom
//
// The sidebar's Agents section on the kit's List (components/SidebarInbox.tsx):
// its selection mode and bar, its title's and empty space's menu (Mark All
// as Read, Show Only Waiting for Me, kept by this browser), its empty state.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, retry: () => {}, stop: () => {} } }));

import { Sidebar } from '../components/Sidebar';
import { isItem, useMenu } from '../contextMenu';
import { useStore } from '../state/store';
import { resetDismissed } from '../attention/dismissedAttention';
import { t } from '../i18n';
import type { MachineState } from '../lib/machine';
import * as L from '../workbench/layout';
import { FakeHub, settle } from './fakeTerms';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("the sidebar's agents", () => {
  let host: HTMLDivElement;
  let root: Root;
  let hub: FakeHub;
  const rows = () => [...host.querySelectorAll<HTMLElement>('.inbox [role="row"][data-sel-id]')];
  const menuAt = async (el: Element) => {
    await act(
      async () => void el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })),
    );
    const items = (useMenu.getState().menu?.entries ?? []).filter(isItem);
    return items;
  };

  beforeEach(async () => {
    localStorage.clear();
    resetDismissed();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 404 })),
    );
    hub = new FakeHub();
    hub.machine(
      'gpu',
      [FakeHub.term('t1', { agent: 'claude', agent_status: 'blocked' }), FakeHub.term('t2', { agent: 'codex', agent_status: 'done' })],
      {
        version: 2,
        workspaces: [
          { id: 'aaaaaaaa', name: 'api', cwd: '', tabs: [{ root: { terminal: 't1' }, focused: 't1' }], selected: 0 },
          { id: 'bbbbbbbb', name: 'web', cwd: '', tabs: [{ root: { terminal: 't2' }, focused: 't2' }], selected: 0 },
        ],
        selected: 0,
      },
    );
    useStore.getState().setViewOnly(false);
    await act(async () => {
      hub.install();
      useStore.getState().setMachines([{ id: 'gpu', label: 'gpu', kind: 'ssh', status: 'ready' } as unknown as MachineState]);
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(createElement(Sidebar)));
    await act(async () => hub.model.subscribe('gpu'));
    await act(settle);
  });
  afterEach(async () => {
    await act(async () => useMenu.setState({ menu: undefined }));
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("leaves the keyboard where it is on a plain press (the agent's pane takes it), and takes it on one that selects", async () => {
    const press = (o: MouseEventInit = {}) => {
      const ev = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, ...o });
      rows()[0].querySelector('.inbox-item')!.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    expect(press()).toBe(true);
    expect(press({ ctrlKey: true })).toBe(false);
    expect(press({ shiftKey: true })).toBe(false);
  });

  it('selects in its selection mode, a click only checking a row, and acts on the selection from its bar', async () => {
    expect(rows()).toHaveLength(2);
    const toggle = host.querySelector<HTMLButtonElement>('.inbox [data-select-toggle]')!;
    await act(async () => toggle.click());
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    const shownBefore = L.selectedWorkspace(hub.layout('gpu')!)?.id;
    await act(async () => rows()[1].click());
    // Checked, not shown.
    expect(rows()[1].getAttribute('aria-selected')).toBe('true');
    expect(L.selectedWorkspace(hub.layout('gpu')!)?.id).toBe(shownBefore);
    await act(async () => rows()[0].click());
    const bar = host.querySelector<HTMLElement>('.inbox .ui-selection-bar')!;
    expect(bar.textContent).toContain(t('ui.selection.count', { n: 2 }));
    expect(bar.textContent).toContain(t('sidebar.inbox.openN', { n: 2 }));
    // Dismissing them from the bar empties the list.
    const dismiss = [...bar.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      [t('sidebar.inbox.dismissN', { n: 2 }), t('sidebar.inbox.markReadN', { n: 2 })].includes(b.textContent ?? ''),
    )!;
    await act(async () => dismiss.click());
    expect(rows()).toHaveLength(0);
    // Nothing left waiting: the section is its title row alone.
    expect(host.querySelector('.inbox')!.textContent).toContain(t('sidebar.nothingPending'));
  });

  it('offers Mark All as Read and Show Only Waiting for Me from its title and its empty space, kept by this browser', async () => {
    const head = host.querySelector<HTMLElement>('.inbox-head')!;
    let items = await menuAt(head);
    expect(items.map((i) => i.label)).toEqual([t('sidebar.inbox.markAllRead'), t('sidebar.inbox.waitingOnly')]);
    await act(async () => items[1].run!());
    // Only the agent waiting for an answer.
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain(t('status.blocked'));
    expect(localStorage.getItem([...Object.keys(localStorage)].find((k) => k.includes('sidebar.inbox.waitingOnly'))!)).toBe('true');
    // The empty space's menu is the same, the filter checked.
    const space = host.querySelector<HTMLElement>('.inbox [data-collection-rows]')!;
    items = await menuAt(space);
    expect(items.map((i) => i.label)).toEqual([t('sidebar.inbox.markAllRead'), t('sidebar.inbox.waitingOnly')]);
    expect(items[1].icon).toBeTruthy();
    await act(async () => items[0].run!());
    expect(rows()).toHaveLength(0);
    // Nothing waits for an answer, though a finished turn is unread elsewhere.
    expect(host.querySelector('.inbox')!.textContent).toContain(t('sidebar.noPending'));
    await act(async () => useMenu.setState({ menu: undefined }));
    items = await menuAt(head);
    // Nothing left to mark: disabled, saying why.
    expect(items[0].disabled).toBe(true);
    expect(items[0].disabledReason).toBeDefined();
  });
});
