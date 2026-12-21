// @vitest-environment jsdom
//
// The Task Manager panel on the kit (TaskManagerPanel.tsx, state.ts):
// - its machine is its instance's scope: a pin in one instance leaves
//   another following, and the wheel steps the scope selector and the
//   Tree / List segmented control, which has words;
// - the machine's load beside the scope, with more in its hover card;
// - the empty space's menu (Filter by User, Expand All, Collapse All, Pause
//   Updates, Refresh) and the header's Select;
// - opening it in a pane takes it out of the sidebar or the dock, wherever
//   it shows, and the pane follows its own machine.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';

import { actions } from '../../../../renderer/src/actions';
import { isItem, useMenu, type MenuItem } from '@workspace/ui/contextMenu';
import { t } from '@host/i18n';
import { PanelInstance } from '@host/panelScope';
import { useStore } from '../../../../renderer/src/state/store';
import { inPanel } from '@test/panel';
import { FileOpenerService, serviceRegistry, type FileOpenerApi } from '../../../../renderer/src/plugin-host/platform';
import { PANEL_VIEW } from '../../../../renderer/src/plugin-host/registry';
import type { RemovableVolume } from '../api';
import { openTaskManagerFor, openTaskManagerTab } from '../state';
import { TaskManagerPanel } from '../TaskManagerPanel';

import { host, root, fetched, monitorFixture, sampleVolume } from './monitorFixture';
monitorFixture();

const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));
const rows = (el: Element = host) =>
  [...el.querySelectorAll('.monitor-tm-table [role="row"][data-sel-id]')].map((r) => r.getAttribute('data-sel-id'));
const wheel = (el: Element) =>
  act(async () => {
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: 3, deltaMode: 1, bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(0);
  });
const menuItems = () => (useMenu.getState().menu?.entries ?? []).filter(isItem);
const item = (label: string) => menuItems().find((i) => i.label === label) as MenuItem;

