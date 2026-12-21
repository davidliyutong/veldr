// The System Monitor & Task Manager's actions on a machine
// (docs/features/34-system-monitor.md), as the machine side serves them
// (features/monitor/machine): live metrics, a snapshot of the processes,
// and a signal from an allowlist to one of the user's processes. The hub
// passes results on to the page as the agent wrote them, so they are loose
// objects: typed, and a member a later agent adds still reaches the page.
import { z } from '../../backend/shared/vendor/zod.ts';
import { defineProtocol } from '../../backend/shared/contracts/protocol.ts';

const num = z.number();
const opt = z.number().optional();
/** A list; nodes of v0.7 and earlier send null for an empty one, which the
 * page gets as []. */
const list = <T extends z.ZodType>(t: T) =>
  z
    .array(t)
    .nullable()
    .transform((v) => v ?? []);

const cpu = z.looseObject({ usagePct: num, cores: num, load1: num, load5: num, load15: num, perCore: z.array(num).optional() });

const memory = z.looseObject({
  totalBytes: num,
  usedBytes: num,
  availableBytes: num,
  usedPct: num,
  swapTotalBytes: num,
  swapUsedBytes: num,
});

const gpu = z.looseObject({
  index: num,
  name: z.string(),
  vendor: z.string().optional(),
  utilPct: opt,
  memUsedBytes: opt,
  memTotalBytes: opt,
  memPct: opt,
  tempC: opt,
  powerW: opt,
  powerLimitW: opt,
});

const traffic = { rxBytesPerSec: num, txBytesPerSec: num, rxBytes: num, txBytes: num };

const network = z.looseObject({ ...traffic, interfaces: z.array(z.looseObject({ name: z.string(), ...traffic })).optional() });

const diskIO = z.looseObject({ readBytesPerSec: num, writeBytesPerSec: num, readBytes: num, writeBytes: num });

const disk = z.looseObject({
  mount: z.string(),
  device: z.string(),
  fsType: z.string().optional(),
  totalBytes: num,
  usedBytes: num,
  availBytes: num,
  usedPct: num,
});

const sensor = { chip: z.string(), label: z.string() };

const sensors = z.looseObject({
  temps: z.array(z.looseObject({ ...sensor, tempC: num, highC: opt, critC: opt })).optional(),
  fans: z.array(z.looseObject({ ...sensor, rpm: num, minRpm: opt, maxRpm: opt })).optional(),
});

/** One snapshot of a machine's resource usage. */
export const metrics = z.looseObject({
  hostname: z.string(),
  os: z.string(),
  arch: z.string(),
  uptimeSec: num,
  timestampMs: num,
  cpu,
  memory,
  gpus: z.array(gpu),
  network,
  diskIO,
  disks: list(disk),
  sensors: sensors.optional(),
});

const processInfo = z.looseObject({
  pid: num,
  ppid: num,
  name: z.string(),
  command: z.string(),
  user: z.string(),
  cpuPct: num,
  memPct: num,
  rssBytes: num,
  state: z.string(),
  elapsed: z.string(),
  gpuMemBytes: opt,
  /** Its controlling terminal (pts/3, ttys003); nodes of earlier releases
   * leave it out. */
  tty: z.string().optional(),
  /** Its working directory, for the user's own processes with a terminal. */
  cwd: z.string().optional(),
});

export const processes = z.looseObject({
  processes: list(processInfo),
  total: num,
  cores: num,
  memTotalBytes: num,
  timestampMs: num,
});

export const removableVolume = z.looseObject({
  id: z.string(),
  wholeDisk: z.string().optional(),
  label: z.string(),
  model: z.string().optional(),
  fsType: z.string().optional(),
  bus: z.enum(['usb', 'mmc', 'thunderbolt', 'external']),
  mounted: z.boolean(),
  mountPoint: z.string().optional(),
  readOnly: z.boolean().optional(),
  ejectable: z.boolean(),
  totalBytes: num,
  usedBytes: opt,
  availBytes: opt,
});

export const volumesList = z.looseObject({
  supported: z.boolean(),
  toolMissing: z.boolean().optional(),
  volumes: list(removableVolume),
});

export const volumeAction = z.enum(['mount', 'unmount', 'eject']);

export const volumeActResult = z.looseObject({
  volume: removableVolume.optional(),
  mountPoint: z.string().optional(),
});

/** The largest pid: kill(2)'s pid_t is 32 bits, and a larger number would
 * wrap on a machine that passes it on as an int (4294967295 is -1, every
 * process of the user). */
export const MAX_PID = 2 ** 31 - 1;

export const monitorProtocol = defineProtocol('monitor', {
  metrics: { params: z.looseObject({ summary: z.boolean().optional() }), result: metrics, timeoutMs: 15_000 },
  processes: { params: z.object({}), result: processes, timeoutMs: 15_000 },
  /** A signal (TERM, KILL, INT, HUP, STOP, CONT) to a process of the
   * agent's user; the agent refuses others, pids up to 1 and beyond
   * MAX_PID. */
  signal: {
    params: z.object({ pid: z.int().min(2).max(MAX_PID), signal: z.string() }),
    result: z.looseObject({ ok: z.boolean(), pid: num, signal: z.string() }),
    timeoutMs: 10_000,
  },
  /** On-demand listing of external/removable storage volumes (USB, SD/MMC,
   * Thunderbolt, hotplug). Separate from high-frequency metrics polling. */
  volumesList: { params: z.object({}), result: volumesList, timeoutMs: 15_000 },
  /** Mounts, unmounts or safely ejects a verified removable volume. */
  volumeAct: {
    params: z.object({ id: z.string().min(1).max(256), action: volumeAction }),
    result: volumeActResult,
    timeoutMs: 30_000,
  },
});

/** Public HTTP/protocol error codes emitted by the system monitor feature. */
export const ERROR_CODES = [
  'bad_request',
  'fs_unsupported',
  'invalid_pid',
  'invalid_signal',
  'not_found',
  'not_removable',
  'permission_denied',
  'polkit_denied',
  'signal_failed',
  'udisks_missing',
  'unsupported',
  'volume_busy',
  'volume_failed',
] as const;
