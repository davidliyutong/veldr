// The machine sides of the features this build serves, and the chat host's
// adapters. An op or plugin no feature serves is refused as an unknown
// plugin is (machine/agent.ts).
import { builtins } from './builtins.ts';
import type { MachineSide } from '#machine/feature.ts';
import { acpAdapter } from '../../../plugins/chat/machine/acp/adapter.ts';
import { claudeAdapter } from '../../../plugins/chat/machine/claude/adapter.ts';
import { installedSdk } from '../../../plugins/chat/machine/claude/load.ts';
import type { Adapters } from '../../../plugins/chat/machine/adapter.ts';
import { piAdapter } from '../../../plugins/chat/machine/pi/adapter.ts';
import { codexAdapter } from '../../../plugins/chat/machine/codex/adapter.ts';
import { Adapter } from '#shared/agents/kinds.ts';
import { carriedEncoder, carriedGPUPick, carriedGUIHelper } from './carried.ts';

export function machineFeatures(): MachineSide[] {
  return builtins({
    gui: {
      helper: async () => {
        const h = await carriedGUIHelper();
        return h && { bytes: h.bytes, digest: h.digest };
      },
      pick: carriedGPUPick,
      encoder: carriedEncoder,
    },
  }) as MachineSide[];
}

/** The chat host's adapters, by the names of the kinds' chat specs
 * (#shared/agents/kinds.ts ADAPTERS): the Agent Client Protocol's (Kimi
 * Code, Grok), Pi RPC, Codex's app-server, and Claude Code's, which loads
 * Anthropic's Agent SDK from the instance's data directory base, where the
 * node installed it (never a part of this executable). */
export function chatAdapters(o: { base: string }): Adapters {
  return {
    [Adapter.Pi]: piAdapter(o.base),
    [Adapter.ACP]: acpAdapter(),
    [Adapter.Codex]: codexAdapter(),
    [Adapter.Claude]: claudeAdapter({ sdk: installedSdk(o.base) }),
  };
}
