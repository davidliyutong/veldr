import type { PluginSettingsLayoutProps } from '@host/contributions';
import { usePluginOn } from '@host/registry';
import { PriceTable } from './PriceTable';

export function PricingSettingsPage({ defs, rows, lead, machine }: PluginSettingsLayoutProps) {
  const enabled = usePluginOn('pricing');
  return (
    <>
      {lead}
      {enabled && !machine && <PriceTable />}
      {rows(defs)}
    </>
  );
}
