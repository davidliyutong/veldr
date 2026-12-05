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
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Database, Lock, LockOpen, PanelLeftClose, PanelLeftOpen, Plus, RefreshCw, Table2, TriangleAlert, Unplug } from 'lucide-react';
import { confirmDialog } from '../../dialog';
import { t } from '../../i18n';
import { loadPref, savePref, useStore } from '../../state/store';
import { terms } from '../../state/terms';
import * as L from '../../term/layout';
import type { PaneViewProps } from '../api';
import {
  CONFLICT,
  DatabaseError,
  databasesApi,
  dbErrorText,
  Engine,
  ObjectKind,
  parseCellInput,
  SortDir,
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
  sameObject,
  type ConflictState,
  type ConnFormState,
  type ObjectRef,
  type RowEditorState,
  type RowField,
  updateBody,
} from './model';
import { Navigator } from './Navigator';
import { ErrorNote, KindIcon, ToolLabel } from './parts';
import { Badge, EmptyState, ErrorState, LoadingState } from '../../ui';
import { RowEditorDialog } from './RowEditorDialog';
import { RowsGrid, StatusRow } from './RowsGrid';
import { connIdOf, sqlitePathOf } from './view';
import './databases.css';

/** Whether the sidebar is shown, kept per browser. */
const SIDEBAR_PREF = 'databases.sidebar';

/** A badge of the toolbar, hidden where the pane is narrow. */
const ToolBadge = ({ title, children }: { title?: string; children: ReactNode }) => (
  <Badge className="db-hide-narrow" title={title}>
    {children}
  </Badge>
);

