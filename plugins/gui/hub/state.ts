// What pages see of a machine's display (its phase, its windows, its GPUs
// and what overrides it for now), and what new terminals of the machine get
// from it (DISPLAY and the GPU libraries' variables): pure functions of the
// agent's status, the settings and the overrides.
import {
  GUIDisplay,
  type GUIErrorDetail,
  type GUIGPU,
  type GUIPending,
  type GUIStatus,
  type GUIWindow,
} from '../../../backend/shared/proto/agentproto/index.ts';
import { AUTO_GPU, GPUMode } from './settings.ts';

/** Phases of a machine's display; the UI translates them. */
export const Phase = {
  Off: 'off',
  /** Forwarding is paused for now (an override): new panes get no
   * display, no window is shown; programs and the display stay. */
  Paused: 'paused',
  /** Windows open on the user's own screen. */
  Local: 'local',
  Unsupported: 'unsupported',
  /** No Xvfb and none can be fetched. */
  Unavailable: 'unavailable',
  Installing: 'installing',
  Starting: 'starting',
  Ready: 'ready',
  Error: 'error',
  /** The machine is disabled, reconnecting, failing or removed; a display
   * there keeps running until idle, and the next connection prepares it
   * again. */
  Disconnected: 'disconnected',
} as const;

export type PhaseName = (typeof Phase)[keyof typeof Phase] | '';

/** What overrides a machine's settings for now: kept by the hub in memory
 * (never written to the settings), until restored or the hub restarts. */
export interface Overrides {
  /** Like gui.enabled off: new panes get no display, windows are not
   * shown; programs and the display stay. */
  paused: boolean;
  /** No GPU: the plain display, video on the CPU (VP8), no GPU variables
   * in new panes. */
  noGPU: boolean;
  /** GPUs (UUIDs) neither the display, the encoder nor programs that name
   * no GPU take. */
  blocked: string[];
}

export const NO_OVERRIDES: Overrides = { paused: false, noGPU: false, blocked: [] };

/** A GPU as pages see it. */
export interface GPUState {
  index: number;
  uuid: string;
  minor: number;
  model?: string;
  pci?: string;
}

/** What pages see of one machine (/ws "gui" messages, GET /api/gui). */
export interface State {
  m: string;
  phase: string;
  error?: string;
  error_detail?: GUIErrorDetail;
  /** VirtualGL works on the machine (vglrun renders on the GPU). */
  gpu?: boolean;
  /** The kind of the display that is ready ("xvfb", "xwayland"). */
  display?: string;
  /** On a machine with several NVIDIA GPUs, the one (as nvidia-smi counts
   * them) that windows of Vulkan programs come from. */
  vulkan_gpu?: number;
  /** New panes get the library that makes it the one a program's
   * CUDA_VISIBLE_DEVICES names. */
  pick?: boolean;
  /** The machine's NVIDIA GPUs, the one the display draws with, and the
   * one chosen (gui.gpuChoice) when it is blocked for now (auto is used). */
  gpus?: GPUState[];
  display_gpu?: string;
  choice_blocked?: string;
  /** A display of another kind or GPU waits for the programs using this
   * one to end (or for Switch now). */
  pending?: GUIPending;
  /** The overrides in force, when any. */
  overrides?: { paused?: true; no_gpu?: true; blocked?: string[] };
  /** Another hub controls the machine's windows; this one's viewers see
   * them and may take control. */
  view_only?: boolean;
  windows: GUIWindow[];
}

/** What decides a pane's GPU variables. */
export interface EnvOptions {
  /** gui.gpu, gui.gpuPick, gui.gpuChoice. */
  gpu: string;
  pick: boolean;
  choice: string;
  /** The GPU (UUID) asked for one pane (terminal.run's gpu). */
  paneGPU?: string;
  noGPU?: boolean;
  blocked?: readonly string[];
}

/** The NVIDIA GPU of uuid that may be used: on the machine, not blocked. */
function usableGPU(st: GUIStatus | null | undefined, uuid: string | undefined, blocked: readonly string[] = []): GUIGPU | undefined {
  if (!uuid || uuid === AUTO_GPU || blocked.includes(uuid)) return undefined;
  return st?.gpus?.find((g) => g.uuid === uuid);
}

/** The GPU programs that name none get: the pane's, else the machine's
 * choice; undefined for the driver's first. */
export function defaultGPU(st: GUIStatus | null | undefined, o: Pick<EnvOptions, 'paneGPU' | 'choice' | 'blocked'>): GUIGPU | undefined {
  return usableGPU(st, o.paneGPU, o.blocked) ?? usableGPU(st, o.choice, o.blocked);
}

/** The GPU of a machine with several NVIDIA GPUs that the driver shows
 * windows of Vulkan programs from: its first one, the one with the lowest
 * minor (with gpupick, the default GPU or the first one not blocked);
 * undefined elsewhere. */
export function vulkanGPU(st: GUIStatus | null | undefined, o?: Pick<EnvOptions, 'pick' | 'choice' | 'blocked'>): GUIGPU | undefined {
  const gpus = st?.gpus ?? [];
  if (gpus.length < 2) return undefined;
  const lowest = (list: readonly GUIGPU[]) => list.reduce((first, g) => (g.minor < first.minor ? g : first));
  if (!o || !pickEnv(st, { gpu: '', ...o })) return lowest(gpus);
  const def = defaultGPU(st, o);
  if (def) return def;
  const free = gpus.filter((g) => !(o.blocked ?? []).includes(g.uuid));
  return free.length ? lowest(free) : lowest(gpus);
}

