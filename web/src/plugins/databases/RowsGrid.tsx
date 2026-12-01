// A page of a table's rows: a grid whose header (each column's name, key
// and type; a press sorts by it) and row numbers stay in view while it
// scrolls, numbers to the right, NULL faint, long values cut with the
// whole in their tooltip; a row's edit and delete show over its number.
// Below it, the status row: which rows of how many, how long they took,
// and the pages.
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Pencil, Table2, Trash2 } from 'lucide-react';
import { locale, t } from '../../i18n';
import { formatCellValue, SortDir, type DbColumn, type QueryRowsResult, type RowSort } from './api';
import { CellKind, cellKind, isNumericType, pageCount, rowRange } from './model';
import { EmptyState, FailedState, KeyIcon, LoadingState, Spinner, ToolLabel } from './parts';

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
          <LoadingState />
        ) : error ? (
          <FailedState text={error} onRetry={onRetry} />
        ) : (
          <EmptyState icon={<Table2 />} text={t(filtered ? 'databases.rows.empty' : 'databases.rows.none')} />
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
              <td className="db-gutter">
                <span className="db-rownum">{n(first + r)}</span>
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
                  <td key={col.name} className={`db-td ${kind}${numeric[i]}`}>
                    <div className="db-cell" title={kind === CellKind.Null ? undefined : text}>
                      {text}
                    </div>
                  </td>
                );
              })}
              <td className="db-fill" />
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
      <label className="db-page-size">
        <ToolLabel>{t('databases.rows.pageSize')}</ToolLabel>
        <select aria-label={t('databases.rows.pageSize')} value={pageSize} onChange={(e) => onPageSize(Number(e.target.value))}>
          {PAGE_SIZES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </label>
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
