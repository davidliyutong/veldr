// @state machine-monitor | Machine and plugin activation | Machine replacement, disconnect or plugin shutdown | Refresh the current metrics, processes and volumes | Cancel reads and delayed refreshes when their owner leaves | Machine monitor API
// @state-input write-context | Discard replies from the previous machine connection
// @state-input visible-scheduling | Pause periodic reads while the window is hidden
// Shared client state for the System Monitor & Task Manager plugin:
// per-machine metric snapshots, rolling sparkline history, process snapshots,
// and in-flight request deduplication. Which machine a Task Manager shows is
// not here: it is each panel instance's scope (workbench/panelScope.ts).
import { create } from 'zustand';
import { readOwner } from '@host/listReader';
import { captureMachine } from '@host/writeContext';
import { useAccess } from '@host/access';
import { actions, current } from '@host/workspace';
import { startVisiblePolling } from '@workspace/ui/scheduler';
import { showPanel } from '@host/panelPanes';
import { PANEL_VIEW } from '@host/registry';
import { panelScopeKey, SIDEBAR } from '@host/panelScope';
import { panelPlace, panelShown, useStore } from '@host/windowState';
import * as L from '@host/layout';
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

type Resource = 'metrics' | 'processes' | 'volumes';
type RequestState = { kind: 'loading'; error?: never } | { kind: 'failed'; error: string };

export interface MachineMonitorState {
  current: () => boolean;
  requests: Partial<Record<Resource, RequestState>>;
  metrics?: Metrics;
  history: HistoryPoint[];
  processes?: ProcessesReply;
  volumes?: VolumesListReply;
  volumeBusy?: Record<string, VolumeAction>;
}

export const useMonitor = create<{ machines: Record<string, MachineMonitorState> }>(() => ({ machines: {} }));

const TASK_MANAGER = 'monitor';

export function refreshMs(val: unknown): number {
  const sec = typeof val === 'number' && Number.isFinite(val) ? val : 2;
  return Math.max(1, Math.min(30, sec)) * 1000;
}

function patchMachine(m: string, fn: (cur: MachineMonitorState) => Partial<MachineMonitorState>) {
  useMonitor.setState(({ machines }) => {
    const cur = machines[m] ?? { current: captureMachine(m), history: [], requests: {} };
    return { machines: { ...machines, [m]: { ...cur, ...fn(cur) } } };
  });
}

type Query = 'normal' | 'summary' | 'replace';
interface Flight {
  m: string;
  summary: boolean;
  waiters: number;
}

// A full sample serves both views. A full request supersedes a summary,
// as does a post-mutation scan over anything started before the write.
function resource<T>(
  name: Resource,
  read: (job: Flight, signal: AbortSignal) => Promise<T>,
  sample: (value: T, cur: MachineMonitorState, summary: boolean) => Partial<MachineMonitorState>,
) {
  function publish({ m, summary }: Flight, state?: RequestState, value?: T) {
    patchMachine(m, (cur) => ({
      requests: { ...cur.requests, [name]: state },
      ...(value === undefined ? {} : sample(value, cur, summary)),
    }));
  }
  const owner = readOwner<Flight, T>(
    (job, signal) => {
      publish(job, { kind: 'loading' });
      signal.throwIfAborted();
      return read(job, signal);
    },
    (value, job) => publish(job, undefined, value),
    (error, job) => publish(job, { kind: 'failed', error: errorText(error) }),
  );

  function load(m: string, signal?: AbortSignal, query: Query = 'normal'): Promise<void> {
    if (signal?.aborted || !owner.enabled()) return Promise.resolve();
    const prior = owner.current(m);
    const summary = query === 'summary';
    const replace = query === 'replace' || (prior?.summary && !summary);
    const job = prior && !replace ? prior : { m, summary, waiters: 0 };
    job.waiters++;
    // Errors are rendered from the store. Only a caller with a signal can
    // leave early, and only the last caller cancels the shared transport.
    const done = owner.load(m, job, replace ? 'replace' : 'join').then(
      () => {},
      () => {},
    );
    if (!signal) return done;
    return new Promise<void>((resolve) => {
      const leave = () => {
        if (--job.waiters === 0 && owner.current(m) === job) {
          owner.reset((active) => active === job);
          if (!owner.current(m) && useMonitor.getState().machines[m]?.requests[name]?.kind === 'loading') publish(job);
        }
        resolve();
      };
      if (signal.aborted) leave();
      else signal.addEventListener('abort', leave, { once: true });
      void done.then(() => {
        signal.removeEventListener('abort', leave);
        resolve();
      });
    });
  }
  return { load, bind: owner.bind, reset: owner.reset, enabled: owner.enabled };
}

const metrics = resource(
  'metrics',
  ({ m, summary }, signal) => monitorApi.metrics(m, signal, summary ? { summary: true } : undefined),
  (value, cur, summary) => {
    const pt: HistoryPoint = {
      ts: value.timestampMs,
      cpu: value.cpu.usagePct,
      mem: value.memory.usedPct,
      gpu: peakGpuPct(value.gpus),
    };
    // Summary samples have no throughput. Keep the last full reading in
    // the card, without inventing a zero point for either chart.
    if (!summary) {
      pt.rx = value.network.rxBytesPerSec;
      pt.tx = value.network.txBytesPerSec;
      pt.diskRead = value.diskIO.readBytesPerSec;
      pt.diskWrite = value.diskIO.writeBytesPerSec;
    } else if (cur.metrics) {
      value = {
        ...value,
        network: cur.metrics.network,
        diskIO: cur.metrics.diskIO,
        disks: cur.metrics.disks.length ? cur.metrics.disks : value.disks,
        sensors: cur.metrics.sensors ?? value.sensors,
      };
    }
    return { metrics: value, history: [...cur.history, pt].slice(-HISTORY_LIMIT) };
  },
);
const processes = resource(
  'processes',
  ({ m }, signal) => monitorApi.processes(m, signal),
  (processes) => ({ processes }),
);
const volumes = resource(
  'volumes',
  ({ m }, signal) => monitorApi.volumes(m, signal),
  (volumes) => ({ volumes }),
);

