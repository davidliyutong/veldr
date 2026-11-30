// What the app uses now, for the settings' Performance page: the page
// itself (its script memory, its terminals and what they draw with), the
// hub's process (GET /api/perf) and, in the desktop app, each of its
// processes as Electron counts them (the page's, the GPU's, the shell's).
// A page in a browser cannot know its own share of the processor: there
// only the hub's is shown.
import { paneUsage } from './vt/pane';
import { desktopShell, type ProcessUsage } from './shell';

export interface PageUsage {
  /** Script memory in use and its limit, in bytes (Chromium only). */
  heap?: number;
  heapLimit?: number;
  /** Terminals shown, and kept attached while not shown. */
  shown: number;
  kept: number;
  /** WebGL contexts the terminals hold, and terminals drawn with Canvas 2D. */
  webgl: number;
  canvas: number;
}

/** The hub process's usage as GET /api/perf reports it. */
export interface HubUsage {
  cpu_ms: number;
  memory: number;
  goroutines: number;
  uptime_ms: number;
  cpus: number;
}

export interface LongTaskEntry {
  start: number;
  duration: number;
}

export interface LongTaskMetrics {
  /** Whether PerformanceObserver supports 'longtask' in this runtime. */
  supported: boolean;
  /** Number of long tasks (> 50 ms) observed since start or last reset. */
  count: number;
  /** Total duration of observed long tasks, in ms. */
  totalMs: number;
  /** Longest single long task observed, in ms. */
  maxMs: number;
  /** Most recent long tasks (bounded). */
  recent: readonly LongTaskEntry[];
}

export interface FrameBuckets {
  /** Frames <= 17 ms (at or under 60 Hz budget). */
  fast: number;
  /** Frames > 17 ms and <= 34 ms (1 missed 60 Hz frame). */
  ok: number;
  /** Frames > 34 ms and <= 50 ms (2 missed frames). */
  slow: number;
  /** Frames > 50 ms (severe jank). */
  jank: number;
}

export interface FrameMetrics {
  /** Total frame intervals recorded since start or last reset. */
  count: number;
  /** Frames exceeding DROPPED_FRAME_MS (20 ms). */
  dropped: number;
  /** Median frame duration in ms (from recent ring buffer). */
  p50Ms: number;
  /** 95th percentile frame duration in ms. */
  p95Ms: number;
  /** 99th percentile frame duration in ms. */
  p99Ms: number;
  /** Maximum frame duration observed in ms. */
  maxMs: number;
  /** Cumulative distribution across latency buckets. */
  buckets: FrameBuckets;
}

export interface RenderMetrics {
  longTasks: LongTaskMetrics;
  frames: FrameMetrics;
}

export interface Usage {
  at: number;
  page: PageUsage;
  /** The hub's usage. */
  hub?: HubUsage;
  /** The hub's share of one processor since the sample before, in percent. */
  hubCpu?: number;
  /** The desktop app's processes; undefined in a browser. */
  processes?: ProcessUsage[];
  /** Main-thread long tasks and per-frame timing distribution. */
  render: RenderMetrics;
}

/** Threshold (ms) above which a 60 Hz frame interval counts as dropped. */
export const DROPPED_FRAME_MS = 20;
/** Intervals above this (ms) are treated as background pauses / tab resumes and skipped. */
const MAX_FRAME_GAP_MS = 1000;
const FRAME_RING_CAP = 600;
const RECENT_LONGTASK_CAP = 20;

let longTaskObserver: PerformanceObserver | undefined;
let longTaskSupported = false;
let longTaskCount = 0;
let longTaskTotalMs = 0;
let longTaskMaxMs = 0;
let longTaskRecent: LongTaskEntry[] = [];

const frameRing = new Float64Array(FRAME_RING_CAP);
let frameRingLen = 0;
let frameRingPos = 0;
let frameCount = 0;
let frameDropped = 0;
let frameMaxMs = 0;
const frameBuckets: FrameBuckets = { fast: 0, ok: 0, slow: 0, jank: 0 };

let frameConsumers = 0;
let frameRaf: number | undefined;
let lastFrameAt: number | undefined;
let visibilityBound = false;

