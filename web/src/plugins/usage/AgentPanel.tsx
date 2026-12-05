// The AI usage plugin's part of an agent's page in Settings › AI (a
// provider panel, web/src/ai/panels.ts): whether AI usage reads the
// agent's subscription, and how (the provider's own options), the same
// rows its page under AI Usage shows.
import type { ProviderPanelProps } from '../../ai/panels';
import { SettingRow } from '../../components/settings/SettingRow';
import { usageProvider } from '../../conversation/kinds';
import { t } from '../../i18n';
import { useSettings } from '../../settings';
import { Section } from '../../ui';
import { usePluginOn } from '../registry';
import { providerPages } from './SettingsPage';

export function UsageAgentPanel({ provider, viewOnly }: ProviderPanelProps) {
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
        <SettingRow
          key={d.key}
          d={d}
          state={values[d.key]}
          problems={problems.filter((p) => p.key === d.key && !p.machine)}
          viewOnly={viewOnly}
        />
      ))}
    </Section>
  );
}
