// @state database-page | Connection and current query page | connection, table or row identity changes | reload the selected page and check row versions | discard late cells and keep pending edits separate | Database session
// @state-input sqlite-session | A SQLite edit must match the row and schema read from that session
// @state-input write-context | An identity or connection change retires pending row deletions
// @state-input database-summaries | A connection change can make the table read-only
// @state-input machine-list | SQLite pages refresh when the selected machine becomes ready again
// Database Explorer pane (plugins/databases, docs/features/50-database-viewer.md):
//   - Connection list & editor (PostgreSQL, MySQL, MongoDB) with encrypted
//     credentials on the Hub; workspace layout persists `connId` ONLY (view.ts).
//   - Machine SQLite mode opened from the File Explorer's menu or from the
//     editor pane of a SQLite file ("Open in Database Viewer"), read-only by
//     default with an explicit user toggle to enable editing.
//   - Schema tree (tables, views, collections, columns & keys), Navigator.tsx.
//   - Paginated data grid with parameterized filters, column sorting, and
//     single-row insert/edit/delete with 409 optimistic conflict warnings
//     (FilterBar.tsx, RowsGrid.tsx, RowEditorDialog.tsx).
//   - The table shown and what acts on it (the sidebar, editing a SQLite
//     file, Add Row, Refresh, Disconnect) are in the pane's header
//     (usePaneHeader), folding into its "⋯" as it narrows.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Database, Lock, LockOpen, PanelLeftClose, PanelLeftOpen, Plus, RefreshCw, Table2, Unplug } from 'lucide-react';
import { captureWrite } from '@host/writeContext';
import { useAccess } from '@host/access';
import { createWorkVisibility, toastUnhandledErrors, useWork, workOwner } from '@host/workOwner';
import { confirmDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { parentOf } from '@host/paths';
import { loadPref, savePref, useStore } from '@host/windowState';
import { utf8Length } from '@workspace/client-core/bytes';
import { readPersistent, restoreRecord, writePersistent } from '@workspace/ui/persistentState';
import { terms } from '@host/terminals';
import * as L from '@host/layout';
import type { PaneViewProps } from '@host/contributions';
import { FileWatchService, useService } from '@host/services';
import {
  MAX_IDENT_LEN,
  MAX_PAGE,
  MAX_FILTERS,
  MAX_SORTS,
  MAX_QUERY_PARAM_BYTES,
  DEFAULT_PAGE_SIZE,
  SQLITE_ROWID_COL,
} from '../shared/contract.ts';
import {
  CONFLICT,
  DatabaseError,
  databasesApi,
  dbErrorText,
  effectiveTableCapabilities,
  Engine,
  FilterOp,
  FILTER_OPS,
  formatCellValue,
  needsValue,
  ObjectKind,
  parseCellInput,
  SortDir,
  toOriginalRef,
  WriteDenyReason,
  WriteWarning,
  type DbColumn,
  type DbConnectionSummary,
  type DbEngine,
  type DbSchemaResult,
  type QueryRowsResult,
  type RowFilter,
  type RowSort,
  type WriteOp,
} from './api';
import { ConflictNotice } from './ConflictNotice';
import { ConnectionDialog } from './ConnectionDialog';
import { FilterBar } from './FilterBar';
import {
  completeFieldLoad,
  createBody,
  diffEditorChanges,
  EditorMode,
  emptyForm,
  extractKey,
  failFieldLoad,
  formFromSummary,
  hasTruncatedKey,
  isReadOnlyColumn,
  openEditEditorState,
  openInsertEditorState,
  qualifiedName,
  sameObject,
  startFieldLoad,
  type ConflictState,
  type ConnFormState,
  type ObjectRef,
  type RowEditorState,
  updateBody,
  updateEditorField,
} from './model';
import { Navigator } from './Navigator';
import { ErrorNote, KindIcon } from './parts';
import {
  Badge,
  EmptyState,
  ErrorState,
  LoadingState,
  NoticeBar,
  PaneHeaderActions,
  Tooltip,
  usePersistentState,
  type ActionBarItem,
} from '@workspace/ui';
import { RowEditorDialog } from './RowEditorDialog';
import { PAGE_SIZES, RowsGrid, StatusRow } from './RowsGrid';
import { loadDatabaseConnections, useDatabases } from './state';
import { connIdOf, sqlitePathOf } from './view';
import './databases.css';

/** Whether the sidebar is shown, kept per browser. */
const SIDEBAR_PREF = 'databases.sidebar';

/** What a pane showed of its source (a connection's id, a SQLite file's
 * machine and path), kept in its window (sessionStorage) while it stays open. */
const GRID_KEPT = 'databases.grid';
interface Grid {
  obj: ObjectRef;
  page: number;
  filters: RowFilter[];
  sort: RowSort[];
}

function firstPage({ schema, name }: ObjectRef): Grid {
  return { obj: { ...(schema ? { schema } : {}), name }, page: 1, filters: [], sort: [] };
}

function restoreGrid(pane: string, source: string, schema: DbSchemaResult): Grid | undefined {
  const saved = restoreRecord(readPersistent(GRID_KEPT, undefined, { backing: 'session', scope: pane }));
  if (saved.source !== source) return;
  const obj = restoreRecord(saved.obj);
  const table = schema.objects.find((o) => o.name === obj.name && (o.schema || undefined) === obj.schema);
  if (!table) return;
  const { page, filters, sort } = saved;
  if (
    typeof page !== 'number' ||
    !Number.isInteger(page) ||
    page < 1 ||
    page > MAX_PAGE ||
    !Array.isArray(filters) ||
    filters.length > MAX_FILTERS ||
    !Array.isArray(sort) ||
    sort.length > MAX_SORTS
  )
    return;
  // MongoDB samples fields. SQLite can expose an additional rowid in query results.
  const validColumn = (key: unknown): key is string =>
    typeof key === 'string' &&
    !!key &&
    key.length <= MAX_IDENT_LEN &&
    utf8Length(key) <= MAX_IDENT_LEN &&
    !/[\u0000-\u001f\u007f]/.test(key) &&
    (!table.columns?.length ||
      schema.engine === Engine.MongoDB ||
      (schema.engine === Engine.SQLite && key === SQLITE_ROWID_COL) ||
      table.columns.some((c) => c.name === key));
  const grid = { ...firstPage(table), page };
  for (const entry of filters) {
    const f = restoreRecord(entry);
    const op = FILTER_OPS.find((o) => o === f.op);
    if (!validColumn(f.column) || !op || (needsValue(op) && f.value === undefined)) return;
    grid.filters.push({ column: f.column, op, ...(needsValue(op) ? { value: f.value } : {}) });
  }
  for (const entry of sort) {
    const { column, dir } = restoreRecord(entry);
    if (!validColumn(column) || (dir !== SortDir.Asc && dir !== SortDir.Desc)) return;
    grid.sort.push({ column, dir });
  }
  try {
    if (utf8Length(JSON.stringify(grid.filters)) <= MAX_QUERY_PARAM_BYTES) return grid;
  } catch {
    // A deeply nested value cannot be sent or rendered.
  }
}

/** Localized user-facing reason why a write capability is unavailable. */
function writeDenyText(reason: WriteDenyReason, op?: WriteOp): string {
  switch (reason) {
    case WriteDenyReason.View:
      return t('databases.writeDeny.view');
    case WriteDenyReason.VirtualTable:
      return t('databases.writeDeny.virtualTable');
    case WriteDenyReason.Transactions:
      return t(op === 'deleteMany' ? 'databases.rows.batchTransactions' : 'databases.rows.transactions');
    case WriteDenyReason.NoPrimaryKey:
      return t('databases.rows.noPrimaryKey');
    case WriteDenyReason.UnsupportedCollection:
      return t(op === 'insert' ? 'databases.writeDeny.unsupportedCollection' : 'databases.writeDeny.cappedCollection');
    case WriteDenyReason.OutdatedNode:
      return t('databases.writeDeny.outdatedNode');
    case WriteDenyReason.ReadOnly:
      return t('databases.writeDeny.readOnly');
  }
}

/** How many rows a question about deleting several names by their keys. */
const NAMED_KEYS = 5;

/** A row by its key's values, as the grid shows them ("id = 1"), cut to a
 * length a question can show. */
function keyText(key: Record<string, unknown>): string {
  const named = Object.entries(key)
    .map(([k, v]) => `${k} = ${formatCellValue(v).text}`)
    .join(', ');
  return named.length > 200 ? named.slice(0, 199) + '…' : named;
}

/** How long the header's actions stay before folding into its "⋯": Add
 * Row and the sidebar last, Disconnect first. */
const PRIORITY = { addRow: 50, sidebar: 45, editing: 40, refresh: 20, disconnect: 10 } as const;

export const dbWork = workOwner<string, void, string>({
  formatError: dbErrorText,
  maxSettled: 0,
});
const dbVisibility = createWorkVisibility<string>();
const offDbToast = toastUnhandledErrors(dbWork, dbVisibility);
if (import.meta.hot) import.meta.hot.dispose(offDbToast);

export function DatabasePane(props: PaneViewProps) {
  // A layout update can reuse this pane for another source. SQLite editing
  // permission, query results and open dialogs belong to the old source.
  const { m, pane, view } = props;
  return <DatabaseSource key={JSON.stringify([m, pane, sqlitePathOf(view), connIdOf(view)])} {...props} />;
}

function DatabaseSource({ m, pane, view, shown: paneShown = true }: PaneViewProps) {
  const access = useAccess();
  const toast = useStore((s) => s.toast);

  const sqlitePath = sqlitePathOf(view) ?? '';
  const isSqlite = sqlitePath !== '';
  const initialConnId = connIdOf(view);

  const [sideOpen, setSideOpen] = useState(() => loadPref<unknown>(SIDEBAR_PREF, true) !== false);
  const connections = useDatabases((s) => s.connections);
  const connectionsError = useDatabases((s) => s.connectionsError);
  const lastDbEvent = useDatabases((s) => s.lastEvent);
  const watch = useService(FileWatchService);
  const machineStatus = useStore((s) => s.machines[m]?.status);
  const [selectedConnId, setSelectedConnId] = useState<string>(initialConnId);
  const [editableFile, setEditableFile] = useState<string>();

  const [connForm, setConnForm] = useState<ConnFormState | null>(null);
  const [savingConn, setSavingConn] = useState(false);
  const [testingConnId, setTestingConnId] = useState<string | null>(null);

  const [schema, setSchema] = useState<DbSchemaResult | null>(null);
  const [schemaLoading, setSchemaLoading] = useState(false);
  const [schemaError, setSchemaError] = useState<string | null>(null);
  // Undefined awaits the first successful schema. Only a confirmed empty
  // selection (null) can forget a saved query.
  const source = isSqlite ? JSON.stringify([m, sqlitePath]) : selectedConnId;
  const [grid, setGrid] = useState<Grid | null>();
  const selectedObj = grid?.obj ?? null;
  const [pageSize, setPageSize] = usePersistentState<number>('databases.pageSize', DEFAULT_PAGE_SIZE, {
    restore: (saved) => PAGE_SIZES.find((size) => size === saved) ?? DEFAULT_PAGE_SIZE,
  });
  useEffect(() => {
    if (grid === undefined) return;
    writePersistent(GRID_KEPT, grid ? { source, ...grid } : undefined, { backing: 'session', scope: pane });
  }, [pane, source, grid]);

  const [rowPage, setRowsResult] = useState<{
    object: ObjectRef;
    result: QueryRowsResult;
  } | null>(null);
  const rowsResult = rowPage && sameObject(selectedObj, rowPage.object) ? rowPage.result : null;
  // Schema and rows refresh independently. Never carry editing permission
  // between two files at the same path, even if their tables match.
  const fileId = isSqlite && schema?.fileId && (!rowsResult || rowsResult.fileId === schema.fileId) ? schema.fileId : '';
  const sqliteAllowWrite = !!fileId && editableFile === fileId;
  const sqliteEdit = { path: sqlitePath, fileId, allowWrite: sqliteAllowWrite };
  const [rowsLoading, setRowsLoading] = useState(false);
  const [rowsError, setRowsError] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState<number | null>(null);

  // Row editor & conflict state
  const [rowEditor, setRowEditor] = useState<RowEditorState | null>(null);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const hasSource = isSqlite || selectedConnId !== '';
  const mutationKey = hasSource && selectedObj ? `${pane}\0${source}\0${qualifiedName(selectedObj)}` : undefined;
  const mutationState = useWork(dbWork, mutationKey, { visibility: dbVisibility, shown: paneShown });
  const mutatingRow = mutationState?.kind === 'running';
  const mountedRef = useRef(true);
  const activeMutationKeyRef = useRef(mutationKey);
  activeMutationKeyRef.current = mutationKey;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const editor = useRef(rowEditor);
  const nextEditorId = useRef(0);
  const editorAbortRef = useRef<AbortController | null>(null);
  const resetEditorAbort = useCallback(() => {
    editorAbortRef.current?.abort();
    editorAbortRef.current = null;
  }, []);
  const closeRowEditor = useCallback(() => {
    resetEditorAbort();
    setRowEditor(null);
    setConflict(null);
  }, [resetEditorAbort]);
  useLayoutEffect(() => {
    editor.current = rowEditor;
    return () => {
      editor.current = null;
    };
  }, [rowEditor]);
  useEffect(() => () => resetEditorAbort(), [resetEditorAbort]);
  useLayoutEffect(() => {
    setEditableFile(undefined);
  }, [access, fileId]);
  useLayoutEffect(() => {
    resetEditorAbort();
    setRowEditor(null);
    setConflict(null);
  }, [m, sqlitePath, selectedConnId, selectedObj?.schema, selectedObj?.name, resetEditorAbort]);
  const [reloadTick, setReloadTick] = useState(0);

  const selectedConn = useMemo(() => connections.find((c) => c.id === selectedConnId) ?? null, [connections, selectedConnId]);

  const activeEngine: DbEngine = isSqlite ? Engine.SQLite : (schema?.engine ?? selectedConn?.engine ?? Engine.Postgres);
  const selectedKind = schema?.objects.find((o) => selectedObj && sameObject(selectedObj, o))?.kind;
  const writeCaps = useMemo(
    () =>
      effectiveTableCapabilities(rowsResult, {
        isSqlite,
        sqliteAllowWrite,
        sqliteOutdated: isSqlite && Boolean(schema && !schema.fileId),
        connectionReadOnly: !isSqlite && Boolean(selectedConn?.readOnly || schema?.readOnly),
        isView: selectedKind === ObjectKind.View,
      }),
    [rowsResult, isSqlite, sqliteAllowWrite, schema, selectedConn?.readOnly, selectedKind],
  );
  const canInsert = writeCaps.insert.allowed;
  const canUpdate = writeCaps.update.allowed;
  const canDelete = writeCaps.delete.allowed;
  const canDeleteMany = writeCaps.deleteMany.allowed;
  const hasTriggersWarning = Boolean(writeCaps.warnings?.includes(WriteWarning.Triggers));
  const isReadOnly = !canInsert && !canUpdate && !canDelete;

  const reload = useCallback(() => {
    if (!isSqlite) void loadDatabaseConnections({ fresh: true }).catch(() => {});
    setReloadTick((n) => n + 1);
  }, [isSqlite]);
  /** Says a failed action. */
  const failed = (e: unknown) => toast(dbErrorText(e), undefined, undefined, 'error');
  /** Says a failed change of a row: a conflict above the row's dialog or
   * the grid, any other failure as failed does. */
  const changeFailed = (e: unknown) => {
    if (e instanceof DatabaseError && e.code === CONFLICT) setConflict({ current: e.current ?? null });
    else failed(e);
  };
  const toggleSide = () => {
    savePref(SIDEBAR_PREF, !sideOpen);
    setSideOpen(!sideOpen);
  };

  // Persist ONLY `connId` into the workspace layout (never passwords/DSNs).
  const selectConnection = useCallback(
    (connId: string) => {
      if (connId !== selectedConnId) {
        setSelectedConnId(connId);
        setGrid(connId ? undefined : null);
        setSchema(null);
        setRowsResult(null);
      }
      closeRowEditor();
      terms.mutate(m, (l) => L.setViewFields(l, pane, { connId }));
    },
    [closeRowEditor, m, pane, selectedConnId],
  );

  const selectObject = (o: ObjectRef) => {
    if (!sameObject(selectedObj, o)) setRowsResult(null);
    setGrid(firstPage(o));
    closeRowEditor();
  };

  const loadConnections = useCallback(async () => {
    if (isSqlite) return;
    await loadDatabaseConnections({ fresh: true }).catch(() => {});
  }, [isSqlite]);

  useEffect(() => {
    if (isSqlite) return;
    void loadDatabaseConnections().catch(() => {});
  }, [isSqlite]);

  const staleWhileHiddenRef = useRef(false);
  const wasPaneShownRef = useRef(paneShown);

  // React to external SQLite file or WAL directory writes while visible.
  useEffect(() => {
    if (!paneShown || !isSqlite || !sqlitePath || !watch) return;
    let firstFile = true;
    let firstDir = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        setReloadTick((n) => n + 1);
      }, 300);
    };
    const offFile = watch.followFile(m, sqlitePath, () => {
      if (firstFile) {
        firstFile = false;
        return;
      }
      schedule();
    });
    const dir = parentOf(sqlitePath);
    const offDir = watch.followFile(
      m,
      dir,
      () => {
        if (firstDir) {
          firstDir = false;
          return;
        }
        schedule();
      },
      { dir: true },
    );
    return () => {
      clearTimeout(timer);
      offFile();
      offDir();
    };
  }, [paneShown, isSqlite, m, sqlitePath, watch]);

  // Refresh once when a kept hidden pane becomes visible again and either
  // SQLite file watching was paused or a hub event arrived while hidden.
  useEffect(() => {
    const becameShown = paneShown && !wasPaneShownRef.current;
    wasPaneShownRef.current = paneShown;
    if (!becameShown) return;
    if (staleWhileHiddenRef.current || (isSqlite && sqlitePath)) {
      staleWhileHiddenRef.current = false;
      if (hasSource) setReloadTick((n) => n + 1);
    }
  }, [paneShown, isSqlite, sqlitePath, hasSource]);

  // Refresh SQLite schema/rows when machine transitions back to ready.
  const prevMachineStatusRef = useRef(machineStatus);
  useEffect(() => {
    const prev = prevMachineStatusRef.current;
    prevMachineStatusRef.current = machineStatus;
    if (isSqlite && prev !== undefined && prev !== 'ready' && machineStatus === 'ready') {
      if (paneShown) setReloadTick((n) => n + 1);
      else staleWhileHiddenRef.current = true;
    }
  }, [isSqlite, machineStatus, paneShown]);

  // React to /ws table/session/reconnect broadcasts from other tabs or hub.
  const prevEventSeqRef = useRef(lastDbEvent?.seq ?? 0);
  useEffect(() => {
    if (!lastDbEvent || lastDbEvent.seq === prevEventSeqRef.current) return;
    prevEventSeqRef.current = lastDbEvent.seq;
    if (mutatingRow) return;
    const triggerReload = () => {
      if (!hasSource) return;
      if (paneShown) setReloadTick((n) => n + 1);
      else staleWhileHiddenRef.current = true;
    };
    if (lastDbEvent.kind === 'reconnect') {
      triggerReload();
      return;
    }
    if (lastDbEvent.kind === 'table' || lastDbEvent.kind === 'sessions') {
      if (isSqlite ? !lastDbEvent.m || lastDbEvent.m === m : !lastDbEvent.sessionId || lastDbEvent.sessionId === selectedConnId) {
        triggerReload();
      }
    }
  }, [lastDbEvent, mutatingRow, hasSource, isSqlite, m, selectedConnId, paneShown]);

  // Load schema whenever the active source (SQLite path or connId) changes.
  useEffect(() => {
    if (!isSqlite && !selectedConnId) {
      setSchema(null);
      setSchemaLoading(false);
      setSchemaError(null);
      return;
    }
    const ac = new AbortController();
    setSchemaLoading(true);
    setSchemaError(null);
    const req = isSqlite ? databasesApi.sqliteSchema(m, sqlitePath, ac.signal) : databasesApi.schema(selectedConnId, ac.signal);
    req
      .then((res) => {
        if (ac.signal.aborted) return;
        setSchema(res);
        const restored = grid === undefined ? restoreGrid(pane, source, res) : undefined;
        setGrid((prev) => {
          if (prev && res.objects.some((o) => sameObject(prev.obj, o))) return prev;
          if (prev === undefined && restored) return restored;
          return res.objects[0] ? firstPage(res.objects[0]) : null;
        });
      })
      .catch((e) => {
        if (ac.signal.aborted) return;
        setSchemaError(dbErrorText(e));
        setSchema(null);
      })
      .finally(() => {
        if (!ac.signal.aborted) setSchemaLoading(false);
      });
    return () => ac.abort();
  }, [isSqlite, m, sqlitePath, selectedConnId, reloadTick]);

  // Load rows whenever active table, pagination, filters or sort change.
  useEffect(() => {
    if (!grid || (!isSqlite && !selectedConnId)) {
      setRowsResult(null);
      setRowsLoading(false);
      setRowsError(null);
      return;
    }
    const ac = new AbortController();
    const { obj, page, filters, sort } = grid;
    const started = performance.now();
    setRowsLoading(true);
    setRowsError(null);
    const params = {
      ...(obj.schema ? { schema: obj.schema } : {}),
      table: obj.name,
      page,
      pageSize,
      filters,
      sort,
    };
    const req = isSqlite
      ? databasesApi.sqliteRows(m, sqlitePath, params, ac.signal)
      : databasesApi.queryRows(selectedConnId, params, ac.signal);
    req
      .then((res) => {
        if (ac.signal.aborted) return;
        setRowsResult({ object: obj, result: res });
        setElapsed(Math.round(performance.now() - started));
      })
      .catch((e) => {
        if (ac.signal.aborted) return;
        setRowsError(dbErrorText(e));
      })
      .finally(() => {
        if (!ac.signal.aborted) setRowsLoading(false);
      });
    return () => ac.abort();
  }, [isSqlite, m, sqlitePath, selectedConnId, grid, pageSize, reloadTick]);

  const activeColumns: DbColumn[] = useMemo(() => {
    if (rowsResult?.columns?.length) return rowsResult.columns;
    if (!selectedObj || !schema) return [];
    return schema.objects.find((o) => sameObject(selectedObj, o))?.columns ?? [];
  }, [rowsResult, selectedObj, schema]);

  const canMutateTable = canUpdate || canDelete;

  // A confirmation may outlive the page that asked for it. Returning to
  // the same table or regaining permission cannot revive that question.
  const writablePage = useRef<{ result: QueryRowsResult } | null>(null);
  useLayoutEffect(() => {
    if (!canMutateTable || !rowsResult || mutatingRow || rowsLoading || rowsError) return;
    writablePage.current = { result: rowsResult };
    return () => {
      writablePage.current = null;
    };
  }, [canMutateTable, mutatingRow, rowsLoading, rowsError, rowsResult, grid, pageSize, reloadTick, access]);
  const deletionGuard = () => {
    const target = writablePage.current;
    const permitted = captureWrite();
    if (!target || target.result !== rowsResult || !permitted()) return;
    return () => writablePage.current === target && permitted();
  };

  // ---- Connection CRUD handlers ----

  const submitConnForm = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!connForm || savingConn) return;
    setSavingConn(true);
    try {
      if (connForm.editingId) {
        const res = await databasesApi.updateConnection(connForm.editingId, updateBody(connForm));
        setConnForm(null);
        await loadConnections();
        if (selectedConnId === res.connection.id) reload();
      } else {
        const res = await databasesApi.createConnection(createBody(connForm));
        setConnForm(null);
        await loadConnections();
        selectConnection(res.connection.id);
      }
    } catch (e) {
      failed(e);
    } finally {
      setSavingConn(false);
    }
  };

  const handleTestConnection = async (connId: string) => {
    setTestingConnId(connId);
    try {
      const res = await databasesApi.testConnection(connId);
      toast(t('databases.testOk', { ms: res.latencyMs }), undefined, undefined, 'info');
    } catch (e) {
      failed(e);
    } finally {
      setTestingConnId(null);
    }
  };

  const handleDeleteConnection = async (conn: DbConnectionSummary) => {
    const ok = await confirmDialog({
      title: t('databases.deleteConnection'),
      message: t('databases.deleteConnectionConfirm', { name: conn.name }),
      confirm: t('databases.delete'),
      danger: true,
    });
    if (!ok) return;
    try {
      await databasesApi.deleteConnection(conn.id);
      if (selectedConnId === conn.id) selectConnection('');
      await loadConnections();
    } catch (e) {
      failed(e);
    }
  };

  const handleDisconnect = async (connId = selectedConnId) => {
    try {
      if (isSqlite) {
        await databasesApi.sqliteClose(m, sqlitePath);
      } else if (connId) {
        await databasesApi.closeSession(connId);
      }
      toast(t('databases.disconnected'));
    } catch (e) {
      failed(e);
    }
  };

  // ---- Filtering & sorting ----

  function changeGrid(change: (current: Grid) => Partial<Omit<Grid, 'obj'>>) {
    setGrid((prev) => (prev && prev.obj === selectedObj ? { ...prev, page: 1, ...change(prev) } : prev));
  }
  const addFilter = (filter: RowFilter) => changeGrid(({ filters }) => ({ filters: [...filters, filter] }));
  const setPage = (page: number) => changeGrid(() => ({ page }));
  const toggleSort = (column: string) => {
    changeGrid(({ sort }) => {
      const dir = sort.find((s) => s.column === column)?.dir;
      return { sort: dir === SortDir.Desc ? [] : [{ column, dir: dir ? SortDir.Desc : SortDir.Asc }] };
    });
  };

  // ---- Single-row insert / edit / delete with optimistic conflict detection ----

  const openInsertEditor = () => {
    if (!canInsert) return;
    resetEditorAbort();
    setConflict(null);
    setRowEditor(openInsertEditorState(++nextEditorId.current, activeColumns));
  };

  const openEditEditor = (row: Record<string, unknown>) => {
    if (!rowsResult || !canUpdate) return;
    if (hasTruncatedKey(row, rowsResult.primaryKeys)) {
      toast(t('databases.rows.truncatedKeyReadOnly'), undefined, undefined, 'error');
      return;
    }
    resetEditorAbort();
    setConflict(null);
    setRowEditor(openEditEditorState(++nextEditorId.current, activeColumns, row, rowsResult.primaryKeys));
  };

  const handleLoadFullCell = async (column: string) => {
    if (!rowEditor || rowEditor.mode !== EditorMode.Edit || !selectedObj) return;
    const curField = rowEditor.fields[column];
    if (!curField || curField.kind !== 'truncated' || curField.loadingFull) return;
    const openId = rowEditor.id;
    const expectedDigest = curField.truncated;
    if (!editorAbortRef.current || editorAbortRef.current.signal.aborted) {
      editorAbortRef.current = new AbortController();
    }
    const signal = editorAbortRef.current.signal;
    setRowEditor((prev) => startFieldLoad(prev, openId, column));
    try {
      const res = isSqlite
        ? await databasesApi.sqliteFetchCell(m, { path: sqlitePath, table: selectedObj.name, key: rowEditor.key, column }, signal)
        : await databasesApi.fetchCell(
            selectedConnId,
            {
              ...(selectedObj.schema ? { schema: selectedObj.schema } : {}),
              table: selectedObj.name,
              key: rowEditor.key,
              column,
            },
            signal,
          );
      if (editor.current?.id !== openId) return;
      if (signal.aborted) {
        setRowEditor((prev) => failFieldLoad(prev, openId, column));
        return;
      }
      if (res.sha256 !== expectedDigest.sha256) {
        throw new DatabaseError(CONFLICT, 'conflict', 409);
      }
      setRowEditor((prev) => completeFieldLoad(prev, openId, column, res.value));
    } catch (e) {
      if (editor.current?.id !== openId) return;
      setRowEditor((prev) => failFieldLoad(prev, openId, column));
      if (!signal.aborted) failed(e);
    }
  };

  const submitRowEditor = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!rowEditor || !selectedObj || !mutationKey || mutatingRow || editor.current?.id !== rowEditor.id) return;
    if (rowEditor.mode === EditorMode.Insert ? !canInsert : !canUpdate) return;
    const openId = rowEditor.id;
    const targetObj = selectedObj;
    const targetConnId = selectedConnId;
    const targetSqlite = sqliteEdit;
    const targetIsSqlite = isSqlite;
    const workId = mutationKey;
    let payload:
      | { mode: 'insert'; values: Record<string, unknown> }
      | { mode: 'edit'; key: Record<string, unknown>; original: Record<string, unknown>; changes: Record<string, unknown> };
    if (rowEditor.mode === EditorMode.Insert) {
      const values: Record<string, unknown> = {};
      for (const c of activeColumns) {
        if (isReadOnlyColumn(c)) continue;
        const f = rowEditor.fields[c.name];
        if (!f) continue;
        if (f.isNull && c.primaryKey && !f.text) continue;
        if (!f.isNull && f.text === '' && c.defaultValue != null && c.primaryKey) continue;
        try {
          values[c.name] = parseCellInput(f.text, c.type, f.isNull, activeEngine);
        } catch (e) {
          failed(e);
          return;
        }
      }
      payload = { mode: 'insert', values };
    } else {
      const { key, original } = rowEditor;
      let changes: Record<string, unknown>;
      try {
        changes = diffEditorChanges(rowEditor, activeColumns, activeEngine);
      } catch (e) {
        failed(e);
        return;
      }
      if (Object.keys(changes).length === 0) {
        setRowEditor((prev) => (prev?.id === openId ? null : prev));
        return;
      }
      payload = { mode: 'edit', key, original, changes };
    }
    resetEditorAbort();
    setConflict(null);
    let caught: unknown;
    let wasVisible = false;
    const settled = await dbWork.run(
      workId,
      async () => {
        try {
          if (payload.mode === 'insert') {
            if (targetIsSqlite) {
              await databasesApi.sqliteInsertRow(m, { ...targetSqlite, table: targetObj.name, values: payload.values });
            } else {
              await databasesApi.insertRow(targetConnId, {
                ...(targetObj.schema ? { schema: targetObj.schema } : {}),
                table: targetObj.name,
                values: payload.values,
              });
            }
          } else {
            if (targetIsSqlite) {
              await databasesApi.sqliteUpdateRow(m, {
                ...targetSqlite,
                table: targetObj.name,
                key: payload.key,
                original: payload.original,
                changes: payload.changes,
              });
            } else {
              await databasesApi.updateRow(targetConnId, {
                ...(targetObj.schema ? { schema: targetObj.schema } : {}),
                table: targetObj.name,
                key: payload.key,
                original: payload.original,
                changes: payload.changes,
              });
            }
          }
          if (mountedRef.current) {
            setRowEditor((prev) => (prev?.id === openId ? null : prev));
            if (activeMutationKeyRef.current === workId) reload();
          }
        } catch (e) {
          caught = e;
          wasVisible = dbVisibility.isVisible(workId);
          throw e;
        }
      },
      { retain: 'none' },
    );
    if (settled?.kind !== 'failed') return;
    if (wasVisible) {
      if (editor.current?.id === openId) changeFailed(caught);
      else failed(caught);
    } else if (
      mountedRef.current &&
      activeMutationKeyRef.current === workId &&
      editor.current?.id === openId &&
      caught instanceof DatabaseError &&
      caught.code === CONFLICT
    ) {
      setConflict({ current: caught.current ?? null });
    }
  };

  const handleDeleteRow = async (row: Record<string, unknown>) => {
    if (!selectedObj || !rowsResult || !mutationKey) return;
    if (hasTruncatedKey(row, rowsResult.primaryKeys)) {
      toast(t('databases.rows.truncatedKeyReadOnly'), undefined, undefined, 'error');
      return;
    }
    const key = extractKey(row, rowsResult.primaryKeys);
    const original = toOriginalRef(row);
    const current = deletionGuard();
    if (!current) return;
    const targetObj = selectedObj;
    const targetConnId = selectedConnId;
    const targetSqlite = sqliteEdit;
    const targetIsSqlite = isSqlite;
    const workId = mutationKey;
    const ok = await confirmDialog({
      title: t('databases.rows.delete'),
      message: t('databases.rows.deleteConfirmKey', {
        key: keyText(key),
        table: qualifiedName(targetObj),
      }),
      confirm: t('databases.delete'),
      danger: true,
    });
    if (!ok || !current()) return;
    setConflict(null);
    let caught: unknown;
    let wasVisible = false;
    const settled = await dbWork.run(
      workId,
      async () => {
        try {
          if (targetIsSqlite) {
            await databasesApi.sqliteDeleteRow(m, { ...targetSqlite, table: targetObj.name, key, original });
          } else {
            await databasesApi.deleteRow(targetConnId, {
              ...(targetObj.schema ? { schema: targetObj.schema } : {}),
              table: targetObj.name,
              key,
              original,
            });
          }
          if (mountedRef.current && activeMutationKeyRef.current === workId) reload();
        } catch (e) {
          caught = e;
          wasVisible = dbVisibility.isVisible(workId);
          throw e;
        }
      },
      { retain: 'none' },
    );
    if (settled?.kind !== 'failed') return;
    if (wasVisible) {
      changeFailed(caught);
    } else if (
      mountedRef.current &&
      activeMutationKeyRef.current === workId &&
      caught instanceof DatabaseError &&
      caught.code === CONFLICT
    ) {
      setConflict({ current: caught.current ?? null });
    }
  };

  /** Deletes rows of the page together after one question that says how
   * many, of which table, and names the first by their keys; the hub
   * deletes them in one transaction, all or none. */
  const handleDeleteRows = async (rows: Record<string, unknown>[]) => {
    if (!selectedObj || !rowsResult || !rows.length || !mutationKey) return;
    if (rows.length === 1) return handleDeleteRow(rows[0]!);
    if (!canDeleteMany) {
      if (!writeCaps.deleteMany.allowed) toast(writeDenyText(writeCaps.deleteMany.reason, 'deleteMany'), undefined, undefined, 'error');
      return;
    }
    if (rows.some((row) => hasTruncatedKey(row, rowsResult.primaryKeys))) {
      toast(t('databases.rows.truncatedKeyReadOnly'), undefined, undefined, 'error');
      return;
    }
    const refs = rows.map((row) => ({ key: extractKey(row, rowsResult.primaryKeys), original: toOriginalRef(row) }));
    const n = refs.length;
    const targetObj = selectedObj;
    const targetConnId = selectedConnId;
    const targetSqlite = sqliteEdit;
    const targetIsSqlite = isSqlite;
    const workId = mutationKey;
    const table = qualifiedName(targetObj);
    const named = refs.slice(0, NAMED_KEYS).map((r) => keyText(r.key));
    const keys = n > NAMED_KEYS ? t('databases.rows.andMore', { list: named.join('; '), n: n - NAMED_KEYS }) : named.join('; ');
    const current = deletionGuard();
    if (!current) return;
    const ok = await confirmDialog({
      title: t('databases.rows.deleteManyTitle', { n, table }),
      message: t('databases.rows.deleteManyMessage', { n, table, keys }),
      confirm: t('databases.rows.deleteNConfirm', { n }),
      danger: true,
    });
    if (!ok || !current()) return;
    setConflict(null);
    let caught: unknown;
    let wasVisible = false;
    const settled = await dbWork.run(
      workId,
      async () => {
        try {
          const res = targetIsSqlite
            ? await databasesApi.sqliteDeleteRows(m, { ...targetSqlite, table: targetObj.name, rows: refs })
            : await databasesApi.deleteRows(targetConnId, {
                ...(targetObj.schema ? { schema: targetObj.schema } : {}),
                table: targetObj.name,
                rows: refs,
              });
          // MongoDB keeps a document changed between its check and the delete.
          toast(
            res.deleted < n ? t('databases.rows.deletedSome', { done: res.deleted, n }) : t('databases.rows.deletedN', { n: res.deleted }),
          );
          if (mountedRef.current && activeMutationKeyRef.current === workId) reload();
        } catch (e) {
          caught = e;
          wasVisible = dbVisibility.isVisible(workId);
          throw e;
        }
      },
      { retain: 'none' },
    );
    if (settled?.kind !== 'failed') return;
    if (wasVisible) {
      if (caught instanceof DatabaseError && caught.code === CONFLICT) setConflict({ current: caught.current ?? null, rows: n });
      else failed(caught);
    } else if (
      mountedRef.current &&
      activeMutationKeyRef.current === workId &&
      caught instanceof DatabaseError &&
      caught.code === CONFLICT
    ) {
      setConflict({ current: caught.current ?? null, rows: n });
    }
  };

  const handleReloadAfterConflict = () => {
    const latest = conflict?.current ?? null;
    setConflict(null);
    reload();
    if (rowEditor?.mode === EditorMode.Edit) {
      if (latest) openEditEditor(latest);
      else closeRowEditor();
    }
  };

  const conflictNotice = conflict && (
    <ConflictNotice conflict={conflict} onReload={handleReloadAfterConflict} onDismiss={() => setConflict(null)} />
  );

  // Beside the pane's title: the table shown, and whether it can be changed.
  const shown = hasSource && selectedObj;
  const insertDeny = !writeCaps.insert.allowed ? writeCaps.insert.reason : undefined;
  const rowDeny = !writeCaps.update.allowed ? writeCaps.update.reason : undefined;
  const showStructuralReadOnly = insertDeny !== undefined && (insertDeny !== WriteDenyReason.ReadOnly || !isSqlite);
  const status = shown && (
    <>
      <Tooltip content={qualifiedName(selectedObj)}>
        <span className="db-title">
          <KindIcon kind={selectedKind ?? ObjectKind.Table} />
          <span className="ellipsis">
            {selectedObj.schema && <span className="db-title-schema">{selectedObj.schema}.</span>}
            {selectedObj.name}
          </span>
        </span>
      </Tooltip>
      {showStructuralReadOnly && (
        <Badge className="db-badge" title={writeDenyText(insertDeny, 'insert')}>
          <Lock />
          {insertDeny === WriteDenyReason.VirtualTable ? t('databases.badge.virtualTable') : t('databases.badge.readOnly')}
        </Badge>
      )}
      {canInsert && rowsResult && rowDeny && (
        <Badge className="db-badge" title={writeDenyText(rowDeny, 'update')}>
          {rowDeny === WriteDenyReason.NoPrimaryKey ? t('databases.badge.noKey') : t('databases.badge.insertOnly')}
        </Badge>
      )}
    </>
  );
  const actions: ActionBarItem[] = [
    {
      id: 'databases.sidebar',
      label: t(sideOpen ? 'databases.sidebar.hide' : 'databases.sidebar.show'),
      icon: sideOpen ? PanelLeftClose : PanelLeftOpen,
      priority: PRIORITY.sidebar,
      onPress: toggleSide,
    },
  ];
  if (isSqlite)
    actions.push({
      id: 'databases.editing',
      kind: 'text',
      label: sqliteAllowWrite ? t('databases.sqlite.disableEdit') : t('databases.sqlite.enableEdit'),
      icon: sqliteAllowWrite ? Lock : LockOpen,
      pressed: sqliteAllowWrite,
      disabledReason: !fileId ? { text: schema && !schema.fileId ? t('error.outdated') : t('databases.error.session_closed') } : undefined,
      priority: PRIORITY.editing,
      onPress: () => {
        setEditableFile(sqliteAllowWrite ? undefined : fileId);
        closeRowEditor();
      },
    });
  if (shown && rowsResult && canInsert)
    actions.push({
      id: 'databases.addRow',
      kind: 'text',
      label: t('databases.rows.add'),
      icon: Plus,
      priority: PRIORITY.addRow,
      onPress: openInsertEditor,
    });
  if (hasSource)
    actions.push({
      id: 'databases.refresh',
      label: t('databases.refresh'),
      icon: RefreshCw,
      busy: rowsLoading || schemaLoading,
      priority: PRIORITY.refresh,
      onPress: reload,
    });
  if (hasSource)
    actions.push({
      id: 'databases.disconnect',
      label: t('databases.disconnect'),
      icon: Unplug,
      priority: PRIORITY.disconnect,
      onPress: () => void handleDisconnect(),
    });

  return (
    <div className="db-pane" data-engine={activeEngine}>
      <PaneHeaderActions config={{ status, actions }} label={t('databases.toolbar')} />
      <div className="db-layout">
        <Navigator
          hidden={!sideOpen}
          paneShown={paneShown}
          sqlitePath={sqlitePath}
          sqliteAllowWrite={sqliteAllowWrite}
          connections={connections}
          connectionsError={connectionsError}
          selectedConnId={selectedConnId}
          testingConnId={testingConnId}
          onSelectConnection={selectConnection}
          onNewConnection={() => setConnForm(emptyForm())}
          onEditConnection={(c) => setConnForm(formFromSummary(c))}
          onDeleteConnection={(c) => void handleDeleteConnection(c)}
          onTestConnection={(id) => void handleTestConnection(id)}
          onDuplicateConnection={(c) =>
            setConnForm({ ...formFromSummary(c), editingId: undefined, hasPassword: false, name: t('databases.copyOf', { name: c.name }) })
          }
          onDisconnectConnection={(c) => void handleDisconnect(c.id)}
          schema={schema}
          schemaLoading={schemaLoading}
          schemaError={selectedObj ? schemaError : null}
          selectedObj={selectedObj}
          onSelectObject={selectObject}
          onRefresh={reload}
        />

        <div className="db-main">
          {/* Rows or the schema being read: a bar along the top edge. */}
          {(rowsLoading || schemaLoading) && <div className="db-busy" aria-hidden />}
          {isSqlite && sqliteAllowWrite && <NoticeBar tone="warning" text={t('databases.sqlite.editNotice')} />}
          {!rowEditor && conflictNotice}

          {!hasSource ? (
            connectionsError ? (
              <ErrorState onRetry={() => void loadConnections()}>{connectionsError}</ErrorState>
            ) : (
              <EmptyState
                icon={<Database />}
                action={
                  connections.length === 0
                    ? {
                        label: t('databases.newConnection'),
                        onPress: () => setConnForm(emptyForm()),
                      }
                    : undefined
                }
              >
                {t('databases.selectPrompt')}
              </EmptyState>
            )
          ) : !grid ? (
            schemaError ? (
              <ErrorState onRetry={reload}>{schemaError}</ErrorState>
            ) : schemaLoading ? (
              <LoadingState>{t('databases.rows.loading')}</LoadingState>
            ) : (
              <EmptyState icon={<Table2 />}>{t('databases.selectTable')}</EmptyState>
            )
          ) : (
            <>
              <FilterBar
                columns={activeColumns}
                engine={activeEngine}
                filters={grid.filters}
                onInvalid={failed}
                onAdd={addFilter}
                onRemove={(idx) => changeGrid(({ filters }) => ({ filters: filters.filter((_, i) => i !== idx) }))}
                onClear={() => changeGrid(() => ({ filters: [] }))}
              />
              {rowsError && rowsResult && <ErrorNote className="db-note" text={rowsError} />}
              {!isReadOnly && hasTriggersWarning && (
                <NoticeBar
                  tone="warning"
                  text={t(activeEngine === Engine.MySQL ? 'databases.rows.triggersMysqlWarning' : 'databases.rows.triggersWarning')}
                />
              )}
              {canMutateTable && rowsResult?.rows.some((r) => hasTruncatedKey(r, rowsResult.primaryKeys)) && (
                <NoticeBar tone="warning" text={t('databases.rows.truncatedKeyReadOnly')} />
              )}
              <RowsGrid
                result={rowsResult}
                columns={activeColumns}
                loading={rowsLoading}
                error={rowsResult ? null : rowsError}
                onRetry={reload}
                filtered={grid.filters.length > 0}
                sort={grid.sort}
                canMutate={canMutateTable}
                canUpdate={canUpdate}
                canDelete={canDelete}
                canDeleteMany={canDeleteMany}
                deleteManyDisabledReason={
                  !writeCaps.deleteMany.allowed ? writeDenyText(writeCaps.deleteMany.reason, 'deleteMany') : undefined
                }
                mutating={mutatingRow}
                onSort={toggleSort}
                onSortDir={(column, dir) => changeGrid(() => ({ sort: dir ? [{ column, dir }] : [] }))}
                onFilter={(col, v, exclude) => {
                  const f: RowFilter =
                    v === null || v === undefined
                      ? { column: col.name, op: exclude ? FilterOp.IsNotNull : FilterOp.IsNull }
                      : {
                          column: col.name,
                          op: exclude ? FilterOp.Neq : FilterOp.Eq,
                          value: v,
                        };
                  addFilter(f);
                }}
                onEdit={openEditEditor}
                onDelete={(row) => void handleDeleteRow(row)}
                onDeleteRows={(rows) => void handleDeleteRows(rows)}
                target={{ table: grid.obj.name, ...(grid.obj.schema ? { schema: grid.obj.schema } : {}), engine: activeEngine }}
              />
              <StatusRow
                result={rowsResult}
                loading={rowsLoading}
                elapsed={elapsed}
                pageSize={pageSize}
                onPageSize={(n) => {
                  setPageSize(n);
                  setPage(1);
                }}
                onPage={setPage}
              />
            </>
          )}
        </div>
      </div>

      {connForm && (
        <ConnectionDialog
          form={connForm}
          saving={savingConn}
          onChange={setConnForm}
          onSubmit={(e) => void submitConnForm(e)}
          onClose={() => setConnForm(null)}
        />
      )}
      {rowEditor && (
        <RowEditorDialog
          key={rowEditor.id}
          editor={rowEditor}
          columns={activeColumns.filter((c) => !isReadOnlyColumn(c))}
          engine={activeEngine}
          saving={mutatingRow || (rowEditor.mode === EditorMode.Insert ? !canInsert : !canUpdate)}
          notice={
            isSqlite && !sqliteAllowWrite ? <ErrorNote className="db-note" text={t('databases.error.session_closed')} /> : conflictNotice
          }
          onField={(column, patch) => setRowEditor((prev) => updateEditorField(prev, rowEditor.id, column, patch))}
          onLoadFull={isSqlite && !sqliteAllowWrite ? undefined : (column) => void handleLoadFullCell(column)}
          onSubmit={(e) => void submitRowEditor(e)}
          onClose={closeRowEditor}
        />
      )}
    </div>
  );
}