/** Records a single long-task observation (also usable by tests). */
export function recordLongTask(duration: number, start = 0): void {
  if (!Number.isFinite(duration) || duration <= 0) return;
  longTaskCount++;
  longTaskTotalMs += duration;
  if (duration > longTaskMaxMs) longTaskMaxMs = duration;
  longTaskRecent.push({ start, duration });
  if (longTaskRecent.length > RECENT_LONGTASK_CAP) {
    longTaskRecent = longTaskRecent.slice(longTaskRecent.length - RECENT_LONGTASK_CAP);
  }
}

/** Records a single inter-frame duration in ms (also usable by tests). */
export function recordFrameDuration(dt: number): void {
  if (!Number.isFinite(dt) || dt <= 0 || dt > MAX_FRAME_GAP_MS) return;
  frameCount++;
  if (dt > DROPPED_FRAME_MS) frameDropped++;
  if (dt > frameMaxMs) frameMaxMs = dt;
  if (dt <= 17) frameBuckets.fast++;
  else if (dt <= 34) frameBuckets.ok++;
  else if (dt <= 50) frameBuckets.slow++;
  else frameBuckets.jank++;
  frameRing[frameRingPos] = dt;
  frameRingPos = (frameRingPos + 1) % FRAME_RING_CAP;
  if (frameRingLen < FRAME_RING_CAP) frameRingLen++;
}

function percentile(sorted: Float64Array, p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx];
}

/** Starts observing main-thread long tasks (> 50 ms) once per page. Passive, zero idle CPU. */
export function initLongTaskObserver(): boolean {
  if (longTaskObserver) return true;
  if (typeof PerformanceObserver === 'undefined') return false;
  try {
    const supported = PerformanceObserver.supportedEntryTypes;
    if (Array.isArray(supported) && !supported.includes('longtask')) return false;
    const obs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        recordLongTask(entry.duration, entry.startTime);
      }
    });
    obs.observe({ type: 'longtask', buffered: true });
    longTaskObserver = obs;
    longTaskSupported = true;
    return true;
  } catch {
    return false;
  }
}

function onVisibilityChange(): void {
  if (typeof document !== 'undefined' && document.hidden) {
    lastFrameAt = undefined;
    if (frameRaf !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(frameRaf);
      frameRaf = undefined;
    }
  } else if (frameConsumers > 0 && frameRaf === undefined) {
    lastFrameAt = undefined;
    scheduleFrameTick();
  }
}

function scheduleFrameTick(): void {
  if (frameConsumers <= 0 || typeof requestAnimationFrame !== 'function') return;
  if (typeof document !== 'undefined' && document.hidden) return;
  frameRaf = requestAnimationFrame((ts) => {
    frameRaf = undefined;
    if (frameConsumers <= 0) return;
    if (lastFrameAt !== undefined) recordFrameDuration(ts - lastFrameAt);
    lastFrameAt = ts;
    scheduleFrameTick();
  });
}

/** Starts collecting per-frame timing distribution via requestAnimationFrame.
 * Returns a stop function; reference-counted so multiple callers can share one loop. */
export function startFrameCollector(): () => void {
  initLongTaskObserver();
  frameConsumers++;
  if (!visibilityBound && typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
    visibilityBound = true;
  }
  if (frameRaf === undefined) {
    lastFrameAt = undefined;
    scheduleFrameTick();
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    frameConsumers = Math.max(0, frameConsumers - 1);
    if (frameConsumers === 0) {
      if (frameRaf !== undefined && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frameRaf);
        frameRaf = undefined;
      }
      lastFrameAt = undefined;
    }
  };
}

/** Clears collected long-task and frame-timing metrics. */
export function resetPerfMetrics(): void {
  longTaskCount = 0;
  longTaskTotalMs = 0;
  longTaskMaxMs = 0;
  longTaskRecent = [];
  frameRingLen = 0;
  frameRingPos = 0;
  frameCount = 0;
  frameDropped = 0;
  frameMaxMs = 0;
  frameBuckets.fast = 0;
  frameBuckets.ok = 0;
  frameBuckets.slow = 0;
  frameBuckets.jank = 0;
  lastFrameAt = undefined;
}

