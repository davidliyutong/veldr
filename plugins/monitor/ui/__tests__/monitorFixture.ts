import { afterEach, beforeEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useMenu } from '@workspace/ui/contextMenu';
import { useDialog } from '@workspace/ui/dialogState';
import { useSettings } from '@host/settings';
import { useStore } from '../../../../renderer/src/state/store';
import { flushMicrotasks } from '@test/plugins';
import { bindMonitor, useMonitor } from '../state';
import type { Metrics, ProcessInfo, ProcessesReply, RemovableVolume } from '../api';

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

export const sampleProcs = [
  proc(1, 0, 'systemd', 'root'),
  proc(100, 1, 'sshd', 'root'),
  proc(200, 100, 'bash', 'alice'),
  {
    ...proc(201, 200, 'python3', 'alice', 84.5),
    command: 'python3 train.py --gpu 0',
    rssBytes: 4 * 1024 ** 3,
    memPct: 24,
    state: 'R',
    gpuMemBytes: 12 * 1024 ** 3,
  },
  { ...proc(300, 1, 'nginx', 'www-data', 1.2), rssBytes: 64 * 1024 ** 2, memPct: 0.5 },
];
const cpuProcs = [proc(1, 0, 'launchd', 'root'), proc(50, 1, 'postgres', 'bob')];

export const sampleMetrics: Metrics = {
  hostname: 'gpu-box',
  os: 'linux',
  arch: 'amd64',
  uptimeSec: 90061,
  timestampMs: 0,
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

export const sampleProcReply: ProcessesReply = {
  processes: sampleProcs,
  total: sampleProcs.length,
  cores: 16,
  memTotalBytes: 64 * 1024 ** 3,
  timestampMs: 0,
};

export const sampleVolume: RemovableVolume = {
  id: '/dev/sdb1',
  wholeDisk: '/dev/sdb',
  label: 'WORK_USB',
  fsType: 'exfat',
  bus: 'usb',
  mounted: false,
  ejectable: true,
  totalBytes: 64 * 1024 ** 3,
};

export let root: Root;
export let host: HTMLDivElement;
export let lifetime: AbortController;
export const fetched: string[] = [];
export function monitorFixture() {
  beforeEach(() => {
    vi.useFakeTimers();
    lifetime = new AbortController();
    bindMonitor(lifetime.signal);
    fetched.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        fetched.push(url);
        const cpu = url.includes('/m/cpu/');
        if (url.includes('/metrics'))
          return Response.json(cpu ? { ...sampleMetrics, cpu: { ...sampleMetrics.cpu, usagePct: 11 }, gpus: [] } : sampleMetrics);
        if (url.endsWith('/processes'))
          return Response.json(cpu ? { ...sampleProcReply, processes: cpuProcs, total: cpuProcs.length } : sampleProcReply);
        if (url.endsWith('/signal')) return Response.json({ ok: true });
        return new Response('{}', { status: 404 });
      }),
    );
    useSettings.setState({
      values: { 'monitor.statusBar': { value: true, source: 'global' }, 'monitor.confirmKill': { value: false, source: 'global' } },
    });
    const machine = (id: string, label: string) =>
      ({ id, label, kind: 'ssh', status: 'ready', platform: 'linux/amd64', enabled: true, updated_at: 0 }) as const;
    useStore.setState({
      order: ['gpu', 'cpu'],
      machineId: 'gpu',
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
    lifetime.abort();
    host.remove();
    useDialog.setState({ current: undefined });
    useMenu.setState({ menu: undefined });
    useStore.setState({ panelScopes: {} });
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
}
