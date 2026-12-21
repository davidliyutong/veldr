// The AI usage plugin's part of an agent's page in Settings › AI (a
// provider panel, renderer/src/ai/panels.ts): whether AI usage reads the
// agent's subscription, and how (the provider's own options), the same
// rows its page under AI Usage shows.
import type { ProviderPanelProps } from '@host/providerPanels';
import { SettingRow } from '@host/settingRow';
import { usageProvider } from '@workspace/client-core/agents';
import { t } from '@host/i18n';
import { useSettings } from '@host/settings';
import { Section } from '@workspace/ui';
import { usePluginOn } from '@host/registry';
import { providerPages } from './SettingsPage';

export function UsageAgentPanel({ provider }: ProviderPanelProps) {
  const on = usePluginOn('usage');
  const values = useSettings((s) => s.values);
  const defs = useSettings((s) => s.defs);
  const problems = useSettings((s) => s.problems);
  const id = usageProvider(provider.kind ?? provider.id);
  const page = id ? providerPages(defs.filter((d) => d.section === 'usage')).find((p) => p.id === id) : undefined;
  if (!on || !page) return null;
  return (
    <Section title={t('usage.agent.title')} data-agent-usage={id}>
      {page.defs.map((d) => (
        <SettingRow key={d.key} d={d} state={values[d.key]} problems={problems.filter((p) => p.key === d.key && !p.machine)} />
      ))}
    </Section>
  );
}
