// Database Viewer client API, layout helpers and cell formatting/parsing
// utilities (backend/features/databases). Layout views store ONLY `connId`
// (for saved connections) or `{ source: 'sqlite', path }` (for machine SQLite
// files) — never passwords, credentials or DSNs.
import { actions } from '../../actions';
import { t } from '../../i18n';
import { answer, jsonInit, makeErrorText, PluginError, type AnswerBody } from '../../lib/pluginApi';
import type { PluginView } from '../../term/layout';

export type RemoteEngine = 'postgres' | 'mysql' | 'mongodb';
export type DbEngine = RemoteEngine | 'sqlite';
export type FilterOp = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'like' | 'is_null' | 'is_not_null';

export const DEFAULT_PORTS: Readonly<Record<RemoteEngine, number>> = {
  postgres: 5432,
  mysql: 3306,
  mongodb: 27017,
};

export const FILTER_OPS: readonly FilterOp[] = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'is_null', 'is_not_null'];

export interface DbConnectionSummary {
  id: string;
  name: string;
  engine: RemoteEngine;
  host: string;
  port: number;
  database: string;
  username: string;
  ssl: boolean;
  hasPassword: boolean;
  readOnly: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DbSessionInfo {
  connId: string;
  engine: RemoteEngine;
  createdAt: string;
  lastUsed: string;
  inFlight: number;
}

export interface DbColumn {
  name: string;
  type: string;
  nullable: boolean;
  primaryKey: boolean;
  defaultValue?: string | null;
}

export interface DbObject {
  schema?: string;
  name: string;
  kind: 'table' | 'view' | 'collection';
  columns?: DbColumn[];
  rowCountEstimate?: number;
}

export interface DbSchemaResult {
  engine: DbEngine;
  database: string;
  readOnly: boolean;
  objects: DbObject[];
}

export interface RowFilter {
  column: string;
  op: FilterOp;
  value?: unknown;
}

export interface RowSort {
  column: string;
  dir: 'asc' | 'desc';
}

export interface QueryRowsParams {
  schema?: string;
  table: string;
  page?: number;
  pageSize?: number;
  filters?: RowFilter[];
  sort?: RowSort[];
}

export interface QueryRowsResult {
  columns: DbColumn[];
  rows: Record<string, unknown>[];
  page: number;
  pageSize: number;
  total: number | null;
  hasMore: boolean;
  primaryKeys: string[];
  readOnly: boolean;
}

export interface CreateConnectionBody {
  name: string;
  engine: RemoteEngine;
  host: string;
  port?: number;
  database?: string;
  username?: string;
  password?: string;
  authSource?: string;
  ssl?: boolean;
  readOnly?: boolean;
}

export interface UpdateConnectionBody {
  name?: string;
  engine?: RemoteEngine;
  host?: string;
  port?: number;
  database?: string;
  username?: string;
  password?: string | null;
  authSource?: string | null;
  ssl?: boolean;
  readOnly?: boolean;
}

export class DatabaseError extends PluginError {
  readonly status: number;
  readonly current?: Record<string, unknown> | null;

