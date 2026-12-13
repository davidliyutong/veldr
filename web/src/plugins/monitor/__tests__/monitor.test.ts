// @vitest-environment jsdom
//
// System Monitor & Task Manager plugin tests:
//  - process tree building, subtree rollups, cycle safety, search + ancestors
//  - dashboard card in status bar popup and Cmd+hover on sidebar machine rows
//  - Task Manager panel tree view, flat list, search, collapse/expand, signaling

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { useStore } from '../../../state/store';
import { useSettings } from '../../../settings';
import { useDialog } from '../../../dialog';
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
import type { Metrics, ProcessInfo, ProcessesReply } from '../api';
import { actOnVolume, fetchMetrics, fetchProcesses, fetchVolumes, useMonitor } from '../state';
import { MachineHoverMonitor, MonitorStatusItem } from '../StatusItem';
import { processNames, TaskManagerPanel } from '../TaskManagerPanel';
import { terminalFinder } from '../terminals';
import { APP_NAME } from '../../../brand';
import { isItem, useMenu } from '../../../contextMenu';
import { t } from '../../../i18n';
import { isMac } from '../../../commands/keys';
import { inPanel } from '../../../__tests__/inPanel';
import { flushMicrotasks } from '../../../__tests__/fixtures';

const sampleProcs: ProcessInfo[] = [
  {
    pid: 1,
    ppid: 0,
    name: 'systemd',
    command: '/sbin/init',
    user: 'root',
    cpuPct: 0.2,
    memPct: 0.1,
    rssBytes: 12 * 1024 * 1024,
    state: 'S',
    elapsed: '5-01:00:00',
  },
  {
    pid: 100,
    ppid: 1,
    name: 'sshd',
    command: '/usr/sbin/sshd -D',
    user: 'root',
    cpuPct: 0.5,
    memPct: 0.2,
    rssBytes: 20 * 1024 * 1024,
    state: 'S',
    elapsed: '5-00:59:00',
  },
  {
    pid: 200,
    ppid: 100,
    name: 'bash',
    command: '-bash',
    user: 'alice',
    cpuPct: 0.1,
    memPct: 0.1,
    rssBytes: 8 * 1024 * 1024,
    state: 'S',
    elapsed: '02:10:00',
  },
  {
    pid: 201,
    ppid: 200,
    name: 'python3',
    command: 'python3 train.py --gpu 0',
    user: 'alice',
    cpuPct: 84.5,
    memPct: 24.0,
    rssBytes: 4 * 1024 ** 3,
    state: 'R',
    elapsed: '01:05:10',
    gpuMemBytes: 12 * 1024 ** 3,
  },
  {
    pid: 300,
    ppid: 1,
    name: 'nginx',
    command: 'nginx: master process',
    user: 'www-data',
    cpuPct: 1.2,
    memPct: 0.5,
    rssBytes: 64 * 1024 * 1024,
    state: 'S',
    elapsed: '4-00:00:00',
  },
];

