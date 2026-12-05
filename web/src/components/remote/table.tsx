// The tables of Settings › Remote Access (users, grants, resource tags,
// devices): a filter field above each, and headers that sort by their
// column (aria-sort says which, and which way).
import { useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, Search } from 'lucide-react';
import { t } from '../../i18n';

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

/** A table's filter and sort: what it shows of rows. */
export function useTableView<T, K extends string>(
  rows: readonly T[],
  initial: Sort<NoInfer<K>>,
  text: (row: T) => string,
  value: Record<K, (row: T) => string | number>,
) {
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<Sort<K>>(initial);
  const toggle = (key: K) => setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' }));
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
