import type { ReactNode } from 'react';
import { useProviderPanels, type ProviderPanelProps } from '@host/providerPanels';
import { PluginBoundary } from '@host/pluginBoundary';
import { t } from '@host/i18n';
import { usePluginList } from '@host/registry';

// A disabled feature can still explain its state in Settings. A removed
// owner has no panel and cannot suppress the catalog's own models.
export function ProviderPanels({ compact = false, children, ...props }: ProviderPanelProps & { compact?: boolean; children?: ReactNode }) {
  const plugins = usePluginList((s) => s.list);
  const list = useProviderPanels((s) => s.list);
  let replaces = false;
  const nodes: ReactNode[] = [];
  for (const panel of list) {
    if (panel.type !== props.provider.type) continue;
    const Component = compact ? panel.rowStatus : panel.component;
    if (!Component) continue;
    const owner = panel.owner ? plugins.find((p) => p.id === panel.owner) : undefined;
    if (panel.owner && !owner) continue;
    if (panel.replacesModels) replaces = true;
    nodes.push(
      <PluginBoundary
        key={panel.registration}
        plugin={owner ? t(owner.title) : panel.id}
        pluginId={panel.owner}
        compact={compact}
        resetKey={props.provider.id}
      >
        <Component {...props} />
      </PluginBoundary>,
    );
  }
  if (!replaces && children) nodes.push(children);
  return nodes;
}