type MetricsPollOptions = { summary?: boolean };
export function fetchMetrics(m: string, signal?: AbortSignal, opts?: MetricsPollOptions) {
  return metrics.load(m, signal, opts?.summary ? 'summary' : 'normal');
}
export function fetchProcesses(m: string, signal?: AbortSignal) {
  return processes.load(m, signal);
}
export function fetchVolumes(m: string, signal?: AbortSignal) {
  return volumes.load(m, signal);
}

type Subscription = { intervalMs: number; summary: boolean };
interface Poller {
  subs: Set<Subscription>;
  ac: AbortController;
  running?: Subscription & { stop: () => void };
  queued: boolean;
}

// Reconcile once per render batch. Changing the interval or closing a
// full view must not trigger another read or abort a shared sample.
function polling(fetcher: typeof fetchMetrics) {
  const entries = new Map<string, Poller>();
  function dispose(m: string, entry: Poller) {
    entries.delete(m);
    entry.running?.stop();
    entry.ac.abort();
  }
  function schedule(m: string, entry: Poller) {
    if (entry.queued) return;
    entry.queued = true;
    queueMicrotask(() => {
      entry.queued = false;
      if (entries.get(m) !== entry) return;
      if (!entry.subs.size) return dispose(m, entry);
      const subs = [...entry.subs];
      const intervalMs = Math.min(...subs.map((sub) => sub.intervalMs));
      const summary = subs.every((sub) => sub.summary);
      const old = entry.running;
      if (old?.intervalMs === intervalMs && old.summary === summary) return;
      old?.stop();
      const stop = startVisiblePolling(intervalMs, () => fetcher(m, entry.ac.signal, { summary }), {
        maxBackoffMs: intervalMs,
        immediate: !old || (old.summary && !summary),
      });
      if (entry.ac.signal.aborted) stop();
      else entry.running = { intervalMs, summary, stop };
    });
  }
  function subscribe(m: string, intervalMs: number, opts?: MetricsPollOptions) {
    if (!metrics.enabled()) return () => {};
    const entry: Poller = entries.get(m) ?? { subs: new Set(), ac: new AbortController(), queued: false };
    entries.set(m, entry);
    const sub = { intervalMs, summary: !!opts?.summary };
    entry.subs.add(sub);
    schedule(m, entry);
    return () => {
      if (entry.subs.delete(sub)) schedule(m, entry);
    };
  }
  return { subscribe, clear: () => entries.forEach((entry, m) => dispose(m, entry)) };
}

const metricPolls = polling(fetchMetrics);
const processPolls = polling(fetchProcesses);
export const subscribeMetrics = metricPolls.subscribe;
export const subscribeProcesses = processPolls.subscribe;

const delayed = new Map<string, ReturnType<typeof setTimeout>>();

export function bindMonitor(signal: AbortSignal) {
  const resources = [metrics, processes, volumes];
  function retire() {
    const machines = { ...useMonitor.getState().machines };
    let changed = false;
    for (const [m, state] of Object.entries(machines)) {
      if (!signal.aborted && state.current()) continue;
      for (const resource of resources) resource.reset((job) => job.m === m);
      clearTimeout(delayed.get(m));
      delayed.delete(m);
      delete machines[m];
      changed = true;
    }
    if (changed) useMonitor.setState({ machines });
  }
  const offWindow = useStore.subscribe((next, prev) => {
    if (next.machines !== prev.machines || next.connected !== prev.connected) retire();
  });
  const offAccess = useAccess.subscribe(retire);
  for (const r of resources) r.bind(signal, () => {});
  const stop = () => {
    offWindow();
    offAccess();
    metricPolls.clear();
    processPolls.clear();
    retire();
  };
  if (signal.aborted) stop();
  else signal.addEventListener('abort', stop, { once: true });
}

/** Keep the volume busy until its post-mutation scan has settled. */
export async function actOnVolume(m: string, id: string, action: VolumeAction): Promise<VolumeActReply | undefined> {
  const state = useMonitor.getState().machines[m];
  if (!state?.current() || state.volumeBusy?.[id]) return;
  const current = () => state.current() && useMonitor.getState().machines[m]?.current === state.current;
  patchMachine(m, (cur) => ({ volumeBusy: { ...cur.volumeBusy, [id]: action } }));
  try {
    if (!current()) return;
    const reply = await monitorApi.volumeAct(m, id, action);
    if (!current()) return;
    void metrics.load(m, undefined, 'replace');
    await volumes.load(m, undefined, 'replace');
    if (current()) return reply;
  } finally {
    if (current())
      patchMachine(m, (cur) => {
        const next = { ...cur.volumeBusy };
        delete next[id];
        return { volumeBusy: next };
      });
  }
}

/** Coalesce single and batch signals, allowing processes time to exit. */
export async function sendProcessSignal(m: string, pid: number, sig: SignalName): Promise<void> {
  const state = useMonitor.getState().machines[m];
  if (!state?.current()) return;
  await monitorApi.signal(m, pid, sig);
  if (!state.current() || useMonitor.getState().machines[m]?.current !== state.current) return;
  clearTimeout(delayed.get(m));
  delayed.set(
    m,
    setTimeout(() => {
      delayed.delete(m);
      if (state.current()) void processes.load(m, undefined, 'replace');
    }, 250),
  );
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
