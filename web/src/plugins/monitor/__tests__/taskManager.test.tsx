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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { actions } from '../../../actions';
import { isItem, useMenu, type MenuItem } from '../../../contextMenu';
import { useDialog } from '../../../dialog';
import { t } from '../../../i18n';
import { useSettings } from '../../../settings';
import { PanelInstance } from '../../../state/panelScope';
import { useStore } from '../../../state/store';
import { inPanel } from '../../../__tests__/inPanel';
import { flushMicrotasks } from '../../../__tests__/fixtures';
import { FileOpenerService, serviceRegistry, type FileOpenerApi } from '../../platform';
import { PANEL_VIEW } from '../../registry';
import type { Metrics, ProcessInfo, RemovableVolume } from '../api';
import { openTaskManagerFor, openTaskManagerTab, useMonitor } from '../state';
import { TaskManagerPanel } from '../TaskManagerPanel';

const proc = (pid: number, ppid: number, name: string, user: string, cpuPct = 0.5): ProcessInfo => ({
  pid,
  ppid,
  name,
  command: name,
  user,
  cpuPct,
  memPct: 0.1,
  rssBytes: 8 * 1024 * 1024,
  state: 'S',
  elapsed: '01:00',
});

const PROCS: Record<string, ProcessInfo[]> = {
  gpu: [
    proc(1, 0, 'systemd', 'root'),
    proc(100, 1, 'sshd', 'root'),
    proc(200, 100, 'bash', 'alice'),
    proc(201, 200, 'python3', 'alice', 84.5),
    proc(300, 1, 'nginx', 'www-data'),
  ],
  cpu: [proc(1, 0, 'launchd', 'root'), proc(50, 1, 'postgres', 'bob')],
};

const metrics = (cpu: number): Metrics => ({
  hostname: 'box',
  os: 'linux',
  arch: 'amd64',
  uptimeSec: 90061,
  timestampMs: 0,
  cpu: { usagePct: cpu, cores: 16, load1: 3.1, load5: 2.4, load15: 1.9 },
  memory: {
    totalBytes: 64 * 1024 ** 3,
    usedBytes: 28 * 1024 ** 3,
    availableBytes: 36 * 1024 ** 3,
    usedPct: 43.8,
    swapTotalBytes: 8 * 1024 ** 3,
    swapUsedBytes: 512 * 1024 ** 2,
  },
  gpus: [{ index: 0, name: 'NVIDIA RTX 4090', utilPct: 78, memUsedBytes: 14 * 1024 ** 3, memTotalBytes: 24 * 1024 ** 3, memPct: 58.3 }],
  network: {
    rxBytesPerSec: 12 * 1024 ** 2,
    txBytesPerSec: 3 * 1024 ** 2,
    rxBytes: 4 * 1024 ** 3,
    txBytes: 1 * 1024 ** 3,
    interfaces: [
      { name: 'eth0', rxBytesPerSec: 12 * 1024 ** 2, txBytesPerSec: 3 * 1024 ** 2, rxBytes: 4 * 1024 ** 3, txBytes: 1 * 1024 ** 3 },
    ],
  },
  diskIO: {
    readBytesPerSec: 40 * 1024 ** 2,
    writeBytesPerSec: 10 * 1024 ** 2,
    readBytes: 20 * 1024 ** 3,
    writeBytes: 8 * 1024 ** 3,
  },
  disks: [],
});