const sampleMetrics: Metrics = {
  hostname: 'gpu-box',
  os: 'linux',
  arch: 'amd64',
  uptimeSec: 90061,
  timestampMs: Date.now(),
  cpu: { usagePct: 42.3, cores: 16, load1: 3.1, load5: 2.4, load15: 1.9 },
  memory: {
    totalBytes: 64 * 1024 ** 3,
    usedBytes: 28 * 1024 ** 3,
    availableBytes: 36 * 1024 ** 3,
    usedPct: 43.8,
    swapTotalBytes: 8 * 1024 ** 3,
    swapUsedBytes: 512 * 1024 ** 2,
  },
  gpus: [
    {
      index: 0,
      name: 'NVIDIA RTX 4090',
      vendor: 'nvidia',
      utilPct: 78,
      memUsedBytes: 14 * 1024 ** 3,
      memTotalBytes: 24 * 1024 ** 3,
      memPct: 58.3,
      tempC: 67,
      powerW: 320,
      powerLimitW: 450,
    },
    {
      index: 1,
      name: 'NVIDIA RTX 4090',
      vendor: 'nvidia',
      utilPct: 12,
      memUsedBytes: 2 * 1024 ** 3,
      memTotalBytes: 24 * 1024 ** 3,
      memPct: 8.3,
      tempC: 41,
      powerW: 55,
      powerLimitW: 450,
    },
  ],
  network: {
    rxBytesPerSec: 12.5 * 1024 * 1024,
    txBytesPerSec: 2.1 * 1024 * 1024,
    rxBytes: 10 * 1024 ** 3,
    txBytes: 3 * 1024 ** 3,
    interfaces: [
      {
        name: 'eth0',
        rxBytesPerSec: 12.5 * 1024 * 1024,
        txBytesPerSec: 2.1 * 1024 * 1024,
        rxBytes: 10 * 1024 ** 3,
        txBytes: 3 * 1024 ** 3,
      },
    ],
  },
  diskIO: { readBytesPerSec: 45 * 1024 * 1024, writeBytesPerSec: 12 * 1024 * 1024, readBytes: 0, writeBytes: 0 },
  disks: [
    {
      mount: '/',
      device: '/dev/nvme0n1p2',
      fsType: 'ext4',
      totalBytes: 1000 * 1024 ** 3,
      usedBytes: 420 * 1024 ** 3,
      availBytes: 580 * 1024 ** 3,
      usedPct: 42,
    },
  ],
  sensors: {
    temps: [
      { chip: 'coretemp', label: 'Core 0', tempC: 51.2, highC: 84, critC: 100 },
      { chip: 'coretemp', label: 'Package id 0', tempC: 78.6, highC: 84, critC: 100 },
      { chip: 'nvme', label: 'Composite', tempC: 39 },
    ],
    fans: [
      { chip: 'nct6798', label: 'CPU fan', rpm: 1180.4, minRpm: 300 },
      { chip: 'nct6798', label: 'fan2', rpm: 0 },
    ],
  },
};

