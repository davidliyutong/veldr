// @vitest-environment jsdom
//
// System Monitor & Task Manager plugin tests:
//  - process tree building, subtree rollups, cycle safety, search + ancestors
//  - dashboard card in status bar popup and Cmd+hover on sidebar machine rows
//  - Task Manager panel tree view, flat list, search, collapse/expand, signaling

import { fillInput } from '@workspace/ui/testing/input';
import { describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';

import { useStore } from '../../../../renderer/src/state/store';
import { useSettings } from '@host/settings';
import { useDialog } from '@workspace/ui/dialogState';
import {
  buildFlatProcessList,
  buildProcessTree,
  branchPids,
  collectSubtreeProcesses,
  searchProcessTree,
  shownChildren,
  formatBytes,
  formatRate,
  formatTemp,
  formatUptime,
  groupByChip,
  hottestTemp,
  peakGpuPct,
  tempLevel,
} from '../model';
import { monitorApi, type Metrics, type ProcessInfo, type VolumesListReply } from '../api';
import { actOnVolume, fetchMetrics, fetchProcesses, fetchVolumes, sendProcessSignal, subscribeMetrics, useMonitor } from '../state';
import { MachineHoverMonitor, MonitorStatusItem } from '../StatusItem';
import { Meter, NetworkInterfaceList, rateScale, ThroughputSparkline } from '../MetricViews';
import { processNames, TaskManagerPanel } from '../TaskManagerPanel';
import { terminalFinder } from '../terminals';
import { APP_NAME } from '@workspace/client-core/brand';
import { isItem, useMenu } from '@workspace/ui/contextMenu';
import { t } from '@host/i18n';
import { isMac } from '@workspace/input/keys';
import { inPanel } from '@test/panel';
import { flushMicrotasks } from '@test/plugins';

import { monitorFixture, host, root, lifetime, fetched, sampleProcs, sampleMetrics, sampleProcReply, sampleVolume } from './monitorFixture';
describe('the terminal a process runs in', () => {
  const proc = (pid: number, ppid: number, tty?: string): ProcessInfo => ({
    pid,
    ppid,
    name: `p${pid}`,
    command: '',
    user: 'u',
    cpuPct: 0,
    memPct: 0,
    rssBytes: 0,
    state: 'S',
    elapsed: '',
    ...(tty ? { tty } : {}),
  });
  it("is the one whose program owns its tty, else a parent's, else none", () => {
    const procs = [proc(100, 1, 'pts/3'), proc(110, 100, 'pts/3'), proc(120, 110), proc(200, 1, 'pts/4'), proc(300, 1)];
    const of = terminalFinder(procs, { t1: { address: 't1', pid: 100 }, t2: { address: 't2' } });
    expect(procs.map((p) => of(p))).toEqual(['t1', 't1', 't1', undefined, undefined]);
    // A node of an earlier release tells no tty: parents alone.
    const old = procs.map(({ tty: _t, ...p }) => p);
    expect(old.map((p) => terminalFinder(old, { t1: { address: 't1', pid: 100 } })(p))).toEqual(['t1', 't1', 't1', undefined, undefined]);
  });
});

describe('monitor model', () => {
  it('formats sizes, rates, uptimes and peak GPU usage', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1536)).toBe('1.50 KiB');
    expect(formatBytes(24 * 1024 ** 3)).toBe('24.0 GiB');
    expect(formatRate(2.5 * 1024 * 1024)).toBe('2.5 MB/s');
    expect(formatUptime(90061)).toBe('1d 1h');
    expect(formatUptime(3700)).toBe('1h 1m');
    expect(peakGpuPct(sampleMetrics.gpus)).toBe(78);
    expect(peakGpuPct([])).toBeUndefined();
  });

  it('rates temperatures against their thresholds and groups sensors by chip', () => {
    const s = (tempC: number, highC?: number, critC?: number) => ({ chip: 'c', label: 'l', tempC, highC, critC });
    expect(tempLevel(s(60, 84, 100))).toBe('ok');
    expect(tempLevel(s(75, 84, 100))).toBe('warn');
    expect(tempLevel(s(84, 84, 100))).toBe('hot');
    expect(tempLevel(s(84, undefined, 100))).toBe('ok');
    expect(tempLevel(s(86, undefined, 100))).toBe('warn');
    expect(tempLevel(s(100, undefined, 100))).toBe('hot');
    expect(tempLevel(s(79))).toBe('ok');
    expect(tempLevel(s(80))).toBe('warn');
    expect(tempLevel(s(90))).toBe('hot');
    expect(formatTemp(78.6)).toBe('79°C');
    expect(hottestTemp(sampleMetrics.sensors)?.label).toBe('Package id 0');
    expect(hottestTemp(undefined)).toBeUndefined();
    expect(groupByChip(sampleMetrics.sensors!.temps).map((g) => [g.chip, g.items.length])).toEqual([
      ['coretemp', 2],
      ['nvme', 1],
    ]);
    expect(groupByChip(undefined)).toEqual([]);
  });

  it('scales throughput sparklines across KB/s, MB/s and GB/s', () => {
    expect(rateScale(0)).toEqual({ ceiling: 1024, unit: 'KB/s' });
    expect(rateScale(Number.NaN)).toEqual({ ceiling: 1024, unit: 'KB/s' });
    expect(rateScale(500 * 1024)).toEqual({ ceiling: 500 * 1024, unit: 'KB/s' });
    expect(rateScale(2 * 1024 ** 2)).toEqual({ ceiling: 2 * 1024 ** 2, unit: 'MB/s' });
    expect(rateScale(3 * 1024 ** 3)).toEqual({ ceiling: 3 * 1024 ** 3, unit: 'GB/s' });
  });

  it('builds a cycle-safe process tree sorted by subtree CPU and preserves ancestors when searching', () => {
    const roots = buildProcessTree(sampleProcs, 'cpu', 'desc');
    expect(roots.map((r) => r.proc.pid)).toEqual([1]);
    // Children of pid 1: sshd subtree (85.1% CPU) floats above nginx (1.2% CPU).
    expect(roots[0].children.map((c) => c.proc.pid)).toEqual([100, 300]);
    expect(roots[0].descendantCount).toBe(4);

    // Search for "train.py": keeps systemd -> sshd -> bash (their place) -> python3 (the match).
    const found = searchProcessTree(roots, 'train.py');
    expect([...found.kept!].sort((a, b) => a - b)).toEqual([1, 100, 200, 201]);
    expect([...found.hits.keys()]).toEqual([201]);
    expect(shownChildren(roots[0], found)?.map((c) => c.proc.pid)).toEqual([100]);
    expect(shownChildren(roots[0].children[1]!, found)).toBeUndefined();

    // Every branch, to expand them all: with no query, all of them.
    const all = searchProcessTree(roots, '');
    expect(all.kept).toBeUndefined();
    expect(branchPids(roots, all)).toEqual([1, 100, 200]);
    expect(branchPids(roots, found)).toEqual([1, 100, 200]);

    // Flat list filters and sorts by memory descending.
    const flat = buildFlatProcessList(sampleProcs, 'mem', 'desc', '');
    expect(flat[0].proc.pid).toBe(201);
    expect(flat[1].proc.pid).toBe(300);

    // Cycle safety: mutually referencing PIDs must not infinite-loop.
    const cyclic: ProcessInfo[] = [
      { ...sampleProcs[0], pid: 10, ppid: 11 },
      { ...sampleProcs[0], pid: 11, ppid: 10 },
    ];
    const cycRoots = buildProcessTree(cyclic, 'pid', 'asc');
    const nodes = (ns: typeof cycRoots): number => ns.reduce((n, x) => n + 1 + nodes(x.children), 0);
    expect(nodes(cycRoots)).toBe(2);
  });
});

