// Database Explorer pane (PLAN.md §11.2):
//   - Connection list & editor (PostgreSQL, MySQL, MongoDB) with encrypted
//     credentials on the Hub; workspace layout persists `connId` ONLY.
//   - Machine SQLite mode opened from File Explorer ("Open as Database"),
//     read-only by default with an explicit user toggle to enable editing.
//   - Schema tree (tables, views, collections, columns & PK badges).
//   - Paginated data grid with parameterized filters, column sorting, and
//     single-row insert/edit/delete with 409 optimistic conflict warnings.
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  Database,
  Edit3,
  Eye,
  Lock,
  Pencil,
  PlugZap,
  Plus,
  RefreshCw,
  Table2,
  Trash2,
  Unlock,
  X,
} from 'lucide-react';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import * as L from '../../term/layout';
import type { PaneViewProps } from '../api';
import {
  DatabaseError,
  databasesApi,
  dbErrorText,
  DEFAULT_PORTS,
  FILTER_OPS,
  formatCellValue,
  parseCellInput,
  valueToInput,
  type CreateConnectionBody,
  type DbColumn,
  type DbConnectionSummary,
  type DbEngine,
  type DbObject,
  type DbSchemaResult,
  type FilterOp,
  type QueryRowsResult,
  type RemoteEngine,
  type RowFilter,
  type RowSort,
  type UpdateConnectionBody,
} from './api';
import './databases.css';

interface ConnFormState {
  editingId?: string;
  name: string;
  engine: RemoteEngine;
  host: string;
  port: string;
  database: string;
  username: string;
  password: string;
  clearPassword: boolean;
  authSource: string;
  ssl: boolean;
  readOnly: boolean;
  hasPassword: boolean;
}

function emptyForm(): ConnFormState {
  return {
    name: '',
    engine: 'postgres',
    host: '127.0.0.1',
    port: String(DEFAULT_PORTS.postgres),
    database: '',
    username: '',
    password: '',
    clearPassword: false,
    authSource: '',
    ssl: false,
    readOnly: false,
    hasPassword: false,
  };
}

function formFromSummary(c: DbConnectionSummary): ConnFormState {
  return {
    editingId: c.id,
    name: c.name,
    engine: c.engine,
    host: c.host,
    port: String(c.port),
    database: c.database,
    username: c.username,
    password: '',
    clearPassword: false,
    authSource: '',
    ssl: c.ssl,
    readOnly: c.readOnly,
    hasPassword: c.hasPassword,
  };
}

interface RowEditorState {
  mode: 'insert' | 'edit';
  original?: Record<string, unknown>;
  key?: Record<string, unknown>;
  fields: Record<string, { text: string; isNull: boolean }>;
}

interface ConflictState {
  action: 'update' | 'delete';
  current: Record<string, unknown> | null;
}

function extractKey(row: Record<string, unknown>, primaryKeys: readonly string[]): Record<string, unknown> {
  const key: Record<string, unknown> = {};
  for (const pk of primaryKeys) {
    if (Object.hasOwn(row, pk)) key[pk] = row[pk];
  }
  return key;
}

