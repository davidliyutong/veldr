// A page of a table's rows: a grid whose header (each column's name, key
// and type; a press sorts by it) and row numbers stay in view while it
// scrolls, numbers to the right, NULL faint, long values cut with the
// whole in their tooltip; a row's edit and delete show over its number.
// Below it, the status row: which rows of how many, how long they took,
// and the pages.
import { ArrowDown, ArrowUp, Braces, ChevronLeft, ChevronRight, Copy, FileSpreadsheet, Pencil, Table2, Trash2 } from 'lucide-react';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { locale, t } from '../../i18n';
import { useStore } from '../../state/store';
import { formatCellValue, isBytesValue, isObjectIdValue, SortDir, type DbColumn, type QueryRowsResult, type RowSort } from './api';
import { CellKind, cellKind, isNumericType, pageCount, rowRange } from './model';
import { KeyIcon, ToolLabel } from './parts';
import { EmptyState, ErrorState, LoadingState, Select, Spinner } from '../../ui';

/** Serializes a single cell value for clipboard copy. */
export function formatCellCopy(v: unknown): string {
  if (v === null || v === undefined) return t('databases.rows.null');
  if (isObjectIdValue(v)) return v.$oid;
  if (isBytesValue(v)) return v.base64;
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** Escapes a single CSV field per RFC 4180. */
export function escapeCsvCell(raw: string): string {
  if (/[",\r\n]/.test(raw)) return `"${raw.replace(/"/g, '""')}"`;
  return raw;
}

/** Formats a row as pretty-printed JSON ordered by the grid's columns. */
export function formatRowJson(row: Record<string, unknown>, columns: readonly DbColumn[]): string {
  const ordered: Record<string, unknown> = {};
  for (const col of columns) {
    if (Object.prototype.hasOwnProperty.call(row, col.name)) ordered[col.name] = row[col.name];
  }
  for (const k of Object.keys(row)) {
    if (!Object.prototype.hasOwnProperty.call(ordered, k)) ordered[k] = row[k];
  }
  return JSON.stringify(ordered, null, 2);
}

/** Formats a row as a single RFC 4180 CSV line ordered by the grid's columns. */
export function formatRowCsv(row: Record<string, unknown>, columns: readonly DbColumn[]): string {
  return columns
    .map((col) => {
      const v = row[col.name];
      if (v === null || v === undefined) return '';
      if (isObjectIdValue(v)) return escapeCsvCell(v.$oid);
      if (isBytesValue(v)) return escapeCsvCell(v.base64);
      if (typeof v === 'object') return escapeCsvCell(JSON.stringify(v));
      return escapeCsvCell(String(v));
    })
    .join(',');
}

function copyWithToast(text: string, message: string) {
  const write = navigator.clipboard?.writeText(text);
  if (write) {
    void write.then(
      () => useStore.getState().toast(message),
      () => {},
    );
  }
}

/** Builds the right-click context menu for a grid cell or row. */
export function rowCellMenu(opts: {
  row: Record<string, unknown>;
  columns: readonly DbColumn[];
  hasCell: boolean;
  cellValue?: unknown;
  canMutate: boolean;
  mutating: boolean;
  onEdit(row: Record<string, unknown>): void;
  onDelete(row: Record<string, unknown>): void;
}): MenuEntry[] {
  const items: MenuEntry[] = [];
  if (opts.hasCell) {
    items.push({
      label: t('databases.rows.copyCell'),
      icon: <Copy />,
      run: () => copyWithToast(formatCellCopy(opts.cellValue), t('databases.rows.copiedCell')),
    });
  }
  items.push(
    {
      label: t('databases.rows.copyRowJson'),
      icon: <Braces />,
      run: () => copyWithToast(formatRowJson(opts.row, opts.columns), t('databases.rows.copiedRowJson')),
    },
    {
      label: t('databases.rows.copyRowCsv'),
      icon: <FileSpreadsheet />,
      run: () => copyWithToast(formatRowCsv(opts.row, opts.columns), t('databases.rows.copiedRowCsv')),
    },
  );
  if (opts.canMutate) {
    items.push(
      'sep',
      {
        label: t('databases.rows.edit'),
        icon: <Pencil />,
        run: () => opts.onEdit(opts.row),
      },
      {
        label: t('databases.rows.delete'),
        icon: <Trash2 />,
        danger: true,
        disabled: opts.mutating,
        run: () => opts.onDelete(opts.row),
      },
    );
  }
  return items;
}

/** A count as the user's language writes it. */
const n = (v: number): string => v.toLocaleString(locale);

/** A sorted column's header, as a screen reader says it. */
const ARIA_SORT = { [SortDir.Asc]: 'ascending', [SortDir.Desc]: 'descending' } as const;

/** A sorted column's arrow. */
const SORT_ICONS = { [SortDir.Asc]: ArrowUp, [SortDir.Desc]: ArrowDown } as const;

export const PAGE_SIZES = [25, 50, 100, 200] as const;

export function RowsGrid({
  result,
  columns,
  loading,
  error,
  onRetry,
  filtered,
  sort,
  canMutate,
  mutating,
  onSort,
  onEdit,
  onDelete,
}: {
  result: QueryRowsResult | null;
  columns: readonly DbColumn[];
  loading: boolean;
  /** Why the page could not be read (when none is shown). */
  error: string | null;
  onRetry(): void;
  /** Filters apply: an empty page says none matched rather than none exist. */
  filtered: boolean;
  sort: readonly RowSort[];
  canMutate: boolean;
  mutating: boolean;
  onSort(column: string): void;
  onEdit(row: Record<string, unknown>): void;
  onDelete(row: Record<string, unknown>): void;
}) {
  if (!result || !result.rows.length) {
    return (
      <div className="db-grid-wrap">
        {loading ? (
          <LoadingState>{t('databases.rows.loading')}</LoadingState>
        ) : error ? (
          <ErrorState onRetry={onRetry}>{error}</ErrorState>
        ) : (
          <EmptyState icon={<Table2 />}>{t(filtered ? 'databases.rows.empty' : 'databases.rows.none')}</EmptyState>
        )}
      </div>
    );
  }
  // A column of numbers is aligned to the right, its header too.
  const numeric = columns.map((c) => (isNumericType(c.type) ? ' num' : ''));
  const first = (result.page - 1) * result.pageSize + 1;
  return (
    <div className={`db-grid-wrap${loading ? ' busy' : ''}`} tabIndex={0} data-autofocus aria-busy={loading}>
      <table className="db-grid">
        <thead>
          <tr>
            <th className="db-th db-gutter" scope="col" title={t('databases.rows.number')} aria-label={t('databases.rows.number')}>
              #
            </th>
            {columns.map((col, i) => {
              const dir = sort.find((s) => s.column === col.name)?.dir;
              const SortIcon = dir && SORT_ICONS[dir];
              return (
                <th key={col.name} className={`db-th${numeric[i]}`} scope="col" aria-sort={dir && ARIA_SORT[dir]}>
                  <button
                    type="button"
                    className="db-th-btn"
                    title={t('databases.sortBy', { column: col.name })}
                    onClick={() => onSort(col.name)}
                  >
                    <span className="db-th-name">
                      {col.primaryKey && <KeyIcon labelled />}
                      <span className="ellipsis">{col.name}</span>
                      {SortIcon && <SortIcon className="db-sort" />}
                    </span>
                    <span className="db-th-type ellipsis">{col.type}</span>
                  </button>
                </th>
              );
            })}
            <th className="db-th db-fill" aria-hidden />
          </tr>
        </thead>
        <tbody>
          {result.rows.map((row, r) => (
            <tr key={r} onDoubleClick={canMutate ? () => onEdit(row) : undefined}>
              <td
                className="db-gutter"
                onContextMenu={(e) => openMenu(e, rowCellMenu({ row, columns, hasCell: false, canMutate, mutating, onEdit, onDelete }))}
              >
                <span>{n(first + r)}</span>
                {canMutate && (
                  <span className="db-row-actions">
                    <button
                      type="button"
                      className="icon sm"
                      title={t('databases.rows.edit')}
                      aria-label={t('databases.rows.edit')}
                      onClick={() => onEdit(row)}
                    >
                      <Pencil />
                    </button>
                    <button
                      type="button"
                      className="icon sm danger"
                      title={t('databases.rows.delete')}
                      aria-label={t('databases.rows.delete')}
                      disabled={mutating}
                      onClick={() => onDelete(row)}
                    >
                      <Trash2 />
                    </button>
                  </span>
                )}
              </td>
              {columns.map((col, i) => {
                const v = row[col.name];
                const kind = cellKind(v);
                const text = formatCellValue(v).text;
                return (
                  <td
                    key={col.name}
                    className={`db-td ${kind}${numeric[i]}`}
                    onContextMenu={(e) =>
                      openMenu(e, rowCellMenu({ row, columns, hasCell: true, cellValue: v, canMutate, mutating, onEdit, onDelete }))
                    }
                  >
                    <div className="db-cell" title={kind === CellKind.Null ? undefined : text}>
                      {text}
                    </div>
                  </td>
                );
              })}
              <td
                className="db-fill"
                onContextMenu={(e) => openMenu(e, rowCellMenu({ row, columns, hasCell: false, canMutate, mutating, onEdit, onDelete }))}
              />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function StatusRow({
  result,
  loading,
  elapsed,
  pageSize,
  onPageSize,
  onPage,
}: {
  result: QueryRowsResult | null;
  loading: boolean;
  /** Milliseconds the page took, from asking to its arrival. */
  elapsed: number | null;
  pageSize: number;
  onPageSize(n: number): void;
  onPage(page: number): void;
}) {
  const range = result ? rowRange(result) : null;
  return (
    <div className="db-status">
      <span className="db-status-rows" aria-live="polite">
        {!range
          ? ''
          : !range.from
            ? t('databases.rows.count', { total: n(range.total ?? 0) })
            : range.total !== null
              ? t('databases.rows.range', { from: n(range.from), to: n(range.to), total: n(range.total) })
              : t('databases.rows.rangeOpen', { from: n(range.from), to: n(range.to) })}
      </span>
      {/* A page being read in place of the one shown (the grid says so
          while there is none). */}
      {result && loading ? (
        <Spinner label={t('databases.rows.loading')} />
      ) : (
        result && elapsed !== null && <span className="db-status-time">{t('databases.rows.elapsed', { ms: n(elapsed) })}</span>
      )}
      <span className="spacer" />
      <span className="db-page-size">
        <ToolLabel>{t('databases.rows.pageSize')}</ToolLabel>
        <Select
          aria-label={t('databases.rows.pageSize')}
          value={String(pageSize)}
          items={PAGE_SIZES.map((s) => ({ value: String(s), label: String(s) }))}
          onChange={(v) => onPageSize(Number(v))}
        />
      </span>
      {result && <Pages result={result} loading={loading} onPage={onPage} />}
    </div>
  );
}

function Pages({ result, loading, onPage }: { result: QueryRowsResult; loading: boolean; onPage(page: number): void }) {
  const { page } = result;
  const pages = pageCount(result);
  return (
    <>
      <button
        type="button"
        className="icon sm"
        title={t('databases.rows.prev')}
        aria-label={t('databases.rows.prev')}
        disabled={page <= 1 || loading}
        onClick={() => onPage(page - 1)}
      >
        <ChevronLeft />
      </button>
      {/* The page, of how many when the total is known. */}
      <span className="db-page" title={result.total === null ? undefined : t('databases.rows.pageOf', { page: n(page), pages: n(pages) })}>
        {result.total === null ? n(page) : t('databases.rows.pageShort', { page: n(page), pages: n(pages) })}
      </span>
      <button
        type="button"
        className="icon sm"
        title={t('databases.rows.next')}
        aria-label={t('databases.rows.next')}
        disabled={!result.hasMore || loading}
        onClick={() => onPage(page + 1)}
      >
        <ChevronRight />
      </button>
    </>
  );
}
