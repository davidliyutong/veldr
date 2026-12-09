// The tables of Settings › Remote Access (users, grants, resource tags,
// devices): a filter field above each, and headers that sort by their
// column (aria-sort says which, and which way). Rows of the users, grants,
// devices, pairing codes and requests are selected together the app's way
// (docs/features/52-ui-components.md#selection): a click on a row selects
// it, Shift takes the rows between, ⌘/Ctrl adds or removes one; the bar
// above the table and a row's menu act on all of them, asking once.
import type { ReactNode } from 'react';
import { usePersistentState } from '../../lib/persistentState';
import { ArrowDown, ArrowUp, ArrowUpDown, Search } from 'lucide-react';
import { accessErrorText } from '../../accessApi';
import { t } from '../../i18n';
import { runBatch, SelectionBar, type ListSelection } from '../../ui';

/** Where a click on a row is the control's, not the row's. */
const CONTROLS = 'button, input, select, textarea, a[href], [role="button"], [role="combobox"], [role="switch"], [contenteditable="true"]';

/** What a row of a table selected together carries: its id, whether it is
 * selected, and its click, which selects it (with ⌘/Ctrl or Shift, several)
 * unless it was on one of the row's controls. */
export function selectableRow(sel: ListSelection, id: string) {
  const picked = sel.isSelected(id);
  const onControl = (e: React.MouseEvent) => !!(e.target as HTMLElement).closest(CONTROLS);
  return {
    'data-sel-id': id,
    'aria-selected': picked,
    className: picked ? 'picked' : undefined,
    // Shift on a row selects rows, not the text between.
    onMouseDown: (e: React.MouseEvent) => {
      if (e.shiftKey && !onControl(e)) e.preventDefault();
    },
    onClick: (e: React.MouseEvent) => {
      if (!onControl(e)) sel.click(e, id);
    },
  };
}

/** A table whose rows are selected together: the bar of several above it
 * (how many, the actions, Clear), and the element that takes the keys
 * (Escape, ⌘/Ctrl+A, Delete). */
export function SelectableTable({
  sel,
  actions,
  children,
}: {
  sel: ListSelection;
  /** The bar's buttons, shown while several rows are selected. */
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      className="access-table-wrap"
      {...sel.listProps}
      // A key a control of a row took (a picker opening on ↓) is not the table's.
      onKeyDown={(e) => !e.isDefaultPrevented() && sel.listProps.onKeyDown(e)}
    >
      {sel.count > 1 && (
        <SelectionBar count={sel.count} onClear={sel.clear} className="access-selection">
          {actions}
        </SelectionBar>
      )}
      {children}
    </div>
  );
}

/** A few names and how many more ("a, b, c and 2 more"), for a question. */
export function namesOf(names: readonly string[], shown = 5): string {
  const list = names.slice(0, shown).join(', ');
  return names.length > shown ? t('access.batch.andMore', { list, n: names.length - shown }) : list;
}

/** Runs a change of the access API on each item, a few at a time, and says
 * the outcome once: none, or how many of how many failed and why (the
 * first failure's code, in words). Reloads when any went through. */
export async function eachAccess<T>(
  items: readonly T[],
  op: (item: T) => Promise<{ ok: true } | { ok: false; error: string }>,
  changed: { onError(msg: string | undefined): void; onChanged(): void },
): Promise<void> {
  const res = await runBatch(items, async (item) => {
    const r = await op(item);
    if (!r.ok) throw new AccessFailure(r.error);
  });
  const first = res.failed[0]?.error;
  changed.onError(
    first
      ? t('access.batch.failed', {
          n: res.failed.length,
          total: items.length,
          error: first instanceof AccessFailure ? accessErrorText(first.code) : String(first),
        })
      : undefined,
  );
  if (res.done.length) changed.onChanged();
}

class AccessFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export type SortDir = 'asc' | 'desc';
export interface Sort<K extends string> {
  key: K;
  dir: SortDir;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Whether every word of query is in text, case aside. */
export function matchesFilter(text: string, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hay = text.toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** rows that match query, sorted by sort's column (ties keep their order). */
export function filterAndSort<T, K extends string>(
  rows: readonly T[],
  query: string,
  text: (row: T) => string,
  sort: Sort<NoInfer<K>>,
  value: Record<K, (row: T) => string | number>,
): T[] {
  const of = value[sort.key];
  const sign = sort.dir === 'asc' ? 1 : -1;
  return rows
    .filter((r) => matchesFilter(text(r), query))
    .map((row, i) => ({ row, i, v: of(row) }))
    .sort((a, b) => {
      const c = typeof a.v === 'number' && typeof b.v === 'number' ? a.v - b.v : collator.compare(String(a.v), String(b.v));
      return c * sign || a.i - b.i;
    })
    .map((x) => x.row);
}

/** A table's filter and sort: what it shows of rows. Both are kept under
 * the table's `id` for its next visit: the sort in this browser, the filter
 * for this window's session (a filter met again days later would hide rows
 * without a reason in mind). */
export function useTableView<T, K extends string>(
  id: string,
  rows: readonly T[],
  initial: Sort<NoInfer<K>>,
  text: (row: T) => string,
  value: Record<K, (row: T) => string | number>,
) {
  const [query, setQuery] = usePersistentState(`remote.table.${id}.query`, '', { backing: 'session' });
  const [saved, setSort] = usePersistentState<Sort<K>>(`remote.table.${id}.sort`, initial);
  // A column the table no longer has sorts as it would at first.
  const sort: Sort<K> = saved && saved.key in value && (saved.dir === 'asc' || saved.dir === 'desc') ? saved : initial;
  const toggle = (key: K) => setSort(sort.key === key ? { key, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' });
  return { query, setQuery, sort, toggle, shown: filterAndSort(rows, query, text, sort, value) };
}

/** A column's header that sorts the table by it. */
export function SortHeader<K extends string>({
  column,
  label,
  sort,
  onSort,
}: {
  column: K;
  label: string;
  sort: Sort<K>;
  onSort(column: K): void;
}) {
  const dir = sort.key === column ? sort.dir : undefined;
  const Icon = dir === 'asc' ? ArrowUp : dir === 'desc' ? ArrowDown : ArrowUpDown;
  return (
    <th aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'} data-sort={column}>
      <button type="button" className="access-sort" title={t('access.table.sortBy', { column: label })} onClick={() => onSort(column)}>
        {label}
        <Icon aria-hidden className={dir ? 'access-sort-on' : 'access-sort-off'} />
      </button>
    </th>
  );
}

/** The field that filters a table, and how many rows it shows of all. */
export function TableFilter({
  query,
  onQuery,
  label,
  shown,
  total,
}: {
  query: string;
  onQuery(q: string): void;
  /** What it filters ("Filter users"). */
  label: string;
  shown: number;
  total: number;
}) {
  return (
    <div className="access-toolbar">
      <label className="access-filter">
        <Search aria-hidden />
        <input
          type="search"
          value={query}
          placeholder={label}
          aria-label={label}
          spellCheck={false}
          onChange={(e) => onQuery(e.target.value)}
          onKeyDown={(e) => {
            // Escape clears the filter and goes no further (the settings' search keeps its query).
            if (e.key === 'Escape' && query) {
              e.stopPropagation();
              e.nativeEvent.stopImmediatePropagation();
              onQuery('');
            }
          }}
        />
      </label>
      {query && (
        <span className="muted small" data-shown={shown}>
          {t('remote.count', { n: shown, max: total })}
        </span>
      )}
    </div>
  );
}

/** What a filtered table shows when nothing matches. */
export function NoMatch({ query }: { query: string }) {
  return <p className="muted small">{t('access.table.noMatch', { query })}</p>;
}
