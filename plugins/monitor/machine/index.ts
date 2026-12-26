// The System Monitor & Task Manager's machine side
// (docs/features/34-system-monitor.md): live metrics of the machine (CPU,
// memory, GPUs, network and disk I/O, file systems, temperatures and fans),
// a snapshot of its processes, and a signal from an allowlist to one of
// them. Linux is read from /proc and /sys (linux.ts), macOS from its own
// programs (darwin.ts); rates and CPU shares are those of the interval
// since the previous sample for this hub session.
import { defineMachine } from '../../../backend/machine/feature.ts';
import { waitForResult } from '../../../backend/shared/lib/wait.ts';
import { monitorProtocol } from '../protocol.ts';
import { darwinMetrics, darwinProcesses } from './darwin.ts';
import { Bounded } from './io.ts';
import { linuxMetrics, linuxProcesses } from './linux.ts';
import { Rates } from './rates.ts';
import { MONITOR_DEFAULTS, baseMetrics, osCpuTicks, type MonitorOptions, type Sampling } from './sample.ts';
import { sendSignal } from './signal.ts';
import type { DiskIO, Metrics, Network } from './types.ts';
import { actOnRemovableVolume, listRemovableVolumes, type VolumeContext } from './volumes.ts';

export type { MonitorOptions } from './sample.ts';

const ZERO_NET: Network = { rxBytesPerSec: 0, txBytesPerSec: 0, rxBytes: 0, txBytes: 0 };
const ZERO_DISK_IO: DiskIO = { readBytesPerSec: 0, writeBytesPerSec: 0, readBytes: 0, writeBytes: 0 };

function projectSummary(full: Metrics): Metrics {
  return {
    ...full,
    disks: [],
    sensors: undefined,
    network: { ...ZERO_NET },
    diskIO: { ...ZERO_DISK_IO },
  };
}

interface Sampler<T> {
  (signal: AbortSignal): Promise<T>;
  /** Returns the current in-flight or TTL-fresh sample promise, if any. */
  peek(): Promise<T> | undefined;
}

/** Keeps one in-flight sample per session and reuses it briefly on success. */
function sampler<T>(ttlMs: number, read: () => T | Promise<T>): Sampler<T> {
  let current: Promise<T> | undefined;
  let validUntil = 0;
  const active = (): Promise<T> | undefined => (current && performance.now() < validUntil ? current : undefined);
  const run = ((signal: AbortSignal) => {
    signal.throwIfAborted();
    let p = active();
    if (!p) {
      validUntil = Infinity;
      p = Promise.resolve()
        .then(read)
        .then(
          (value) => {
            validUntil = performance.now() + ttlMs;
            return value;
          },
          (error) => {
            if (current === p) {
              current = undefined;
              validUntil = 0;
            }
            throw error;
          },
        );
      current = p;
    }
    return waitForResult(p, signal);
  }) as Sampler<T>;
  run.peek = active;
  return run;
}

export const monitorMachine = (opts: Partial<MonitorOptions> = {}) =>
  defineMachine(monitorProtocol, (env) => {
    const o: MonitorOptions = { ...MONITOR_DEFAULTS, ...opts };
    const io = new Bounded();
    const rates = new Rates();
    if (o.platform === 'darwin') {
      const seed = osCpuTicks(o.cpus());
      if (seed) rates.seedCpu(Date.now(), seed);
    }
    const sampling = (summary = false): Sampling => ({ io, rates, o, env: env.environ(), signal: env.signal, summary });
    const fullMetrics = sampler(o.sampleTtlMs, () => {
      if (o.platform === 'linux') return linuxMetrics(sampling(false));
      if (o.platform === 'darwin') return darwinMetrics(sampling(false));
      return baseMetrics(Date.now(), o.platform);
    });
    const summaryMetrics = sampler(o.sampleTtlMs, () => {
      if (o.platform === 'linux') return linuxMetrics(sampling(true));
      if (o.platform === 'darwin') return darwinMetrics(sampling(true));
      return baseMetrics(Date.now(), o.platform);
    });
    const processes = sampler(o.sampleTtlMs, () => {
      if (o.platform === 'linux') return linuxProcesses(sampling());
      if (o.platform === 'darwin') return darwinProcesses(sampling());
      return { processes: [], total: 0, cores: 0, memTotalBytes: 0, timestampMs: Date.now() };
    });
    const volumeCtx = (signal: AbortSignal): VolumeContext => ({
      platform: o.platform,
      io,
      procRoot: o.procRoot,
      sysRoot: o.sysRoot,
      statfsMs: o.statfsMs,
      readMs: o.readMs,
      cmdTimeoutMs: o.cmdTimeoutMs,
      env: env.environ(),
      signal,
      protectedRoots: [env.home],
      dataRoots: [env.base, env.host, env.run],
      ...(o.volumeRunner ? { run: o.volumeRunner } : {}),
      ...(o.volumeHasBinary ? { hasBinary: o.volumeHasBinary } : {}),
    });
    return {
      actions: {
        metrics: (p, ctx) => {
          if (!p.summary) return fullMetrics(ctx.signal);
          ctx.signal.throwIfAborted();
          const full = fullMetrics.peek();
          if (full) return waitForResult(full, ctx.signal).then(projectSummary);
          return summaryMetrics(ctx.signal);
        },
        processes: (_, ctx) => processes(ctx.signal),
        signal: (p) => sendSignal(p.pid, p.signal),
        volumesList: (_, ctx) => listRemovableVolumes(volumeCtx(ctx.signal)),
        volumeAct: (p, ctx) => actOnRemovableVolume(volumeCtx(ctx.signal), p.id, p.action),
      },
    };
  });

export { monitorMachine as createPlugin };