describe('monitor UI components', () => {
  monitorFixture();
  const lists = () => fetched.filter((url) => url.endsWith('/processes')).length;
  it('opens the upward-floating dashboard from the status bar with per-GPU, network and disk metrics', async () => {
    await act(async () => {
      root.render(createElement(MonitorStatusItem));
    });

    const btn = host.querySelector<HTMLButtonElement>('.monitor-status-item');
    expect(btn).not.toBeNull();
    expect(btn!.textContent).toContain('42%');
    expect(btn!.textContent).toContain('78%');

    await act(async () => {
      btn!.click();
    });

    // A click pins the status bar's hover card (a portal on the body).
    const pop = document.querySelector('.monitor-popover');
    expect(pop!.querySelector('[data-monitor-card="status"]')).not.toBeNull();
    expect(pop!.getAttribute('data-pinned')).toBe('');
    expect(pop).not.toBeNull();
    expect(pop!.textContent).toContain('GPU Server');
    expect(pop!.querySelectorAll('.monitor-gpu-item').length).toBe(2);
    expect(pop!.textContent).toContain('NVIDIA RTX 4090');
    expect(pop!.textContent).toContain('67°C');
    expect(pop!.textContent).toContain('12.5 MB/s');
    expect(pop!.textContent).toContain('420 GiB');

    // Sensors: grouped by chip, the hottest in the head, a level near the high threshold.
    const sensors = pop!.querySelector('[data-sensors]');
    expect(sensors).not.toBeNull();
    expect(sensors!.querySelector('.monitor-sec-head .monitor-sec-val')!.textContent).toBe('79°C');
    expect(sensors!.querySelector('.monitor-sec-head .monitor-sec-val')!.className).toContain('level-warn');
    expect([...sensors!.querySelectorAll('.monitor-sensor-chip')].map((e) => e.textContent)).toEqual([
      'coretemp',
      'nvme',
      'Fans · nct6798',
    ]);
    expect(sensors!.querySelectorAll('.monitor-sensor').length).toBe(5);
    expect(sensors!.textContent).toContain('1180 RPM');
    expect(sensors!.textContent).toContain('0 RPM');
  });

  it('hides the sensors section when the machine reports none', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ...sampleMetrics, sensors: undefined }), { status: 200 })),
    );
    await act(async () => {
      root.render(createElement(MonitorStatusItem));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.monitor-status-item')!.click();
    });
    const pop = document.querySelector('.monitor-popover');
    expect(pop!.textContent).toContain('GPU Server');
    expect(pop!.querySelector('[data-sensors]')).toBeNull();
  });

  it('opens the same dashboard on Cmd+hover over a left-sidebar machine row and closes on Cmd release', async () => {
    const fakeSidebar = document.createElement('div');
    fakeSidebar.innerHTML = `<div class="machine" data-machine="gpu"><div class="machine-head" data-machine-head>GPU Server</div></div>`;
    document.body.append(fakeSidebar);

    try {
      await act(async () => {
        root.render(createElement(MachineHoverMonitor));
      });

      const head = fakeSidebar.querySelector<HTMLElement>('[data-machine-head]')!;

      // Hover machine without Cmd -> no hover card.
      await act(async () => {
        head.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, metaKey: false }));
      });
      await act(async () => {
        vi.advanceTimersByTime(400);
      });
      expect(document.body.querySelector('[data-monitor-card="machine"]')).toBeNull();

      // Press Meta (Cmd) while hovering machine -> hover card opens immediately.
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta' }));
      });
      const card = document.body.querySelector('[data-monitor-card="machine"]');
      expect(card).not.toBeNull();
      expect(card!.querySelectorAll('.monitor-gpu-item').length).toBe(2);
      // The row says which card is about it.
      expect(head.getAttribute('aria-details')).toBe(card!.closest('.ui-hover-card')!.id);

      // Release Meta -> hover card closes.
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Meta' }));
      });
      expect(document.body.querySelector('[data-monitor-card="machine"]')).toBeNull();
    } finally {
      fakeSidebar.remove();
    }
  });

  it('renders Task Manager in tree view, filters processes, switches to flat list, and signals a process', async () => {
    await act(async () => {
      root.render(inPanel(TaskManagerPanel));
    });

    const rows = () => host.querySelectorAll('.monitor-tm-table [role="row"][data-sel-id]');
    // Tree view renders all 5 processes, as the kit's table nested as a tree.
    expect(host.querySelector('.monitor-tm-table [role="treegrid"]')).not.toBeNull();
    expect(rows().length).toBe(5);
    const pythonRow = host.querySelector<HTMLElement>('[role="row"][data-sel-id="201"]');
    expect(pythonRow).not.toBeNull();
    expect(pythonRow!.getAttribute('aria-level')).toBe('4');
    // Tree / List: a segmented control with words, in the header's third row.
    const view = host.querySelector<HTMLElement>('[data-panel-header] [data-monitor-view]')!;
    expect([...view.querySelectorAll('[role="radio"]')].map((b) => b.textContent)).toEqual([t('monitor.tm.tree'), t('monitor.tm.list')]);

    // Search for "train.py": keeps 3 dimmed ancestors + python3.
    const input = host.querySelector<HTMLInputElement>('.monitor-search-input')!;
    await fillInput(input, 'train.py');
    expect(rows().length).toBe(4);
    expect(host.querySelectorAll('.monitor-tm-table [data-ancestor]').length).toBe(3);

    // Switch to Flat List: shows only the 1 matching process.
    const listBtn = view.querySelector<HTMLButtonElement>('[role="radio"][data-value="list"]')!;
    await act(async () => {
      listBtn.click();
    });
    expect(rows().length).toBe(1);
    expect(host.querySelector('.monitor-tm-table [role="grid"]')).not.toBeNull();

    // Click Terminate button on python3 -> sends POST /signal.

    const before = lists();
    const termBtn = host.querySelector<HTMLButtonElement>('.monitor-proc-actions button')!;
    await act(async () => {
      termBtn.click();
      await flushMicrotasks();
    });
    expect(globalThis.fetch).toHaveBeenCalledWith(
      '/api/m/gpu/p/monitor/signal',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ pid: 201, signal: 'TERM' }) }),
    );
    // The list refreshes 250ms after the signal (sendProcessSignal's timer),
    // driven deterministically within this test so no timer leaks out.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(lists()).toBe(before + 1);
  });

  it("holds a kill under the pointer without the question; with it, Don't ask again leaves the setting one click away", async () => {
    await act(async () => {
      root.render(inPanel(TaskManagerPanel));
    });
    const signals = () => vi.mocked(globalThis.fetch).mock.calls.filter(([url]) => String(url).endsWith('/signal')).length;

    // monitor.confirmKill off: the hover kill is held; a click alone sends nothing.
    const kill = host.querySelector<HTMLButtonElement>('[role="row"][data-sel-id="201"] [data-monitor-kill]')!;
    expect(kill).not.toBeNull();
    await act(async () => {
      kill.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
      kill.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }));
      kill.click();
    });
    expect(signals()).toBe(0);

    // With the question: Don't ask again turns it off and says where it is.
    act(() => {
      useSettings.setState((st) => ({ values: { ...st.values, 'monitor.confirmKill': { value: true, source: 'default' } } }));
      useStore.setState({ toasts: [] });
    });
    const killNow = [...host.querySelectorAll<HTMLButtonElement>('[role="row"][data-sel-id="201"] .monitor-proc-actions button')].at(-1)!;
    await act(async () => killNow.click());
    const ask = useDialog.getState().current;
    expect(ask?.kind).toBe('confirm');

    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(true, true);
      await flushMicrotasks();
    });
    expect(signals()).toBe(1);

    const toast = useStore.getState().toasts.find((x) => x.action)!;
    expect(toast.action?.label).toBe('Open Settings');
    act(() => toast.action!.run());
    expect(useStore.getState().settingsTab?.view).toMatchObject({ page: 'monitor', row: 'monitor.confirmKill' });
    act(() => useStore.getState().openSettings(false));
  });

  describe('processes selected together', () => {
    const mod = isMac ? { metaKey: true } : { ctrlKey: true };
    const row = (pid: number) => host.querySelector<HTMLElement>(`[role="row"][data-sel-id="${pid}"]`)!;
    const click = (pid: number, init: MouseEventInit = {}) =>
      act(async () => void row(pid).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init })));
    const picked = () =>
      [...host.querySelectorAll<HTMLElement>('[role="row"][aria-selected="true"]')]
        .map((r) => Number(r.getAttribute('data-sel-id')))
        .sort((a, b) => a - b);
    const signalled = () =>
      vi
        .mocked(globalThis.fetch)
        .mock.calls.filter(([url]) => String(url).endsWith('/signal'))
        .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as { pid: number; signal: string });
    const bar = () => host.querySelector<HTMLElement>('.monitor-tm-table .ui-selection-bar');
    const detail = () => host.querySelector<HTMLElement>('[data-monitor-detail]');

    it('shows one’s details with a click, selects a range with Shift, one more with ⌘/Ctrl; Escape clears', async () => {
      await act(async () => root.render(inPanel(TaskManagerPanel)));
      await click(100);
      // A click shows the process, as the row shown now; it selects nothing.
      expect(picked()).toEqual([]);
      expect(row(100).getAttribute('aria-current')).toBe('true');
      expect(detail()?.textContent).toContain('sshd');
      expect(bar()).toBeNull();
      await click(201, { shiftKey: true });
      expect(picked()).toEqual([100, 200, 201]);
      // Several: the bar of them in the details' place.
      expect(detail()).toBeNull();
      expect(bar()?.textContent).toContain(t('ui.selection.count', { n: 3 }));
      await click(300, mod);
      expect(picked()).toEqual([100, 200, 201, 300]);
      await click(200, mod);
      expect(picked()).toEqual([100, 201, 300]);
      const list = host.querySelector<HTMLElement>('.monitor-tm-table [role="treegrid"]')!;
      await act(async () => void list.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
      expect(picked()).toEqual([]);
      await act(async () => void list.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true, ...mod })));
      expect(picked()).toEqual([1, 100, 200, 201, 300]);
      // The arrows move the keyboard, and the details follow it.
      act(() => row(100).focus());
      await act(
        async () => void row(100).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })),
      );
      expect(picked()).toEqual([]);
      expect(document.activeElement).toBe(row(200));
      expect(detail()?.textContent).toContain('bash');
    });

    it('ends them after one question naming them, never PID 1; a held bar button and a press that cannot hold', async () => {
      await act(async () => root.render(inPanel(TaskManagerPanel)));
      await click(1);
      await click(201, { shiftKey: true });
      expect(picked()).toEqual([1, 100, 200, 201]);
      // monitor.confirmKill off: ending several under the pointer is held.
      const terminate = bar()!.querySelector<HTMLButtonElement>('[data-monitor-end="TERM"]')!;
      expect(terminate.textContent).toBe(t('monitor.tm.terminateN', { n: 3 }));
      // A click no press came before (assistive technology) asks instead.
      await act(async () => terminate.click());
      const ask = useDialog.getState().current;
      expect(ask).toMatchObject({
        kind: 'confirm',
        danger: true,
        title: t('monitor.tm.confirmManyTitle', { signal: 'SIGTERM', n: 3 }),
        message: t('monitor.tm.confirmManyMessage', {
          signal: 'SIGTERM',
          n: 3,
          machine: 'GPU Server',
          names: 'sshd (100), bash (200), python3 (201)',
        }),
      });
      expect(signalled()).toEqual([]);

      const before = lists();
      await act(async () => {
        if (ask?.kind === 'confirm') ask.resolve(true);
        await flushMicrotasks();
      });
      expect(signalled()).toHaveLength(3);
      // One refresh after them all (250 ms on), driven deterministically under fake timers.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(lists()).toBe(before + 1);
      expect(
        signalled()
          .map((s) => s.pid)
          .sort((a, b) => a - b),
      ).toEqual([100, 200, 201]);
      expect(signalled().every((s) => s.signal === 'TERM')).toBe(true);
      expect(useStore.getState().toasts.at(-1)?.msg).toBe(t('monitor.tm.signalSentN', { signal: 'SIGTERM', n: 3 }));
      // Unmounting leaves zero leaked post-signal or polling fetches (only the 5s toast auto-dismiss timer).
      const afterSignalLists = lists();
      await act(async () => {
        root.render(null);
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(lists()).toBe(afterSignalLists);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('always asks, and says so, when one of them is the product’s own', async () => {
      const own: ProcessInfo = {
        ...sampleProcs[2]!,
        pid: 400,
        ppid: 1,
        name: 'node',
        command: `/home/a/.${APP_NAME.toLowerCase()}/bin/${APP_NAME} node`,
      };
      vi.spyOn(monitorApi, 'processes').mockResolvedValue({
        ...sampleProcReply,
        processes: [...sampleProcs, own],
        total: sampleProcs.length + 1,
      });
      await act(async () => root.render(inPanel(TaskManagerPanel)));
      await click(300, mod);
      await click(400, mod);
      // Not held: a plain button that asks.
      const kill = [...bar()!.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => b.textContent === t('monitor.tm.killN', { n: 2 }),
      )!;
      expect(kill.hasAttribute('data-monitor-end')).toBe(false);
      await act(async () => kill.click());
      const ask = useDialog.getState().current;
      expect(ask?.kind === 'confirm' && ask.message).toContain(t('monitor.tm.ownProcesses', { app: APP_NAME, names: 'node (400)' }));
      await act(async () => {
        if (ask?.kind === 'confirm') ask.resolve(false);
      });
      expect(signalled()).toEqual([]);
      // Alone too, though the question is off: its kill asks rather than being held.
      await click(400);
      expect(row(400).querySelector('[data-monitor-kill]')).toBeNull();
      const kill1 = row(400).querySelector<HTMLButtonElement>(`.monitor-proc-actions [aria-label="${t('monitor.tm.kill')}"]`)!;
      await act(async () => kill1.click());
      const asked = useDialog.getState().current;
      expect(asked?.kind === 'confirm' && asked.message).toContain(t('monitor.tm.ownProcess', { app: APP_NAME }));
      await act(async () => {
        if (asked?.kind === 'confirm') asked.resolve(false);
      });
      expect(signalled()).toEqual([]);
    });

    it('acts on all of them from a row’s menu, with counted, held items, and copies them', async () => {
      const writeText = vi.fn(() => Promise.resolve());
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      await act(async () => root.render(inPanel(TaskManagerPanel)));
      await click(200);
      await click(201, { shiftKey: true });
      await act(
        async () => void row(201).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })),
      );
      const items = (useMenu.getState().menu?.entries ?? []).filter(isItem);
      expect(items.map((e) => e.label)).toEqual([
        t('monitor.tm.copyRows', { n: 2 }),
        t('monitor.tm.copyPids', { n: 2 }),
        t('monitor.tm.terminateN', { n: 2 }),
        t('monitor.tm.killN', { n: 2 }),
        t('ui.selection.select'),
      ]);
      expect(items.find((e) => e.label === t('monitor.tm.killN', { n: 2 }))?.hold).toBe(t('monitor.tm.endsN', { n: 2 }));
      await act(async () => items[1]!.run!());
      expect(writeText).toHaveBeenLastCalledWith('200 201');
      await act(async () => items[0]!.run!());
      const tsv = (writeText.mock.calls.at(-1) as unknown as [string])[0].split('\n');
      expect(tsv[0]!.split('\t')).toEqual([
        t('monitor.tm.colPid'),
        t('monitor.tm.colUser'),
        t('monitor.tm.colName'),
        t('monitor.tm.colCpu'),
        t('monitor.tm.colMem'),
        t('monitor.tm.colCommand'),
      ]);
      expect(tsv.slice(1).map((l) => l.split('\t')[0])).toEqual(['200', '201']);
      expect(tsv[2]!.split('\t').at(-1)).toBe('python3 train.py --gpu 0');
      // A right click outside the selection is that row's own menu.
      await act(
        async () => void row(300).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })),
      );
      expect((useMenu.getState().menu?.entries ?? []).filter(isItem).map((e) => e.label)).toContain(t('monitor.tm.copyPid'));
      expect(picked()).toEqual([]);
      useMenu.setState({ menu: undefined });
    });

    it('names a few and counts the rest', () => {
      const procs = [1, 2, 3, 4, 5, 6, 7].map((pid) => ({ pid, name: `p${pid}` }));
      expect(processNames(procs.slice(0, 2))).toBe('p1 (1), p2 (2)');
      expect(processNames(procs)).toBe(t('monitor.tm.andMore', { list: 'p1 (1), p2 (2), p3 (3), p4 (4), p5 (5)', n: 2 }));
    });
  });

  it('upgrades to full metrics on open, downgrades without a fetch and keeps full throughput out of summary history', async () => {
    await act(async () => root.render(createElement(MonitorStatusItem)));
    const btn = host.querySelector<HTMLButtonElement>('.monitor-status-item')!;
    const state = () => useMonitor.getState().machines.gpu;
    expect(state().history.at(-1)).toMatchObject({ cpu: 42.3 });
    expect(state().history.at(-1)?.rx).toBeUndefined();
    await act(async () => btn.click());
    expect(state().history.at(-1)).toMatchObject({
      rx: sampleMetrics.network.rxBytesPerSec,
      diskRead: sampleMetrics.diskIO.readBytesPerSec,
    });
    await act(async () => btn.click());
    expect(fetched).toEqual(['/api/m/gpu/p/monitor/metrics?summary=1', '/api/m/gpu/p/monitor/metrics']);
    vi.spyOn(monitorApi, 'metrics').mockResolvedValueOnce({
      ...sampleMetrics,
      network: { ...sampleMetrics.network, rxBytesPerSec: 0 },
      disks: [],
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(state().history.at(-1)?.diskRead).toBeUndefined();
    expect(state().metrics?.network.rxBytesPerSec).toBe(sampleMetrics.network.rxBytesPerSec);
  });

  it('polls status bar summary at >=10s, pauses after 30s unfocused, and resumes immediately on window focus or pointer hover', async () => {
    const focusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true);

    try {
      await act(async () => {
        root.render(createElement(MonitorStatusItem));
      });
      expect(fetched).toEqual(['/api/m/gpu/p/monitor/metrics?summary=1']);

      // Closed status bar polls at 10s (even though refreshSeconds defaults to 2s), never at 2s.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000);
      });
      expect(fetched).toHaveLength(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(fetched).toHaveLength(2);

      // Blur window: continues polling until 30s unfocused has elapsed, then pauses completely.
      focusSpy.mockReturnValue(false);
      await act(async () => {
        window.dispatchEvent(new Event('blur'));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(fetched).toHaveLength(4); // polls at +10s and +20s after blur (<30s)

      // Cross 30s unfocused threshold: pauses subscription and clears polling timers.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      const countAtPause = fetched.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(fetched).toHaveLength(countAtPause);

      // Pointer hover while window is still unfocused resumes polling immediately!
      const anchor = host.querySelector<HTMLElement>('[data-monitor-anchor]')!;
      await act(async () => {
        anchor.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetched).toHaveLength(countAtPause + 1);

      // Pointer leaves while still unfocused -> pauses again after another 30s.
      await act(async () => {
        anchor.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body }));
        await vi.advanceTimersByTimeAsync(30_000);
      });
      const countAfterSecondPause = fetched.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(40_000);
      });
      expect(fetched).toHaveLength(countAfterSecondPause);

      // Regaining window focus resumes immediately!
      focusSpy.mockReturnValue(true);
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetched).toHaveLength(countAfterSecondPause + 1);
    } finally {
      focusSpy.mockRestore();
    }
  });

  it('dedupes metrics polling across StatusItem + TaskManagerPanel onto full metrics and clears all timers while hidden', async () => {
    const cycle = ['/api/m/gpu/p/monitor/metrics', '/api/m/gpu/p/monitor/processes'];
    const setVis = (hidden: boolean) => {
      Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
      Object.defineProperty(document, 'visibilityState', { value: hidden ? 'hidden' : 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };

    try {
      // Mount StatusItem + TaskManagerPanel simultaneously for the same machine.
      await act(async () => {
        root.render(createElement('div', null, createElement(MonitorStatusItem), inPanel(TaskManagerPanel)));
      });
      expect(fetched).toEqual([...cycle]);

      // Advance one refresh cycle (2s): only ONE full /metrics fetch (shared!) and ONE /processes fetch.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(fetched).toEqual([...cycle, ...cycle]);

      // Hide page: ZERO timers remain and ZERO fetches occur over 30s.
      await act(async () => {
        setVis(true);
      });
      expect(vi.getTimerCount()).toBe(0);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(fetched).toEqual([...cycle, ...cycle]);

      // Return to visible: immediate nudge fetches once each and resumes polling.
      await act(async () => {
        setVis(false);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetched).toEqual([...cycle, ...cycle, ...cycle]);

      // Unmount everything: zero timers left.
      await act(async () => {
        root.render(null);
        await flushMicrotasks();
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      setVis(false);
    }
  });

  it('locks the status item to a remote machine until unlocked', async () => {
    await act(async () => root.render(createElement(MonitorStatusItem)));
    await act(async () => host.querySelector<HTMLButtonElement>('.monitor-status-item')!.click());
    // Lock status bar to GPU Server, then switch active machine to CPU Box: status bar stays on GPU Server!
    const lockBtn = document.body.querySelector<HTMLButtonElement>('[data-monitor-status-scope] [data-scope-lock]')!;
    await act(async () => lockBtn.click());
    expect(host.querySelector('[data-monitor-locked]')).not.toBeNull();
    await act(async () => useStore.getState().selectMachine('cpu'));
    expect(host.querySelector('.monitor-status-item')!.textContent).toContain('42%');
    expect(document.body.querySelector('[data-monitor-card="status"]')?.getAttribute('data-machine')).toBe('gpu');

    // Unlock -> follows active machine (CPU Box) again.
    await act(async () => document.body.querySelector<HTMLButtonElement>('[data-monitor-status-scope] [data-scope-lock]')!.click());
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(host.querySelector('[data-monitor-locked]')).toBeNull();
    expect(host.querySelector('.monitor-status-item')!.textContent).toContain('11%');
  });

  it('offers tree signals only on processes with children', async () => {
    const roots = buildProcessTree(sampleProcs, 'cpu', 'desc');
    expect(
      collectSubtreeProcesses(roots, 100)
        .map((p) => p.pid)
        .sort((a, b) => a - b),
    ).toEqual([100, 200, 201]);
    await act(async () => root.render(inPanel(TaskManagerPanel)));
    const menu = (pid: number) => {
      const row = host.querySelector<HTMLElement>(`[role="row"][data-sel-id="${pid}"]`)!;
      act(() => void row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })));
      return useMenu
        .getState()
        .menu!.entries.filter(isItem)
        .map((i) => i.label);
    };
    expect(menu(100)).toEqual(expect.arrayContaining([t('monitor.tm.terminateTree', { n: 3 }), t('monitor.tm.killTree', { n: 3 })]));
    expect(menu(300).some((label) => label.includes('Tree'))).toBe(false);
  });

  it('renders shared MetricViews primitives with clamping, summary filtering, and optional interface limits/totals', async () => {
    await act(async () =>
      root.render(
        createElement(
          'div',
          null,
          createElement(Meter, { pct: 120, color: 'var(--ds-chart-blue)', level: 'hot', small: true }),
          createElement(ThroughputSparkline, {
            kind: 'network',
            history: [
              { ts: 1, cpu: 10, mem: 20 },
              { ts: 2, cpu: 12, mem: 22, rx: 1024, tx: 512 },
            ],
            showScale: true,
          }),
          createElement(ThroughputSparkline, {
            kind: 'diskIO',
            history: [
              { ts: 1, cpu: 10, mem: 20, diskRead: 2 * 1024 ** 2, diskWrite: 1024 ** 2 },
              { ts: 2, cpu: 12, mem: 22, diskRead: 4 * 1024 ** 2, diskWrite: 512 * 1024 },
            ],
            showScale: true,
          }),
          createElement(NetworkInterfaceList, {
            interfaces: [
              { name: 'eth0', rxBytesPerSec: 2048, txBytesPerSec: 1024, rxBytes: 4096, txBytes: 2048 },
              { name: 'eth1', rxBytesPerSec: 0, txBytesPerSec: 0, rxBytes: 0, txBytes: 0 },
            ],
            limit: 1,
            showTotals: true,
            dataAttr: 'popover',
          }),
        ),
      ),
    );
    const bar = host.querySelector<HTMLElement>('.monitor-meter.small > i')!;
    expect(bar.style.transform).toBe('scaleX(1)');
    expect(bar.style.background).toBe('var(--error)');
    // Only 1 full network sample (<2) -> omitted; 2 full diskIO samples -> rendered in MB/s with scale.
    const sparks = host.querySelectorAll('[data-rate-spark]');
    expect(sparks.length).toBe(1);
    expect(sparks[0]!.getAttribute('data-rate-unit')).toBe('MB/s');
    expect(sparks[0]!.textContent).toContain('4.0 MB/s');
    const ifaces = host.querySelector('[data-monitor-ifaces-popover]')!;
    expect(ifaces.querySelectorAll('.monitor-iface').length).toBe(1);
    expect(ifaces.textContent).toContain('eth0');
    expect(ifaces.textContent).toContain('4.00 KiB / 2.00 KiB');
  });
});

