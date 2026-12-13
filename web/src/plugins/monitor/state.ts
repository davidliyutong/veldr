// Shared client state for the System Monitor & Task Manager plugin:
// per-machine metric snapshots, rolling sparkline history, process snapshots,
// and in-flight request deduplication. Which machine a Task Manager shows is
// not here: it is each panel instance's scope (state/panelScope.ts).
import { create } from 'zustand';
import { actions, current } from '../../actions';
import { startVisiblePolling } from '../../lib/scheduler';
import { showPanel } from '../../workbench/panelPanes';
import { PANEL_VIEW } from '../registry';
import { panelScopeKey, SIDEBAR } from '../../state/panelScope';
import { panelPlace, panelShown, useStore } from '../../state/store';
import * as L from '../../workbench/layout';
import {
  errorText,
  monitorApi,
  type Metrics,
  type ProcessesReply,
  type SignalName,
  type VolumeActReply,
  type VolumeAction,
  type VolumesListReply,
} from './api';
import { peakGpuPct } from './model';

/** How many metric samples to retain per machine for sparklines. */
export const HISTORY_LIMIT = 30;

export interface HistoryPoint {
  ts: number;
  cpu: number;
  mem: number;
  gpu?: number;
  /** Network and disk throughput rates (bytes/sec), recorded on full samples only. */
  rx?: number;
  tx?: number;
  diskRead?: number;
  diskWrite?: number;
}

export interface MachineMonitorState {
  metrics?: Metrics;
  history: HistoryPoint[];
  metricsLoading: boolean;
  metricsError?: string;
  processes?: ProcessesReply;
  processesLoading: boolean;
  processesError?: string;
  volumes?: VolumesListReply;
  volumesLoading?: boolean;
  volumesError?: string;
  volumeBusy?: Record<string, VolumeAction>;
}

const emptyMachine = (): MachineMonitorState => ({
  history: [],
  metricsLoading: false,
  processesLoading: false,
});

interface MonitorStore {
  machines: Record<string, MachineMonitorState>;
}

export const useMonitor = create<MonitorStore>(() => ({
  machines: {},
}));

/** The Task Manager's panel id (its scope's too). */
const TASK_MANAGER = 'monitor';

export interface MetricsPollOptions {
  /** Lightweight status-bar poll (`?summary=1`): skips disk/sensor/network-table walks. */
  summary?: boolean;
}

interface InFlight {
  promise: Promise<void>;
  ac: AbortController;
  waiters: number;
  summary?: boolean;
  seq?: number;
}

const inflightMetrics = new Map<string, InFlight>();
const inflightProcesses = new Map<string, InFlight>();
const inflightVolumes = new Map<string, InFlight>();
const latestMetricsSeq = new Map<string, number>();
let nextMetricsSeq = 0;
const latestVolumesSeq = new Map<string, number>();
let nextVolumesSeq = 0;

export interface FetchVolumesOptions {
  /** Bypass an already in-flight scan (used by post-mutation refreshes). */
  force?: boolean;
}

