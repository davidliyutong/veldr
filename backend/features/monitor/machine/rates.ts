// What the monitor keeps between samples, per agent (the hubs a node
// serves share it): windowed rate accumulators for CPU, network (total and
// per interface) and block-device I/O. Keeping a minimum sampling window
// (default 500 ms) prevents concurrent or back-to-back callers (for example
// the status bar's summary poll and the Task Manager's full poll arriving a
// few milliseconds apart) from advancing the anchor too early and dropping
// throughput or CPU rates to zero. A previous anchor older than a minute
// gives no rate and resets the anchor.
import { clampPct } from './num.ts';
import type { DiskIO, NetCounter, Network } from './types.ts';

/** Cumulative CPU ticks: all of them and the idle ones (idle and iowait). */
export interface Ticks {
  total: number;
  idle: number;
}

/** Whole-machine and per-core cumulative CPU ticks. */
export interface CpuTicks {
  total: Ticks;
  cores: Ticks[];
}

/** Computed CPU busy percentages (total and optional per-core). */
export interface CpuRate {
  usagePct: number;
  perCore?: number[];
}

/** Minimum interval (ms) before a rate accumulator advances its anchor. */
export const MIN_RATE_WINDOW_MS = 500;
/** Maximum interval (ms) over which a previous anchor is still valid. */
export const MAX_RATE_WINDOW_MS = 60_000;

/** The busy share of the ticks between two samples. */
export function cpuDeltaPct(prev: Ticks, cur: Ticks): number {
  if (cur.total <= prev.total) return 0;
  const dTotal = cur.total - prev.total;
  const dIdle = cur.idle >= prev.idle ? cur.idle - prev.idle : 0;
  return clampPct((1 - dIdle / dTotal) * 100);
}

function cpuRateBetween(prev: CpuTicks, cur: CpuTicks): CpuRate {
  const usagePct = cpuDeltaPct(prev.total, cur.total);
  const perCore =
    cur.cores.length > 0 && cur.cores.length === prev.cores.length ? cur.cores.map((c, i) => cpuDeltaPct(prev.cores[i], c)) : undefined;
  return perCore ? { usagePct, perCore } : { usagePct };
}

/** Whether a previous sample at prev (ms) is one to compute a rate from. */
const rated = (prev: number, now: number, min = 10): boolean => prev > 0 && now - prev > min && now - prev < MAX_RATE_WINDOW_MS;

export class Rates {
  readonly minWindowMs: number;

  private cpuAnchor: { at: number; ticks: CpuTicks } | null = null;
  private cpuCached: CpuRate | null = null;

  private netAnchor = new Map<string, NetCounter>();
  private netAnchorAt = 0;
  private netCached: Map<string, { rx: number; tx: number }> | null = null;

  private diskAnchor = { read: 0, write: 0 };
  private diskAnchorAt = 0;
  private diskCached: { read: number; write: number } | null = null;

  /** The previous ticks of each process (Linux), and when. */
  procTicks = new Map<number, number>();
  procAt = 0;

  constructor(minWindowMs = MIN_RATE_WINDOW_MS) {
    this.minWindowMs = minWindowMs;
  }

  /** Whether a CPU anchor has already been recorded. */
  hasCpuAnchor(): boolean {
    return this.cpuAnchor !== null;
  }

  /** Seeds a CPU anchor without caching a live interval rate (e.g. startup
   * seed or cumulative-since-boot fallback). */
  seedCpu(now: number, ticks: CpuTicks): void {
    this.cpuAnchor = { at: now, ticks };
    this.cpuCached = null;
  }

  /** Records an explicit first-sample pair (e.g. across cpuGapMs) and returns
   * its computed CPU rate. Caches the rate when ticks actually advanced. */
  recordCpuPair(now: number, prev: CpuTicks, cur: CpuTicks): CpuRate {
    const rate = cpuRateBetween(prev, cur);
    this.cpuAnchor = { at: now, ticks: cur };
    this.cpuCached = cur.total.total > prev.total.total ? rate : null;
    return rate;
  }

  /** Computes CPU percentages against the anchored ticks, holding the cached
   * rate without advancing the anchor while `now - anchorAt < minWindowMs`.
   * Returns null when no anchor exists yet or when no ticks have elapsed on a
   * cold seed (letting callers run a short cold-start re-sample). */
  sampleCpu(now: number, cur: CpuTicks): CpuRate | null {
    const anchor = this.cpuAnchor;
    if (!anchor) return null;
    const dtMs = now - anchor.at;
    if (dtMs < 0 || dtMs >= MAX_RATE_WINDOW_MS) {
      this.cpuAnchor = { at: now, ticks: cur };
      this.cpuCached = null;
      return dtMs >= MAX_RATE_WINDOW_MS && cur.total.total > anchor.ticks.total.total ? cpuRateBetween(anchor.ticks, cur) : null;
    }
    if (dtMs < this.minWindowMs) {
      if (this.cpuCached !== null) return this.cpuCached;
      if (cur.total.total > anchor.ticks.total.total) return cpuRateBetween(anchor.ticks, cur);
      return null;
    }
    if (cur.total.total <= anchor.ticks.total.total) {
      if (cur.total.total === anchor.ticks.total.total && this.cpuCached !== null) return this.cpuCached;
      this.cpuAnchor = { at: now, ticks: cur };
      const zero: CpuRate = cur.cores.length > 0 ? { usagePct: 0, perCore: cur.cores.map(() => 0) } : { usagePct: 0 };
      this.cpuCached = zero;
      return zero;
    }
    const rate = cpuRateBetween(anchor.ticks, cur);
    this.cpuAnchor = { at: now, ticks: cur };
    this.cpuCached = rate;
    return rate;
  }

