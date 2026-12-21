import { commandWindow } from '@workspace/ui/window';
// What the app uses now, for the settings' Performance page: the page
// itself (its script memory, its terminals and what they draw with), the
// hub's process (GET /api/perf) and each of the app's processes as Electron
// counts them (the page's, the GPU's, the shell's). A window without the
// shell's metrics port shows the hub's only.
import { host, type ProcessUsage } from '@host/desktop';
import { pageUsage, renderMetrics, type PageUsage, type RenderMetrics } from '@host/metrics';

/** The hub process's usage as GET /api/perf reports it. */
export interface HubUsage {
  cpu_ms: number;
  memory: number;
  uptime_ms: number;
  cpus: number;
}

export interface Usage {
  at: number;
  page: PageUsage;
  /** The hub's usage. */
  hub?: HubUsage;
  /** The hub's share of one processor since the sample before, in percent. */
  hubCpu?: number;
  /** The desktop app's processes; undefined in a window without the metrics port. */
  processes?: ProcessUsage[];
  /** Main-thread long tasks and per-frame timing distribution. */
  render: RenderMetrics;
}

let gpu: string | undefined;

/** The graphics processor the page draws with, as WebGL names it; '' when
 * it does not say. Asked once, with a context given back at once. */
export function gpuName(): string {
  if (gpu !== undefined) return gpu;
  gpu = '';
  try {
    const gl = commandWindow()?.document.createElement('canvas').getContext('webgl2');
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

async function hubUsage(signal?: AbortSignal): Promise<HubUsage | undefined> {
  try {
    const r = await fetch('/api/perf', { signal });
    if (!r.ok) return undefined;
    const u = (await r.json()) as Partial<HubUsage>;
    return amount(u.cpu_ms) && amount(u.memory) && amount(u.uptime_ms) && amount(u.cpus) ? (u as HubUsage) : undefined;
  } catch {
    return undefined;
  }
}

/** A share of one processor, in percent, from processor time used over time passed. */
export function cpuShare(cpuMs: number, wallMs: number): number | undefined {
  return wallMs > 0 && cpuMs >= 0 ? (cpuMs / wallMs) * 100 : undefined;
}

/** Measures now; prev (the sample before) gives the hub's share of a processor. */
export async function sample(prev?: Usage, signal?: AbortSignal): Promise<Usage> {
  const [hub, processes] = await Promise.all([
    hubUsage(signal),
    host()
      .window.metrics()
      .catch(() => undefined),
  ]);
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
