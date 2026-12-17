// The Model Pricing plugin's page in Settings (PluginSettingsDef.layout):
// renders the plugin switch, custom prices editor and update settings rows,
// and the signed price publications card when enabled in user scope.
import type { PluginSettingsLayoutProps } from '@host/contributions';
import { usePluginOn } from '@host/registry';
import { PublicationsCard } from './PublicationsCard';

export function PricingSettingsPage({ defs, rows, lead, machine }: PluginSettingsLayoutProps) {
  const enabled = usePluginOn('pricing');
  return (
    <>
      {lead}
      {rows(defs)}
      {enabled && !machine && <PublicationsCard />}
    </>
  );
}