let host: HTMLDivElement;
let root: Root;
const fetched: string[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  fetched.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      fetched.push(url);
      const m = /\/api\/m\/([^/]+)\//.exec(url)?.[1] ?? 'gpu';
      if (url.includes('/metrics')) return new Response(JSON.stringify(metrics(m === 'gpu' ? 42.3 : 5)), { status: 200 });
      if (url.endsWith('/processes')) {
        const processes = PROCS[m] ?? [];
        return new Response(JSON.stringify({ processes, total: processes.length, cores: 16, memTotalBytes: 1, timestampMs: 0 }), {
          status: 200,
        });
      }
      if (url.endsWith('/signal')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      return new Response('{}', { status: 404 });
    }),
  );
  useSettings.setState({ values: { 'monitor.confirmKill': { value: false, source: 'global' } } });
  const machine = (id: string, label: string) => ({ id, label, kind: 'ssh', status: 'ready', enabled: true, updated_at: 0 }) as never;
  useStore.setState({
    order: ['gpu', 'cpu'],
    machineId: 'gpu',
    viewOnly: false,
    toasts: [],
    machines: { gpu: machine('gpu', 'GPU Server'), cpu: machine('cpu', 'CPU Box') },
    panelScopes: {},
  });
  useMonitor.setState({ machines: {} });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
    await flushMicrotasks();
  });
  host.remove();
  useDialog.setState({ current: undefined });
  useMenu.setState({ menu: undefined });
  useStore.setState({ panelScopes: {} });
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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
    expect(summary.textContent).toContain(`${t('monitor.ioShort')} 50.0 MB/s`);
    expect(summary.textContent).toContain(`${t('monitor.netShort')} 15.0 MB/s`);
    // Not in the header's first row: the actions' row.
    expect(summary.closest('.ui-panel-header-tools')).not.toBeNull();
    // Compact Disk I/O and Network cards render directly in the Task Manager with expandable interfaces.
    const ioCards = host.querySelector('[data-monitor-io-cards]')!;
    expect(ioCards).not.toBeNull();
    expect(ioCards.textContent).toContain('40.0 MB/s');
    expect(ioCards.textContent).toContain('12.0 MB/s');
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
      t('monitor.diskIOLabel'),
      t('monitor.network'),
      t('monitor.tm.processes'),
      t('monitor.uptimeLabel'),
    ]);
    expect(card.textContent).toContain(t('monitor.cores', { n: 16 }));
    expect(card.textContent).toContain(t('monitor.tm.procs', { n: 5 }));
    expect(card.textContent).toContain('40.0 MB/s');
    expect(card.textContent).toContain('eth0');
    await act(async () => summary.click());
    await act(async () => void (await vi.advanceTimersByTimeAsync(500)));
    expect(document.body.querySelector('[data-monitor-summary-card]')).toBeNull();
  });

  it('loads removable USB volumes strictly on demand, mounts/unmounts/ejects them, opens mounted paths in Files, and surfaces errors', async () => {
    const openFolderInExplorer = vi.fn();
    const openerReg = serviceRegistry.provide(FileOpenerService, { openFolderInExplorer } as unknown as FileOpenerApi);
    let volumesState: RemovableVolume[] = [
      {
        id: '/dev/sdb1',
        wholeDisk: '/dev/sdb',
        label: 'WORK_USB',
        fsType: 'exfat',
        bus: 'usb',
        mounted: false,
        ejectable: true,
        totalBytes: 64 * 1024 ** 3,
      },
    ];
    let volumeError: string | undefined;
    const volumeCalls: Array<{ url: string; body?: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        fetched.push(url);
        if (url.includes('/metrics')) return new Response(JSON.stringify(metrics(42.3)), { status: 200 });
        if (url.endsWith('/processes')) {
          return new Response(
            JSON.stringify({ processes: PROCS.gpu, total: PROCS.gpu.length, cores: 16, memTotalBytes: 1, timestampMs: 0 }),
            {
              status: 200,
            },
          );
        }
        if (url.endsWith('/volumes')) {
          volumeCalls.push({ url });
          return new Response(JSON.stringify({ supported: true, volumes: volumesState }), { status: 200 });
        }
        if (url.includes('/volumes/')) {
          const body = init?.body ? JSON.parse(String(init.body)) : undefined;
          volumeCalls.push({ url, body });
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
      expect(volumeCalls.map((c) => c.url)).toEqual(['/api/m/gpu/p/monitor/volumes']);
      const drawer = host.querySelector('[data-monitor-volumes]')!;
      expect(drawer.textContent).toContain('WORK_USB');

      // Click Mount -> mounts volume and offers Open in File Explorer button + toast action.
      await act(async () => drawer.querySelector<HTMLButtonElement>('[data-volume-mount]')!.click());
      await settle();
      expect(volumeCalls.some((c) => c.url.endsWith('/volumes/mount'))).toBe(true);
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
      expect(volumeCalls.some((c) => c.url.endsWith('/volumes/eject'))).toBe(true);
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

  it('checks processes in the selection mode from the header’s Select, and ends them with a hold', async () => {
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
