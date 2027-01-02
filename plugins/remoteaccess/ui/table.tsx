import { confirmDialog } from '@workspace/ui/dialogState';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Search } from 'lucide-react';
import { accessErrorText, type ApiResult } from './accessApi';
import { t } from '@host/i18n';
import { confirmWork } from '@host/workOwner';
import { restoreRecord, usePersistentState } from '@workspace/ui/persistentState';
import { remoteWork, useRemoteWork } from './work';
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
} from '@workspace/ui';

/** A few names and how many more ("a, b, c and 2 more"), for a question. */
export function namesOf(names: readonly string[], shown = 5): string {
  const list = names.slice(0, shown).join(', ');
  return names.length > shown ? t('access.batch.andMore', { list, n: names.length - shown }) : list;
}

export function confirmPairing(devices: readonly { device: string; key: string }[], signal?: AbortSignal) {
  const n = devices.length;
  if (n === 1) {
    const device = devices[0]!;
    return confirmDialog(
      {
        title: t('access.pairing.approveTitle', device),
        message: t('access.pairing.approveConfirm', device),
        confirm: t('remote.pair.approve'),
      },
      signal,
    );
  }
  return confirmDialog(
    {
      title: t('remote.pair.approveNTitle', { n }),
      message: t('remote.pair.approveNMessage', { n, names: namesOf(devices.map((d) => t('remote.pair.deviceFor', d))) }),
      confirm: t('remote.pair.approveNConfirm', { n }),
    },
    signal,
  );
}

/** A row and a selection use the same operation. Reload once, even on partial
 * success; switching sub-tabs or closing Settings never drops errors or skips
 * the reload. */
export function useTableChanges(
  workKey: string,
  onError: (msg: string | undefined) => void,
  onChanged: () => void,
  readOnly: string | false = false,
) {
  const workState = useRemoteWork(workKey);
  const [confirming, setConfirming] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const busy = confirming || workState?.kind === 'running';
  const reason: DisabledReason | undefined = readOnly ? { text: readOnly } : busy ? 'running' : undefined;
  const run = async (
    items: readonly { id: string }[],
    action: (id: string) => Promise<ApiResult<unknown>>,
    ask?: (signal: AbortSignal) => Promise<boolean>,
  ) => {
    if (reason || !items.length) return;
    const exec = async () => {
      const { done, failed } = await runBatch(items, async ({ id }) => {
        const res = await action(id);
        if (!res.ok) throw new Error(accessErrorText(res.error));
      });
      if (done.length) onChanged();
      if (failed.length) {
        const first = failed[0]?.error;
        const error = first instanceof Error ? first.message : String(first);
        throw new Error(items.length === 1 ? error : t('access.batch.failed', { n: failed.length, total: items.length, error }));
      }
    };
    let settled;
    if (ask) {
      setConfirming(true);
      try {
        settled = await confirmWork(
          remoteWork,
          workKey,
          async (signal) => {
            try {
              return await ask(signal);
            } finally {
              if (mountedRef.current) setConfirming(false);
            }
          },
          exec,
          { retain: 'none' },
        );
      } finally {
        if (mountedRef.current) setConfirming(false);
      }
    } else {
      settled = await remoteWork.run(workKey, exec, { retain: 'none' });
    }
    if (!mountedRef.current || !settled) return;
    if (settled.kind === 'done') onError(undefined);
    else if (settled.kind === 'failed') onError(settled.error);
  };
  return { reason, run };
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
  const [sort, setSort] = usePersistentState<Sort<K> | null>(`remote.table.${id}.sort`, initial, {
    restore(saved) {
      const { key, dir } = restoreRecord(saved);
      if (typeof key !== 'string' || !Object.hasOwn(value, key) || (dir !== 'asc' && dir !== 'desc')) return initial;
      return { key: key as K, dir };
    },
  });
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
  /** What the filter filters ("Filter devices"). */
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
  /** What it filters ("Filter devices"). */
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