export function DatabasePane({ m, pane, view }: PaneViewProps) {
  const viewOnly = useStore((s) => s.viewOnly);
  const toast = useStore((s) => s.toast);

  const isSqlite = view.source === 'sqlite' && typeof view.path === 'string' && view.path.length > 0;
  const sqlitePath = isSqlite ? String(view.path) : '';
  const initialConnId = !isSqlite && typeof view.connId === 'string' ? view.connId : '';

  const [connections, setConnections] = useState<DbConnectionSummary[]>([]);
  const [selectedConnId, setSelectedConnId] = useState<string>(initialConnId);
  const [sqliteAllowWrite, setSqliteAllowWrite] = useState(false);

  const [connForm, setConnForm] = useState<ConnFormState | null>(null);
  const [savingConn, setSavingConn] = useState(false);
  const [testingConnId, setTestingConnId] = useState<string | null>(null);

  const [schema, setSchema] = useState<DbSchemaResult | null>(null);
  const [schemaLoading, setSchemaLoading] = useState(false);
  const [schemaError, setSchemaError] = useState<string | null>(null);
  const [objectFilter, setObjectFilter] = useState('');
  const [selectedObj, setSelectedObj] = useState<{ schema?: string; name: string } | null>(null);
  const [expandedObjs, setExpandedObjs] = useState<Record<string, boolean>>({});

  const [rowsResult, setRowsResult] = useState<QueryRowsResult | null>(null);
  const [rowsLoading, setRowsLoading] = useState(false);
  const [rowsError, setRowsError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [filters, setFilters] = useState<RowFilter[]>([]);
  const [sort, setSort] = useState<RowSort[]>([]);

  // Filter draft bar state
  const [filterCol, setFilterCol] = useState('');
  const [filterOp, setFilterOp] = useState<FilterOp>('eq');
  const [filterVal, setFilterVal] = useState('');

  // Row editor & conflict state
  const [rowEditor, setRowEditor] = useState<RowEditorState | null>(null);
  const [mutatingRow, setMutatingRow] = useState(false);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const selectedConn = useMemo(() => connections.find((c) => c.id === selectedConnId) ?? null, [connections, selectedConnId]);

  const activeEngine: DbEngine = isSqlite ? 'sqlite' : (schema?.engine ?? selectedConn?.engine ?? 'postgres');
  const isReadOnly =
    viewOnly || (isSqlite ? !sqliteAllowWrite : Boolean(selectedConn?.readOnly || schema?.readOnly || rowsResult?.readOnly));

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

  const loadConnections = useCallback(
    async (signal?: AbortSignal) => {
      if (isSqlite) return;
      try {
        const res = await databasesApi.listConnections(signal);
        setConnections(res.connections);
      } catch (e) {
        if ((e as Error)?.name === 'AbortError') return;
        setSchemaError(dbErrorText(e));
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
          if (prev && res.objects.some((o) => o.name === prev.name && (o.schema ?? '') === (prev.schema ?? ''))) return prev;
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
        if (res.columns.length > 0) {
          setFilterCol((cur) => (cur && res.columns.some((c) => c.name === cur) ? cur : res.columns[0]!.name));
        }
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

  const filteredObjects = useMemo(() => {
    const list = schema?.objects ?? [];
    const q = objectFilter.trim().toLowerCase();
    if (!q) return list;
    return list.filter((o) => o.name.toLowerCase().includes(q) || (o.schema?.toLowerCase().includes(q) ?? false));
  }, [schema, objectFilter]);

  const activeColumns: DbColumn[] = useMemo(() => {
    if (rowsResult?.columns?.length) return rowsResult.columns;
    if (!selectedObj || !schema) return [];
    const found = schema.objects.find((o) => o.name === selectedObj.name && (o.schema ?? '') === (selectedObj.schema ?? ''));
    return found?.columns ?? [];
  }, [rowsResult, selectedObj, schema]);

  const canMutateTable = !isReadOnly && (rowsResult?.primaryKeys.length ?? 0) > 0;

  // ---- Connection CRUD handlers ----

  const submitConnForm = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!connForm || savingConn) return;
    setSavingConn(true);
    try {
      const portNum = Number(connForm.port);
      if (connForm.editingId) {
        const body: UpdateConnectionBody = {
          name: connForm.name.trim(),
          engine: connForm.engine,
          host: connForm.host.trim(),
          port: Number.isInteger(portNum) && portNum > 0 ? portNum : DEFAULT_PORTS[connForm.engine],
          database: connForm.database.trim(),
          username: connForm.username.trim(),
          ssl: connForm.ssl,
          readOnly: connForm.readOnly,
          ...(connForm.clearPassword ? { password: null } : connForm.password ? { password: connForm.password } : {}),
          ...(connForm.authSource.trim() ? { authSource: connForm.authSource.trim() } : {}),
        };
        const res = await databasesApi.updateConnection(connForm.editingId, body);
        setConnForm(null);
        await loadConnections();
        if (selectedConnId === res.connection.id) setReloadTick((n) => n + 1);
      } else {
        const body: CreateConnectionBody = {
          name: connForm.name.trim(),
          engine: connForm.engine,
          host: connForm.host.trim(),
          port: Number.isInteger(portNum) && portNum > 0 ? portNum : DEFAULT_PORTS[connForm.engine],
          database: connForm.database.trim(),
          username: connForm.username.trim(),
          ...(connForm.password ? { password: connForm.password } : {}),
          ...(connForm.authSource.trim() ? { authSource: connForm.authSource.trim() } : {}),
          ssl: connForm.ssl,
          readOnly: connForm.readOnly,
        };
        const res = await databasesApi.createConnection(body);
        setConnForm(null);
        await loadConnections();
        selectConnection(res.connection.id);
      }
    } catch (e) {
      toast(dbErrorText(e), undefined, undefined, 'error');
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
      toast(dbErrorText(e), undefined, undefined, 'error');
    } finally {
      setTestingConnId(null);
    }
  };

  const handleDeleteConnection = async (conn: DbConnectionSummary) => {
    if (typeof window !== 'undefined' && !window.confirm(t('databases.deleteConnectionConfirm', { name: conn.name }))) {
      return;
    }
    try {
      await databasesApi.deleteConnection(conn.id);
      if (selectedConnId === conn.id) selectConnection('');
      await loadConnections();
    } catch (e) {
      toast(dbErrorText(e), undefined, undefined, 'error');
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
      toast(dbErrorText(e), undefined, undefined, 'error');
    }
  };

  // ---- Filtering & sorting ----

  const addFilter = (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!filterCol) return;
    const needsVal = filterOp !== 'is_null' && filterOp !== 'is_not_null';
    const colMeta = activeColumns.find((c) => c.name === filterCol);
    const parsedVal = needsVal ? parseCellInput(filterVal, colMeta?.type ?? 'text', false, activeEngine) : undefined;
    setFilters((prev) => [...prev, { column: filterCol, op: filterOp, ...(needsVal ? { value: parsedVal } : {}) }]);
    setFilterVal('');
    setPage(1);
  };

  const toggleSort = (colName: string) => {
    setSort((prev) => {
      const existing = prev.find((s) => s.column === colName);
      if (!existing) return [{ column: colName, dir: 'asc' }];
      if (existing.dir === 'asc') return [{ column: colName, dir: 'desc' }];
      return [];
    });
    setPage(1);
  };

  // ---- Single-row insert / edit / delete with optimistic conflict detection ----

  const openInsertEditor = () => {
    const fields: Record<string, { text: string; isNull: boolean }> = {};
    for (const c of activeColumns) {
      fields[c.name] = { text: '', isNull: c.nullable };
    }
    setConflict(null);
    setRowEditor({ mode: 'insert', fields });
  };

  const openEditEditor = (row: Record<string, unknown>) => {
    if (!rowsResult) return;
    const fields: Record<string, { text: string; isNull: boolean }> = {};
    for (const c of activeColumns) {
      const v = row[c.name];
      fields[c.name] = { text: valueToInput(v), isNull: v === null || v === undefined };
    }
    setConflict(null);
    setRowEditor({
      mode: 'edit',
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
      if (rowEditor.mode === 'insert') {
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
        setReloadTick((n) => n + 1);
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
        setReloadTick((n) => n + 1);
      }
    } catch (e) {
      if (e instanceof DatabaseError && e.code === 'conflict') {
        setConflict({ action: 'update', current: e.current ?? null });
      } else {
        toast(dbErrorText(e), undefined, undefined, 'error');
      }
    } finally {
      setMutatingRow(false);
    }
  };

  const handleDeleteRow = async (row: Record<string, unknown>) => {
    if (!selectedObj || !rowsResult || mutatingRow) return;
    if (typeof window !== 'undefined' && !window.confirm(t('databases.rows.deleteConfirm'))) return;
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
      setReloadTick((n) => n + 1);
    } catch (e) {
      if (e instanceof DatabaseError && e.code === 'conflict') {
        setConflict({ action: 'delete', current: e.current ?? null });
      } else {
        toast(dbErrorText(e), undefined, undefined, 'error');
      }
    } finally {
      setMutatingRow(false);
    }
  };

  const handleReloadAfterConflict = () => {
    const latest = conflict?.current ?? null;
    setConflict(null);
    setReloadTick((n) => n + 1);
    if (rowEditor?.mode === 'edit') {
      if (latest) openEditEditor(latest);
      else setRowEditor(null);
    }
  };

  const totalPages = rowsResult && rowsResult.total !== null ? Math.max(1, Math.ceil(rowsResult.total / rowsResult.pageSize)) : page;

  return (
    <div className="db-pane" data-engine={activeEngine}>
      <aside className="db-sidebar">
        {isSqlite ? (
          <div className="db-sqlite-card">
            <div className="db-section-head">
              <span className="db-section-title">
                <Database className="db-ico" /> {t('databases.engine.sqlite')}
              </span>
              <span className={`db-badge ${sqliteAllowWrite ? 'warn' : ''}`}>
                {sqliteAllowWrite ? t('databases.sqlite.editable') : t('databases.sqlite.readOnly')}
              </span>
            </div>
            <div className="db-sqlite-path" title={sqlitePath}>
              {sqlitePath}
            </div>
            {!viewOnly && (
              <div className="db-sqlite-actions">
                <button
                  type="button"
                  className={`db-btn ${sqliteAllowWrite ? 'warn' : ''}`}
                  onClick={() => {
                    setSqliteAllowWrite((v) => !v);
                    setConflict(null);
                    setRowEditor(null);
                  }}
                >
                  {sqliteAllowWrite ? <Lock className="db-ico" /> : <Unlock className="db-ico" />}
                  {sqliteAllowWrite ? t('databases.sqlite.disableEdit') : t('databases.sqlite.enableEdit')}
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="db-connections">
            <div className="db-section-head">
              <span className="db-section-title">{t('databases.connections')}</span>
              {!viewOnly && (
                <button
                  type="button"
                  className="icon"
                  title={t('databases.newConnection')}
                  aria-label={t('databases.newConnection')}
                  onClick={() => setConnForm(emptyForm())}
                >
                  <Plus />
                </button>
              )}
            </div>
            {connections.length === 0 ? (
              <div className="db-muted">{t('databases.noConnections')}</div>
            ) : (
              <ul className="db-conn-list" role="listbox" aria-label={t('databases.connections')}>
                {connections.map((c) => {
                  const active = c.id === selectedConnId;
                  return (
                    <li key={c.id} className={`db-conn-item ${active ? 'active' : ''}`}>
                      <button type="button" className="db-conn-select" aria-selected={active} onClick={() => selectConnection(c.id)}>
                        <span className="db-conn-name">{c.name}</span>
                        <span className="db-conn-meta">
                          {t(`databases.engine.${c.engine}`)} · {c.host}:{c.port}
                        </span>
                      </button>
                      {!viewOnly && (
                        <div className="db-conn-ops">
                          <button
                            type="button"
                            className="icon"
                            title={t('databases.test')}
                            aria-label={`${t('databases.test')} ${c.name}`}
                            disabled={testingConnId === c.id}
                            onClick={() => void handleTestConnection(c.id)}
                          >
                            <PlugZap />
                          </button>
                          <button
                            type="button"
                            className="icon"
                            title={t('databases.edit')}
                            aria-label={`${t('databases.edit')} ${c.name}`}
                            onClick={() => setConnForm(formFromSummary(c))}
                          >
                            <Pencil />
                          </button>
                          <button
                            type="button"
                            className="icon"
                            title={t('databases.delete')}
                            aria-label={`${t('databases.delete')} ${c.name}`}
                            onClick={() => void handleDeleteConnection(c)}
                          >
                            <Trash2 />
                          </button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        <div className="db-schema">
          <div className="db-section-head">
            <span className="db-section-title">{t('databases.tables')}</span>
            <button
              type="button"
              className="icon"
              title={t('databases.refresh')}
              aria-label={t('databases.refresh')}
              onClick={() => setReloadTick((n) => n + 1)}
            >
              <RefreshCw />
            </button>
          </div>
          <input
            type="search"
            className="db-search"
            placeholder={t('databases.filterObjects')}
            value={objectFilter}
            onChange={(e) => setObjectFilter(e.target.value)}
          />
          {schemaLoading && <div className="db-muted">{t('databases.rows.loading')}</div>}
          {schemaError && (
            <div className="db-error" role="alert">
              {schemaError}
            </div>
          )}
          {!schemaLoading && !schemaError && schema && filteredObjects.length === 0 && (
            <div className="db-muted">{t('databases.noObjects')}</div>
          )}
          <ul className="db-obj-list">
            {filteredObjects.map((obj: DbObject) => {
              const key = `${obj.schema ?? ''}.${obj.name}`;
              const isSelected = selectedObj?.name === obj.name && (selectedObj.schema ?? '') === (obj.schema ?? '');
              const expanded = Boolean(expandedObjs[key]);
              return (
                <li key={key} className="db-obj-entry">
                  <div className={`db-obj-row ${isSelected ? 'active' : ''}`}>
                    <button
                      type="button"
                      className="db-obj-btn"
                      onClick={() => {
                        setSelectedObj({ ...(obj.schema ? { schema: obj.schema } : {}), name: obj.name });
                        setPage(1);
                        setFilters([]);
                        setSort([]);
                        setConflict(null);
                        setRowEditor(null);
                      }}
                    >
                      {obj.kind === 'view' ? <Eye className="db-ico" /> : <Table2 className="db-ico" />}
                      <span className="db-obj-name">{obj.schema ? `${obj.schema}.${obj.name}` : obj.name}</span>
                      {obj.kind === 'view' && <span className="db-badge">{t('databases.badge.view')}</span>}
                    </button>
                    {obj.columns && obj.columns.length > 0 && (
                      <button
                        type="button"
                        className="db-cols-toggle"
                        aria-expanded={expanded}
                        onClick={() => setExpandedObjs((prev) => ({ ...prev, [key]: !prev[key] }))}
                      >
                        {obj.columns.length}
                      </button>
                    )}
                  </div>
                  {expanded && obj.columns && (
                    <ul className="db-col-list">
                      {obj.columns.map((c) => (
                        <li key={c.name} className="db-col-item">
                          <span className="db-col-name">{c.name}</span>
                          {c.primaryKey && <span className="db-badge pk">{t('databases.badge.pk')}</span>}
                          <span className="db-col-type">{c.type}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      </aside>

      <main className="db-main">
        {connForm && (
          <form
            className="db-modal"
            onSubmit={(e) => void submitConnForm(e)}
            aria-label={t(connForm.editingId ? 'databases.editConnection' : 'databases.newConnection')}
          >
            <div className="db-modal-head">
              <strong>{t(connForm.editingId ? 'databases.editConnection' : 'databases.newConnection')}</strong>
              <button type="button" className="icon" onClick={() => setConnForm(null)} aria-label={t('databases.cancel')}>
                <X />
              </button>
            </div>
            <div className="db-form-grid">
              <label>
                <span>{t('databases.field.name')}</span>
                <input required value={connForm.name} onChange={(e) => setConnForm({ ...connForm, name: e.target.value })} />
              </label>
              <label>
                <span>{t('databases.field.engine')}</span>
                <select
                  value={connForm.engine}
                  onChange={(e) => {
                    const next = e.target.value as RemoteEngine;
                    setConnForm({ ...connForm, engine: next, port: String(DEFAULT_PORTS[next]) });
                  }}
                >
                  <option value="postgres">{t('databases.engine.postgres')}</option>
                  <option value="mysql">{t('databases.engine.mysql')}</option>
                  <option value="mongodb">{t('databases.engine.mongodb')}</option>
                </select>
              </label>
              <label>
                <span>{t('databases.field.host')}</span>
                <input required value={connForm.host} onChange={(e) => setConnForm({ ...connForm, host: e.target.value })} />
              </label>
              <label>
                <span>{t('databases.field.port')}</span>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  value={connForm.port}
                  onChange={(e) => setConnForm({ ...connForm, port: e.target.value })}
                />
              </label>
              <label>
                <span>{t('databases.field.database')}</span>
                <input value={connForm.database} onChange={(e) => setConnForm({ ...connForm, database: e.target.value })} />
              </label>
              <label>
                <span>{t('databases.field.username')}</span>
                <input value={connForm.username} onChange={(e) => setConnForm({ ...connForm, username: e.target.value })} />
              </label>
              <label>
                <span>{t('databases.field.password')}</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  placeholder={connForm.editingId && connForm.hasPassword ? t('databases.field.passwordUnchanged') : ''}
                  value={connForm.password}
                  onChange={(e) => setConnForm({ ...connForm, password: e.target.value, clearPassword: false })}
                />
              </label>
              {connForm.engine === 'mongodb' && (
                <label>
                  <span>{t('databases.field.authSource')}</span>
                  <input value={connForm.authSource} onChange={(e) => setConnForm({ ...connForm, authSource: e.target.value })} />
                </label>
              )}
            </div>
            <div className="db-form-checks">
              <label className="db-check">
                <input type="checkbox" checked={connForm.ssl} onChange={(e) => setConnForm({ ...connForm, ssl: e.target.checked })} />
                {t('databases.field.ssl')}
              </label>
              <label className="db-check">
                <input
                  type="checkbox"
                  checked={connForm.readOnly}
                  onChange={(e) => setConnForm({ ...connForm, readOnly: e.target.checked })}
                />
                {t('databases.field.readOnly')}
              </label>
              {connForm.editingId && connForm.hasPassword && (
                <label className="db-check">
                  <input
                    type="checkbox"
                    checked={connForm.clearPassword}
                    onChange={(e) => setConnForm({ ...connForm, clearPassword: e.target.checked, password: '' })}
                  />
                  {t('databases.field.clearPassword')}
                </label>
              )}
            </div>
            <div className="db-modal-actions">
              <button type="button" className="db-btn" onClick={() => setConnForm(null)}>
                {t('databases.cancel')}
              </button>
              <button type="submit" className="db-btn primary" disabled={savingConn}>
                {t('databases.save')}
              </button>
            </div>
          </form>
        )}

        {conflict && (
          <div className="db-conflict" role="alert">
            <div className="db-conflict-head">
              <AlertTriangle className="db-ico" />
              <strong>{t('databases.conflict.title')}</strong>
            </div>
            <p>{conflict.current ? t('databases.conflict.modified') : t('databases.conflict.deleted')}</p>
            {conflict.current && (
              <div className="db-conflict-current">
                <div className="db-conflict-label">{t('databases.conflict.currentValues')}</div>
                <pre>{JSON.stringify(conflict.current, null, 2)}</pre>
              </div>
            )}
            <div className="db-conflict-actions">
              <button type="button" className="db-btn primary" onClick={handleReloadAfterConflict}>
                {t('databases.conflict.reload')}
              </button>
              <button type="button" className="db-btn" onClick={() => setConflict(null)}>
                {t('databases.conflict.dismiss')}
              </button>
            </div>
          </div>
        )}

        {!isSqlite && !selectedConnId ? (
          <div className="db-empty">{t('databases.selectPrompt')}</div>
        ) : !selectedObj ? (
          <div className="db-empty">{t('databases.selectTable')}</div>
        ) : (
          <>
            <div className="db-toolbar">
              <span className="db-active-title">{selectedObj.schema ? `${selectedObj.schema}.${selectedObj.name}` : selectedObj.name}</span>
              {isReadOnly && <span className="db-badge">{t('databases.badge.readOnly')}</span>}
              {!isReadOnly && (rowsResult?.primaryKeys.length ?? 0) === 0 && rowsResult && (
                <span className="db-muted">{t('databases.rows.noPrimaryKey')}</span>
              )}
              <span className="spacer" />
              {!isReadOnly && (
                <button type="button" className="db-btn primary" onClick={openInsertEditor}>
                  <Plus className="db-ico" /> {t('databases.rows.add')}
                </button>
              )}
              <button type="button" className="db-btn" onClick={() => setReloadTick((n) => n + 1)}>
                <RefreshCw className="db-ico" /> {t('databases.refresh')}
              </button>
              {!viewOnly && (
                <button type="button" className="db-btn" onClick={() => void handleDisconnect()}>
                  {t('databases.disconnect')}
                </button>
              )}
            </div>

            {isSqlite && sqliteAllowWrite && <div className="db-edit-banner">{t('databases.sqlite.editNotice')}</div>}

            <form className="db-filter-bar" onSubmit={addFilter}>
              <select aria-label={t('databases.filter.column')} value={filterCol} onChange={(e) => setFilterCol(e.target.value)}>
                {activeColumns.map((c) => (
                  <option key={c.name} value={c.name}>
                    {c.name}
                  </option>
                ))}
              </select>
              <select aria-label={t('databases.filter.op')} value={filterOp} onChange={(e) => setFilterOp(e.target.value as FilterOp)}>
                {FILTER_OPS.map((op) => (
                  <option key={op} value={op}>
                    {t(`databases.filter.op.${op}`)}
                  </option>
                ))}
              </select>
              {filterOp !== 'is_null' && filterOp !== 'is_not_null' && (
                <input
                  aria-label={t('databases.filter.value')}
                  placeholder={t('databases.filter.value')}
                  value={filterVal}
                  onChange={(e) => setFilterVal(e.target.value)}
                />
              )}
              <button type="submit" className="db-btn">
                {t('databases.filter.add')}
              </button>
              {filters.length > 0 && (
                <button
                  type="button"
                  className="db-btn"
                  onClick={() => {
                    setFilters([]);
                    setPage(1);
                  }}
                >
                  {t('databases.filter.clear')}
                </button>
              )}
            </form>

            {filters.length > 0 && (
              <div className="db-filter-chips">
                {filters.map((f, idx) => (
                  <span key={`${f.column}:${f.op}:${idx}`} className="db-chip">
                    {f.column} {t(`databases.filter.op.${f.op}`)}{' '}
                    {f.op !== 'is_null' && f.op !== 'is_not_null' ? String(f.value ?? '') : ''}
                    <button
                      type="button"
                      className="db-chip-x"
                      aria-label={t('databases.filter.clear')}
                      onClick={() => {
                        setFilters((prev) => prev.filter((_, i) => i !== idx));
                        setPage(1);
                      }}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}

            {rowEditor && (
              <form
                className="db-row-editor"
                onSubmit={(e) => void submitRowEditor(e)}
                aria-label={t(rowEditor.mode === 'insert' ? 'databases.rows.add' : 'databases.rows.edit')}
              >
                <div className="db-modal-head">
                  <strong>{t(rowEditor.mode === 'insert' ? 'databases.rows.add' : 'databases.rows.edit')}</strong>
                  <button type="button" className="icon" onClick={() => setRowEditor(null)} aria-label={t('databases.cancel')}>
                    <X />
                  </button>
                </div>
                <div className="db-row-fields">
                  {activeColumns.map((c) => {
                    const field = rowEditor.fields[c.name] ?? { text: '', isNull: false };
                    return (
                      <div key={c.name} className="db-row-field">
                        <label htmlFor={`db-field-${c.name}`}>
                          <span>{c.name}</span>
                          <span className="db-col-type">{c.type}</span>
                          {c.primaryKey && <span className="db-badge pk">{t('databases.badge.pk')}</span>}
                        </label>
                        <div className="db-row-input-wrap">
                          <input
                            id={`db-field-${c.name}`}
                            disabled={field.isNull || (rowEditor.mode === 'edit' && activeEngine === 'mongodb' && c.name === '_id')}
                            value={field.text}
                            onChange={(e) =>
                              setRowEditor((prev) =>
                                prev ? { ...prev, fields: { ...prev.fields, [c.name]: { text: e.target.value, isNull: false } } } : null,
                              )
                            }
                          />
                          {c.nullable && (
                            <label className="db-null-toggle">
                              <input
                                type="checkbox"
                                checked={field.isNull}
                                onChange={(e) =>
                                  setRowEditor((prev) =>
                                    prev
                                      ? {
                                          ...prev,
                                          fields: {
                                            ...prev.fields,
                                            [c.name]: { text: field.text, isNull: e.target.checked },
                                          },
                                        }
                                      : null,
                                  )
                                }
                              />
                              {t('databases.rows.setNull')}
                            </label>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div className="db-modal-actions">
                  <button type="button" className="db-btn" onClick={() => setRowEditor(null)}>
                    {t('databases.cancel')}
                  </button>
                  <button type="submit" className="db-btn primary" disabled={mutatingRow}>
                    {t('databases.save')}
                  </button>
                </div>
              </form>
            )}

            {rowsError && (
              <div className="db-error" role="alert">
                {rowsError}
              </div>
            )}

            <div className="db-grid-wrap">
              {rowsLoading && !rowsResult ? (
                <div className="db-empty">{t('databases.rows.loading')}</div>
              ) : !rowsResult || rowsResult.rows.length === 0 ? (
                <div className="db-empty">{t('databases.rows.empty')}</div>
              ) : (
                <table className="db-grid">
                  <thead>
                    <tr>
                      {activeColumns.map((col) => {
                        const s = sort.find((x) => x.column === col.name);
                        return (
                          <th key={col.name} className="db-grid-th">
                            <button type="button" className="db-th-btn" onClick={() => toggleSort(col.name)}>
                              <span>{col.name}</span>
                              {col.primaryKey && <span className="db-badge pk">{t('databases.badge.pk')}</span>}
                              {s?.dir === 'asc' && <ArrowUp className="db-ico" />}
                              {s?.dir === 'desc' && <ArrowDown className="db-ico" />}
                            </button>
                          </th>
                        );
                      })}
                      {canMutateTable && <th className="db-grid-th db-actions-col">{t('databases.rows.actions')}</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {rowsResult.rows.map((row, idx) => (
                      <tr key={idx}>
                        {activeColumns.map((col) => {
                          const cell = formatCellValue(row[col.name]);
                          return (
                            <td key={col.name} className={cell.isNull ? 'null' : ''} title={cell.text}>
                              {cell.text}
                            </td>
                          );
                        })}
                        {canMutateTable && (
                          <td className="db-row-actions">
                            <button
                              type="button"
                              className="icon"
                              title={t('databases.rows.edit')}
                              aria-label={t('databases.rows.edit')}
                              onClick={() => openEditEditor(row)}
                            >
                              <Edit3 />
                            </button>
                            <button
                              type="button"
                              className="icon"
                              title={t('databases.rows.delete')}
                              aria-label={t('databases.rows.delete')}
                              disabled={mutatingRow}
                              onClick={() => void handleDeleteRow(row)}
                            >
                              <Trash2 />
                            </button>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

            {rowsResult && (
              <div className="db-pager">
                <span className="db-muted">
                  {t('databases.rows.pageInfo', {
                    page: rowsResult.page,
                    pages: totalPages,
                    total: rowsResult.total ?? rowsResult.rows.length,
                  })}
                </span>
                <span className="spacer" />
                <label className="db-pagesize">
                  <span>{t('databases.rows.pageSize')}</span>
                  <select
                    value={pageSize}
                    onChange={(e) => {
                      setPageSize(Number(e.target.value));
                      setPage(1);
                    }}
                  >
                    {[25, 50, 100, 200].map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className="db-btn"
                  disabled={page <= 1 || rowsLoading}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  <ChevronLeft className="db-ico" /> {t('databases.rows.prev')}
                </button>
                <button
                  type="button"
                  className="db-btn"
                  disabled={!rowsResult.hasMore || rowsLoading}
                  onClick={() => setPage((p) => p + 1)}
                >
                  {t('databases.rows.next')} <ChevronRight className="db-ico" />
                </button>
              </div>
            )}
          </>
        )}
      </main>
    </div>
  );
}
