import { reader } from '../state/reader';
import { safeInvoke, type PluginContext } from './platform/host';
import { subscribeBeforeLaunch, useTerms as store } from '../state/terms';
export { terms, GPU_LABEL, type MachineTerms } from '../state/terms';
export { registerTerminalPrograms, unplacedProgramEntries } from '../terminal/programs';
export const useTerms = reader(store);

/** Subscribe for one activation. A failed advisory must never prevent a launch. */
export function onBeforeTerminalLaunch(ctx: PluginContext, listener: (machine: string, workspace: string) => void) {
  return ctx.onDeactivate(
    subscribeBeforeLaunch((machine, workspace) => {
      if (!ctx.signal.aborted) safeInvoke(ctx.id, 'terminal.beforeLaunch', () => listener(machine, workspace));
    }),
  );
}
