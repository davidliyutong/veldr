// The rows' filters: a column, an operator and a value make one, shown
// after the fields as a chip that removes it; the database applies them
// all (AND), each value bound as a parameter. The bar is one line that
// never wraps: the chips that do not fit go behind "+N conditions", whose
// menu lists them (a press removes one) with Clear All, so the grid below
// keeps its place however many filters there are.
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { ListFilter, X } from 'lucide-react';
import { openMenuAt, type MenuEntry } from '@workspace/ui/contextMenu';
import { t } from '@host/i18n';
import { IconButton, Select } from '@workspace/ui';
import { IconButtonSize } from '@workspace/ui/IconButton';
import { FILTER_OPS, FilterOp, needsValue, parseCellInput, valueToInput, type DbColumn, type DbEngine, type RowFilter } from './api';

/** A filter as one line of text ("name = Alice"). */
export function filterText(f: RowFilter): string {
  return [f.column, t(`databases.filter.op.${f.op}`), ...(needsValue(f.op) ? [valueToInput(f.value)] : [])].join(' ');
}

/** How many chips of these widths fit in avail, the "+N" button (more
 * wide) taking its place when some do not; all of them when they fit. */
export function chipsShown(widths: readonly number[], avail: number, more: number, gap: number): number {
  const total = widths.reduce((a, w) => a + w + gap, 0);
  if (total <= avail) return widths.length;
  let used = more + gap;
  let n = 0;
  for (const w of widths) {
    if (used + w + gap > avail) break;
    used += w + gap;
    n++;
  }
  return n;
}

export function FilterBar({
  columns,
  engine,
  filters,
  onAdd,
  onInvalid,
  onRemove,
  onClear,
}: {
  columns: readonly DbColumn[];
  engine: DbEngine;
  filters: readonly RowFilter[];
  onAdd(f: RowFilter): void;
  onInvalid(error: unknown): void;
  onRemove(index: number): void;
  onClear(): void;
}) {
  const [picked, setColumn] = useState('');
  const [op, setOp] = useState<FilterOp>(FilterOp.Eq);
  const [value, setValue] = useState('');
  // The column picked while the table has it, else its first.
  const column = columns.some((c) => c.name === picked) ? picked : (columns[0]?.name ?? '');
  const add = (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!column) return;
    const type = columns.find((c) => c.name === column)?.type ?? 'text';
    let filter: RowFilter;
    try {
      filter = { column, op, ...(needsValue(op) ? { value: parseCellInput(value, type, false, engine) } : {}) };
    } catch (error) {
      onInvalid(error);
      return;
    }
    onAdd(filter);
    setValue('');
  };

  // The chips that fit: measured from a hidden copy of every chip, again
  // whenever the place or the filters change.
  const place = useRef<HTMLDivElement>(null);
  const ghosts = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(filters.length);
  const measure = useCallback(() => {
    const room = place.current;
    const copy = ghosts.current;
    if (!room || !copy) return;
    const avail = room.getBoundingClientRect().width;
    const chips = [...copy.querySelectorAll<HTMLElement>('[data-chip]')].map((c) => c.getBoundingClientRect().width);
    const more = copy.querySelector<HTMLElement>('[data-chip-more]')?.getBoundingClientRect().width ?? 0;
    const gap = parseFloat(getComputedStyle(room).columnGap) || 0;
    // Unmeasured (no layout): every chip.
    setShown(avail > 0 ? chipsShown(chips, avail, more, gap) : chips.length);
  }, []);
  useLayoutEffect(measure, [measure, filters]);
  useLayoutEffect(() => {
    const room = place.current;
    if (!room || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(room);
    return () => ro.disconnect();
  }, [measure]);

  const hidden = filters.length - Math.min(shown, filters.length);
  const moreMenu = (): MenuEntry[] => [
    ...filters.slice(filters.length - hidden).map((f, i) => ({
      label: t('databases.filter.removeNamed', { filter: filterText(f) }),
      icon: <X />,
      run: () => onRemove(filters.length - hidden + i),
    })),
    'sep' as const,
    { label: t('databases.filter.clear'), run: onClear },
  ];

  const chip = (f: RowFilter, i: number, ghost = false) => (
    <span key={`${f.column}:${f.op}:${i}`} className="db-chip" data-chip={ghost ? '' : undefined}>
      <b>{f.column}</b>
      <span className="db-chip-op">{t(`databases.filter.op.${f.op}`)}</span>
      {needsValue(f.op) && <span className="db-chip-value">{valueToInput(f.value)}</span>}
      {ghost ? (
        <span className="db-chip-x" />
      ) : (
        <IconButton icon={X} label={t('databases.filter.removeNamed', { filter: filterText(f) })} onPress={() => onRemove(i)} />
      )}
    </span>
  );
  const moreLabel = (n: number) => t('databases.filter.more', { n });

  return (
    <form className="db-filter-bar" aria-label={t('databases.filter.label')} onSubmit={add}>
      <ListFilter className="db-filter-icon" aria-hidden />
      <Select
        className="db-filter-column"
        aria-label={t('databases.filter.column')}
        value={column || undefined}
        items={columns.map((c) => ({ value: c.name, label: c.name }))}
        onChange={setColumn}
      />
      <Select<FilterOp>
        className="db-filter-op"
        aria-label={t('databases.filter.op')}
        value={op}
        items={FILTER_OPS.map((o) => ({ value: o, label: t(`databases.filter.op.${o}`) }))}
        onChange={setOp}
      />
      {needsValue(op) && (
        <input
          className="input db-filter-value"
          spellCheck={false}
          aria-label={t('databases.filter.value')}
          placeholder={t('databases.filter.value')}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
      )}
      <button type="submit" className="sm" disabled={!column}>
        {t('databases.filter.add')}
      </button>
      <IconButtonSize.Provider value="sm">
        <div ref={place} className="db-chips" role="list" aria-label={t('databases.filter.applied')}>
          {filters.slice(0, filters.length - hidden).map((f, i) => (
            <span key={`${f.column}:${f.op}:${i}`} role="listitem" className="db-chip-item">
              {chip(f, i)}
            </span>
          ))}
          {hidden > 0 && (
            <button
              type="button"
              className="db-chip-more"
              aria-haspopup="menu"
              data-filters-more=""
              onClick={(e) => openMenuAt(e.currentTarget, moreMenu())}
            >
              {moreLabel(hidden)}
            </button>
          )}
          {/* Every chip in full, hidden, for measuring what fits. */}
          <div ref={ghosts} className="db-chips-measure" aria-hidden>
            {filters.map((f, i) => chip(f, i, true))}
            <span className="db-chip-more" data-chip-more="">
              {moreLabel(filters.length)}
            </span>
          </div>
        </div>
      </IconButtonSize.Provider>
      {filters.length > 0 && (
        <button type="button" className="ghost sm" onClick={onClear}>
          {t('databases.filter.clear')}
        </button>
      )}
    </form>
  );
}
