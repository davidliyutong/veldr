// Whether a connected machine can start an agent, as the chats learned it
// (the agents each ready machine said it can start, state.ts): the status
// the chat plugin puts on the agent's row in Settings › AI's list of
// providers (ai/panels.ts rowStatus). Only what the machines said counts:
// an agent that no machine that answered has is on no connected machine,
// drawn neutral (a fact, not a failure); nothing is drawn while no machine
// answered, or once one has it.
import { useShallow } from 'zustand/react/shallow';
import type { ProviderPanelProps } from '@host/providerPanels';
import { chatAdapter } from '@workspace/client-core/agents';
import { t } from '@host/i18n';
import { useStore } from '@host/windowState';
import { StatusBadge } from '@workspace/ui';
import { usePluginOn } from '@host/registry';
import type { AgentStatus } from '@workspace/conversation/wire';
import { useChats } from './state';

/** Where an agent is, by what the ready machines said: on one of them, on
 * none of those that answered, or not known (none answered). */
export type Reach = 'some' | 'none' | 'unknown';

export function agentReach(
  kind: string,
  ready: readonly string[],
  agents: Readonly<Record<string, { list: readonly AgentStatus[] }>>,
): Reach {
  const asked = ready.filter((m) => agents[m]);
  if (asked.some((m) => agents[m]!.list.some((a) => a.kind === kind && a.available))) return 'some';
  return asked.length > 0 ? 'none' : 'unknown';
}

export function ChatAgentReach({ provider }: ProviderPanelProps) {
  const kind = provider.kind ?? provider.id;
  const chatOn = usePluginOn('chat');
  const ready = useStore(useShallow((s) => s.order.filter((id) => s.machines[id]?.status === 'ready')));
  const agents = useChats((s) => s.agents);
  if (!chatOn || !chatAdapter(kind) || agentReach(kind, ready, agents) !== 'none') return null;
  return (
    <StatusBadge status="unavailable" title={t('chat.agent.installedNowhere')} data-agent-reach={kind}>
      {t('chat.agent.nowhere')}
    </StatusBadge>
  );
}