/** What the library gpupick reads in a pane's environment
 * (native/gpupick/gpupick.c); undefined when the pane gets none: nothing
 * asks for it (gui.gpuPick, a GPU chosen for the machine or the pane, a
 * GPU blocked), the machine has no second NVIDIA GPU or the library is not
 * there. */
export function pickEnv(st: GUIStatus | null | undefined, o: EnvOptions): Record<string, string> | undefined {
  const gpus = st?.gpus ?? [];
  if (!st?.pick || gpus.length < 2 || o.noGPU) return undefined;
  const def = defaultGPU(st, o);
  const blocked = (o.blocked ?? []).filter((u) => gpus.some((g) => g.uuid === u));
  if (!o.pick && !def && !blocked.length) return undefined;
  const env: Record<string, string> = { LD_PRELOAD: st.pick, GPUPICK_TABLE: gpus.map((g) => `${g.uuid}=${g.minor}`).join(',') };
  if (gpus.some((g) => (g.model ?? '') !== (gpus[0].model ?? ''))) env.GPUPICK_MIXED = '1';
  if (st.display_minor !== undefined) env.GPUPICK_DISPLAY = String(st.display_minor);
  if (def) env.GPUPICK_DEFAULT = def.uuid;
  if (blocked.length) env.GPUPICK_BLOCK = blocked.join(',');
  return env;
}

/** The environment new panes get from a display that is ready: DISPLAY and
 * XAUTHORITY, gpupick's variables, and VirtualGL's where it works (on the
 * chosen GPU's DRI device, else its first EGL device; with gui.gpu = all
 * its libraries too, except on the GPU display, where OpenGL renders on
 * the GPU by itself and VirtualGL would only add a copy of each frame).
 * Without a GPU for now (an override), only the display. */
export function displayEnv(st: GUIStatus, o: EnvOptions): Record<string, string> {
  const env: Record<string, string> = { DISPLAY: st.display ?? '', XAUTHORITY: st.xauthority ?? '' };
  if (o.noGPU) return env;
  Object.assign(env, pickEnv(st, o));
  if (st.gpu) {
    env.VGL_DISPLAY = defaultGPU(st, o)?.card ?? 'egl0';
    if (o.gpu === GPUMode.All && st.vgl_preload && st.kind !== GUIDisplay.Xwayland) {
      env.LD_PRELOAD = env.LD_PRELOAD ? `${env.LD_PRELOAD}:${st.vgl_preload}` : st.vgl_preload;
      env.VGL_ISACTIVE = '1';
    }
  }
  return env;
}

/** The arguments of action start (and restart-display): the kind asked
 * for, the GPU chosen (auto when blocked) and the GPUs blocked. */
export function startArgs(asked: string, choice: string, ov: Overrides): string[] {
  const gpu = choice !== AUTO_GPU && !ov.blocked.includes(choice) ? choice : AUTO_GPU;
  const args = [ov.noGPU ? GUIDisplay.Xvfb : asked];
  if (gpu !== AUTO_GPU || ov.blocked.length) args.push(gpu);
  if (ov.blocked.length) args.push(ov.blocked.join(','));
  return args;
}

/** What a display record holds that its state shows. */
export interface StateSource {
  readonly id: string;
  readonly phase: PhaseName;
  readonly err: string;
  readonly errorDetail?: GUIErrorDetail;
  readonly status: GUIStatus | null;
  readonly viewOnly: boolean;
  readonly windows: Iterable<GUIWindow>;
}

/** The state pages see, from the machine's settings (pick, choice) and
 * overrides. */
export function stateOf(d: StateSource, o: { pick: boolean; choice: string; overrides: Overrides }): State {
  const s = d.status;
  const ready = d.phase === Phase.Ready;
  const ov = o.overrides;
  const env: EnvOptions = { gpu: '', pick: o.pick, choice: o.choice, noGPU: ov.noGPU, blocked: ov.blocked };
  const g = vulkanGPU(s, env);
  const gpus = s?.gpus ?? [];
  const overrides = {
    ...(ov.paused ? { paused: true as const } : {}),
    ...(ov.noGPU ? { no_gpu: true as const } : {}),
    ...(ov.blocked.length ? { blocked: ov.blocked } : {}),
  };
  return {
    m: d.id,
    phase: d.phase || Phase.Starting,
    ...(d.err ? { error: d.err } : {}),
    ...(d.phase === Phase.Error && d.errorDetail ? { error_detail: d.errorDetail } : {}),
    ...(s?.gpu ? { gpu: true } : {}),
    ...(ready && s?.kind ? { display: s.kind } : {}),
    ...(g ? { vulkan_gpu: g.index } : {}),
    ...(ready && pickEnv(s, env) ? { pick: true } : {}),
    ...(gpus.length
      ? {
          gpus: gpus.map((x) => ({
            index: x.index,
            uuid: x.uuid,
            minor: x.minor,
            ...(x.model ? { model: x.model } : {}),
            ...(x.pci ? { pci: x.pci } : {}),
          })),
        }
      : {}),
    ...(ready && s?.display_gpu ? { display_gpu: s.display_gpu } : {}),
    ...(o.choice !== AUTO_GPU && ov.blocked.includes(o.choice) ? { choice_blocked: o.choice } : {}),
    ...(ready && s?.pending ? { pending: s.pending } : {}),
    ...(Object.keys(overrides).length ? { overrides } : {}),
    ...(ready && d.viewOnly ? { view_only: true } : {}),
    windows: [...d.windows],
  };
}
