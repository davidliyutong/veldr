// HTTP client of the System Monitor & Task Manager plugin
// (backend/features/monitor).
import { answer, ApiError, failureOf, jsonInit, makeErrorText, request } from '../../lib/api';

export interface CPUMetric {
  usagePct: number;
  cores: number;
  load1: number;
  load5: number;
  load15: number;
  perCore?: number[];
}

export interface MemoryMetric {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  usedPct: number;
  swapTotalBytes: number;
  swapUsedBytes: number;
}

export interface GPUMetric {
  index: number;
  name: string;
  vendor?: string;
  utilPct?: number;
  memUsedBytes?: number;
  memTotalBytes?: number;
  memPct?: number;
  tempC?: number;
  powerW?: number;
  powerLimitW?: number;
}

export interface NetInterface {
  name: string;
  rxBytesPerSec: number;
  txBytesPerSec: number;
  rxBytes: number;
  txBytes: number;
}

export interface NetMetric {
  rxBytesPerSec: number;
  txBytesPerSec: number;
  rxBytes: number;
  txBytes: number;
  interfaces?: NetInterface[];
}

export interface DiskIOMetric {
  readBytesPerSec: number;
  writeBytesPerSec: number;
  readBytes: number;
  writeBytes: number;
}

export interface DiskMetric {
  mount: string;
  device: string;
  fsType?: string;
  totalBytes: number;
  usedBytes: number;
  availBytes: number;
  usedPct: number;
}

export interface Metrics {
  hostname: string;
  os: string;
  arch: string;
  uptimeSec: number;
  timestampMs: number;
  cpu: CPUMetric;
  memory: MemoryMetric;
  gpus: GPUMetric[];
  network: NetMetric;
  diskIO: DiskIOMetric;
  disks: DiskMetric[];
  /** Hardware temperatures and fans; absent when the machine shows none. */
  sensors?: Sensors;
}

export interface Sensors {
  temps?: TempSensor[];
  fans?: FanSensor[];
}

export interface TempSensor {
  chip: string;
  label: string;
  tempC: number;
  highC?: number;
  critC?: number;
}

export interface FanSensor {
  chip: string;
  label: string;
  rpm: number;
  minRpm?: number;
  maxRpm?: number;
}

export interface ProcessInfo {
  pid: number;
  ppid: number;
  name: string;
  command: string;
  user: string;
  cpuPct: number;
  memPct: number;
  rssBytes: number;
  state: string;
  elapsed: string;
  gpuMemBytes?: number;
  /** Its terminal (pts/3, ttys003); nodes of earlier releases leave it out. */
  tty?: string;
  /** Its working directory: the user's own processes with a terminal. */
  cwd?: string;
}

export interface ProcessesReply {
  processes: ProcessInfo[];
  total: number;
  cores: number;
  memTotalBytes: number;
  timestampMs: number;
}

export type SignalName = 'TERM' | 'KILL' | 'INT' | 'HUP' | 'STOP' | 'CONT';

export interface SignalReply {
  ok: boolean;
  pid: number;
  signal: SignalName;
}

export type VolumeBus = 'usb' | 'mmc' | 'thunderbolt' | 'external';
export type VolumeAction = 'mount' | 'unmount' | 'eject';

export interface RemovableVolume {
  id: string;
  wholeDisk?: string;
  label: string;
  model?: string;
  fsType?: string;
  bus: VolumeBus;
  mounted: boolean;
  mountPoint?: string;
  readOnly?: boolean;
  ejectable: boolean;
  totalBytes: number;
  usedBytes?: number;
  availBytes?: number;
}

export interface VolumesListReply {
  supported: boolean;
  toolMissing?: boolean;
  volumes: RemovableVolume[];
}

export interface VolumeActReply {
  volume?: RemovableVolume;
  mountPoint?: string;
}

export class MonitorError extends ApiError {}

const fail = failureOf((code, message) => new MonitorError(code, message));

export const errorText = makeErrorText(MonitorError, 'monitor.error');

const base = (m: string) => `/api/m/${encodeURIComponent(m)}/p/monitor`;

export const monitorApi = {
  async metrics(m: string, signal?: AbortSignal, opts?: { summary?: boolean }): Promise<Metrics> {
    const q = opts?.summary ? '?summary=1' : '';
    const r = await request(`${base(m)}/metrics${q}`, { signal });
    return answer<Metrics>(r, fail);
  },

  async processes(m: string, signal?: AbortSignal): Promise<ProcessesReply> {
    const r = await request(`${base(m)}/processes`, { signal });
    return answer<ProcessesReply>(r, fail);
  },

  async signal(m: string, pid: number, sig: SignalName): Promise<SignalReply> {
    const r = await request(`${base(m)}/signal`, jsonInit('POST', { pid, signal: sig }));
    return answer<SignalReply>(r, fail);
  },

  async volumes(m: string, signal?: AbortSignal): Promise<VolumesListReply> {
    const r = await request(`${base(m)}/volumes`, { signal });
    return answer<VolumesListReply>(r, fail);
  },

  async volumeAct(m: string, id: string, action: VolumeAction): Promise<VolumeActReply> {
    const r = await request(`${base(m)}/volumes/${action}`, jsonInit('POST', { id }));
    return answer<VolumeActReply>(r, fail);
  },
};
