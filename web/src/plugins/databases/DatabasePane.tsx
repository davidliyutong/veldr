// Database Explorer pane (backend/features/databases, docs/features/50-database-viewer.md):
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
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Database, Lock, LockOpen, PanelLeftClose, PanelLeftOpen, Plus, RefreshCw, Table2, Unplug } from 'lucide-react';
import { confirmDialog } from '../../dialog';
import { t } from '../../i18n';
import { parentOf } from '../../lib/paths';
import { loadPref, savePref, useStore } from '../../state/store';
import { readPersistent, writePersistent } from '../../lib/persistentState';
import { terms } from '../../state/terms';
import * as L from '../../workbench/layout';
import type { PaneViewProps } from '../api';
import { FileWatchService, useService } from '../platform';
import {
  CONFLICT,
  DatabaseError,
  databasesApi,
  dbErrorText,
  Engine,
  FilterOp,
  isTruncatedCell,
  ObjectKind,
  parseCellInput,
  SortDir,
  toOriginalRef,
  valueToInput,
  type DbColumn,
  type DbConnectionSummary,
  type DbEngine,
  type DbSchemaResult,
  type QueryRowsResult,
  type RowFilter,
  type RowSort,
} from './api';
import { ConflictNotice } from './ConflictNotice';
import { ConnectionDialog } from './ConnectionDialog';
import { FilterBar } from './FilterBar';
import {
  createBody,
  EditorMode,
  emptyForm,
  extractKey,
  formFromSummary,
  hasTruncatedKey,
  qualifiedName,
  sameObject,
  type ConflictState,
  type ConnFormState,
  type ObjectRef,
  type RowEditorState,
  type RowField,
  updateBody,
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
} from '../../ui';
import { RowEditorDialog } from './RowEditorDialog';
import { RowsGrid, StatusRow } from './RowsGrid';
import { loadDatabaseConnections, useDatabases } from './state';
import { connIdOf, sqlitePathOf } from './view';
import './databases.css';

/** Whether the sidebar is shown, kept per browser. */
const SIDEBAR_PREF = 'databases.sidebar';

/** What a pane showed of its source (a connection's id, a SQLite file's
 * path), kept in its window (sessionStorage) while it stays open. */
const GRID_KEPT = 'databases.grid';
interface KeptGrid {
  source: string;
  obj: ObjectRef;
  page: number;
  filters: RowFilter[];
  sort: RowSort[];
}

/** How many rows a question about deleting several names by their keys. */
const NAMED_KEYS = 5;

/** A row by its key's values, as the grid shows them ("id = 1"), cut to a
 * length a question can show. */