describe('the Task Manager panel', () => {
  it('keeps its machine per instance: a pin in the sidebar’s leaves a pane’s following, and the wheel steps the scope and the view', async () => {
    await act(async () =>
      root.render(
        createElement(
          'div',
          null,
          createElement('section', { 'data-instance': 'sidebar' }, inPanel(TaskManagerPanel)),
          createElement(
            'section',
            { 'data-instance': 'pane' },
            createElement(PanelInstance.Provider, { value: 'view:tm2' }, inPanel(TaskManagerPanel)),
          ),
        ),
      ),
    );
    await settle();
    const sidebar = host.querySelector('[data-instance="sidebar"]')!;
    const pane = host.querySelector('[data-instance="pane"]')!;
    const machineOf = (el: Element) => el.querySelector('.monitor-tm')?.getAttribute('data-machine');
    expect([machineOf(sidebar), machineOf(pane)]).toEqual(['gpu', 'gpu']);
    expect(rows(sidebar)).toEqual(['1', '100', '200', '201', '300']);

    // The wheel over the sidebar's scope: from following to GPU Server, then CPU Box.
    const scope = sidebar.querySelector<HTMLElement>('[data-panel-header] .ui-scope')!;
    await wheel(scope);
    await wheel(scope);
    await settle();
    expect(useStore.getState().panelScopes).toEqual({ 'monitor#sidebar': { m: 'cpu' } });
    expect([machineOf(sidebar), machineOf(pane)]).toEqual(['cpu', 'gpu']);
    expect(rows(sidebar)).toEqual(['1', '50']);
    expect(rows(pane)).toEqual(['1', '100', '200', '201', '300']);

    // Tree / List steps with the wheel too.
    const view = sidebar.querySelector<HTMLElement>('[data-monitor-view]')!;
    expect(view.querySelector('[aria-checked="true"]')?.textContent).toBe(t('monitor.tm.tree'));
    await wheel(view);
    expect(view.querySelector('[aria-checked="true"]')?.textContent).toBe(t('monitor.tm.list'));
    expect(sidebar.querySelector('.monitor-tm-table [role="grid"]')).not.toBeNull();
  });

  it('shows the machine’s load beside its scope, and more of it in a hover card', async () => {
    await act(async () => root.render(inPanel(TaskManagerPanel)));
    await settle();
    const summary = host.querySelector<HTMLButtonElement>('[data-panel-header] [data-monitor-summary]')!;
    expect(summary.textContent).toContain(`${t('monitor.cpu')} 42%`);
    expect(summary.textContent).toContain(`${t('monitor.memoryShort')} 44%`);
    expect(summary.textContent).toContain(`${t('monitor.gpu')} 78%`);
    expect(summary.textContent).toContain(`${t('monitor.ioShort')} 57.0 MB/s`);
    expect(summary.textContent).toContain(`${t('monitor.netShort')} 14.6 MB/s`);
    // Not in the header's first row: the actions' row.
    expect(summary.closest('.ui-panel-header-tools')).not.toBeNull();
    // Compact Disk I/O and Network cards render directly in the Task Manager with expandable interfaces.
    const ioCards = host.querySelector('[data-monitor-io-cards]')!;
    expect(ioCards).not.toBeNull();
    expect(ioCards.textContent).toContain('45.0 MB/s');
    expect(ioCards.textContent).toContain('12.5 MB/s');
    await act(async () => ioCards.querySelector<HTMLButtonElement>('[data-monitor-ifaces-toggle]')!.click());
    expect(ioCards.querySelector('[data-monitor-ifaces-list]')?.textContent).toContain('eth0');
    await act(async () => summary.click());
    const card = document.body.querySelector('[data-monitor-summary-card]')!;
    expect(card).not.toBeNull();
    expect([...card.querySelectorAll('dt')].map((d) => d.textContent)).toEqual([
      t('monitor.cpu'),
      t('monitor.memory'),
      t('monitor.swap'),
      `${t('monitor.gpu')} 0`,
      `${t('monitor.gpu')} 1`,
      t('monitor.diskIOLabel'),
      t('monitor.network'),
      t('monitor.tm.processes'),
      t('monitor.uptimeLabel'),
    ]);
    expect(card.textContent).toContain(t('monitor.cores', { n: 16 }));
    expect(card.textContent).toContain(t('monitor.tm.procs', { n: 5 }));
    expect(card.textContent).toContain('45.0 MB/s');
    expect(card.textContent).toContain('eth0');
    await act(async () => summary.click());
    await act(async () => void (await vi.advanceTimersByTimeAsync(500)));
    expect(document.body.querySelector('[data-monitor-summary-card]')).toBeNull();
  });

  it('loads removable USB volumes strictly on demand, mounts/unmounts/ejects them, opens mounted paths in Files, and surfaces errors', async () => {
    const openFolderInExplorer = vi.fn();
    const openerReg = serviceRegistry.provide(FileOpenerService, { openFolderInExplorer } as unknown as FileOpenerApi);
    let volumesState: RemovableVolume[] = [sampleVolume];
    let volumeError: string | undefined;
    const volumeCalls: string[] = [];
    const fallback = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (!url.includes('/volumes')) return fallback(url, init);
        volumeCalls.push(url);
        if (url.endsWith('/volumes')) {
          return new Response(JSON.stringify({ supported: true, volumes: volumesState }), { status: 200 });
        }
        if (url.includes('/volumes/')) {
          if (volumeError) return new Response(JSON.stringify({ error: volumeError, message: volumeError }), { status: 403 });
          if (url.endsWith('/mount')) {
            volumesState = [
              {
                ...volumesState[0]!,
                mounted: true,
                mountPoint: '/media/alice/WORK_USB',
                usedBytes: 16 * 1024 ** 3,
                availBytes: 48 * 1024 ** 3,
              },
            ];
            return new Response(JSON.stringify({ volume: volumesState[0], mountPoint: '/media/alice/WORK_USB' }), { status: 200 });
          }
          if (url.endsWith('/eject')) {
            volumesState = [];
            return new Response(JSON.stringify({}), { status: 200 });
          }
          return new Response(JSON.stringify({}), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      }),
    );

    try {
      await act(async () => root.render(inPanel(TaskManagerPanel)));
      await settle();
      // Never polls /volumes until the drawer is explicitly opened.
      expect(volumeCalls).toEqual([]);
      expect(host.querySelector('[data-monitor-volumes]')).toBeNull();

      // Open Removable Storage drawer.
      const usbBtn = host.querySelector<HTMLButtonElement>(`[data-panel-header] button[aria-label="${t('monitor.volumes.toggle')}"]`)!;
      await act(async () => usbBtn.click());
      await settle();
      expect(volumeCalls).toEqual(['/api/m/gpu/p/monitor/volumes']);
      const drawer = host.querySelector('[data-monitor-volumes]')!;
      expect(drawer.textContent).toContain('WORK_USB');

      // Click Mount -> mounts volume and offers Open in File Explorer button + toast action.
      await act(async () => drawer.querySelector<HTMLButtonElement>('[data-volume-mount]')!.click());
      await settle();
      expect(volumeCalls.some((url) => url.endsWith('/volumes/mount'))).toBe(true);
      const openBtn = host.querySelector<HTMLButtonElement>('[data-volume-open]')!;
      expect(openBtn).not.toBeNull();
      await act(async () => openBtn.click());
      expect(openFolderInExplorer).toHaveBeenCalledWith('gpu', '/media/alice/WORK_USB');

      // Polkit denial surfaces localized polkit_denied error toast.
      volumeError = 'polkit_denied';
      await act(async () => host.querySelector<HTMLButtonElement>('[data-volume-unmount]')!.click());
      await settle();
      expect(useStore.getState().toasts.at(-1)?.msg).toBe(t('monitor.error.polkit_denied'));

      // Safe Eject removes volume cleanly.
      volumeError = undefined;
      await act(async () => host.querySelector<HTMLButtonElement>('[data-volume-eject]')!.click());
      await settle();
      expect(volumeCalls.some((url) => url.endsWith('/volumes/eject'))).toBe(true);
      expect(host.querySelector('[data-volumes-empty]')).not.toBeNull();
    } finally {
      openerReg.dispose();
    }
  });

  it('has the empty space’s menu: Filter by User, Expand All, Collapse All, Pause Updates, Refresh', async () => {
    await act(async () => root.render(inPanel(TaskManagerPanel)));
    await settle();
    const open = () =>
      act(
        () =>
          void host
            .querySelector('.monitor-tm-table [data-collection-rows]')!
            .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 2, clientY: 2 })),
      );
    await open();
    expect(menuItems().map((i) => i.label)).toEqual([
      t('monitor.tm.filterByUser'),
      t('monitor.tm.expandAll'),
      t('monitor.tm.collapseAll'),
      t('monitor.tm.pauseRefresh'),
      t('monitor.refresh'),
    ]);
    await act(async () => item(t('monitor.tm.collapseAll')).run!());
    expect(rows()).toEqual(['1']);
    await open();
    await act(async () => item(t('monitor.tm.expandAll')).run!());
    expect(rows()).toEqual(['1', '100', '200', '201', '300']);

    // Whose processes: a user, then all of them again.
    await open();
    const users = item(t('monitor.tm.filterByUser')).submenu!.filter(isItem);
    expect(users.map((u) => u.label)).toEqual(['alice', 'root', 'www-data']);
    await act(async () => users[0]!.run!());
    expect(host.querySelector<HTMLInputElement>('.monitor-search-input')!.value).toBe('alice');
    expect(rows()).toEqual(['1', '100', '200', '201']);
    await open();
    // While searching every match shows open: folding says why it cannot.
    expect(item(t('monitor.tm.collapseAll')).disabledReason).toEqual({ text: t('monitor.tm.searchOpen') });

    // Pause Updates: the header's button says so, and nothing more is read.
    await act(async () => item(t('monitor.tm.pauseRefresh')).run!());
    expect(host.querySelector(`[data-panel-header] [aria-label="${t('monitor.resume')}"]`)?.getAttribute('aria-pressed')).toBe('true');
    const before = fetched.length;
    await act(async () => void (await vi.advanceTimersByTimeAsync(10_000)));
    expect(fetched.length).toBe(before);
    await open();
    await act(async () => item(t('monitor.refresh')).run!());
    await settle();
    expect(fetched.slice(before).some((u) => u.endsWith('/processes'))).toBe(true);
  });

  it('checks processes in the selection mode from the header’s Select, and exposes the held kill action', async () => {
    await act(async () => root.render(inPanel(TaskManagerPanel)));
    await settle();
    const row = (pid: number) => host.querySelector<HTMLElement>(`[role="row"][data-sel-id="${pid}"]`)!;
    await act(async () => host.querySelector<HTMLButtonElement>('[data-panel-header] [data-select-toggle]')!.click());
    expect(host.querySelectorAll('.monitor-tm-table [data-check]').length).toBe(5);
    await act(async () => row(200).click());
    await act(async () => row(201).click());
    expect([...host.querySelectorAll('[role="row"][aria-selected="true"]')].map((r) => r.getAttribute('data-sel-id'))).toEqual([
      '200',
      '201',
    ]);
    // No details while checking; the row's own buttons give way to the bar's.
    expect(host.querySelector('[data-monitor-detail]')).toBeNull();
    expect(row(201).querySelector('.monitor-proc-actions')).toBeNull();
    const bar = host.querySelector('.monitor-tm-table .ui-selection-bar')!;
    const end = bar.querySelector<HTMLButtonElement>('[data-monitor-end="KILL"]')!;
    expect(end.textContent).toBe(t('monitor.tm.killN', { n: 2 }));
    await act(async () => void bar.querySelector<HTMLButtonElement>('[data-selection-done]')!.click());
    expect(host.querySelector('.monitor-tm-table [data-check]')).toBeNull();
  });
});

