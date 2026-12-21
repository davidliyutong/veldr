// The AI assistant's part of an agent's page in Settings › AI (a provider
// panel, renderer/src/ai/panels.ts): how its tasks run the agent (its isolation
// tier, kinds.ts chat.isolation), and, for an agent whose sign-in is shared
// with the user's own (opt-in, Antigravity), the switch that lets tasks use
// it at all, where the user looks for everything about that agent.
import type { ProviderPanelProps } from '@host/providerPanels';
import { SettingRow } from '@host/settingRow';
import { oneShotIsolation } from '@workspace/client-core/agents';
import { t, type MessageKey } from '@host/i18n';
import { useSettings } from '@host/settings';
import { Section } from '@workspace/ui';
import { usePluginOn } from '@host/registry';

/** The setting that lets AI tasks use opt-in subscriptions. */
export const OPT_IN = 'ai.allowOptInSubscriptions';

export function AiAgentPanel({ provider }: ProviderPanelProps) {
  const on = usePluginOn('ai');
  const def = useSettings((s) => s.defs.find((d) => d.key === OPT_IN));
  const state = useSettings((s) => s.values[OPT_IN]);
  const problems = useSettings((s) => s.problems);
  const tier = oneShotIsolation(provider.kind ?? provider.id);
  if (!on || !tier) return null;
  return (
    <Section title={t('ai.agent.title')} data-agent-ai={tier}>
      <p className="setting-desc">
        {t(`ai.isolation.${tier}` as MessageKey)} · {t(`ai.isolation.${tier}.desc` as MessageKey)}
      </p>
      {tier === 'opt_in' && def && <SettingRow d={def} state={state} problems={problems.filter((p) => p.key === OPT_IN && !p.machine)} />}
    </Section>
  );
}