/** Current snapshot of long-task and per-frame timing distributions. */
export function renderMetrics(): RenderMetrics {
  const sorted = frameRingLen > 0 ? frameRing.slice(0, frameRingLen).sort() : new Float64Array(0);
  return {
    longTasks: {
      supported: longTaskSupported,
      count: longTaskCount,
      totalMs: longTaskTotalMs,
      maxMs: longTaskMaxMs,
      recent: longTaskRecent.slice(),
    },
    frames: {
      count: frameCount,
      dropped: frameDropped,
      p50Ms: percentile(sorted, 0.5),
      p95Ms: percentile(sorted, 0.95),
      p99Ms: percentile(sorted, 0.99),
      maxMs: frameMaxMs,
      buckets: { ...frameBuckets },
    },
  };
}

/** Disconnects observers (for tests). */
export function stopPerfObserversForTests(): void {
  longTaskObserver?.disconnect();
  longTaskObserver = undefined;
  longTaskSupported = false;
  frameConsumers = 0;
  if (frameRaf !== undefined && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(frameRaf);
    frameRaf = undefined;
  }
  if (visibilityBound && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    visibilityBound = false;
  }
  resetPerfMetrics();
}

export function pageUsage(): PageUsage {
  const mem = (performance as { memory?: { usedJSHeapSize?: number; jsHeapSizeLimit?: number } }).memory;
  const panes = paneUsage();
  return {
    heap: typeof mem?.usedJSHeapSize === 'number' ? mem.usedJSHeapSize : undefined,
    heapLimit: typeof mem?.jsHeapSizeLimit === 'number' ? mem.jsHeapSizeLimit : undefined,
    shown: panes.filter((p) => !p.hidden).length,
    kept: panes.filter((p) => p.hidden).length,
    webgl: panes.filter((p) => p.renderer === 'webgl').length,
    canvas: panes.filter((p) => p.renderer === 'canvas').length,
  };
}

let gpu: string | undefined;

/** The graphics processor the page draws with, as WebGL names it; '' when
 * it does not say. Asked once, with a context given back at once. */
export function gpuName(): string {
  if (gpu !== undefined) return gpu;
  gpu = '';
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (gl) {
      const info = gl.getExtension('WEBGL_debug_renderer_info');
      const name: unknown = gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
      gpu = typeof name === 'string' ? name : '';
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch {
    /* no WebGL: no name */
  }
  return gpu;
}

const amount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

async function hubUsage(): Promise<HubUsage | undefined> {
  try {
    const r = await fetch('/api/perf');
    if (!r.ok) return undefined;
    const u = (await r.json()) as Partial<HubUsage>;
    return amount(u.cpu_ms) && amount(u.memory) && amount(u.goroutines) && amount(u.uptime_ms) && amount(u.cpus)
      ? (u as HubUsage)
      : undefined;
  } catch {
    return undefined;
  }
}

/** A share of one processor, in percent, from processor time used over time passed. */
export function cpuShare(cpuMs: number, wallMs: number): number | undefined {
  return wallMs > 0 && cpuMs >= 0 ? (cpuMs / wallMs) * 100 : undefined;
}

/** Measures now; prev (the sample before) gives the hub's share of a processor. */
export async function sample(prev?: Usage): Promise<Usage> {
  const [hub, processes] = await Promise.all([hubUsage(), desktopShell?.metrics?.()]);
  const at = performance.now();
  // A hub that started again counts from zero: no share for that step.
  const hubCpu = hub && prev?.hub && hub.uptime_ms > prev.hub.uptime_ms ? cpuShare(hub.cpu_ms - prev.hub.cpu_ms, at - prev.at) : undefined;
  return { at, page: pageUsage(), hub, hubCpu, processes, render: renderMetrics() };
}

/** Bytes as MB, or GB from 1024 MB. */
export function megabytes(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
}

export const percent = (v: number) => `${v.toFixed(v < 10 ? 1 : 0)}%`;

/** Milliseconds formatted cleanly for the Performance page. */
export function formatMs(v: number): string {
  return v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${v.toFixed(v < 100 ? 1 : 0)} ms`;
}