const sampleProcReply: ProcessesReply = {
  processes: sampleProcs,
  total: sampleProcs.length,
  cores: 16,
  memTotalBytes: 64 * 1024 ** 3,
  timestampMs: Date.now(),
};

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
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/metrics')) return new Response(JSON.stringify(sampleMetrics), { status: 200 });
        if (url.endsWith('/processes')) return new Response(JSON.stringify(sampleProcReply), { status: 200 });
        if (url.endsWith('/signal')) return new Response(JSON.stringify({ ok: true, pid: 201, signal: 'TERM' }), { status: 200 });
        return new Response('{}', { status: 404 });
      }),
    );

    useSettings.setState({
      values: { 'monitor.statusBar': { value: true, source: 'global' }, 'monitor.confirmKill': { value: false, source: 'global' } },
    });
    useStore.setState({
      order: ['gpu'],
      machineId: 'gpu',
      viewOnly: false,
      toasts: [],
      machines: {
        gpu: { id: 'gpu', label: 'GPU Server', kind: 'ssh', status: 'ready', platform: 'linux/amd64', enabled: true, updated_at: 0 },
      },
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
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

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

  it('keeps the sidebar hover card open across pointer movement and cancels close on entering the card', async () => {
    const fakeSidebar = document.createElement('div');
    fakeSidebar.innerHTML = `<div class="machine" data-machine="gpu"><div class="machine-head" data-machine-head>GPU Server</div></div><div class="ws-item">workspace</div>`;
    document.body.append(fakeSidebar);

    try {
      await act(async () => {
        root.render(createElement(MachineHoverMonitor));
      });

      const head = fakeSidebar.querySelector<HTMLElement>('[data-machine-head]')!;
      const ws = fakeSidebar.querySelector<HTMLElement>('.ws-item')!;

      // Hover machine and press Meta -> card opens.
      await act(async () => {
        head.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 160, clientY: 100 }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta' }));
      });
      const card = document.body.querySelector<HTMLElement>('[data-monitor-card="machine"]')?.closest<HTMLElement>('.ui-hover-card');
      expect(card).not.toBeNull();

      // Pointer moves briefly off the machine row (e.g. across a workspace row / gap):
      // card stays open during the grace period instead of closing immediately.
      await act(async () => {
        ws.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 210, clientY: 140, metaKey: true }));
      });
      expect(document.body.querySelector('[data-monitor-card="machine"]')).not.toBeNull();

      // Entering the card cancels the pending close, and releasing Meta inside the card keeps it open.
      await act(async () => {
        card!.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 250, clientY: 140, metaKey: true }));
        window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Meta' }));
        vi.advanceTimersByTime(400);
      });
      expect(document.body.querySelector('[data-monitor-card="machine"]')).not.toBeNull();

      // Clicking outside dismisses the card (after its exit).
      await act(async () => {
        ws.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
        vi.advanceTimersByTime(400);
      });
      expect(document.body.querySelector('[data-monitor-card="machine"]')).toBeNull();
    } finally {
      fakeSidebar.remove();
    }
  });

  it('delays switching to another machine row while moving diagonally inside the virtual triangle toward the open card', async () => {
    useStore.setState({
      order: ['gpu', 'cpu'],
      machineId: 'gpu',
      viewOnly: false,
      machines: {
        gpu: { id: 'gpu', label: 'GPU Server', kind: 'ssh', status: 'ready', platform: 'linux/amd64', enabled: true, updated_at: 0 },
        cpu: { id: 'cpu', label: 'CPU Box', kind: 'ssh', status: 'ready', platform: 'linux/amd64', enabled: true, updated_at: 0 },
      },
    });
    const fakeSidebar = document.createElement('div');
    fakeSidebar.innerHTML = `
      <div class="machine" data-machine="gpu"><div class="machine-head" data-machine-head>GPU Server</div></div>
      <div class="machine" data-machine="cpu"><div class="machine-head" data-machine-head>CPU Box</div></div>
    `;
    document.body.append(fakeSidebar);

    try {
      await act(async () => {
        root.render(createElement(MachineHoverMonitor));
      });

      const [gpuHead, cpuHead] = fakeSidebar.querySelectorAll<HTMLElement>('[data-machine-head]');
      await act(async () => {
        gpuHead.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 140, clientY: 100 }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta' }));
      });
      const surface = document.body.querySelector<HTMLElement>('[data-monitor-card="machine"]')!.closest<HTMLElement>('.ui-hover-card')!;
      vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue({
        left: 240,
        right: 590,
        top: 80,
        bottom: 420,
        width: 350,
        height: 340,
        x: 240,
        y: 80,
        toJSON: () => ({}),
      });

      // Diagonal sweep down-right across CPU Box inside the aiming triangle:
      // card stays on GPU Server immediately instead of hijacking to CPU Box.
      await act(async () => {
        cpuHead.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 195, clientY: 180, metaKey: true }));
      });
      expect(document.body.querySelector('.monitor-card')?.getAttribute('data-machine')).toBe('gpu');

      // Pausing on CPU Box past the switch delay switches cleanly.
      await act(async () => {
        vi.advanceTimersByTime(220);
      });
      expect(document.body.querySelector('.monitor-card')?.getAttribute('data-machine')).toBe('cpu');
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
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'train.py');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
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
    const lists = () => vi.mocked(globalThis.fetch).mock.calls.filter(([url]) => String(url).endsWith('/processes')).length;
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
    const lists = () => vi.mocked(globalThis.fetch).mock.calls.filter(([url]) => String(url).endsWith('/processes')).length;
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
    const listsBefore = lists();
    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(true, true);
      await flushMicrotasks();
    });
    expect(signals()).toBe(1);
    // Drain the 250ms post-signal refresh timer inside this test.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(lists()).toBe(listsBefore + 1);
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
      const lists = () => vi.mocked(globalThis.fetch).mock.calls.filter(([url]) => String(url).endsWith('/processes')).length;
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
        root.unmount();
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(lists()).toBe(afterSignalLists);
      expect(vi.getTimerCount()).toBe(0);
      root = createRoot(host);
    });

    it('always asks, and says so, when one of them is the product’s own', async () => {
      const own: ProcessInfo = {
        ...sampleProcs[2]!,
        pid: 400,
        ppid: 1,
        name: 'node',
        command: `/home/a/.${APP_NAME.toLowerCase()}/bin/${APP_NAME} node`,
      };
      const reply = { ...sampleProcReply, processes: [...sampleProcs, own], total: sampleProcs.length + 1 };
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (url.includes('/metrics')) return new Response(JSON.stringify(sampleMetrics), { status: 200 });
          if (url.endsWith('/processes')) return new Response(JSON.stringify(reply), { status: 200 });
          if (url.endsWith('/signal')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
          return new Response('{}', { status: 404 });
        }),
      );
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

  it('polls summary metrics while closed, upgrades to full metrics on open without aborting, and does not fetch when closing or pausing Task Manager', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const metricUrls: string[] = [];
    let procCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('/metrics')) {
          metricUrls.push(url);
          signals.push(init?.signal ?? undefined);
          return new Response(JSON.stringify(sampleMetrics), { status: 200 });
        }
        if (url.endsWith('/processes')) {
          procCalls++;
          return new Response(JSON.stringify(sampleProcReply), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      }),
    );

    await act(async () => root.render(createElement(MonitorStatusItem)));
    expect(metricUrls).toEqual(['/api/m/gpu/p/monitor/metrics?summary=1']);
    const btn = host.querySelector<HTMLButtonElement>('.monitor-status-item')!;
    // Opening popover upgrades to full /metrics; closing downgrades back to summary without another immediate fetch or abort.
    await act(async () => btn.click());
    expect(metricUrls).toEqual(['/api/m/gpu/p/monitor/metrics?summary=1', '/api/m/gpu/p/monitor/metrics']);
    await act(async () => btn.click());
    expect(metricUrls).toHaveLength(2);
    expect(signals.every((s) => s?.aborted === false)).toBe(true);

    // TaskManagerPanel: clicking Pause must not trigger another /processes fetch.
    await act(async () => root.render(inPanel(TaskManagerPanel)));
    expect(procCalls).toBe(1);
    const pauseBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Pause updates"]')!;
    await act(async () => pauseBtn.click());
    expect(procCalls).toBe(1);
  });

  it('polls status bar summary at >=10s, pauses after 30s unfocused, and resumes immediately on window focus or pointer hover', async () => {
    const metricUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/metrics')) {
          metricUrls.push(url);
          return new Response(JSON.stringify(sampleMetrics), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      }),
    );
    const focusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true);

    try {
      await act(async () => {
        root.render(createElement(MonitorStatusItem));
      });
      expect(metricUrls).toEqual(['/api/m/gpu/p/monitor/metrics?summary=1']);

      // Closed status bar polls at 10s (even though refreshSeconds defaults to 2s), never at 2s.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000);
      });
      expect(metricUrls).toHaveLength(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(metricUrls).toHaveLength(2);

      // Blur window: continues polling until 30s unfocused has elapsed, then pauses completely.
      focusSpy.mockReturnValue(false);
      await act(async () => {
        window.dispatchEvent(new Event('blur'));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(metricUrls).toHaveLength(4); // polls at +10s and +20s after blur (<30s)

      // Cross 30s unfocused threshold: pauses subscription and clears polling timers.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      const countAtPause = metricUrls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(metricUrls).toHaveLength(countAtPause);

      // Pointer hover while window is still unfocused resumes polling immediately!
      const anchor = host.querySelector<HTMLElement>('[data-monitor-anchor]')!;
      await act(async () => {
        anchor.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(metricUrls).toHaveLength(countAtPause + 1);

      // Pointer leaves while still unfocused -> pauses again after another 30s.
      await act(async () => {
        anchor.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body }));
        await vi.advanceTimersByTimeAsync(30_000);
      });
      const countAfterSecondPause = metricUrls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(40_000);
      });
      expect(metricUrls).toHaveLength(countAfterSecondPause);

      // Regaining window focus resumes immediately!
      focusSpy.mockReturnValue(true);
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(metricUrls).toHaveLength(countAfterSecondPause + 1);
    } finally {
      focusSpy.mockRestore();
    }
  });

  it('dedupes metrics polling across StatusItem + TaskManagerPanel onto full metrics and clears all timers while hidden', async () => {
    let metricsCalls = 0;
    let summaryCalls = 0;
    let procCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/metrics')) {
          metricsCalls++;
          if (url.includes('summary=1')) summaryCalls++;
          return new Response(JSON.stringify(sampleMetrics), { status: 200 });
        }
        if (url.endsWith('/processes')) {
          procCalls++;
          return new Response(JSON.stringify(sampleProcReply), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      }),
    );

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
      expect(metricsCalls).toBe(1);
      expect(summaryCalls).toBe(0);
      expect(procCalls).toBe(1);

      // Advance one refresh cycle (2s): only ONE full /metrics fetch (shared!) and ONE /processes fetch.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(metricsCalls).toBe(2);
      expect(summaryCalls).toBe(0);
      expect(procCalls).toBe(2);

      // Hide page: ZERO timers remain and ZERO fetches occur over 30s.
      await act(async () => {
        setVis(true);
      });
      expect(vi.getTimerCount()).toBe(0);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(metricsCalls).toBe(2);
      expect(procCalls).toBe(2);

      // Return to visible: immediate nudge fetches once each and resumes polling.
      await act(async () => {
        setVis(false);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(metricsCalls).toBe(3);
      expect(procCalls).toBe(3);

      // Unmount everything: zero timers left.
      await act(async () => {
        root.unmount();
        await flushMicrotasks();
      });
      expect(vi.getTimerCount()).toBe(0);
      root = createRoot(host);
    } finally {
      setVis(false);
    }
  });

  it('omits throughput history points on summary=1 polls and supports locking MonitorStatusItem to a remote machine', async () => {
    const cpuMetrics: Metrics = {
      ...sampleMetrics,
      hostname: 'cpu-box',
      cpu: { ...sampleMetrics.cpu, usagePct: 11 },
      gpus: [],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const m = /\/api\/m\/([^/]+)\//.exec(url)?.[1];
        const base = m === 'cpu' ? cpuMetrics : sampleMetrics;
        const body = url.includes('summary=1')
          ? {
              ...base,
              network: { rxBytesPerSec: 0, txBytesPerSec: 0, rxBytes: 0, txBytes: 0 },
              diskIO: { readBytesPerSec: 0, writeBytesPerSec: 0, readBytes: 0, writeBytes: 0 },
              disks: [],
            }
          : base;
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );

    useStore.setState({
      order: ['gpu', 'cpu'],
      machineId: 'gpu',
      panelScopes: {},
      machines: {
        gpu: { id: 'gpu', label: 'GPU Server', kind: 'ssh', status: 'ready', platform: 'linux/amd64', enabled: true, updated_at: 0 },
        cpu: { id: 'cpu', label: 'CPU Box', kind: 'ssh', status: 'ready', platform: 'linux/amd64', enabled: true, updated_at: 0 },
      },
    });

    await act(async () => root.render(createElement(MonitorStatusItem)));
    // Summary poll records CPU/mem in history, but must NOT inject 0s into rx/tx/diskRead/diskWrite.
    const sumPt = useMonitor.getState().machines.gpu?.history.at(-1);
    expect(sumPt?.cpu).toBe(42.3);
    expect(sumPt?.rx).toBeUndefined();
    expect(sumPt?.diskRead).toBeUndefined();

    // Open status popover -> upgrades to full metrics (populates rx/tx/diskRead/diskWrite) and exposes machine lock switch.
    const btn = host.querySelector<HTMLButtonElement>('.monitor-status-item')!;
    await act(async () => btn.click());
    const fullPt = useMonitor.getState().machines.gpu?.history.at(-1);
    expect(fullPt?.rx).toBe(sampleMetrics.network.rxBytesPerSec);
    expect(fullPt?.diskRead).toBe(sampleMetrics.diskIO.readBytesPerSec);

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
    useStore.setState({ panelScopes: {} });
  });
});