function keyText(key: Record<string, unknown>): string {
  const named = Object.entries(key)
    .map(([k, v]) => `${k} = ${v === null ? 'NULL' : typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join(', ');
  return named.length > 200 ? named.slice(0, 199) + '…' : named;
}

/** How long the header's actions stay before folding into its "⋯": Add
 * Row and the sidebar last, Disconnect first. */
const PRIORITY = { addRow: 50, sidebar: 45, editing: 40, refresh: 20, disconnect: 10 } as const;

export function DatabasePane({ m, pane, view }: PaneViewProps) {
  const viewOnly = useStore((s) => s.viewOnly);
  const toast = useStore((s) => s.toast);

  const sqlitePath = sqlitePathOf(view) ?? '';
  const isSqlite = sqlitePath !== '';
  const initialConnId = connIdOf(view);

  const [sideOpen, setSideOpen] = useState(() => loadPref<boolean>(SIDEBAR_PREF, true));
  const connections = useDatabases((s) => s.connections);
  const connectionsError = useDatabases((s) => s.connectionsError);
  const lastDbEvent = useDatabases((s) => s.lastEvent);
  const watch = useService(FileWatchService);
  const machineStatus = useStore((s) => s.machines[m]?.status);
  const [selectedConnId, setSelectedConnId] = useState<string>(initialConnId);
  const [sqliteAllowWrite, setSqliteAllowWrite] = useState(false);

  const [connForm, setConnForm] = useState<ConnFormState | null>(null);
  const [savingConn, setSavingConn] = useState(false);
  const [testingConnId, setTestingConnId] = useState<string | null>(null);

  const [schema, setSchema] = useState<DbSchemaResult | null>(null);
  const [schemaLoading, setSchemaLoading] = useState(false);
  const [schemaError, setSchemaError] = useState<string | null>(null);
  // What the pane showed (its table, page, filters and sort), kept in this
  // window while it stays open; the rows' page size in this browser.
  const [kept] = useState(() => {
    const k = readPersistent<KeptGrid | undefined>(GRID_KEPT, undefined, { backing: 'session', scope: pane });
    return k && k.source === (sqlitePath || initialConnId) ? k : undefined;
  });
  const [selectedObj, setSelectedObj] = useState<ObjectRef | null>(kept?.obj ?? null);

  const [rowsResult, setRowsResult] = useState<QueryRowsResult | null>(null);
  const [rowsLoading, setRowsLoading] = useState(false);
  const [rowsError, setRowsError] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState<number | null>(null);
  const [page, setPage] = useState(kept?.page ?? 1);
  const [pageSize, setPageSize] = usePersistentState('databases.pageSize', 50);
  const [filters, setFilters] = useState<RowFilter[]>(kept?.filters ?? []);
  const [sort, setSort] = useState<RowSort[]>(kept?.sort ?? []);
  useEffect(() => {
    const source = sqlitePath || selectedConnId;
    writePersistent(GRID_KEPT, source && selectedObj ? ({ source, obj: selectedObj, page, filters, sort } satisfies KeptGrid) : undefined, {
      backing: 'session',
      scope: pane,
    });
  }, [pane, sqlitePath, selectedConnId, selectedObj, page, filters, sort]);

  // Row editor & conflict state
  const [rowEditor, setRowEditor] = useState<RowEditorState | null>(null);
  const [mutatingRow, setMutatingRow] = useState(false);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const selectedConn = useMemo(() => connections.find((c) => c.id === selectedConnId) ?? null, [connections, selectedConnId]);

  const activeEngine: DbEngine = isSqlite ? Engine.SQLite : (schema?.engine ?? selectedConn?.engine ?? Engine.Postgres);
  const isReadOnly =
    viewOnly || (isSqlite ? !sqliteAllowWrite : Boolean(selectedConn?.readOnly || schema?.readOnly || rowsResult?.readOnly));
  const hasSource = isSqlite || selectedConnId !== '';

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
      setSelectedConnId(connId);
      setSelectedObj(null);
      setRowsResult(null);
      setFilters([]);
      setSort([]);
      setPage(1);
      setConflict(null);
      setRowEditor(null);
      terms.mutate(m, (l) => L.setViewFields(l, pane, { connId }));
    },
    [m, pane],
  );

  const selectObject = (o: ObjectRef) => {
    if (!sameObject(selectedObj, o)) setRowsResult(null);
    setSelectedObj({ ...(o.schema ? { schema: o.schema } : {}), name: o.name });
    setPage(1);
    setFilters([]);
    setSort([]);
    setConflict(null);
    setRowEditor(null);
  };

  const loadConnections = useCallback(async () => {
    if (isSqlite) return;
    await loadDatabaseConnections({ fresh: true }).catch(() => {});
  }, [isSqlite]);

  useEffect(() => {
    if (isSqlite) return;
    void loadDatabaseConnections().catch(() => {});
  }, [isSqlite]);

  // React to external SQLite file or WAL directory writes while open.
  useEffect(() => {
    if (!isSqlite || !sqlitePath || !watch) return;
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
  }, [isSqlite, m, sqlitePath, watch]);

  // Refresh SQLite schema/rows when machine transitions back to ready.
  const prevMachineStatusRef = useRef(machineStatus);
  useEffect(() => {
    const prev = prevMachineStatusRef.current;
    prevMachineStatusRef.current = machineStatus;
    if (isSqlite && prev !== undefined && prev !== 'ready' && machineStatus === 'ready') {
      setReloadTick((n) => n + 1);
    }
  }, [isSqlite, machineStatus]);

  // React to /ws table/session/reconnect broadcasts from other tabs or hub.
  const prevEventSeqRef = useRef(lastDbEvent?.seq ?? 0);
  useEffect(() => {
    if (!lastDbEvent || lastDbEvent.seq === prevEventSeqRef.current) return;
    prevEventSeqRef.current = lastDbEvent.seq;
    if (mutatingRow) return;
    if (lastDbEvent.kind === 'reconnect') {
      if (hasSource) setReloadTick((n) => n + 1);
      return;
    }
    if (lastDbEvent.kind === 'table' || lastDbEvent.kind === 'sessions') {
      if (isSqlite ? !lastDbEvent.m || lastDbEvent.m === m : !lastDbEvent.sessionId || lastDbEvent.sessionId === selectedConnId) {
        if (hasSource) setReloadTick((n) => n + 1);
      }
    }
  }, [lastDbEvent, mutatingRow, hasSource, isSqlite, m, selectedConnId]);

  // Load schema whenever the active source (SQLite path or connId) changes.
  useEffect(() => {
    if (!isSqlite && !selectedConnId) {
      setSchema(null);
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
        setSelectedObj((prev) => {
          if (prev && res.objects.some((o) => sameObject(prev, o))) return prev;
          const first = res.objects[0];
          return first ? { ...(first.schema ? { schema: first.schema } : {}), name: first.name } : null;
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
    if (!selectedObj || (!isSqlite && !selectedConnId)) {
      setRowsResult(null);
      return;
    }
    const ac = new AbortController();
    const started = performance.now();
    setRowsLoading(true);
    setRowsError(null);
    const params = {
      ...(selectedObj.schema ? { schema: selectedObj.schema } : {}),
      table: selectedObj.name,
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
        setRowsResult(res);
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
  }, [isSqlite, m, sqlitePath, selectedConnId, selectedObj, page, pageSize, filters, sort, reloadTick]);

  const activeColumns: DbColumn[] = useMemo(() => {
    if (rowsResult?.columns?.length) return rowsResult.columns;
    if (!selectedObj || !schema) return [];
    return schema.objects.find((o) => sameObject(selectedObj, o))?.columns ?? [];
  }, [rowsResult, selectedObj, schema]);
  const selectedKind = schema?.objects.find((o) => selectedObj && sameObject(selectedObj, o))?.kind;

  const hasKey = (rowsResult?.primaryKeys.length ?? 0) > 0;
  const canMutateTable = !isReadOnly && hasKey;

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

  const toggleSort = (colName: string) => {
    setSort((prev) => {
      const existing = prev.find((s) => s.column === colName);
      if (!existing) return [{ column: colName, dir: SortDir.Asc }];
      if (existing.dir === SortDir.Asc) return [{ column: colName, dir: SortDir.Desc }];
      return [];
    });
    setPage(1);
  };

  // ---- Single-row insert / edit / delete with optimistic conflict detection ----

  const openInsertEditor = () => {
    const fields: Record<string, RowField> = {};
    for (const c of activeColumns) {
      fields[c.name] = { text: '', isNull: c.nullable };
    }
    setConflict(null);
    setRowEditor({ mode: EditorMode.Insert, fields });
  };

  const openEditEditor = (row: Record<string, unknown>) => {
    if (!rowsResult) return;
    if (hasTruncatedKey(row, rowsResult.primaryKeys)) {
      toast(t('databases.rows.truncatedKeyReadOnly'), undefined, undefined, 'error');
      return;
    }
    const fields: Record<string, RowField> = {};
    for (const c of activeColumns) {
      const v = row[c.name];
      if (isTruncatedCell(v)) {
        fields[c.name] = {
          text: v.preview,
          isNull: false,
          truncated: { byteLength: v.byteLength, sha256: v.sha256, preview: v.preview },
        };
      } else {
        fields[c.name] = { text: valueToInput(v), isNull: v === null || v === undefined };
      }
    }
    setConflict(null);
    setRowEditor({
      mode: EditorMode.Edit,
      original: toOriginalRef(row),
      key: extractKey(row, rowsResult.primaryKeys),
      fields,
    });
  };

  const handleLoadFullCell = async (column: string) => {
    if (!rowEditor || rowEditor.mode !== EditorMode.Edit || !selectedObj || !rowEditor.key) return;
    const curField = rowEditor.fields[column];
    if (!curField?.truncated || curField.loadingFull) return;
    setRowEditor((prev) =>
      prev && prev.fields[column] ? { ...prev, fields: { ...prev.fields, [column]: { ...prev.fields[column], loadingFull: true } } } : prev,
    );
    try {
      const res = isSqlite
        ? await databasesApi.sqliteFetchCell(m, { path: sqlitePath, table: selectedObj.name, key: rowEditor.key, column })
        : await databasesApi.fetchCell(selectedConnId, {
            ...(selectedObj.schema ? { schema: selectedObj.schema } : {}),
            table: selectedObj.name,
            key: rowEditor.key,
            column,
          });
      setRowEditor((prev) => {
        if (!prev || !prev.fields[column]) return prev;
        return {
          ...prev,
          fields: {
            ...prev.fields,
            [column]: {
              text: valueToInput(res.value),
              isNull: res.value === null || res.value === undefined,
              loaded: true,
              loadedValue: res.value,
            },
          },
        };
      });
    } catch (e) {
      setRowEditor((prev) =>
        prev && prev.fields[column]
          ? { ...prev, fields: { ...prev.fields, [column]: { ...prev.fields[column], loadingFull: false } } }
          : prev,
      );
      failed(e);
    }
  };

  const submitRowEditor = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!rowEditor || !selectedObj || mutatingRow) return;
    setMutatingRow(true);
    setConflict(null);
    try {
      if (rowEditor.mode === EditorMode.Insert) {
        const values: Record<string, unknown> = {};
        for (const c of activeColumns) {
          const f = rowEditor.fields[c.name];
          if (!f) continue;
          if (f.isNull && c.primaryKey && !f.text) continue;
          if (!f.isNull && f.text === '' && c.defaultValue != null && c.primaryKey) continue;
          values[c.name] = parseCellInput(f.text, c.type, f.isNull, activeEngine);
        }
        if (isSqlite) {
          await databasesApi.sqliteInsertRow(m, { path: sqlitePath, table: selectedObj.name, values, allowWrite: sqliteAllowWrite });
        } else {
          await databasesApi.insertRow(selectedConnId, {
            ...(selectedObj.schema ? { schema: selectedObj.schema } : {}),
            table: selectedObj.name,
            values,
          });
        }
        setRowEditor(null);
        reload();
      } else {
        const original = rowEditor.original ?? {};
        const key = rowEditor.key ?? {};
        const changes: Record<string, unknown> = {};
        for (const c of activeColumns) {
          const f = rowEditor.fields[c.name];
          if (!f || f.truncated) continue;
          const origVal = f.loaded ? (f.loadedValue ?? null) : (original[c.name] ?? null);
          if (f.loaded) {
            const baseNull = origVal === null;
            if (f.isNull === baseNull && (f.isNull || f.text === valueToInput(origVal))) continue;
          }
          const nextVal = parseCellInput(f.text, c.type, f.isNull, activeEngine);
          if (JSON.stringify(nextVal) !== JSON.stringify(origVal)) {
            changes[c.name] = nextVal;
          }
        }
        if (Object.keys(changes).length === 0) {
          setRowEditor(null);
          return;
        }
        if (isSqlite) {
          await databasesApi.sqliteUpdateRow(m, {
            path: sqlitePath,
            table: selectedObj.name,
            key,
            original,
            changes,
            allowWrite: sqliteAllowWrite,
          });
        } else {
          await databasesApi.updateRow(selectedConnId, {
            ...(selectedObj.schema ? { schema: selectedObj.schema } : {}),
            table: selectedObj.name,
            key,
            original,
            changes,
          });
        }
        setRowEditor(null);
        reload();
      }
    } catch (e) {
      changeFailed(e);
    } finally {
      setMutatingRow(false);
    }
  };

  const handleDeleteRow = async (row: Record<string, unknown>) => {
    if (!selectedObj || !rowsResult || mutatingRow) return;
    if (hasTruncatedKey(row, rowsResult.primaryKeys)) {
      toast(t('databases.rows.truncatedKeyReadOnly'), undefined, undefined, 'error');
      return;
    }
    const key = extractKey(row, rowsResult.primaryKeys);
    const original = toOriginalRef(row);
    const ok = await confirmDialog({
      title: t('databases.rows.delete'),
      message: t('databases.rows.deleteConfirmKey', {
        key: keyText(key),
        table: qualifiedName(selectedObj),
      }),
      confirm: t('databases.delete'),
      danger: true,
    });
    if (!ok) return;
    setMutatingRow(true);
    setConflict(null);
    try {
      if (isSqlite) {
        await databasesApi.sqliteDeleteRow(m, {
          path: sqlitePath,
          table: selectedObj.name,
          key,
          original,
          allowWrite: sqliteAllowWrite,
        });
      } else {
        await databasesApi.deleteRow(selectedConnId, {
          ...(selectedObj.schema ? { schema: selectedObj.schema } : {}),
          table: selectedObj.name,
          key,
          original,
        });
      }
      reload();
    } catch (e) {
      changeFailed(e);
    } finally {
      setMutatingRow(false);
    }
  };

  /** Deletes rows of the page together after one question that says how
   * many, of which table, and names the first by their keys; the hub
   * deletes them in one transaction, all or none. */
  const handleDeleteRows = async (rows: Record<string, unknown>[]) => {
    if (!selectedObj || !rowsResult || mutatingRow || !rows.length) return;
    if (rows.length === 1) return handleDeleteRow(rows[0]!);
    if (rows.some((row) => hasTruncatedKey(row, rowsResult.primaryKeys))) {
      toast(t('databases.rows.truncatedKeyReadOnly'), undefined, undefined, 'error');
      return;
    }
    const refs = rows.map((row) => ({ key: extractKey(row, rowsResult.primaryKeys), original: toOriginalRef(row) }));
    const n = refs.length;
    const table = qualifiedName(selectedObj);
    const named = refs.slice(0, NAMED_KEYS).map((r) => keyText(r.key));
    const keys = n > NAMED_KEYS ? t('databases.rows.andMore', { list: named.join('; '), n: n - NAMED_KEYS }) : named.join('; ');
    const ok = await confirmDialog({
      title: t('databases.rows.deleteManyTitle', { n, table }),
      message: t('databases.rows.deleteManyMessage', { n, table, keys }),
      confirm: t('databases.rows.deleteNConfirm', { n }),
      danger: true,
    });
    if (!ok) return;
    setMutatingRow(true);
    setConflict(null);
    try {
      const res = isSqlite
        ? await databasesApi.sqliteDeleteRows(m, { path: sqlitePath, table: selectedObj.name, rows: refs, allowWrite: sqliteAllowWrite })
        : await databasesApi.deleteRows(selectedConnId, {
            ...(selectedObj.schema ? { schema: selectedObj.schema } : {}),
            table: selectedObj.name,
            rows: refs,
          });
      // MongoDB keeps a document changed between its check and the delete.
      toast(res.deleted < n ? t('databases.rows.deletedSome', { done: res.deleted, n }) : t('databases.rows.deletedN', { n: res.deleted }));
      reload();
    } catch (e) {
      if (e instanceof DatabaseError && e.code === CONFLICT) setConflict({ current: e.current ?? null, rows: n });
      else failed(e);
    } finally {
      setMutatingRow(false);
    }
  };

  const handleReloadAfterConflict = () => {
    const latest = conflict?.current ?? null;
    setConflict(null);
    reload();
    if (rowEditor?.mode === EditorMode.Edit) {
      if (latest) openEditEditor(latest);
      else setRowEditor(null);
    }
  };

  const conflictNotice = conflict && (
    <ConflictNotice conflict={conflict} onReload={handleReloadAfterConflict} onDismiss={() => setConflict(null)} />
  );

  // Beside the pane's title: the table shown, and whether it can be changed.
  const shown = hasSource && selectedObj;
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
      {isReadOnly && !isSqlite && (
        <Badge className="db-badge">
          <Lock />
          {t('databases.badge.readOnly')}
        </Badge>
      )}
      {!isReadOnly && rowsResult && !hasKey && (
        <Badge className="db-badge" title={t('databases.rows.noPrimaryKey')}>
          {t('databases.badge.noKey')}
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
  if (isSqlite && !viewOnly)
    actions.push({
      id: 'databases.editing',
      kind: 'text',
      label: sqliteAllowWrite ? t('databases.sqlite.disableEdit') : t('databases.sqlite.enableEdit'),
      icon: sqliteAllowWrite ? Lock : LockOpen,
      pressed: sqliteAllowWrite,
      priority: PRIORITY.editing,
      onPress: () => {
        setSqliteAllowWrite((v) => !v);
        setConflict(null);
        setRowEditor(null);
      },
    });
  if (shown && !isReadOnly)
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
  if (hasSource && !viewOnly)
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
          viewOnly={viewOnly}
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
                  !viewOnly && connections.length === 0
                    ? { label: t('databases.newConnection'), onPress: () => setConnForm(emptyForm()) }
                    : undefined
                }
              >
                {t('databases.selectPrompt')}
              </EmptyState>
            )
          ) : !selectedObj ? (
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
                filters={filters}
                onAdd={(f) => {
                  setFilters((prev) => [...prev, f]);
                  setPage(1);
                }}
                onRemove={(idx) => {
                  setFilters((prev) => prev.filter((_, i) => i !== idx));
                  setPage(1);
                }}
                onClear={() => {
                  setFilters([]);
                  setPage(1);
                }}
              />
              {rowsError && rowsResult && <ErrorNote className="db-note" text={rowsError} />}
              {canMutateTable && rowsResult?.rows.some((r) => hasTruncatedKey(r, rowsResult.primaryKeys)) && (
                <NoticeBar tone="warning" text={t('databases.rows.truncatedKeyReadOnly')} />
              )}
              <RowsGrid
                result={rowsResult}
                columns={activeColumns}
                loading={rowsLoading}
                error={rowsResult ? null : rowsError}
                onRetry={reload}
                filtered={filters.length > 0}
                sort={sort}
                canMutate={canMutateTable}
                mutating={mutatingRow}
                onSort={toggleSort}
                onSortDir={(column, dir) => {
                  setSort(dir ? [{ column, dir }] : []);
                  setPage(1);
                }}
                onFilter={(col, v, exclude) => {
                  const f: RowFilter =
                    v === null || v === undefined
                      ? { column: col.name, op: exclude ? FilterOp.IsNotNull : FilterOp.IsNull }
                      : {
                          column: col.name,
                          op: exclude ? FilterOp.Neq : FilterOp.Eq,
                          value: parseCellInput(valueToInput(v), col.type, false, activeEngine),
                        };
                  setFilters((prev) => [...prev, f]);
                  setPage(1);
                }}
                onEdit={openEditEditor}
                onDelete={(row) => void handleDeleteRow(row)}
                onDeleteRows={(rows) => void handleDeleteRows(rows)}
                target={{ table: selectedObj.name, ...(selectedObj.schema ? { schema: selectedObj.schema } : {}), engine: activeEngine }}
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
          editor={rowEditor}
          columns={activeColumns}
          engine={activeEngine}
          saving={mutatingRow}
          notice={conflictNotice}
          onField={(column, field) => setRowEditor((prev) => (prev ? { ...prev, fields: { ...prev.fields, [column]: field } } : null))}
          onLoadFull={(column) => void handleLoadFullCell(column)}
          onSubmit={(e) => void submitRowEditor(e)}
          onClose={() => {
            setRowEditor(null);
            setConflict(null);
          }}
        />
      )}
    </div>
  );
}
