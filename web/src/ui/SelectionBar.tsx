// The bar of a list's selection: how many rows are selected, what can be
// done with them, and Clear. With onSelectAll it starts with a box that
// selects every row shown (mixed while only some are). A press on it does
// not count as a press outside the list (ui/useSelection.ts).
import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { t } from '../i18n';

export function SelectionBar({
  count,
  total,
  onSelectAll,
  onClear,
  children,
  className,
}: {
  /** Rows selected. */
  count: number;
  /** Rows shown; with onSelectAll, for the box's state. */
  total?: number;
  /** Selects every row shown (true) or none. */
  onSelectAll?: (all: boolean) => void;
  onClear: () => void;
  /** The actions on the selection. */
  children?: ReactNode;
  className?: string;
}) {
  const box = useRef<HTMLInputElement>(null);
  const all = total !== undefined && total > 0 && count >= total;
  useEffect(() => {
    if (box.current) box.current.indeterminate = count > 0 && !all;
  }, [count, all]);
  if (!count && !onSelectAll) return null;
  return (
    <div
      className={['ui-selection-bar', className].filter(Boolean).join(' ')}
      role="toolbar"
      aria-label={t('ui.selection.actions')}
      data-selection-keep=""
    >
      {onSelectAll && (
        <input
          ref={box}
          type="checkbox"
          checked={all}
          disabled={!total}
          aria-label={t('ui.selection.all')}
          title={t('ui.selection.all')}
          onChange={(e) => onSelectAll(e.target.checked)}
        />
      )}
      {count > 0 && (
        <>
          <span className="ui-selection-count" aria-live="polite">
            {t('ui.selection.count', { n: count })}
          </span>
          <span className="ui-selection-actions">{children}</span>
          <button type="button" className="icon sm" title={t('ui.selection.clear')} aria-label={t('ui.selection.clear')} onClick={onClear}>
            <X size={14} />
          </button>
        </>
      )}
    </div>
  );
}