describe('opening the Task Manager', () => {
  afterEach(() => {
    const s = useStore.getState();
    s.setPanelPlace('monitor', 'right');
    s.setPanel(undefined);
    s.setDock(undefined);
  });

  it('in a pane takes it out of the dock or the sidebar, wherever it shows, and the pane follows its own machine', async () => {
    const openView = vi.spyOn(actions, 'openView').mockResolvedValue('view:tm');
    const s = useStore.getState();
    s.setPanelPlace('monitor', 'bottom');
    s.setDock('monitor');
    s.setPanelScope('monitor#view:tm', { m: 'cpu' });
    await openTaskManagerTab('gpu');
    expect(useStore.getState().dock).toBeUndefined();
    expect(openView).toHaveBeenCalledWith(
      'gpu',
      { plugin: 'monitor', kind: PANEL_VIEW, panel: 'monitor' },
      expect.objectContaining({ tab: true }),
    );
    expect(useStore.getState().panelScopes['monitor#view:tm']).toBeUndefined();

    useStore.getState().setPanelPlace('monitor', 'right');
    useStore.getState().setPanel('monitor');
    await openTaskManagerTab('gpu');
    expect(useStore.getState().panel).toBeUndefined();
  });

  it('for a machine pins the instance it shows in to that machine', () => {
    openTaskManagerFor('cpu');
    expect(useStore.getState().panelScopes['monitor#sidebar']).toEqual({ m: 'cpu' });
    expect(useStore.getState().panel).toBe('monitor');
  });
});