function attachSignal(map: Map<string, InFlight>, key: string, flight: InFlight, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    flight.waiters++;
    return flight.promise;
  }
  if (signal.aborted) return Promise.resolve();
  flight.waiters++;
  let done = false;
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      if (done) return;
      done = true;
      flight.waiters--;
      if (flight.waiters <= 0) {
        if (map.get(key) === flight) map.delete(key);
        flight.ac.abort();
      }
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void flight.promise.finally(() => {
      done = true;
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}

function patchMachine(m: string, fn: (cur: MachineMonitorState) => MachineMonitorState) {
  useMonitor.setState((s) => ({
    machines: { ...s.machines, [m]: fn(s.machines[m] ?? emptyMachine()) },
  }));
}

/** Fetches one fresh metrics snapshot for machine m (deduplicated in flight;
 * aborts the underlying request if every caller's signal aborts). A full
 * request satisfies both full and summary callers; a full caller arriving while
 * a summary request is in flight starts a full request rather than settling for
 * summary data. */
export function fetchMetrics(m: string, signal?: AbortSignal, opts?: MetricsPollOptions): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  const wantSummary = Boolean(opts?.summary);
  const existing = inflightMetrics.get(m);
  if (existing && (!existing.summary || wantSummary)) {
    return attachSignal(inflightMetrics, m, existing, signal);
  }
  const ac = new AbortController();
  const seq = ++nextMetricsSeq;
  patchMachine(m, (cur) => ({ ...cur, metricsLoading: true }));
  const flight: InFlight = { promise: undefined as unknown as Promise<void>, ac, waiters: 0, summary: wantSummary, seq };
  const clearIfIdle = () => {
    const active = inflightMetrics.get(m);
    if (!active || active === flight) patchMachine(m, (cur) => ({ ...cur, metricsLoading: false }));
  };
  flight.promise = monitorApi
    .metrics(m, ac.signal, wantSummary ? { summary: true } : undefined)
    .then((metrics) => {
      if (ac.signal.aborted) {
        clearIfIdle();
        return;
      }
      // Never let an older summary response overwrite a newer full snapshot.
      const prevSeq = latestMetricsSeq.get(m) ?? 0;
      if (wantSummary && seq < prevSeq) {
        clearIfIdle();
        return;
      }
      latestMetricsSeq.set(m, Math.max(prevSeq, seq));
      patchMachine(m, (cur) => {
        const pt: HistoryPoint = {
          ts: metrics.timestampMs,
          cpu: metrics.cpu.usagePct,
          mem: metrics.memory.usedPct,
          gpu: peakGpuPct(metrics.gpus),
          ...(wantSummary
            ? {}
            : {
                rx: metrics.network.rxBytesPerSec,
                tx: metrics.network.txBytesPerSec,
                diskRead: metrics.diskIO.readBytesPerSec,
                diskWrite: metrics.diskIO.writeBytesPerSec,
              }),
        };
        const history = [...cur.history, pt].slice(-HISTORY_LIMIT);
        const stillLoading = Boolean(inflightMetrics.get(m) && inflightMetrics.get(m) !== flight);
        const nextMetrics: Metrics =
          wantSummary && cur.metrics
            ? {
                ...metrics,
                network: cur.metrics.network,
                diskIO: cur.metrics.diskIO,
                disks: cur.metrics.disks.length ? cur.metrics.disks : metrics.disks,
                sensors: cur.metrics.sensors ?? metrics.sensors,
              }
            : metrics;
        return { ...cur, metrics: nextMetrics, history, metricsLoading: stillLoading, metricsError: undefined };
      });
    })
    .catch((err) => {
      if (ac.signal.aborted) {
        clearIfIdle();
        return;
      }
      const prevSeq = latestMetricsSeq.get(m) ?? 0;
      if (seq < prevSeq) {
        clearIfIdle();
        return;
      }
      const stillLoading = Boolean(inflightMetrics.get(m) && inflightMetrics.get(m) !== flight);
      patchMachine(m, (cur) => ({ ...cur, metricsLoading: stillLoading, metricsError: errorText(err) }));
    })
    .finally(() => {
      if (inflightMetrics.get(m) === flight) inflightMetrics.delete(m);
    });
  inflightMetrics.set(m, flight);
  return attachSignal(inflightMetrics, m, flight, signal);
}

/** Fetches one fresh process list for machine m (deduplicated in flight;
 * aborts the underlying request if every caller's signal aborts). */
export function fetchProcesses(m: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  const existing = inflightProcesses.get(m);
  if (existing) return attachSignal(inflightProcesses, m, existing, signal);
  const ac = new AbortController();
  patchMachine(m, (cur) => ({ ...cur, processesLoading: true }));
  const flight: InFlight = { promise: undefined as unknown as Promise<void>, ac, waiters: 0 };
  const clearIfIdle = () => {
    const active = inflightProcesses.get(m);
    if (!active || active === flight) patchMachine(m, (cur) => ({ ...cur, processesLoading: false }));
  };
  flight.promise = monitorApi
    .processes(m, ac.signal)
    .then((processes) => {
      if (ac.signal.aborted) {
        clearIfIdle();
        return;
      }
      patchMachine(m, (cur) => ({ ...cur, processes, processesLoading: false, processesError: undefined }));
    })
    .catch((err) => {
      if (ac.signal.aborted) {
        clearIfIdle();
        return;
      }
      patchMachine(m, (cur) => ({ ...cur, processesLoading: false, processesError: errorText(err) }));
    })
    .finally(() => {
      if (inflightProcesses.get(m) === flight) inflightProcesses.delete(m);
    });
  inflightProcesses.set(m, flight);
  return attachSignal(inflightProcesses, m, flight, signal);
}

