// The machine sides of the features this build serves, and the chat host's
// adapters. An op or plugin no feature serves is refused as an unknown
// plugin is (machine/agent.ts).
import { builtins } from './builtins.ts';
import type { MachineSide } from '#machine/feature.ts';
import { carriedEncoder, carriedGPUPick, carriedGUIHelper } from './carried.ts';

export { chatAdapters } from './chat-adapters.ts';

export async function machineFeatures(): Promise<MachineSide[]> {
  return (await builtins({
    gui: {
      helper: async () => {
        const h = await carriedGUIHelper();
        return h && { bytes: h.bytes, digest: h.digest };
      },
      pick: carriedGPUPick,
      encoder: carriedEncoder,
    },
  })) as MachineSide[];
}