  /** The network's totals and rates now (ms), from cumulative counters by
   * interface; an interface without traffic is left out of the list. */
  network(now: number, cur: Map<string, NetCounter>): Network {
    const out: Network = { rxBytesPerSec: 0, txBytesPerSec: 0, rxBytes: 0, txBytes: 0 };
    const interfaces: NonNullable<Network['interfaces']> = [];
    const dtMs = now - this.netAnchorAt;
    const coldOrStale = this.netAnchorAt === 0 || dtMs < 0 || dtMs >= MAX_RATE_WINDOW_MS;
    const withinWindow = !coldOrStale && dtMs < this.minWindowMs;

    if (coldOrStale) {
      for (const name of [...cur.keys()].sort()) {
        const c = cur.get(name)!;
        out.rxBytes += c.rx;
        out.txBytes += c.tx;
        if (c.rx > 0 || c.tx > 0) interfaces.push({ name, rxBytesPerSec: 0, txBytesPerSec: 0, rxBytes: c.rx, txBytes: c.tx });
      }
      if (interfaces.length) out.interfaces = interfaces;
      this.netAnchor = cur;
      this.netAnchorAt = now;
      this.netCached = null;
      return out;
    }

    if (withinWindow) {
      for (const name of [...cur.keys()].sort()) {
        const c = cur.get(name)!;
        out.rxBytes += c.rx;
        out.txBytes += c.tx;
        const cached = this.netCached?.get(name);
        const rxBytesPerSec = cached?.rx ?? 0;
        const txBytesPerSec = cached?.tx ?? 0;
        out.rxBytesPerSec += rxBytesPerSec;
        out.txBytesPerSec += txBytesPerSec;
        if (c.rx > 0 || c.tx > 0 || rxBytesPerSec > 0 || txBytesPerSec > 0) {
          interfaces.push({ name, rxBytesPerSec, txBytesPerSec, rxBytes: c.rx, txBytes: c.tx });
        }
      }
      if (interfaces.length) out.interfaces = interfaces;
      return out;
    }

    const dt = dtMs / 1000;
    const nextCached = new Map<string, { rx: number; tx: number }>();
    for (const name of [...cur.keys()].sort()) {
      const c = cur.get(name)!;
      out.rxBytes += c.rx;
      out.txBytes += c.tx;
      const prev = this.netAnchor.get(name);
      const rxBytesPerSec = prev && c.rx >= prev.rx ? (c.rx - prev.rx) / dt : 0;
      const txBytesPerSec = prev && c.tx >= prev.tx ? (c.tx - prev.tx) / dt : 0;
      nextCached.set(name, { rx: rxBytesPerSec, tx: txBytesPerSec });
      out.rxBytesPerSec += rxBytesPerSec;
      out.txBytesPerSec += txBytesPerSec;
      if (c.rx > 0 || c.tx > 0 || rxBytesPerSec > 0 || txBytesPerSec > 0) {
        interfaces.push({ name, rxBytesPerSec, txBytesPerSec, rxBytes: c.rx, txBytes: c.tx });
      }
    }
    if (interfaces.length) out.interfaces = interfaces;
    this.netAnchor = cur;
    this.netAnchorAt = now;
    this.netCached = nextCached;
    return out;
  }

  /** Block devices' totals and rates now (ms), from cumulative bytes. */
  diskIO(now: number, read: number, write: number): DiskIO {
    const dtMs = now - this.diskAnchorAt;
    if (this.diskAnchorAt === 0 || dtMs < 0 || dtMs >= MAX_RATE_WINDOW_MS) {
      this.diskAnchor = { read, write };
      this.diskAnchorAt = now;
      this.diskCached = null;
      return { readBytesPerSec: 0, writeBytesPerSec: 0, readBytes: read, writeBytes: write };
    }
    if (dtMs < this.minWindowMs) {
      return {
        readBytesPerSec: this.diskCached?.read ?? 0,
        writeBytesPerSec: this.diskCached?.write ?? 0,
        readBytes: read,
        writeBytes: write,
      };
    }
    const dt = dtMs / 1000;
    const readBytesPerSec = read >= this.diskAnchor.read ? (read - this.diskAnchor.read) / dt : 0;
    const writeBytesPerSec = write >= this.diskAnchor.write ? (write - this.diskAnchor.write) / dt : 0;
    this.diskAnchor = { read, write };
    this.diskAnchorAt = now;
    this.diskCached = { read: readBytesPerSec, write: writeBytesPerSec };
    return { readBytesPerSec, writeBytesPerSec, readBytes: read, writeBytes: write };
  }

  /** Whether the previous process ticks were sampled recently enough for
   * a rate now (ms). */
  procRated(now: number): boolean {
    return rated(this.procAt, now, 50);
  }
}