interface PollerSub {
  intervalMs: number;
  summary: boolean;
}

interface MachinePoller {
  subs: Map<symbol, PollerSub>;
  intervalMs: number;
  summary: boolean;
  started: boolean;
  syncQueued: boolean;
  stop?: () => void;
  ac?: AbortController;
}

type PollerFetcher = (machine: string, signal?: AbortSignal, opts?: MetricsPollOptions) => Promise<void>;

const metricsPollers = new Map<string, MachinePoller>();
const processPollers = new Map<string, MachinePoller>();

function flushPollerSync(map: Map<string, MachinePoller>, m: string, entry: MachinePoller, fetcher: PollerFetcher) {
  entry.syncQueued = false;
  if (entry.subs.size === 0) {
    entry.stop?.();
    entry.stop = undefined;
    entry.ac?.abort();
    entry.ac = undefined;
    entry.intervalMs = 0;
    entry.summary = true;
    entry.started = false;
    if (map.get(m) === entry) map.delete(m);
    return;
  }
  let wantMs = Infinity;
  let wantSummary = true;
  for (const sub of entry.subs.values()) {
    if (sub.intervalMs < wantMs) wantMs = sub.intervalMs;
    if (!sub.summary) wantSummary = false;
  }
  if (entry.stop && entry.intervalMs === wantMs && entry.summary === wantSummary) return;
  const immediate = !entry.started || (entry.summary && !wantSummary);
  entry.stop?.();
  entry.ac ??= new AbortController();
  const ac = entry.ac;
  entry.intervalMs = wantMs;
  entry.summary = wantSummary;
  entry.started = true;
  entry.stop = startVisiblePolling(wantMs, () => fetcher(m, ac.signal, wantSummary ? { summary: true } : undefined), {
    maxBackoffMs: wantMs,
    immediate,
    runOnShow: true,
  });
}

function schedulePollerSync(map: Map<string, MachinePoller>, m: string, entry: MachinePoller, fetcher: PollerFetcher) {
  if (entry.syncQueued) return;
  entry.syncQueued = true;
  queueMicrotask(() => flushPollerSync(map, m, entry, fetcher));
}

function subscribePoller(
  map: Map<string, MachinePoller>,
  m: string,
  intervalMs: number,
  fetcher: PollerFetcher,
  opts?: MetricsPollOptions,
): () => void {
  const id = Symbol();
  let entry = map.get(m);
  if (!entry) {
    entry = { subs: new Map(), intervalMs: 0, summary: true, started: false, syncQueued: false };
    map.set(m, entry);
  }
  entry.subs.set(id, { intervalMs, summary: Boolean(opts?.summary) });
  schedulePollerSync(map, m, entry, fetcher);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    entry!.subs.delete(id);
    if (entry!.subs.size === 0) {
      entry!.stop?.();
      entry!.stop = undefined;
    }
    schedulePollerSync(map, m, entry!, fetcher);
  };
}

/** Subscribes to visibility-aware live metrics polling for machine m,
 * sharing one poller across all mounted views (StatusItem, hover card,
 * TaskManagerPanel). If any active subscriber requests full metrics
 * (`!opts?.summary`), polls full `/metrics`; if all request `summary: true`,
 * polls `/metrics?summary=1`. */
export function subscribeMetrics(m: string, intervalMs: number, opts?: MetricsPollOptions): () => void {
  return subscribePoller(metricsPollers, m, intervalMs, fetchMetrics, opts);
}

/** Subscribes to visibility-aware live process-list polling for machine m,
 * sharing one poller across all mounted TaskManager views. */
export function subscribeProcesses(m: string, intervalMs: number): () => void {
  return subscribePoller(processPollers, m, intervalMs, (machine, signal) => fetchProcesses(machine, signal));
}

/** Fetches removable storage volumes for machine m on demand (never polled
 * alongside 2 s metrics; deduplicated in flight unless `opts.force` is set, and
 * sequence-guarded so an older pre-mutation scan can never overwrite a newer
 * post-mutation snapshot). */
