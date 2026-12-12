// The bar of a list's selection, in the place of its header's second row
// (docs/features/52-ui-components.md#selection): Select all with its name
// (checked when every row shown is, mixed while only some are), how many
// rows are selected, the actions on them, and Done (in the selection mode,
// which it ends) or Clear. Select all lives here only. A press on it does
// not count as a press outside the list (ui/useSelection.ts). It is one
// line (the kit's ActionBar): the actions that do not fit fold into its
// "⋯", Select all, the count and Done staying.
import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { t } from '../i18n/kit';
import { ActionBar, PINNED, type ActionBarItem } from './ActionBar';
import { IconButton } from './IconButton';

export function SelectionBar({
  count,
  total,
  onSelectAll,
  onClear,
  onDone,
  actions,
  children,
  className,
}: {
  /** Rows selected. */
  count: number;
  /** Rows shown; with onSelectAll, for the box's state. */
  total?: number;
  /** Selects every row shown (true) or none. */
  onSelectAll?: (all: boolean) => void;
  /** Clears the selection: a button while rows are selected, unless the
   * bar has Done. */
  onClear?: () => void;
  /** Ends the selection mode: the bar shows while it is on, even with
   * nothing selected. */
  onDone?: () => void;
  /** The actions on the selection, shown while rows are selected: items
   * of the bar, each folding by its priority. */
  actions?: readonly ActionBarItem[];
  /** Actions drawn by the caller, after those: they fold together, each
   * button by its name. */
  children?: ReactNode;
  className?: string;
}) {
  const box = useRef<HTMLInputElement>(null);
  const all = total !== undefined && total > 0 && count >= total;
  useEffect(() => {
    if (box.current) box.current.indeterminate = count > 0 && !all;
  }, [count, all]);
  if (!count && !onSelectAll && !onDone) return null;
  const items: ActionBarItem[] = [];
  if (onSelectAll) {
    items.push({
      id: 'selection.all',
      kind: 'custom',
      label: t('ui.selection.all'),
      priority: PINNED,
      render: () => (
        <label className="ui-selection-all">
          <input
            ref={box}
            type="checkbox"
            checked={all}
            disabled={!total}
            onChange={(e) => onSelectAll(e.target.checked)}
            data-select-all=""
          />
          <span>{t('ui.selection.all')}</span>
        </label>
      ),
    });
  }
  if (count > 0 || onDone) {
    items.push({
      id: 'selection.count',
      kind: 'custom',
      label: t('ui.selection.count', { n: count }),
      priority: PINNED,
      render: () => (
        <span className="ui-selection-count" aria-live="polite">
          {t('ui.selection.count', { n: count })}
        </span>
      ),
    });
  }
  if (count > 0) {
    if (actions) items.push(...actions);
    if (children) {
      items.push({
        id: 'selection.actions',
        kind: 'custom',
        label: t('ui.selection.actions'),
        render: () => <span className="ui-selection-actions">{children}</span>,
      });
    }
  }
  const end = onDone ? (
    <button type="button" className="sm" onClick={onDone} data-selection-done="">
      {t('ui.selection.done')}
    </button>
  ) : count > 0 && onClear ? (
    <IconButton icon={X} label={t('ui.selection.clear')} onPress={onClear} />
  ) : undefined;
  return (
    <div className={['ui-selection-bar', className].filter(Boolean).join(' ')} data-selection-keep="">
      <ActionBar label={t('ui.selection.actions')} items={items} end={end} />
    </div>
  );
}
