// The tables of Settings › Remote Access (users, grants, resource tags,
// devices, pairing codes and requests), each the kit's Table
// (docs/features/52-ui-components.md#selection): a filter field above it
// with how many rows it shows and the Select toggle, headers that sort by
// their column (aria-sort says which, and which way), rows selected
// together (a click selects a row, Shift takes the rows between, ⌘/Ctrl
// adds or removes one; the selection mode checks them), the selection bar's
// actions and a row's menu acting on all of them after one question, and
// the empty space's menu for the page's own actions.
import type { ReactNode } from 'react';
import { Search } from 'lucide-react';
import { accessErrorText } from '../../accessApi';
import { t } from '../../i18n';
import { usePersistentState } from '../../lib/persistentState';
import {
  disabledTriggerProps,
  runBatch,
  SelectToggle,
  Table,
  Tooltip,
  useSelectionMode,
  type DisabledReason,
  type SortDescriptor,
  type TableProps,
} from '../../ui';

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

/** rows that match query, sorted by sort's column (ties keep their order);
 * without a sort, in their own order. */
export function filterAndSort<T, K extends string>(
  rows: readonly T[],
  query: string,
  text: (row: T) => string,
  sort: Sort<NoInfer<K>> | null,
  value: Record<K, (row: T) => string | number>,
): T[] {
  const matching = rows.filter((r) => matchesFilter(text(r), query));
  if (!sort) return matching;
  const of = value[sort.key];
  const sign = sort.dir === 'asc' ? 1 : -1;
  return matching
    .map((row, i) => ({ row, i, v: of(row) }))
    .sort((a, b) => {
      const c = typeof a.v === 'number' && typeof b.v === 'number' ? a.v - b.v : collator.compare(String(a.v), String(b.v));
      return c * sign || a.i - b.i;
    })
    .map((x) => x.row);
}

/** What a table shows of its rows (useTableView). */
export interface TableView<T, K extends string> {
  query: string;
  setQuery(q: string): void;
  sort: Sort<K> | null;
  setSort(sort: Sort<K>): void;
  /** The rows the filter keeps, in the sort's order. */
  shown: T[];
  /** Every row. */
  total: number;
}

/** A table's filter and sort: what it shows of rows. Both are kept under
 * the table's `id` for its next visit: the sort in this browser, the filter
 * for this window's session (a filter met again days later would hide rows
 * without a reason in mind). A table without an initial sort shows its
 * rows in their own order until a header is pressed. */
export function useTableView<T, K extends string>(
  id: string,
  rows: readonly T[],
  initial: Sort<NoInfer<K>> | null,
  text: (row: T) => string,
  value: Record<K, (row: T) => string | number>,
): TableView<T, K> {
  const [query, setQuery] = usePersistentState(`remote.table.${id}.query`, '', { backing: 'session' });
  const [saved, setSort] = usePersistentState<Sort<K> | null>(`remote.table.${id}.sort`, initial);
  // A column the table no longer has sorts as it would at first.
  const sort: Sort<K> | null = saved && saved.key in value && (saved.dir === 'asc' || saved.dir === 'desc') ? saved : initial;
  return { query, setQuery, sort, setSort, shown: filterAndSort(rows, query, text, sort, value), total: rows.length };
}

const descriptorOf = <K extends string>(sort: Sort<K> | null): SortDescriptor | null =>
  sort ? { column: sort.key, direction: sort.dir === 'asc' ? 'ascending' : 'descending' } : null;

export interface AccessTableProps<T, K extends string> extends Omit<
  TableProps<T>,
  'items' | 'header' | 'sort' | 'defaultSort' | 'onSortChange' | 'multiple' | 'selectOnClick' | 'selectionMode' | 'empty'
> {
  /** Its name for styles and tests (data-table). */
  id: string;
  view: TableView<T, K>;
  /** What the filter filters ("Filter users"). */
  filterLabel: string;
}

/** A table of the page: the kit's Table over what view shows, its filter
 * and Select toggle above it, rows selected together. Columns of view's
 * values sort (sortable: the view sorts them). */
export function AccessTable<T, K extends string>({ id, view, filterLabel, ...table }: AccessTableProps<T, K>) {
  const mode = useSelectionMode();
  return (
    <div className="access-table" data-table={id}>
      {/* Above the table, not in its header: the filter stays while the
          selection bar shows. */}
      <TableFilter
        query={view.query}
        onQuery={view.setQuery}
        label={filterLabel}
        shown={view.shown.length}
        total={view.total}
        end={<SelectToggle mode={mode} />}
      />
      <Table<T>
        {...table}
        items={view.shown}
        multiple
        selectOnClick
        selectionMode={mode}
        sort={descriptorOf(view.sort)}
        onSortChange={(s) => view.setSort({ key: s.column as K, dir: s.direction === 'ascending' ? 'asc' : 'desc' })}
        empty={view.query ? t('access.table.noMatch', { query: view.query }) : undefined}
      />
    </div>
  );
}

/** The field that filters a table, how many rows it shows of all, and the
 * controls after it (the Select toggle): one line, never wrapped. */
export function TableFilter({
  query,
  onQuery,
  label,
  shown,
  total,
  end,
}: {
  query: string;
  onQuery(q: string): void;
  /** What it filters ("Filter users"). */
  label: string;
  shown: number;
  total: number;
  end?: ReactNode;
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
        <span className="muted small access-shown" data-shown={shown}>
          {t('remote.count', { n: shown, max: total })}
        </span>
      )}
      {end && <span className="access-toolbar-end">{end}</span>}
    </div>
  );
}

/** A text button of a table (the selection bar's, a row's decision): it
 * says why when it cannot act. */
export function TableButton({
  label,
  onPress,
  primary,
  danger,
  icon,
  reason,
  action,
}: {
  label: string;
  onPress(): void;
  primary?: boolean;
  danger?: boolean;
  icon?: ReactNode;
  /** Why it cannot act now. */
  reason?: DisabledReason;
  /** Its data-action (tests, e2e). */
  action?: string;
}) {
  return (
    <Tooltip disabledReason={reason}>
      <button
        type="button"
        className={['sm', primary && 'primary', danger && 'danger'].filter(Boolean).join(' ')}
        data-action={action}
        onClick={onPress}
        {...disabledTriggerProps(reason)}
      >
        {icon}
        {icon ? ' ' : null}
        {label}
      </button>
    </Tooltip>
  );
}

/** Why a change cannot be made now: the database is read only (its words),
 * or another change runs. */
export function changeReason(readOnly: string | false, busy: boolean): DisabledReason | undefined {
  if (readOnly) return { text: readOnly };
  return busy ? 'running' : undefined;
}
