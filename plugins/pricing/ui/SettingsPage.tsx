import type { PluginSettingsLayoutProps } from '@host/contributions';
import { usePluginOn } from '@host/registry';
import { RefreshPrices } from './RefreshPrices';

export function PricingSettingsPage({ defs, rows, lead, machine }: PluginSettingsLayoutProps) {
  const enabled = usePluginOn('pricing');
  return (
    <>
      {lead}
      {rows(defs)}
      {enabled && !machine && <RefreshPrices />}
    </>
  );
}