describe('monitor state abort and loading-flag races', () => {
  const flush = () => new Promise<void>((r) => setTimeout(r, 0));
  beforeEach(() => {
    useMonitor.setState({ machines: {} });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('ref-counts shared fetchMetrics waiters and never lets an aborted flight clear a newer flight’s loading flag', async () => {
    const calls: Array<{ signal?: AbortSignal; resolve: (r: Response) => void; reject: (e: unknown) => void }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((resolve, reject) => {
            calls.push({ signal: init?.signal ?? undefined, resolve, reject });
          }),
      ),
    );

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = fetchMetrics('m1', ac1.signal);
    const p2 = fetchMetrics('m1', ac2.signal);
    expect(calls).toHaveLength(1);
    expect(useMonitor.getState().machines.m1.metricsLoading).toBe(true);

    // Aborting first of two waiters keeps the underlying request alive.
    ac1.abort();
    await p1;
    expect(calls[0].signal?.aborted).toBe(false);

    // Aborting the last waiter aborts flight 1, then starting flight 2 immediately must stay loading even after flight 1 rejects.
    ac2.abort();
    await p2;
    expect(calls[0].signal?.aborted).toBe(true);

    const ac3 = new AbortController();
    const p3 = fetchMetrics('m1', ac3.signal);
    expect(calls).toHaveLength(2);
    expect(useMonitor.getState().machines.m1.metricsLoading).toBe(true);

    calls[0].reject(new DOMException('aborted', 'AbortError'));
    await flush();
    expect(useMonitor.getState().machines.m1.metricsLoading).toBe(true);

    calls[1].resolve(new Response(JSON.stringify(sampleMetrics), { status: 200 }));
    await p3;
    expect(useMonitor.getState().machines.m1.metricsLoading).toBe(false);
    expect(useMonitor.getState().machines.m1.metrics?.hostname).toBe('gpu-box');

    // Aborting when idle clears metricsLoading even if the request resolves right after abort.
    const ac4 = new AbortController();
    const p4 = fetchMetrics('m1', ac4.signal);
    expect(useMonitor.getState().machines.m1.metricsLoading).toBe(true);
    ac4.abort();
    await p4;
    calls[2].resolve(new Response(JSON.stringify(sampleMetrics), { status: 200 }));
    await flush();
    expect(useMonitor.getState().machines.m1.metricsLoading).toBe(false);
  });

  it('keeps processesLoading true when an aborted fetchProcesses settles after a replacement flight starts', async () => {
    const calls: Array<{ signal?: AbortSignal; resolve: (r: Response) => void; reject: (e: unknown) => void }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((resolve, reject) => {
            calls.push({ signal: init?.signal ?? undefined, resolve, reject });
          }),
      ),
    );

    const ac1 = new AbortController();
    const p1 = fetchProcesses('m2', ac1.signal);
    ac1.abort();
    await p1;
    expect(calls[0].signal?.aborted).toBe(true);

    const ac2 = new AbortController();
    const p2 = fetchProcesses('m2', ac2.signal);
    expect(calls).toHaveLength(2);
    expect(useMonitor.getState().machines.m2.processesLoading).toBe(true);

    calls[0].reject(new DOMException('aborted', 'AbortError'));
    await flush();
    expect(useMonitor.getState().machines.m2.processesLoading).toBe(true);

    calls[1].resolve(new Response(JSON.stringify(sampleProcReply), { status: 200 }));
    await p2;
    expect(useMonitor.getState().machines.m2.processesLoading).toBe(false);
    expect(useMonitor.getState().machines.m2.processes?.total).toBe(sampleProcs.length);

    // Aborting when idle clears processesLoading on abort rejection.
    const ac3 = new AbortController();
    const p3 = fetchProcesses('m2', ac3.signal);
    ac3.abort();
    await p3;
    calls[2].reject(new DOMException('aborted', 'AbortError'));
    await flush();
    expect(useMonitor.getState().machines.m2.processesLoading).toBe(false);
  });

  it('offers Terminate Tree and Force Kill Tree in process menu for processes with children', async () => {
    vi.useFakeTimers();
    const roots = buildProcessTree(sampleProcs, 'cpu', 'desc');
    const sub = collectSubtreeProcesses(roots, 100);
    expect(sub.map((p) => p.pid).sort((a, b) => a - b)).toEqual([100, 200, 201]);

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/processes')) return new Response(JSON.stringify(sampleProcReply), { status: 200 });
      if (url.includes('/signal')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      return new Response(JSON.stringify(sampleMetrics), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    useSettings.setState({
      values: { 'monitor.statusBar': { value: true, source: 'global' }, 'monitor.confirmKill': { value: false, source: 'global' } },
    });
    useStore.setState({
      order: ['gpu'],
      machineId: 'gpu',
      viewOnly: false,
      machines: {
        gpu: { id: 'gpu', label: 'GPU Server', kind: 'ssh', status: 'ready', platform: 'linux/amd64', enabled: true, updated_at: 0 },
      },
    });
    useMonitor.setState({
      machines: {
        gpu: { processes: sampleProcReply, metrics: sampleMetrics, history: [], metricsLoading: false, processesLoading: false },
      },
    });
    const h = document.createElement('div');
    document.body.append(h);
    const r = createRoot(h);
    try {
      await act(async () => {
        r.render(inPanel(TaskManagerPanel));
        await flushMicrotasks();
      });
      const parentRow = h.querySelector<HTMLElement>('[role="row"][data-sel-id="100"]')!;
      expect(parentRow).not.toBeNull();
      await act(async () => parentRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 })));
      const items = (useMenu.getState().menu?.entries ?? []).filter(isItem);
      expect(items.some((i) => i.label === t('monitor.tm.terminateTree', { n: 3 }))).toBe(true);
      expect(items.some((i) => i.label === t('monitor.tm.killTree', { n: 3 }))).toBe(true);

      // Leaf process has no Terminate Tree / Kill Tree entries.
      const leafRow = h.querySelector<HTMLElement>('[role="row"][data-sel-id="300"]')!;
      await act(async () => leafRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 })));
      const leafItems = (useMenu.getState().menu?.entries ?? []).filter(isItem);
      expect(leafItems.some((i) => i.label.includes('Tree'))).toBe(false);
    } finally {
      await act(async () => {
        r.unmount();
        await flushMicrotasks();
      });
      h.remove();
      useMenu.setState({ menu: undefined });
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('actOnVolume forces a fresh post-mutation volumes scan, keeps volumeBusy until it settles, and ignores older overlapping scans', async () => {
    const volBefore = {
      id: '/dev/sdb1',
      wholeDisk: '/dev/sdb',
      label: 'USB',
      bus: 'usb' as const,
      mounted: false,
      ejectable: true,
      totalBytes: 64 * 1024 ** 3,
    };
    const volAfter = { ...volBefore, mounted: true, mountPoint: '/media/alice/USB' };

    const volumeGets: Array<{ resolve: (r: Response) => void }> = [];
    let resolveAct: ((r: Response) => void) | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/volumes')) {
          return new Promise<Response>((resolve) => volumeGets.push({ resolve }));
        }
        if (url.endsWith('/volumes/mount')) {
          return new Promise<Response>((resolve) => {
            resolveAct = resolve;
          });
        }
        return Promise.resolve(new Response(JSON.stringify(sampleMetrics), { status: 200 }));
      }),
    );

    try {
      // 1. Pre-mutation volumes scan starts and remains in flight.
      const staleScan = fetchVolumes('mvol');
      expect(volumeGets).toHaveLength(1);

      // 2. User triggers Mount while pre-mutation scan is still in flight.
      const actDone = actOnVolume('mvol', '/dev/sdb1', 'mount');
      expect(useMonitor.getState().machines.mvol?.volumeBusy?.['/dev/sdb1']).toBe('mount');

      // 3. POST /volumes/mount succeeds -> actOnVolume MUST dispatch a fresh forced GET /volumes
      //    (not reuse the stale in-flight scan) and keep volumeBusy until the forced refresh settles.
      resolveAct!(new Response(JSON.stringify({ volume: volAfter, mountPoint: '/media/alice/USB' }), { status: 200 }));
      await new Promise((r) => setTimeout(r, 0));
      expect(volumeGets).toHaveLength(2);
      expect(useMonitor.getState().machines.mvol?.volumeBusy?.['/dev/sdb1']).toBe('mount');

      // 4. Post-mutation GET /volumes (#2) resolves -> actOnVolume completes, clears volumeBusy, updates state.
      volumeGets[1]!.resolve(new Response(JSON.stringify({ supported: true, volumes: [volAfter] }), { status: 200 }));
      await actDone;
      expect(useMonitor.getState().machines.mvol?.volumeBusy?.['/dev/sdb1']).toBeUndefined();
      expect(useMonitor.getState().machines.mvol?.volumes?.volumes?.[0]).toMatchObject({
        id: '/dev/sdb1',
        mounted: true,
        mountPoint: '/media/alice/USB',
      });

      // 5. Stale pre-mutation GET /volumes (#1) resolves late -> sequence guard ignores it.
      volumeGets[0]!.resolve(new Response(JSON.stringify({ supported: true, volumes: [volBefore] }), { status: 200 }));
      await staleScan;
      expect(useMonitor.getState().machines.mvol?.volumes?.volumes?.[0]).toMatchObject({
        id: '/dev/sdb1',
        mounted: true,
        mountPoint: '/media/alice/USB',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('ignores a stale fetchMetrics failure after a newer full metrics snapshot has already succeeded', async () => {
    const metricsGets: Array<{ url: string; resolve: (r: Response) => void; reject: (e: Error) => void }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        return new Promise<Response>((resolve, reject) => {
          metricsGets.push({ url, resolve, reject });
        });
      }),
    );

    try {
      // 1. Summary poll starts first (seq 1).
      const staleSummary = fetchMetrics('mstale', undefined, { summary: true });
      // 2. Full metrics poll starts while summary is still in flight (seq 2).
      const freshFull = fetchMetrics('mstale');
      expect(metricsGets).toHaveLength(2);

      // 3. Newer full snapshot resolves first -> populates metrics and clears metricsError.
      metricsGets[1]!.resolve(new Response(JSON.stringify(sampleMetrics), { status: 200 }));
      await freshFull;
      expect(useMonitor.getState().machines.mstale?.metrics?.cpu.usagePct).toBe(sampleMetrics.cpu.usagePct);
      expect(useMonitor.getState().machines.mstale?.metricsError).toBeUndefined();

      // 4. Stale summary request fails late -> MUST NOT overwrite metricsError on top of fresh data.
      metricsGets[0]!.reject(new Error('stale summary timeout'));
      await staleSummary;
      expect(useMonitor.getState().machines.mstale?.metricsError).toBeUndefined();
      expect(useMonitor.getState().machines.mstale?.metricsLoading).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
