// A page of a table's rows: a grid whose header (each column's name, key
// and type; a press sorts by it) and row numbers stay in view while it
// scrolls, numbers to the right, NULL faint, long values cut with the
// whole in their tooltip; a row's edit and delete show over its number.
// Below it, the status row: which rows of how many, how long they took,
// and the pages.
//
// It is a table of its own, not the kit's Table: its columns are the
// data's (dozens, as wide as their values, scrolled sideways under row
// numbers that stay in view), where the kit's rows share the width among
// columns of set widths; each cell has a menu of its own (copy it, filter
// by it), where the kit's has a row's; a plain click on a cell leaves its
// text to be selected and a double click edits the row, where the kit's
// click opens the row. Its selection is the kit's (useSelection, the
// marquee), the long values' hints one TooltipTargets for every cell.
import {
  ArrowDown,
  ArrowUp,
  Braces,
  ChevronLeft,
  ChevronRight,
  Copy,
  FileSpreadsheet,
  Filter,
  FilterX,
  Pencil,
  Table2,
  Trash2,
} from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { openMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { locale, t } from '@host/i18n';
import { isMac } from '@workspace/input/keys';
import { useSize } from '@host/sizes';
import { useStore } from '@host/windowState';
import { DEFAULT_PAGE_SIZE, isSignedInt64Literal, MAX_PAGE_SIZE, SQLITE_ROWID_COL } from '../shared/contract.ts';
import {
  Engine,
  formatCellValue,
  isBsonScalarTag,
  isBytesValue,
  isObjectIdValue,
  isTruncatedCell,
  SortDir,
  type DbColumn,
  type DbEngine,
  type QueryRowsResult,
  type RowSort,
} from './api';
import { cellKind, hasTruncatedKey, isNumericType, pageCount, rowRange } from './model';
import { KeyIcon, ToolLabel } from './parts';
import {
  bandRows,
  copyWithFeedback,
  EmptyState,
  ErrorState,
  IconButton,
  isTruncated,
  LoadingState,
  Select,
  SelectionBar,
  Spinner,
  Tooltip,
  TooltipTargets,
  useMarquee,
  useSelection,
  type ActionBarItem,
} from '@workspace/ui';
import { IconButtonSize } from '@workspace/ui/IconButton';
import { clickSelection, selectBand, type Selection } from '@workspace/ui/selection';
import { revealTop, useScrollView, visibleRange } from '@workspace/ui/windowed';

/** Serializes a single cell value for clipboard copy. */
export function formatCellCopy(v: unknown): string {
  if (v === null || v === undefined) return t('databases.rows.null');
  if (isTruncatedCell(v)) return v.preview;
  if (isObjectIdValue(v)) return v.$oid;
  if (isBsonScalarTag(v)) return v.value;
  if (isBytesValue(v)) return v.base64;
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** Escapes a single CSV field per RFC 4180. */
export function escapeCsvCell(raw: string): string {
  if (/[",\r\n]/.test(raw)) return `"${raw.replace(/"/g, '""')}"`;
  return raw;
}

/** A row's values in the grid's column order, then any others. */
function orderRow(row: Record<string, unknown>, columns: readonly DbColumn[]): Record<string, unknown> {
  const ordered: Record<string, unknown> = {};
  for (const col of columns) {
    if (Object.prototype.hasOwnProperty.call(row, col.name)) ordered[col.name] = row[col.name];
  }
  for (const k of Object.keys(row)) {
    if (!Object.prototype.hasOwnProperty.call(ordered, k)) ordered[k] = row[k];
  }
  return ordered;
}

/** Formats a row as pretty-printed JSON ordered by the grid's columns. */
export function formatRowJson(row: Record<string, unknown>, columns: readonly DbColumn[]): string {
  return JSON.stringify(orderRow(row, columns), null, 2);
}

/** Formats rows as a pretty-printed JSON array, each ordered by the grid's columns. */
export function formatRowsJson(rows: readonly Record<string, unknown>[], columns: readonly DbColumn[]): string {
  return JSON.stringify(
    rows.map((r) => orderRow(r, columns)),
    null,
    2,
  );
}

/** A value as text, as the clipboard carries it: documents as JSON, binary
 * data as base64, NULL as nothing. */
function plainValue(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (isTruncatedCell(v)) return v.preview;
  if (isObjectIdValue(v)) return v.$oid;
  if (isBsonScalarTag(v)) return v.value;
  if (isBytesValue(v)) return v.base64;
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** One field of tab-separated values: quoted (doubling its quotes) when it
 * holds a tab, a line break or a quote, as spreadsheets read it. */
function tsvField(raw: string): string {
  return /[\t\r\n"]/.test(raw) ? `"${raw.replace(/"/g, '""')}"` : raw;
}

/** Formats rows as tab-separated values with the columns' names first: what
 * a spreadsheet takes when pasted. */
export function formatRowsTsv(rows: readonly Record<string, unknown>[], columns: readonly DbColumn[]): string {
  return [
    columns.map((c) => tsvField(c.name)).join('\t'),
    ...rows.map((r) => columns.map((c) => tsvField(plainValue(r[c.name]))).join('\t')),
  ].join('\n');
}

const hexOf = (base64: string): string => Array.from(atob(base64), (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');

/** Formats rows as INSERT statements of the table in the engine's SQL;
 * undefined for MongoDB, which has none. */
export function formatRowsInsert(
  rows: readonly Record<string, unknown>[],
  columns: readonly DbColumn[],
  target: { table: string; schema?: string; engine: DbEngine },
): string | undefined {
  const { engine } = target;
  if (engine === Engine.MongoDB) return undefined;
  const mysql = engine === Engine.MySQL;
  const ident = (id: string) => (mysql ? `\`${id.replace(/`/g, '``')}\`` : `"${id.replace(/"/g, '""')}"`);
  const literal = (v: unknown): string => {
    if (v === null || v === undefined) return 'NULL';
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
    if (typeof v === 'boolean') return engine === Engine.Postgres ? String(v).toUpperCase() : v ? '1' : '0';
    if (isBytesValue(v)) return engine === Engine.Postgres ? `'\\x${hexOf(v.base64)}'` : `X'${hexOf(v.base64)}'`;
    if (isBsonScalarTag(v) && v.$type === 'long' && isSignedInt64Literal(v.value)) return v.value;
    const s = isTruncatedCell(v) ? v.preview : typeof v === 'object' ? JSON.stringify(v) : String(v);
    // MySQL reads a backslash in a string as an escape.
    return `'${(mysql ? s.replace(/\\/g, '\\\\') : s).replace(/'/g, "''")}'`;
  };
  const cols = columns.filter((c) => c.name !== SQLITE_ROWID_COL);
  const table = `${target.schema ? `${ident(target.schema)}.` : ''}${ident(target.table)}`;
  const names = cols.map((c) => ident(c.name)).join(', ');
  return rows.map((r) => `INSERT INTO ${table} (${names}) VALUES (${cols.map((c) => literal(r[c.name])).join(', ')});`).join('\n');
}

/** The items of a menu on several rows: copy them three ways, delete them. */
export function rowsMenu(opts: {
  rows: readonly Record<string, unknown>[];
  columns: readonly DbColumn[];
  target: { table: string; schema?: string; engine: DbEngine };
  canMutate: boolean;
  canDeleteMany?: boolean;
  mutating: boolean;
  rowsKeyTruncated?: boolean;
  onDelete(rows: Record<string, unknown>[]): void;
}): MenuEntry[] {
  const n = opts.rows.length;
  const copied = t('databases.rows.copiedRows', { n });
  const insert = formatRowsInsert(opts.rows, opts.columns, opts.target);
  const items: MenuEntry[] = [
    {
      label: t('databases.rows.copyRowsTsv', { n }),
      icon: <FileSpreadsheet />,
      run: () => void copyWithFeedback(formatRowsTsv(opts.rows, opts.columns), { done: copied }),
    },
    {
      label: t('databases.rows.copyRowsJson', { n }),
      icon: <Braces />,
      run: () => void copyWithFeedback(formatRowsJson(opts.rows, opts.columns), { done: copied }),
    },
  ];
  if (insert !== undefined)
    items.push({
      label: t('databases.rows.copyRowsInsert', { n }),
      icon: <Copy />,
      run: () => void copyWithFeedback(insert, { done: copied }),
    });
  if (opts.canMutate)
    items.push('sep', {
      label: t('databases.rows.deleteN', { n }),
      icon: <Trash2 />,
      danger: true,
      disabled: opts.mutating || opts.rowsKeyTruncated || opts.canDeleteMany === false,
      run: () => opts.onDelete([...opts.rows]),
    });
  return items;
}

/** Formats a row as a single RFC 4180 CSV line ordered by the grid's columns. */
export function formatRowCsv(row: Record<string, unknown>, columns: readonly DbColumn[]): string {
  return columns
    .map((col) => {
      const v = row[col.name];
      if (v === null || v === undefined) return '';
      if (isTruncatedCell(v)) return escapeCsvCell(v.preview);
      if (isObjectIdValue(v)) return escapeCsvCell(v.$oid);
      if (isBsonScalarTag(v)) return escapeCsvCell(v.value);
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

/** A cell's own items: copy its value, and filter the rows by it (a value
 * a filter can compare: not a document or binary data). */
function cellItems(value: unknown, onFilter?: (exclude: boolean) => void): MenuEntry[] {
  const items: MenuEntry[] = [
    {
      label: t('databases.rows.copyCell'),
      icon: <Copy />,
      run: () => copyWithToast(formatCellCopy(value), t('databases.rows.copiedCell')),
    },
  ];
  const comparable = value === null || ['string', 'number', 'boolean'].includes(typeof value) || isBsonScalarTag(value);
  if (onFilter && comparable)
    items.push(
      { label: t('databases.rows.filterBy'), icon: <Filter />, run: () => onFilter(false) },
      { label: t('databases.rows.filterOut'), icon: <FilterX />, run: () => onFilter(true) },
      'sep',
    );
  return items;
}

/** Builds the right-click context menu for a grid cell or row. */
export function rowCellMenu(opts: {
  row: Record<string, unknown>;
  columns: readonly DbColumn[];
  hasCell: boolean;
  cellValue?: unknown;
  canMutate: boolean;
  mutating: boolean;
  rowKeyTruncated?: boolean;
  onEdit(row: Record<string, unknown>): void;
  onDelete(row: Record<string, unknown>): void;
  /** The rows whose cell of this column holds this one's value (or, with
   * exclude, any other): a cell's Filter by This Value. */
  onFilter?(exclude: boolean): void;
}): MenuEntry[] {
  const items: MenuEntry[] = opts.hasCell ? cellItems(opts.cellValue, opts.onFilter) : [];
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
        disabled: opts.rowKeyTruncated,
        run: () => opts.onEdit(opts.row),
      },
      {
        label: t('databases.rows.delete'),
        icon: <Trash2 />,
        danger: true,
        disabled: opts.mutating || opts.rowKeyTruncated,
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

export const PAGE_SIZES = [25, DEFAULT_PAGE_SIZE, 100, MAX_PAGE_SIZE] as const;

const NO_ROWS: readonly Record<string, unknown>[] = [];
const EMPTY_KEYS: readonly string[] = [];
/** Rows kept mounted above and below the viewport when virtualizing large pages. */
const ROW_OVERSCAN = 8;

const preventShiftTextSelect = (e: React.MouseEvent) => {
  if (e.shiftKey) e.preventDefault();
};

interface PreparedCell {
  readonly kind: ReturnType<typeof cellKind>;
  readonly text: string;
}

interface PreparedRow {
  readonly row: Record<string, unknown>;
  readonly keyTruncated: boolean;
  readonly cells: readonly PreparedCell[];
}

interface DataRowProps {
  index: number;
  rowNumber: string;
  prepared: PreparedRow;
  columns: readonly DbColumn[];
  numeric: readonly string[];
  selected: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  mutating: boolean;
  onRowClick(e: React.MouseEvent, index: number): void;
  onRowDoubleClick(index: number): void;
  onRowContextMenu(e: React.MouseEvent, index: number, colIndex?: number): void;
  onEditRow(row: Record<string, unknown>): void;
  onDeleteRow(row: Record<string, unknown>): void;
}

const DataRow = memo(function DataRow({
  index,
  rowNumber,
  prepared,
  columns,
  numeric,
  selected,
  canUpdate,
  canDelete,
  mutating,
  onRowClick,
  onRowDoubleClick,
  onRowContextMenu,
  onEditRow,
  onDeleteRow,
}: DataRowProps) {
  const { row, keyTruncated, cells } = prepared;
  return (
    <tr
      data-sel-id={String(index)}
      aria-selected={selected}
      className={selected ? 'picked' : undefined}
      onDoubleClick={canUpdate && !keyTruncated ? () => onRowDoubleClick(index) : undefined}
      // Shift on a row selects rows, not the text between.
      onMouseDown={preventShiftTextSelect}
      onClick={(e) => onRowClick(e, index)}
    >
      <td className="db-gutter" tabIndex={-1} onContextMenu={(e) => onRowContextMenu(e, index)}>
        <span>{rowNumber}</span>
        {(canUpdate || canDelete) && (
          <span className="db-row-actions">
            {canUpdate && (
              <IconButton
                icon={Pencil}
                label={t('databases.rows.edit')}
                disabledReason={keyTruncated ? { text: t('databases.rows.truncatedKeyReadOnly') } : undefined}
                onPress={() => onEditRow(row)}
              />
            )}
            {canDelete && (
              <IconButton
                icon={Trash2}
                danger
                label={t('databases.rows.delete')}
                disabledReason={keyTruncated ? { text: t('databases.rows.truncatedKeyReadOnly') } : mutating ? 'running' : undefined}
                onPress={() => onDeleteRow(row)}
              />
            )}
          </span>
        )}
      </td>
      {columns.map((col, i) => {
        const cell = cells[i]!;
        return (
          <td key={col.name} className={`db-td ${cell.kind}${numeric[i]}`} onContextMenu={(e) => onRowContextMenu(e, index, i)}>
            <div className="db-cell">{cell.text}</div>
          </td>
        );
      })}
      <td className="db-fill" onContextMenu={(e) => onRowContextMenu(e, index)} />
    </tr>
  );
});

export function RowsGrid({
  result,
  columns,
  loading,
  error,
  onRetry,
  filtered,
  sort,
  canMutate,
  canUpdate = canMutate,
  canDelete = canMutate,
  canDeleteMany = canDelete,
  deleteManyDisabledReason,
  mutating,
  onSort,
  onSortDir,
  onFilter,
  onEdit,
  onDelete,
  onDeleteRows,
  target,
}: {
  result: QueryRowsResult | null;
  columns: readonly DbColumn[];
  /** The table shown and its engine (the INSERT statements of a copy). */
  target: { table: string; schema?: string; engine: DbEngine };
  /** Deletes several rows of the page together (one question, one request). */
  onDeleteRows?(rows: Record<string, unknown>[]): void;
  loading: boolean;
  /** Why the page could not be read (when none is shown). */
  error: string | null;
  onRetry(): void;
  /** Filters apply: an empty page says none matched rather than none exist. */
  filtered: boolean;
  sort: readonly RowSort[];
  canMutate: boolean;
  canUpdate?: boolean;
  canDelete?: boolean;
  canDeleteMany?: boolean;
  deleteManyDisabledReason?: string;
  mutating: boolean;
  onSort(column: string): void;
  /** Sorts by column in dir, or not by it (undefined). */
  onSortDir?(column: string, dir: SortDir | undefined): void;
  /** Filters the rows by a cell's value (exclude: those without it). */
  onFilter?(column: DbColumn, value: unknown, exclude: boolean): void;
  onEdit(row: Record<string, unknown>): void;
  onDelete(row: Record<string, unknown>): void;
}) {
  // Rows of the page selected together by their numbers (ui/useSelection.ts):
  // a click on a number selects its row, ⌘/Ctrl adds or removes one, Shift
  // takes the rows between, ⌘/Ctrl+A every row of the page, and a press
  // dragged down the numbers sweeps over rows. A new page (another table,
  // page, filter or sort, or the same read again) starts with none.
  const rowH = useSize('row');
  const scroll = useScrollView(600, rowH, ROW_OVERSCAN);
  const rows = result?.rows ?? NO_ROWS;
  const primaryKeys = result?.primaryKeys ?? EMPTY_KEYS;
  const ids = useMemo(() => rows.map((_, i) => String(i)), [rows]);
  // Pre-format all cells once per result/columns change so row selection and
  // scrolling never re-run formatCellValue / cellKind / hasTruncatedKey.
  const preparedRows = useMemo<readonly PreparedRow[]>(
    () =>
      rows.map((row) => ({
        row,
        keyTruncated: hasTruncatedKey(row, primaryKeys),
        cells: columns.map((col) => {
          const v = row[col.name];
          return { kind: cellKind(v), text: formatCellValue(v).text };
        }),
      })),
    [rows, columns, primaryKeys],
  );
  // A column of numbers is aligned to the right, its header too.
  const numeric = useMemo(() => columns.map((c) => (isNumericType(c.type) ? ' num' : '')), [columns]);
  const colSortMap = useMemo(() => new Map(sort.map((s, i) => [s.column, { dir: s.dir, order: i }])), [sort]);
  const rowsOf = (picked: readonly string[]) => picked.map((id) => rows[Number(id)]).filter((r): r is Record<string, unknown> => !!r);
  const deleteRows = canDelete && onDeleteRows ? onDeleteRows : undefined;
  const sel = useSelection({
    ids,
    selectOnClick: true,
    onDelete:
      deleteRows &&
      ((picked) => {
        const rs = rowsOf(picked);
        if (rs.length > 1 && !canDeleteMany) return;
        if (rs.some((row) => hasTruncatedKey(row, primaryKeys))) return;
        deleteRows(rs);
      }),
  });
  const { set: setSelection } = sel;
  useEffect(() => setSelection({ selection: [] }), [result, setSelection]);
  const wrap = sel.listProps.ref;
  const setWrap = useCallback(
    (el: HTMLDivElement | null) => {
      wrap.current = el;
      scroll.ref(el);
    },
    [wrap, scroll.ref],
  );

  useLayoutEffect(() => {
    if (wrap.current) wrap.current.scrollTop = 0;
  }, [result?.page, result?.pageSize, wrap]);

  // Virtualized visible window: only rows in viewport + overscan mount into <tbody>.
  const totalRows = preparedRows.length;
  const clampedTop = Math.min(scroll.top, Math.max(0, totalRows * rowH - scroll.height));
  const [rawFirst, rawLast] = visibleRange(totalRows, rowH, clampedTop, scroll.height, ROW_OVERSCAN);
  const firstVisible = Math.min(rawFirst, rawLast);
  const lastVisible = rawLast;
  const topSpacer = firstVisible * rowH;
  const bottomSpacer = (totalRows - lastVisible) * rowH;

  // The row at the keyboard shows below the header, which stays at the
  // top: the browser's own scroll on focus counts a row under it as shown.
  const cursor = sel.state.cursor;
  useEffect(() => {
    const el = wrap.current;
    if (!el || cursor === undefined) return;
    const head = el.querySelector('thead')?.getBoundingClientRect().height ?? 0;
    const row = el.querySelector<HTMLElement>(`tbody tr[data-sel-id="${cursor}"]`);
    if (row) {
      const at = el.getBoundingClientRect().top - el.scrollTop;
      const { top, bottom } = row.getBoundingClientRect();
      el.scrollTop = revealTop(el.scrollTop, el.clientHeight - head, top - at - head, bottom - at - head);
      return;
    }
    const idx = Number(cursor);
    if (Number.isInteger(idx) && idx >= 0 && idx < rows.length) {
      const rowTop = idx * rowH;
      const nextTop = revealTop(el.scrollTop, Math.max(0, el.clientHeight - head), rowTop, rowTop + rowH);
      if (nextTop !== el.scrollTop) {
        el.scrollTop = nextTop;
        el.dispatchEvent(new Event('scroll'));
      }
    }
  }, [cursor, wrap, rows.length, rowH]);

  /** A right click on a row: its own menu, or with several selected and it
   * among them, the menu of them all. */
  const menuOf = (r: number, cell?: { value: unknown; col: DbColumn }): MenuEntry[] => {
    const row = rows[r]!;
    const picked = sel.menu(String(r));
    const filter = cell && onFilter && ((exclude: boolean) => onFilter(cell.col, cell.value, exclude));
    if (picked.length < 2)
      return rowCellMenu({
        row,
        columns,
        hasCell: !!cell,
        cellValue: cell?.value,
        canMutate,
        mutating,
        rowKeyTruncated: hasTruncatedKey(row, primaryKeys),
        onEdit,
        onDelete,
        onFilter: filter,
      });
    // The cell's own items (Copy Cell, filters) stay above what acts on all.
    const own = cell ? cellItems(cell.value, filter) : [];
    if (own.length && own.at(-1) !== 'sep') own.push('sep');
    const selectedRows = rowsOf(picked);
    return [
      ...own,
      ...rowsMenu({
        rows: selectedRows,
        columns,
        target,
        canMutate: !!deleteRows,
        canDeleteMany,
        mutating,
        rowsKeyTruncated: selectedRows.some((item) => hasTruncatedKey(item, primaryKeys)),
        onDelete: (rs) => deleteRows?.(rs),
      }),
    ];
  };

  // Latest values read by stable row callbacks so memo(DataRow) never re-renders
  // unaffected rows when selection or scroll state changes.
  const latestRef = useRef({
    rows,
    columns,
    sel,
    menuOf,
    onEdit,
    onDelete,
    firstVisible,
    lastVisible,
    ids,
    rowH,
  });
  useLayoutEffect(() => {
    latestRef.current = {
      rows,
      columns,
      sel,
      menuOf,
      onEdit,
      onDelete,
      firstVisible,
      lastVisible,
      ids,
      rowH,
    };
  });

  const onRowClick = useCallback((e: React.MouseEvent, r: number) => {
    const el = e.target as HTMLElement;
    const { sel: s } = latestRef.current;
    // A number selects; a cell does with ⌘/Ctrl or Shift, else ends the selection.
    if (el.closest('td.db-gutter') || clickSelection(e) !== 'only') {
      if (el.closest('button')) return;
      s.click(e, String(r));
    } else if (s.count) {
      s.clear();
    }
  }, []);

  const onRowDoubleClick = useCallback((r: number) => {
    const { rows: curRows, onEdit: edit } = latestRef.current;
    const row = curRows[r];
    if (row) edit(row);
  }, []);

  const onRowContextMenu = useCallback((e: React.MouseEvent, r: number, colIndex?: number) => {
    const { rows: curRows, columns: curCols, menuOf: buildMenu } = latestRef.current;
    const row = curRows[r];
    if (!row) return;
    if (colIndex !== undefined) {
      const col = curCols[colIndex];
      if (col) {
        openMenu(e, buildMenu(r, { value: row[col.name], col }));
        return;
      }
    }
    openMenu(e, buildMenu(r));
  }, []);

  const onEditRow = useCallback((row: Record<string, unknown>) => latestRef.current.onEdit(row), []);
  const onDeleteRow = useCallback((row: Record<string, unknown>) => latestRef.current.onDelete(row), []);

  const bandBase = useRef<Selection>({ selection: [] });
  const marquee = useMarquee({
    scroller: wrap,
    sweep: true,
    rowsIn: (top, bottom) => {
      const el = wrap.current;
      if (!el) return [];
      const { firstVisible: f, lastVisible: l, ids: curIds, rowH: rh } = latestRef.current;
      if (f === 0 && l === curIds.length) return bandRows(el, top, bottom);
      const head = el.querySelector('thead')?.getBoundingClientRect().height ?? 0;
      const from = Math.max(0, Math.floor((top - head) / rh));
      const to = Math.min(curIds.length - 1, Math.floor((bottom - head - 0.001) / rh));
      return from <= to ? curIds.slice(from, to + 1) : [];
    },
    onStart: () => {
      bandBase.current = sel.state;
      wrap.current?.focus({ preventScroll: true });
    },
    onBand: (band, additive) => sel.set(selectBand(bandBase.current, band, additive)),
    onCancel: () => sel.set(bandBase.current),
  });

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
  const first = (result.page - 1) * result.pageSize + 1;
  const count = sel.count;
  const pickedRows = () => rowsOf(sel.selected);
  const selectionActions: ActionBarItem[] = [
    {
      id: 'databases.rows.copy',
      kind: 'text',
      label: t('databases.rows.copyN', { n: count }),
      icon: Copy,
      priority: 10,
      menu: () => rowsMenu({ rows: pickedRows(), columns, target, canMutate: false, mutating, onDelete: () => {} }),
    },
  ];
  if (deleteRows) {
    const pickedKeyTruncated = pickedRows().some((row) => hasTruncatedKey(row, primaryKeys));
    selectionActions.push({
      id: 'databases.rows.delete',
      kind: 'text',
      label: t('databases.rows.deleteN', { n: count }),
      icon: Trash2,
      danger: true,
      priority: 20,
      disabledReason: !canDeleteMany
        ? { text: deleteManyDisabledReason ?? t('databases.rows.batchTransactions') }
        : pickedKeyTruncated
          ? { text: t('databases.rows.truncatedKeyReadOnly') }
          : mutating
            ? 'running'
            : undefined,
      onPress: () => deleteRows(pickedRows()),
    });
  }
  const visibleRows: React.ReactNode[] = [];
  for (let r = firstVisible; r < lastVisible; r++) {
    visibleRows.push(
      <DataRow
        key={r}
        index={r}
        rowNumber={n(first + r)}
        prepared={preparedRows[r]!}
        columns={columns}
        numeric={numeric}
        selected={sel.isSelected(String(r))}
        canUpdate={canUpdate}
        canDelete={canDelete}
        mutating={mutating}
        onRowClick={onRowClick}
        onRowDoubleClick={onRowDoubleClick}
        onRowContextMenu={onRowContextMenu}
        onEditRow={onEditRow}
        onDeleteRow={onDeleteRow}
      />,
    );
  }
  const colSpan = columns.length + 2;
  return (
    <>
      {count > 1 && <SelectionBar count={count} onClear={sel.clear} className="db-selection" actions={selectionActions} />}
      <div
        ref={setWrap}
        className={`db-grid-wrap${loading ? ' busy' : ''}`}
        tabIndex={0}
        data-autofocus
        aria-busy={loading}
        onScroll={scroll.onScroll}
        onKeyDown={sel.listProps.onKeyDown}
        onMouseDown={sel.listProps.onMouseDown}
        onPointerDown={(e) => {
          // A press on a row's number sweeps when dragged; its buttons are its own.
          const el = e.target as HTMLElement;
          if (el.closest('td.db-gutter') && !el.closest('button')) marquee.onPointerDown(e);
        }}
      >
        <IconButtonSize.Provider value="sm">
          <table className="db-grid" role="grid" aria-multiselectable>
            <thead>
              <tr>
                <Tooltip content={t('databases.rows.selectHint', { mod: isMac ? '⌘' : 'Ctrl' })} placement="bottom">
                  <th className="db-th db-gutter" scope="col" aria-label={t('databases.rows.number')}>
                    #
                  </th>
                </Tooltip>
                {columns.map((col, i) => {
                  const dir = colSortMap.get(col.name)?.dir;
                  const SortIcon = dir && SORT_ICONS[dir];
                  return (
                    <th
                      key={col.name}
                      className={`db-th${numeric[i]}`}
                      scope="col"
                      aria-sort={dir && ARIA_SORT[dir]}
                      onContextMenu={(e) =>
                        openMenu(e, [
                          ...(onSortDir
                            ? [
                                {
                                  label: t('databases.sortAsc'),
                                  icon: <ArrowUp />,
                                  disabled: dir === SortDir.Asc,
                                  run: () => onSortDir(col.name, SortDir.Asc),
                                },
                                {
                                  label: t('databases.sortDesc'),
                                  icon: <ArrowDown />,
                                  disabled: dir === SortDir.Desc,
                                  run: () => onSortDir(col.name, SortDir.Desc),
                                },
                                { label: t('databases.sortNone'), disabled: !dir, run: () => onSortDir(col.name, undefined) },
                                'sep' as const,
                              ]
                            : []),
                          {
                            label: t('databases.copyColumnName'),
                            icon: <Copy />,
                            run: () => copyWithToast(col.name, t('databases.copiedName')),
                          },
                        ])
                      }
                    >
                      <button type="button" className="db-th-btn" data-sort-col={col.name} onClick={() => onSort(col.name)}>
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
              {topSpacer > 0 && (
                <tr className="db-spacer" aria-hidden="true">
                  <td colSpan={colSpan} style={{ height: topSpacer }} />
                </tr>
              )}
              {visibleRows}
              {bottomSpacer > 0 && (
                <tr className="db-spacer" aria-hidden="true">
                  <td colSpan={colSpan} style={{ height: bottomSpacer }} />
                </tr>
              )}
            </tbody>
          </table>
        </IconButtonSize.Provider>
        {/* A value cut where its column ends, whole in its hint. */}
        <TooltipTargets
          container={wrap}
          selector=".db-cell"
          content={(el) => (isTruncated(el) ? el.textContent : undefined)}
          longPress={false}
        />
        {/* One delegated hint for every sortable column header. */}
        <TooltipTargets
          container={wrap}
          selector=".db-th-btn"
          placement="bottom"
          content={(el) => (el.dataset.sortCol ? t('databases.sortBy', { column: el.dataset.sortCol }) : undefined)}
        />
      </div>
    </>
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
    <IconButtonSize.Provider value="sm">
      <IconButton
        icon={ChevronLeft}
        label={t('databases.rows.prev')}
        disabledReason={page <= 1 ? { text: t('databases.rows.firstPage') } : loading ? 'running' : undefined}
        onPress={() => onPage(page - 1)}
      />
      {/* The page, of how many when the total is known. */}
      <Tooltip content={result.total === null ? undefined : t('databases.rows.pageOf', { page: n(page), pages: n(pages) })}>
        <span className="db-page">
          {result.total === null ? n(page) : t('databases.rows.pageShort', { page: n(page), pages: n(pages) })}
        </span>
      </Tooltip>
      <IconButton
        icon={ChevronRight}
        label={t('databases.rows.next')}
        disabledReason={!result.hasMore ? { text: t('databases.rows.lastPage') } : loading ? 'running' : undefined}
        onPress={() => onPage(page + 1)}
      />
    </IconButtonSize.Provider>
  );
}