function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe('monitor request ownership', () => {
  monitorFixture();
  const gpu = () => useMonitor.getState().machines.gpu;

  it('shares one transport and clears loading on last cancellation even when the transport ignores abort', async () => {
    const old = pending<Metrics>();
    const next = pending<Metrics>();
    const read = vi.spyOn(monitorApi, 'metrics').mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const a = new AbortController(),
      b = new AbortController();
    const first = fetchMetrics('gpu', a.signal);
    const second = fetchMetrics('gpu', b.signal);
    expect(read).toHaveBeenCalledTimes(1);
    const signal = read.mock.calls[0][1]!;
    a.abort();
    await first;
    expect(signal.aborted).toBe(false);
    b.abort();
    await second;
    expect(signal.aborted).toBe(true);
    expect(gpu().requests.metrics).toBeUndefined();

    const current = fetchMetrics('gpu');
    old.reject(new Error('late'));
    await flushMicrotasks();
    expect(gpu().requests.metrics?.kind).toBe('loading');
    next.resolve(sampleMetrics);
    await current;
    expect(gpu().metrics).toBe(sampleMetrics);
  });

  it('discards an old summary even if the full read failed', async () => {
    const old = pending<Metrics>();
    vi.spyOn(monitorApi, 'metrics').mockReturnValueOnce(old.promise).mockRejectedValueOnce(new Error('full failed'));
    const prior = fetchMetrics('gpu', undefined, { summary: true });
    await fetchMetrics('gpu');
    await prior;
    old.resolve(sampleMetrics);
    await flushMicrotasks();
    expect(gpu().requests.metrics?.kind).toBe('failed');
    expect(gpu().history).toEqual([]);
  });

  it('holds the volume until its new scan settles and ignores a pre-mount reply', async () => {
    const old = pending<VolumesListReply>(),
      next = pending<VolumesListReply>();
    const read = vi.spyOn(monitorApi, 'volumes').mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const mounted = { ...sampleVolume, mounted: true, mountPoint: '/media/USB' };
    vi.spyOn(monitorApi, 'volumeAct').mockResolvedValue({ volume: mounted });
    const scan = fetchVolumes('gpu');
    const mount = actOnVolume('gpu', mounted.id, 'mount');
    await flushMicrotasks();
    expect(read).toHaveBeenCalledTimes(2);
    expect(gpu().volumeBusy?.[mounted.id]).toBe('mount');
    next.resolve({ supported: true, volumes: [mounted] });
    await mount;
    expect(gpu().volumeBusy?.[mounted.id]).toBeUndefined();
    old.resolve({ supported: true, volumes: [sampleVolume] });
    await scan;
    await flushMicrotasks();
    expect(gpu().volumes?.volumes).toEqual([mounted]);
  });

  it('retires pending reads and delayed refreshes with their target and cancels queued polls on deactivation', async () => {
    await fetchProcesses('gpu');
    await sendProcessSignal('gpu', 201, 'TERM');
    const old = pending<Metrics>();
    const read = vi.spyOn(monitorApi, 'metrics').mockReturnValueOnce(old.promise);
    const loading = fetchMetrics('gpu');
    useStore.setState(({ machines }) => ({ machines: { ...machines, gpu: { ...machines.gpu, target: 'another-host' } } }));
    await loading;
    old.resolve(sampleMetrics);
    await vi.advanceTimersByTimeAsync(250);
    expect(gpu()).toBeUndefined();
    expect(read.mock.calls[0][1]?.aborted).toBe(true);
    subscribeMetrics('gpu', 2000);
    lifetime.abort();
    await flushMicrotasks();
    expect(read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