  constructor(code: string, message: string, status = 400, current?: Record<string, unknown> | null) {
    super(code, message);
    this.name = 'DatabaseError';
    this.status = status;
    this.current = current;
  }
}

function makeFailure(r: Response, j: AnswerBody): DatabaseError {
  const code = typeof j.error === 'string' && j.error ? j.error : `http_${r.status}`;
  const message = typeof j.message === 'string' && j.message ? j.message : r.statusText || code;
  const current =
    j.current === null
      ? null
      : typeof j.current === 'object' && j.current !== null && !Array.isArray(j.current)
        ? (j.current as Record<string, unknown>)
        : undefined;
  return new DatabaseError(code, message, r.status, current);
}

const isAbortError = (e: unknown, signal?: AbortSignal | null): boolean =>
  !!signal?.aborted || (typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'AbortError');

async function send<T>(url: string, init?: RequestInit): Promise<T> {
  let r: Response;
  try {
    r = await fetch(url, init);
  } catch (e) {
    if (isAbortError(e, init?.signal)) throw e;
    throw new DatabaseError('network', e instanceof Error ? e.message : String(e), 0);
  }
  return answer<T>(r, makeFailure);
}

function rowsSearchParams(q: QueryRowsParams, extra: Record<string, string> = {}): string {
  const sp = new URLSearchParams(extra);
  sp.set('table', q.table);
  if (q.schema) sp.set('schema', q.schema);
  if (q.page !== undefined) sp.set('page', String(q.page));
  if (q.pageSize !== undefined) sp.set('pageSize', String(q.pageSize));
  if (q.filters && q.filters.length > 0) sp.set('filters', JSON.stringify(q.filters));
  if (q.sort && q.sort.length > 0) sp.set('sort', JSON.stringify(q.sort));
  return sp.toString();
}

const connBase = (connId: string) => `/api/p/databases/connections/${encodeURIComponent(connId)}`;
const sqliteBase = (m: string) => `/api/m/${encodeURIComponent(m)}/p/databases/sqlite`;

export const databasesApi = {
  listConnections: (signal?: AbortSignal) =>
    send<{ connections: DbConnectionSummary[]; sessions: DbSessionInfo[]; maxSessions: number }>('/api/p/databases/connections', {
      cache: 'no-store',
      signal,
    }),
  createConnection: (body: CreateConnectionBody) =>
    send<{ connection: DbConnectionSummary }>('/api/p/databases/connections', jsonInit('POST', body)),
  updateConnection: (connId: string, body: UpdateConnectionBody) =>
    send<{ connection: DbConnectionSummary }>(connBase(connId), jsonInit('PATCH', body)),
  deleteConnection: (connId: string) => send<{ ok: boolean }>(connBase(connId), { method: 'DELETE' }),
  testConnection: (connId: string) => send<{ ok: boolean; latencyMs: number }>(`${connBase(connId)}/test`, { method: 'POST' }),
  closeSession: (connId: string) => send<{ ok: boolean; closed: boolean }>(`${connBase(connId)}/session`, { method: 'DELETE' }),
  schema: (connId: string, signal?: AbortSignal) => send<DbSchemaResult>(`${connBase(connId)}/schema`, { cache: 'no-store', signal }),
  queryRows: (connId: string, params: QueryRowsParams, signal?: AbortSignal) =>
    send<QueryRowsResult>(`${connBase(connId)}/rows?${rowsSearchParams(params)}`, { cache: 'no-store', signal }),
  insertRow: (connId: string, body: { schema?: string; table: string; values: Record<string, unknown> }) =>
    send<{ inserted: number; row?: Record<string, unknown> }>(`${connBase(connId)}/rows`, jsonInit('POST', body)),
  updateRow: (
    connId: string,
    body: {
      schema?: string;
      table: string;
      key: Record<string, unknown>;
      original: Record<string, unknown>;
      changes: Record<string, unknown>;
    },
  ) => send<{ updated: number; row?: Record<string, unknown> }>(`${connBase(connId)}/rows`, jsonInit('PATCH', body)),
  deleteRow: (connId: string, body: { schema?: string; table: string; key: Record<string, unknown>; original: Record<string, unknown> }) =>
    send<{ deleted: number }>(`${connBase(connId)}/rows/delete`, jsonInit('POST', body)),

  // Machine-side SQLite routes.
  sqliteSchema: (m: string, path: string, signal?: AbortSignal) =>
    send<DbSchemaResult>(`${sqliteBase(m)}/schema?${new URLSearchParams({ path }).toString()}`, { cache: 'no-store', signal }),
  sqliteRows: (m: string, path: string, params: QueryRowsParams, signal?: AbortSignal) =>
    send<QueryRowsResult>(`${sqliteBase(m)}/rows?${rowsSearchParams(params, { path })}`, { cache: 'no-store', signal }),
  sqliteInsertRow: (m: string, body: { path: string; table: string; values: Record<string, unknown>; allowWrite: boolean }) =>
    send<{ inserted: number; row?: Record<string, unknown> }>(`${sqliteBase(m)}/rows`, jsonInit('POST', body)),
  sqliteUpdateRow: (
    m: string,
    body: {
      path: string;
      table: string;
      key: Record<string, unknown>;
      original: Record<string, unknown>;
      changes: Record<string, unknown>;
      allowWrite: boolean;
    },
  ) => send<{ updated: number; row?: Record<string, unknown> }>(`${sqliteBase(m)}/rows`, jsonInit('PATCH', body)),
  sqliteDeleteRow: (
    m: string,
    body: {
      path: string;
      table: string;
      key: Record<string, unknown>;
      original: Record<string, unknown>;
      allowWrite: boolean;
    },
  ) => send<{ deleted: number }>(`${sqliteBase(m)}/rows/delete`, jsonInit('POST', body)),
  sqliteClose: (m: string, path: string) =>
    send<{ ok: boolean; closed: boolean }>(`${sqliteBase(m)}/session?${new URLSearchParams({ path }).toString()}`, { method: 'DELETE' }),
};

export const dbErrorText = makeErrorText(DatabaseError, 'databases.error', {
  special: (e) => (e.code === 'network' ? t('databases.error.network', { error: e.message }) : undefined),
});

/** Opens a Database Explorer tab on machine m. Layout stores ONLY `connId`
 * (or `{ source: 'sqlite', path }` for SQLite files) — never credentials. */
export async function openDatabaseTab(m: string, opts: { connId?: string; path?: string } = {}): Promise<string | undefined> {
  if (opts.path) {
    return actions.openView(m, { plugin: 'databases', kind: 'explorer', source: 'sqlite', path: opts.path }, { tab: true });
  }
  return actions.openView(m, { plugin: 'databases', kind: 'explorer', ...(opts.connId ? { connId: opts.connId } : {}) }, { tab: true });
}

/** Computes a safe tab title from a Database Explorer layout view. */
export function databaseViewTitle(v: PluginView, connName?: string): string {
  if (v.source === 'sqlite' && typeof v.path === 'string' && v.path) {
    const clean = v.path.replace(/\/+$/, '');
    const i = clean.lastIndexOf('/');
    return i >= 0 ? clean.slice(i + 1) || clean : clean;
  }
  if (connName) return connName;
  return t('databases.title');
}

/** Formats a cell value for grid display. */
export function formatCellValue(v: unknown): { text: string; isNull: boolean } {
  if (v === null || v === undefined) return { text: t('databases.rows.null'), isNull: true };
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (o.$type === 'bytes' && typeof o.base64 === 'string') {
      const approx = Math.floor((o.base64.replace(/=+$/, '').length * 3) / 4);
      return { text: t('databases.rows.bytes', { n: approx }), isNull: false };
    }
    if (typeof o.$oid === 'string' && Object.keys(o).length === 1) {
      return { text: o.$oid, isNull: false };
    }
    return { text: JSON.stringify(v), isNull: false };
  }
  return { text: String(v), isNull: false };
}

/** Converts a cell value to an editable string for the row form. */
export function valueToInput(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** Parses user input back to a typed value according to column type. */
export function parseCellInput(raw: string, columnType: string, isNull: boolean, engine: DbEngine): unknown {
  if (isNull) return null;
  const lower = columnType.toLowerCase();
  if (engine === 'mongodb') {
    const trimmed = raw.trim();
    if (trimmed === 'true') return true;
    if (trimmed === 'false') return false;
    if (trimmed !== '' && !Number.isNaN(Number(trimmed)) && /^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return raw;
      }
    }
    return raw;
  }
  if (/(^|\b)(bool|boolean)(\b|$)/.test(lower)) {
    const t0 = raw.trim().toLowerCase();
    if (t0 === 'true' || t0 === '1') return true;
    if (t0 === 'false' || t0 === '0') return false;
  }
  if (/(int|serial|numeric|decimal|real|double|float)/.test(lower) && raw.trim() !== '') {
    const n = Number(raw.trim());
    if (!Number.isNaN(n) && Number.isFinite(n)) return n;
  }
  if (/(json|jsonb)/.test(lower)) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}