export function DatabasePane({ m, pane, view }: PaneViewProps) {
  const viewOnly = useStore((s) => s.viewOnly);
  const toast = useStore((s) => s.toast);

  const sqlitePath = sqlitePathOf(view) ?? '';
  const isSqlite = sqlitePath !== '';
  const initialConnId = connIdOf(view);

  const [sideOpen, setSideOpen] = useState(() => loadPref<boolean>(SIDEBAR_PREF, true));
  const [connections, setConnections] = useState<DbConnectionSummary[]>([]);
  const [connectionsError, setConnectionsError] = useState<string | null>(null);
  const [selectedConnId, setSelectedConnId] = useState<string>(initialConnId);
  const [sqliteAllowWrite, setSqliteAllowWrite] = useState(false);

  const [connForm, setConnForm] = useState<ConnFormState | null>(null);
  const [savingConn, setSavingConn] = useState(false);
  const [testingConnId, setTestingConnId] = useState<string | null>(null);

  const [schema, setSchema] = useState<DbSchemaResult | null>(null);
  const [schemaLoading, setSchemaLoading] = useState(false);
  const [schemaError, setSchemaError] = useState<string | null>(null);
  const [selectedObj, setSelectedObj] = useState<ObjectRef | null>(null);

  const [rowsResult, setRowsResult] = useState<QueryRowsResult | null>(null);
  const [rowsLoading, setRowsLoading] = useState(false);
  const [rowsError, setRowsError] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState<number | null>(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [filters, setFilters] = useState<RowFilter[]>([]);
  const [sort, setSort] = useState<RowSort[]>([]);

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

  const reload = () => setReloadTick((n) => n + 1);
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

  const loadConnections = useCallback(
    async (signal?: AbortSignal) => {
      if (isSqlite) return;
      try {
        const res = await databasesApi.listConnections(signal);
        setConnections(res.connections);
        setConnectionsError(null);
      } catch (e) {
        if (signal?.aborted) return;
        setConnectionsError(dbErrorText(e));
      }
    },
    [isSqlite],
  );

  useEffect(() => {
    if (isSqlite) return;
    const ac = new AbortController();
    void loadConnections(ac.signal);
    return () => ac.abort();
  }, [isSqlite, loadConnections]);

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

  const handleDisconnect = async () => {
    try {
      if (isSqlite) {
        await databasesApi.sqliteClose(m, sqlitePath);
      } else if (selectedConnId) {
        await databasesApi.closeSession(selectedConnId);
      }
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
    const fields: Record<string, RowField> = {};
    for (const c of activeColumns) {
      const v = row[c.name];
      fields[c.name] = { text: valueToInput(v), isNull: v === null || v === undefined };
    }
    setConflict(null);
    setRowEditor({
      mode: EditorMode.Edit,
      original: { ...row },
      key: extractKey(row, rowsResult.primaryKeys),
      fields,
    });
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
          if (!f) continue;
          const nextVal = parseCellInput(f.text, c.type, f.isNull, activeEngine);
          const origVal = original[c.name] ?? null;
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
    const ok = await confirmDialog({
      title: t('databases.rows.delete'),
      message: t('databases.rows.deleteConfirm'),
      confirm: t('databases.delete'),
      danger: true,
    });
    if (!ok) return;
    setMutatingRow(true);
    setConflict(null);
    const key = extractKey(row, rowsResult.primaryKeys);
    try {
      if (isSqlite) {
        await databasesApi.sqliteDeleteRow(m, {
          path: sqlitePath,
          table: selectedObj.name,
          key,
          original: row,
          allowWrite: sqliteAllowWrite,
        });
      } else {
        await databasesApi.deleteRow(selectedConnId, {
          ...(selectedObj.schema ? { schema: selectedObj.schema } : {}),
          table: selectedObj.name,
          key,
          original: row,
        });
      }
      reload();
    } catch (e) {
      changeFailed(e);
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

  return (
    <div className="db-pane" data-engine={activeEngine}>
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
          schema={schema}
          schemaLoading={schemaLoading}
          schemaError={selectedObj ? schemaError : null}
          selectedObj={selectedObj}
          onSelectObject={selectObject}
          onRefresh={reload}
        />

        <div className="db-main">
          <div className="db-toolbar">
            <button
              type="button"
              className="icon"
              title={t(sideOpen ? 'databases.sidebar.hide' : 'databases.sidebar.show')}
              aria-label={t(sideOpen ? 'databases.sidebar.hide' : 'databases.sidebar.show')}
              onClick={toggleSide}
            >
              {sideOpen ? <PanelLeftClose /> : <PanelLeftOpen />}
            </button>
            {hasSource && selectedObj && (
              <span className="db-title" title={selectedObj.schema ? `${selectedObj.schema}.${selectedObj.name}` : selectedObj.name}>
                <KindIcon kind={selectedKind ?? ObjectKind.Table} />
                <span className="ellipsis">
                  {selectedObj.schema && <span className="db-title-schema">{selectedObj.schema}.</span>}
                  {selectedObj.name}
                </span>
              </span>
            )}
            {hasSource && selectedObj && isReadOnly && !isSqlite && (
              <ToolBadge>
                <Lock />
                {t('databases.badge.readOnly')}
              </ToolBadge>
            )}
            {hasSource && selectedObj && !isReadOnly && rowsResult && !hasKey && (
              <ToolBadge title={t('databases.rows.noPrimaryKey')}>{t('databases.badge.noKey')}</ToolBadge>
            )}
            <span className="spacer" />
            {isSqlite && !viewOnly && (
              <button
                type="button"
                className="sm db-edit-toggle"
                aria-pressed={sqliteAllowWrite}
                title={sqliteAllowWrite ? t('databases.sqlite.disableEdit') : t('databases.sqlite.enableEdit')}
                onClick={() => {
                  setSqliteAllowWrite((v) => !v);
                  setConflict(null);
                  setRowEditor(null);
                }}
              >
                {sqliteAllowWrite ? <Lock /> : <LockOpen />}
                <ToolLabel>{sqliteAllowWrite ? t('databases.sqlite.disableEdit') : t('databases.sqlite.enableEdit')}</ToolLabel>
              </button>
            )}
            {hasSource && selectedObj && !isReadOnly && (
              <button type="button" className="sm primary" title={t('databases.rows.add')} onClick={openInsertEditor}>
                <Plus />
                <ToolLabel>{t('databases.rows.add')}</ToolLabel>
              </button>
            )}
            {hasSource && (
              <button type="button" className="icon" title={t('databases.refresh')} aria-label={t('databases.refresh')} onClick={reload}>
                <RefreshCw />
              </button>
            )}
            {hasSource && !viewOnly && (
              <button
                type="button"
                className="icon"
                title={t('databases.disconnect')}
                aria-label={t('databases.disconnect')}
                onClick={() => void handleDisconnect()}
              >
                <Unplug />
              </button>
            )}
            {(rowsLoading || schemaLoading) && <div className="db-busy" aria-hidden />}
          </div>

          {isSqlite && sqliteAllowWrite && (
            <div className="callout warning db-note">
              <TriangleAlert />
              <span>{t('databases.sqlite.editNotice')}</span>
            </div>
          )}
          {!rowEditor && conflictNotice}

          {!hasSource ? (
            connectionsError ? (
              <ErrorState onRetry={() => void loadConnections()}>{connectionsError}</ErrorState>
            ) : (
              <EmptyState
                icon={<Database />}
                action={
                  !viewOnly &&
                  connections.length === 0 && (
                    <button type="button" className="primary" onClick={() => setConnForm(emptyForm())}>
                      {t('databases.newConnection')}
                    </button>
                  )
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
                onEdit={openEditEditor}
                onDelete={(row) => void handleDeleteRow(row)}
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
