// The machine a panel acts on (docs/features/52-ui-components.md#panels):
// the kit's ScopeSelector over the hub's machines, in the third row of the
// panel's header. Following, it acts on the pane's machine (the machine
// shown, for the sidebar's panel); pinned, on the one chosen, each panel
// instance its own (workbench/panelScope.ts).
import { useMemo } from 'react';
import { t } from '../i18n';
import { machineStatusLabel } from '../lib/machine';
import type { PanelScope } from '../workbench/panelScope';
import { useStore } from '../state/store';
import { ScopeSelector, type DropdownItem } from '@workspace/ui';

export function MachineScope({ scope }: { scope: PanelScope }) {
  const order = useStore((s) => s.order);
  const machines = useStore((s) => s.machines);
  const items = useMemo<DropdownItem[]>(
    () =>
      order.flatMap((id) => {
        const x = machines[id];
        return x ? [{ value: x.id, label: x.label, description: machineStatusLabel(x), keywords: x.id }] : [];
      }),
    [order, machines],
  );
  return (
    <ScopeSelector<string>
      options={items}
      pinned={scope.following ? undefined : scope.pinned?.m}
      followed={scope.followed.m}
      label={t('ui.scope.machine')}
      onChange={(m) => scope.pin(m ? { m } : undefined)}
    />
  );
}
