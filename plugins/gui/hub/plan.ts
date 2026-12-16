// The decisions of preparing a machine's display, as pure functions: what
// the agent is asked to do from its status, when to try again after a
// failure, and what follows an attachment.
import { GUIDisplay, type GUIStatus } from '../../../backend/shared/proto/agentproto/index.ts';
import { AUTO_GPU } from './settings.ts';
import { Phase } from './state.ts';
import type { Timing } from './timing.ts';

/** The kind of display a machine with status st gets when asked (the
 * setting gui.display) is asked for: the GPU display where the machine can
 * run it and xvfb is not asked for. */
export function wantKind(st: GUIStatus, asked: string): string {
  return asked !== GUIDisplay.Xvfb && st.gpu_display ? GUIDisplay.Xwayland : GUIDisplay.Xvfb;
}

/** The NVIDIA GPU (UUID) a GPU display of a machine with status st draws
 * with when choice is asked for and blocked are not to be taken: the
 * chosen one, else the one of the lowest minor; undefined without one. */
export function wantGPU(st: GUIStatus, choice: string, blocked: readonly string[]): string | undefined {
  const usable = (st.gpus ?? []).filter((g) => !blocked.includes(g.uuid));
  if (choice !== AUTO_GPU && usable.some((g) => g.uuid === choice)) return choice;
  return usable.reduce<(typeof usable)[number] | undefined>((first, g) => (!first || g.minor < first.minor ? g : first), undefined)?.uuid;
}

/** The agent actions preparing a display with status st takes for start's
 * arguments (kind, GPU choice, blocked GPUs), or the phase to stop at. A
 * display of another kind or GPU than asked for is started anew, which
 * the agent does only while no program uses it. */
export function plan(st: GUIStatus, args: readonly string[]): { actions: Array<'install' | 'start'>; stop: string } {
  const [asked = GUIDisplay.Auto, choice = AUTO_GPU, blocked = ''] = args;
  const want = wantKind(st, asked);
  if (!st.supported) return { actions: [], stop: Phase.Unsupported };
  const gpu = want === GUIDisplay.Xwayland ? wantGPU(st, choice, blocked.split(',').filter(Boolean)) : undefined;
  const sameGPU = !gpu || !st.display_gpu || st.display_gpu === gpu;
  if (st.running && (!st.kind || st.kind === want) && sameGPU) return { actions: [], stop: '' };
  if (st.running || want === GUIDisplay.Xwayland) return { actions: ['start'], stop: '' };
  if (!st.xvfb && !st.installable) return { actions: [], stop: Phase.Unavailable };
  if (!st.xvfb) return { actions: ['install', 'start'], stop: '' };
  return { actions: ['start'], stop: '' };
}

/** The wait before the next attempt after n failures in a row: retryMinMs
 * doubling, at most retryMaxMs. */
export function retryDelay(n: number, t: Pick<Timing, 'retryMinMs' | 'retryMaxMs'>): number {
  return Math.min(t.retryMinMs * 2 ** Math.min(n, 6), t.retryMaxMs);
}
