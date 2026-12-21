// What the vault panel's tabs share.
import { t } from '@host/i18n';
import type { DropdownItem } from '@workspace/ui';
import type { MachineState } from '@host/machine';

/** The machines to choose from: the hub's, with their state, and any
 * chosen one it no longer has (by its id). */
export function machineItems(
  order: string[],
  machines: Record<string, MachineState | undefined>,
  picked: readonly string[] = [],
): DropdownItem[] {
  const items: DropdownItem[] = order.map((m) => ({
    value: m,
    label: machines[m]?.label ?? m,
    icon: <span className={`mstatus ms-${machines[m]?.status ?? 'idle'}`} />,
    description: machines[m]?.kind === 'local' ? t('vault.thisComputer') : undefined,
    keywords: m,
  }));
  for (const m of picked) if (!order.includes(m)) items.push({ value: m, label: m });
  return items;
}
