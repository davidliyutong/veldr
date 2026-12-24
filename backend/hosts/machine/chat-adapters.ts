// The chat host's adapters, separated from features.ts so chathost.ts and
// standalone chat-host.mjs do not pull in all other machine plugins.
import { Adapter } from '#shared/agents/kinds.ts';
import type { Adapters } from '../../../plugins/chat/machine/adapter.ts';
import { acpAdapter } from '../../../plugins/chat/machine/acp/adapter.ts';
import { claudeAdapter } from '../../../plugins/chat/machine/claude/adapter.ts';
import { codexAdapter } from '../../../plugins/chat/machine/codex/adapter.ts';
import { piAdapter } from '../../../plugins/chat/machine/pi/adapter.ts';
import { installedSdk } from './sdk.ts';

/** The chat host's adapters, by the names of the kinds' chat specs
 * (#shared/agents/kinds.ts ADAPTERS): the Agent Client Protocol's (Kimi
 * Code, Grok, Antigravity), Pi RPC, Codex's app-server, and Claude Code's,
 * which loads Anthropic's Agent SDK from the instance's data directory base
 * (never bundled into any executable or chat-host.mjs). */
export function chatAdapters(o: { base: string }): Adapters {
  return {
    [Adapter.Pi]: piAdapter(o.base),
    [Adapter.ACP]: acpAdapter(),
    [Adapter.Codex]: codexAdapter(),
    [Adapter.Claude]: claudeAdapter({ sdk: installedSdk(o.base) }),
  };
}
