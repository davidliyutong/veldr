import type { ReactNode } from 'react';
import { SelectionBar, useSelection } from '@workspace/ui';
import { maxPackageSelection, type InstalledPackage } from '@workspace/hub-contract/plugins';
import { t } from '../../i18n';
import { installedSelection, type PackageManager } from './packageManager';

// A refresh, filter or pending update must never transfer a checkbox to
// a different release. The kit prunes keys that leave the visible list.
export function usePackageSelection<T extends { id: string }>(rows: T[], keyOf: (row: T) => string, locked: boolean) {
  const items = new Map(rows.map((p) => [keyOf(p), p]));
  const ids = [...items.keys()];
  const selection = useSelection({ ids, keepOutside: true });
  const selected = selection.selected.map((key) => items.get(key)!);
  const unique = new Set(rows.map((p) => p.id)).size === ids.length;
  const canSelectAll = unique && ids.length > 0 && ids.length <= maxPackageSelection;
  function checkbox(item: T, label: string) {
    const key = keyOf(item);
    if (!items.has(key)) return null;
    const checked = selection.isSelected(key);
    return (
      <input
        type="checkbox"
        aria-label={t('plugins.market.select', { plugin: label })}
        checked={checked}
        disabled={locked || (!checked && selected.length >= maxPackageSelection)}
        onChange={() => {
          const others = selected.filter((p) => p.id !== item.id);
          selection.set({ selection: (checked ? others : [...others, item]).map(keyOf) });
        }}
      />
    );
  }
  function bar(action: ReactNode) {
    return (
      <>
        <SelectionBar
          className="package-selection"
          count={selected.length}
          total={ids.length}
          onSelectAll={canSelectAll ? (all) => (all ? selection.selectAll() : selection.clear()) : undefined}
          onClear={selection.clear}
        >
          {action}
        </SelectionBar>
        {selected.length === maxPackageSelection && <p className="muted small">{t('plugins.market.limit', { n: maxPackageSelection })}</p>}
      </>
    );
  }
  return { selected, checkbox, bar, clear: selection.clear };
}

const removalKey = (pack: InstalledPackage) => JSON.stringify(installedSelection(pack));
export function useRemovalSelection(manager: PackageManager, rows: InstalledPackage[]) {
  const locked = manager.busy || manager.failed;
  const choices = usePackageSelection(
    manager.data?.snapshot.canChange ? rows.filter((p) => p.pending !== 'remove') : [],
    removalKey,
    locked,
  );
  const ids = new Set(choices.selected.map((p) => p.id));
  const remaining = new Set(choices.selected.flatMap((p) => p.requiredBy ?? []).filter((id) => !ids.has(id)));
  const [first, ...others] = choices.selected;
  return {
    ...choices,
    bar: (
      <>
        {choices.bar(
          first && (
            <button
              type="button"
              className="sm danger"
              data-uninstall-selected=""
              disabled={locked || !!remaining.size}
              onClick={() => manager.uninstall(first, others)}
            >
              {t('plugins.market.remove', { n: ids.size })}
            </button>
          ),
        )}
        {!!remaining.size && (
          <p role="status" className="small callout warning">
            {t('plugins.market.blocked', { plugins: [...remaining].join(', ') })}
          </p>
        )}
      </>
    ),
  };
}
