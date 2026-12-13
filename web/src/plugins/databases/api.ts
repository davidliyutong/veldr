// Database Viewer client API, opening its panes and cell formatting/parsing
// utilities (backend/features/databases). A pane's leaf holds ONLY `connId`
// (for saved connections) or `{ source: 'sqlite', path }` (for machine SQLite
// files) — never passwords, credentials or DSNs (view.ts).
//
// A failure is a DatabaseError, said with dbErrorText: the text of its code
// (databases.error.<code>, else the common error.<code>), not the hub's
// message (lib/api.ts). What the database engine itself said (a constraint
// a change breaks, a column a query lacks, a server's refusal) is external
// text, which the hub gives as the answer's detail: the error keeps it
// (detail), and the app shows it as it is after the code's text.
import { actions } from '../../actions';
import { t } from '../../i18n';
import { answer, ApiError, failureCode, jsonInit, makeErrorText, request, type AnswerBody } from '../../lib/api';
import { hasSqliteExtension, hasSqliteHeader, sniffSqliteFile } from '../../lib/sqliteSniff';
import { terms } from '../../state/terms';
import * as L from '../../workbench/layout';
import { DatabasesService, serviceRegistry, type DatabasesApi } from '../platform';
import { connectionViewFields, sqlitePathOf, sqliteViewFields } from './view';

/** The engines of the databases the viewer shows. */
export const Engine = {
  Postgres: 'postgres',
  MySQL: 'mysql',
  MongoDB: 'mongodb',
  SQLite: 'sqlite',
} as const;
export type DbEngine = (typeof Engine)[keyof typeof Engine];
/** The engines of the servers a saved connection reaches. */
export type RemoteEngine = Exclude<DbEngine, typeof Engine.SQLite>;

/** The servers' engines, in the order the connection form offers them. */
export const REMOTE_ENGINES: readonly RemoteEngine[] = [Engine.Postgres, Engine.MySQL, Engine.MongoDB];

export const DEFAULT_PORTS: Readonly<Record<RemoteEngine, number>> = {
  [Engine.Postgres]: 5432,
  [Engine.MySQL]: 3306,
  [Engine.MongoDB]: 27017,
};

/** A filter's comparison of a column with its value. */
export const FilterOp = {
  Eq: 'eq',
  Neq: 'neq',
  Gt: 'gt',
  Gte: 'gte',
  Lt: 'lt',
  Lte: 'lte',
  Like: 'like',
  IsNull: 'is_null',
  IsNotNull: 'is_not_null',
} as const;
export type FilterOp = (typeof FilterOp)[keyof typeof FilterOp];

/** The comparisons, in the order the filter bar offers them. */
export const FILTER_OPS: readonly FilterOp[] = Object.values(FilterOp);

/** Whether a comparison takes a value (IS NULL and IS NOT NULL do not). */
export const needsValue = (op: FilterOp): boolean => op !== FilterOp.IsNull && op !== FilterOp.IsNotNull;

/** What a database holds rows in. */
export const ObjectKind = {
  Table: 'table',
  View: 'view',
  Collection: 'collection',
} as const;
export type ObjectKind = (typeof ObjectKind)[keyof typeof ObjectKind];

/** The direction of a sort. */
export const SortDir = {
  Asc: 'asc',
  Desc: 'desc',
} as const;
export type SortDir = (typeof SortDir)[keyof typeof SortDir];

/** A save or delete of a row changed or removed since it was read: the
 * failure holds the row as it is now (DatabaseError.current). */
export const CONFLICT = 'conflict';

/** Where the plugin's failure codes have texts of their own (lib/api.ts
 * makeErrorText), before the common ones. */
export const DB_ERRORS = 'databases.error';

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
  kind: ObjectKind;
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
  dir: SortDir;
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

/** A row to change by its key, with the values it was read with (checked
 * to be unchanged first). */
export interface RowRef {
  key: Record<string, unknown>;
  original: Record<string, unknown>;
}

/** Truncated cell stub returned by the server when a cell exceeds the 64 KiB preview cap. */
export interface TruncatedCellValue {
  truncated: true;
  byteLength: number;
  sha256: string;
  preview: string;
}