export function fetchVolumes(m: string, signal?: AbortSignal, opts?: FetchVolumesOptions): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  const existing = inflightVolumes.get(m);
  if (existing && !opts?.force) return attachSignal(inflightVolumes, m, existing, signal);
  const ac = new AbortController();
  const seq = ++nextVolumesSeq;
  patchMachine(m, (cur) => ({ ...cur, volumesLoading: true }));
  const flight: InFlight = { promise: undefined as unknown as Promise<void>, ac, waiters: 0, seq };
  const clearIfIdle = () => {
    const active = inflightVolumes.get(m);
    if (!active || active === flight) patchMachine(m, (cur) => ({ ...cur, volumesLoading: false }));
  };
  flight.promise = monitorApi
    .volumes(m, ac.signal)
    .then((volumes) => {
      if (ac.signal.aborted) {
        clearIfIdle();
        return;
      }
      const prevSeq = latestVolumesSeq.get(m) ?? 0;
      if (seq < prevSeq) {
        clearIfIdle();
        return;
      }
      latestVolumesSeq.set(m, seq);
      const stillLoading = Boolean(inflightVolumes.get(m) && inflightVolumes.get(m) !== flight);
      patchMachine(m, (cur) => ({ ...cur, volumes, volumesLoading: stillLoading, volumesError: undefined }));
    })
    .catch((err) => {
      if (ac.signal.aborted) {
        clearIfIdle();
        return;
      }
      const prevSeq = latestVolumesSeq.get(m) ?? 0;
      if (seq < prevSeq) {
        clearIfIdle();
        return;
      }
      const stillLoading = Boolean(inflightVolumes.get(m) && inflightVolumes.get(m) !== flight);
      patchMachine(m, (cur) => ({ ...cur, volumesLoading: stillLoading, volumesError: errorText(err) }));
    })
    .finally(() => {
      if (inflightVolumes.get(m) === flight) inflightVolumes.delete(m);
    });
  inflightVolumes.set(m, flight);
  return attachSignal(inflightVolumes, m, flight, signal);
}

/** Runs mount / unmount / safe-eject on a removable volume, tracks per-volume
 * busy state until the forced post-mutation volume refresh settles, and
 * refreshes metrics as well. */
export async function actOnVolume(m: string, id: string, action: VolumeAction): Promise<VolumeActReply> {
  patchMachine(m, (cur) => ({ ...cur, volumeBusy: { ...cur.volumeBusy, [id]: action } }));
  try {
    const reply = await monitorApi.volumeAct(m, id, action);
    void fetchMetrics(m);
    await fetchVolumes(m, undefined, { force: true }).catch(() => {});
    return reply;
  } finally {
    patchMachine(m, (cur) => {
      const next = { ...cur.volumeBusy };
      delete next[id];
      return { ...cur, volumeBusy: next };
    });
  }
}

/** Sends an allowlisted signal to a process and refreshes the process list. */
export async function sendProcessSignal(m: string, pid: number, sig: SignalName): Promise<void> {
  await monitorApi.signal(m, pid, sig);
  // Short delay so terminated processes exit before the next snapshot.
  setTimeout(() => void fetchProcesses(m), 250);
}

/** Shows the Task Manager where the user has it (its pane in the tab
 * shown, else the right sidebar or the dock), pinned to machine m. */
export function openTaskManagerFor(m: string) {
  const tab = current()?.tab;
  const pane = tab
    ? L.leavesOf(tab.root).find((l) => L.isPluginLeaf(l) && l.view.kind === PANEL_VIEW && l.view.panel === TASK_MANAGER)
    : undefined;
  useStore.getState().setPanelScope(panelScopeKey(TASK_MANAGER, (pane && L.paneKey(pane)) || SIDEBAR), { m });
  showPanel(TASK_MANAGER);
}

/** Opens the Task Manager as its own tab on machine m (used by new-tab menu
 * and the dashboard's Open in Pane button): the pane follows its own
 * machine, and the panel leaves the sidebar or the dock, wherever it was
 * shown. */
export async function openTaskManagerTab(m: string) {
  const s = useStore.getState();
  if (panelShown(TASK_MANAGER, s)) {
    if (panelPlace(TASK_MANAGER, s.panelPlaces) === 'bottom') s.setDock(undefined);
    else s.setPanel(undefined);
  }
  const pane = await actions.openView(
    m,
    { plugin: 'monitor', kind: PANEL_VIEW, panel: TASK_MANAGER },
    { tab: true, reuse: (v) => v.panel === TASK_MANAGER },
  );
  useStore.getState().setPanelScope(panelScopeKey(TASK_MANAGER, pane), undefined);
}