/** Digest reference sent in `original` for truncated cells during UPDATE/DELETE. */
export interface TruncatedOriginalRef {
  truncated: true;
  byteLength: number;
  sha256: string;
}

export interface FetchCellResult {
  value: unknown;
  byteLength: number;
  sha256: string;
  kind: 'text' | 'bytes' | 'json' | 'null' | 'primitive';
}

/** A failed request: its code, the hub's message for the log and the
 * status; a conflict's row as it is now (null: it is gone), and what the
 * database engine said (detail, its own words). */
export class DatabaseError extends ApiError {
  constructor(
    code: string,
    message: string,
    status: number,
    readonly current?: Record<string, unknown> | null,
    readonly detail = '',
  ) {
    super(code, message, status);
    this.name = 'DatabaseError';
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function failure(r: Response, j: AnswerBody): DatabaseError {
  const current = j.current === null ? null : isRecord(j.current) ? j.current : undefined;
  const message = typeof j.message === 'string' ? j.message : r.statusText;
  return new DatabaseError(failureCode(r, j), message, r.status, current, typeof j.detail === 'string' ? j.detail : '');
}

async function send<T>(url: string, init?: RequestInit): Promise<T> {
  return answer<T>(await request(url, init), failure);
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

const CONNECTIONS = '/api/p/databases/connections';
const connBase = (connId: string) => `${CONNECTIONS}/${encodeURIComponent(connId)}`;
const sqliteBase = (m: string) => `/api/m/${encodeURIComponent(m)}/p/databases/sqlite`;

/** A read's options: never from the browser's cache. */
const read = (signal?: AbortSignal): RequestInit => ({ cache: 'no-store', signal });

export const databasesApi = {
  listConnections: (signal?: AbortSignal) =>
    send<{ connections: DbConnectionSummary[]; sessions: DbSessionInfo[]; maxSessions: number }>(CONNECTIONS, read(signal)),
  createConnection: (body: CreateConnectionBody) => send<{ connection: DbConnectionSummary }>(CONNECTIONS, jsonInit('POST', body)),
  updateConnection: (connId: string, body: UpdateConnectionBody) =>
    send<{ connection: DbConnectionSummary }>(connBase(connId), jsonInit('PATCH', body)),
  deleteConnection: (connId: string) => send<{ ok: boolean }>(connBase(connId), { method: 'DELETE' }),
  testConnection: (connId: string) => send<{ ok: boolean; latencyMs: number }>(`${connBase(connId)}/test`, { method: 'POST' }),
  closeSession: (connId: string) => send<{ ok: boolean; closed: boolean }>(`${connBase(connId)}/session`, { method: 'DELETE' }),
  schema: (connId: string, signal?: AbortSignal) => send<DbSchemaResult>(`${connBase(connId)}/schema`, read(signal)),
  queryRows: (connId: string, params: QueryRowsParams, signal?: AbortSignal) =>
    send<QueryRowsResult>(`${connBase(connId)}/rows?${rowsSearchParams(params)}`, read(signal)),
  fetchCell: (
    connId: string,
    body: { schema?: string; table: string; key: Record<string, unknown>; column: string },
    signal?: AbortSignal,
  ) => send<FetchCellResult>(`${connBase(connId)}/cell`, { ...jsonInit('POST', body), signal }),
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
  /** Several rows of a page in one transaction: all or none. */
  deleteRows: (connId: string, body: { schema?: string; table: string; rows: RowRef[] }) =>
    send<{ deleted: number }>(`${connBase(connId)}/rows/delete-many`, jsonInit('POST', body)),

  // Machine-side SQLite routes.
  sqliteSchema: (m: string, path: string, signal?: AbortSignal) =>
    send<DbSchemaResult>(`${sqliteBase(m)}/schema?${new URLSearchParams({ path }).toString()}`, read(signal)),
  sqliteRows: (m: string, path: string, params: QueryRowsParams, signal?: AbortSignal) =>
    send<QueryRowsResult>(`${sqliteBase(m)}/rows?${rowsSearchParams(params, { path })}`, read(signal)),
  sqliteFetchCell: (m: string, body: { path: string; table: string; key: Record<string, unknown>; column: string }, signal?: AbortSignal) =>
    send<FetchCellResult>(`${sqliteBase(m)}/cell`, { ...jsonInit('POST', body), signal }),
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
  sqliteDeleteRows: (m: string, body: { path: string; table: string; rows: RowRef[]; allowWrite: boolean }) =>
    send<{ deleted: number }>(`${sqliteBase(m)}/rows/delete-many`, jsonInit('POST', body)),
  sqliteClose: (m: string, path: string) =>
    send<{ ok: boolean; closed: boolean }>(`${sqliteBase(m)}/session?${new URLSearchParams({ path }).toString()}`, { method: 'DELETE' }),
};

/** A failure as the user reads it. */
export const dbErrorText = makeErrorText(DatabaseError, DB_ERRORS);

/** Opens a Database Explorer tab on machine m: of the saved connections
 * (connId's chosen), or of the SQLite file at path, whose tab is shown
 * again when the workspace has one already. */
export async function openDatabaseTab(m: string, opts: { connId?: string; path?: string } = {}): Promise<string | undefined> {
  const { path } = opts;
  if (path) return actions.openView(m, sqliteViewFields(path), { tab: true, reuse: (v) => sqlitePathOf(v) === path });
  return actions.openView(m, connectionViewFields(opts.connId), { tab: true });
}

/** Shows the SQLite file at path of machine m in pane's place (the editor
 * pane that cannot show it as text): the pane keeps its id, tab and place. */
export function showSqliteInPane(m: string, pane: string, path: string): void {
  terms.mutate(m, (l) => L.setViewKind(l, pane, sqliteViewFields(path)));
}

export const databasesServiceApi: DatabasesApi = {
  openDatabaseTab,
  showSqliteInPane,
  hasSqliteExtension,
  hasSqliteHeader,
  sniffSqliteFile,
};

serviceRegistry.provide(DatabasesService, databasesServiceApi);

/** The tag of binary data as the hub sends it: {$type: 'bytes', base64}. */
const BYTES_TAG = 'bytes';

/** Binary data as the hub sends it. */
export const isBytesValue = (v: unknown): v is { $type: typeof BYTES_TAG; base64: string } =>
  isRecord(v) && v.$type === BYTES_TAG && typeof v.base64 === 'string';

/** A MongoDB ObjectId as the hub sends it: {$oid}. */
export const isObjectIdValue = (v: unknown): v is { $oid: string } =>
  isRecord(v) && typeof v.$oid === 'string' && Object.keys(v).length === 1;

/** A cell stub truncated by the server because it exceeded MAX_CELL_PREVIEW_BYTES. */
export const isTruncatedCell = (v: unknown): v is TruncatedCellValue =>
  isRecord(v) && v.truncated === true && typeof v.byteLength === 'number' && typeof v.sha256 === 'string' && typeof v.preview === 'string';

/** Converts a loaded row into the `original` payload for UPDATE/DELETE:
 * truncated columns carry `{ truncated: true, sha256, byteLength }` (without
 * preview) so the server verifies them by digest inside the transaction. */
export function toOriginalRef(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = isTruncatedCell(v) ? ({ truncated: true, sha256: v.sha256, byteLength: v.byteLength } satisfies TruncatedOriginalRef) : v;
  }
  return out;
}

/** Formats a cell value for grid display. */
export function formatCellValue(v: unknown): { text: string; isNull: boolean } {
  if (v === null || v === undefined) return { text: t('databases.rows.null'), isNull: true };
  if (isTruncatedCell(v)) {
    const snippet = v.preview.slice(0, 120);
    return {
      text: snippet
        ? t('databases.rows.truncatedPreview', { preview: snippet, n: v.byteLength })
        : t('databases.rows.truncated', { n: v.byteLength }),
      isNull: false,
    };
  }
  if (isBytesValue(v)) {
    const approx = Math.floor((v.base64.replace(/=+$/, '').length * 3) / 4);
    return { text: t('databases.rows.bytes', { n: approx }), isNull: false };
  }
  if (isObjectIdValue(v)) return { text: v.$oid, isNull: false };
  if (typeof v === 'object') return { text: JSON.stringify(v), isNull: false };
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
  if (engine === Engine.MongoDB) {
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
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isBytesValue(parsed) && Object.keys(parsed).length === 2) return parsed;
    } catch {
      // keep raw string
    }
  }
  return raw;
}
