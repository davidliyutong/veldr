// The database viewer's state that is not React's: the connection form
// and the row editor, the key of a row, how the navigator groups and
// filters tables, how the grid aligns and marks values, and the range of
// rows a page shows.
import type { MatchRange } from '@workspace/ui/match';
import {
  DEFAULT_PORTS,
  Engine,
  isBytesValue,
  isObjectIdValue,
  isTruncatedCell,
  type CreateConnectionBody,
  type DbConnectionSummary,
  type DbObject,
  type QueryRowsResult,
  type RemoteEngine,
  type TruncatedCellValue,
  type UpdateConnectionBody,
} from './api';

export interface ConnFormState {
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

export function emptyForm(): ConnFormState {
  return {
    name: '',
    engine: Engine.Postgres,
    host: '127.0.0.1',
    port: String(DEFAULT_PORTS[Engine.Postgres]),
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

export function formFromSummary(c: DbConnectionSummary): ConnFormState {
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

function commonBody(f: ConnFormState): CreateConnectionBody {
  const portNum = Number(f.port);
  return {
    name: f.name.trim(),
    engine: f.engine,
    host: f.host.trim(),
    port: Number.isInteger(portNum) && portNum > 0 ? portNum : DEFAULT_PORTS[f.engine],
    database: f.database.trim(),
    username: f.username.trim(),
    ssl: f.ssl,
    readOnly: f.readOnly,
    ...(f.authSource.trim() ? { authSource: f.authSource.trim() } : {}),
  };
}

/** What the form sends for a new connection. */
export function createBody(f: ConnFormState): CreateConnectionBody {
  return { ...commonBody(f), ...(f.password ? { password: f.password } : {}) };
}

/** What the form sends for an edited connection: its password is kept
 * unless one is typed or it is cleared. */
export function updateBody(f: ConnFormState): UpdateConnectionBody {
  return { ...commonBody(f), ...(f.clearPassword ? { password: null } : f.password ? { password: f.password } : {}) };
}

export interface RowField {
  text: string;
  isNull: boolean;
  /** Present while the cell is still truncated (read-only until full value is loaded). */
  truncated?: Pick<TruncatedCellValue, 'byteLength' | 'sha256' | 'preview'>;
  /** True while fetching the full cell value from the hub/node. */
  loadingFull?: boolean;
  /** Baseline full value loaded on demand, used to detect whether the user modified it. */
  loadedValue?: unknown;
  /** True once a truncated cell's full value has been loaded (distinguishes undefined/null loaded values). */
  loaded?: boolean;
}

/** What the row dialog does: add a row, or change one. */
export const EditorMode = {
  Insert: 'insert',
  Edit: 'edit',
} as const;
export type EditorMode = (typeof EditorMode)[keyof typeof EditorMode];

export interface RowEditorState {
  mode: EditorMode;
  original?: Record<string, unknown>;
  key?: Record<string, unknown>;
  fields: Record<string, RowField>;
}

/** A save or delete refused as the row changed meanwhile: the row as it
 * is now, null when it is gone. */
export interface ConflictState {
  current: Record<string, unknown> | null;
  /** A delete of several rows the conflict stopped: how many, none deleted. */
  rows?: number;
}

/** The values of a row's key columns. */
export function extractKey(row: Record<string, unknown>, primaryKeys: readonly string[]): Record<string, unknown> {
  const key: Record<string, unknown> = {};
  for (const pk of primaryKeys) {
    if (Object.hasOwn(row, pk)) key[pk] = row[pk];
  }
  return key;
}

/** Whether any primary key column of `row` was truncated (making the row non-editable). */
export function hasTruncatedKey(row: Record<string, unknown>, primaryKeys: readonly string[]): boolean {
  return primaryKeys.some((pk) => isTruncatedCell(row[pk]));
}

/** A table, view or collection as the pane names it (schema and name). */
export interface ObjectRef {
  schema?: string;
  name: string;
}

export const objectKey = (o: ObjectRef): string => `${o.schema ?? ''}.${o.name}`;

export const sameObject = (a: ObjectRef | null | undefined, b: ObjectRef): boolean =>
  !!a && a.name === b.name && (a.schema ?? '') === (b.schema ?? '');

export const qualifiedName = (o: ObjectRef): string => (o.schema ? `${o.schema}.${o.name}` : o.name);

/** The tables of one schema in the navigator, shown under its name when the
 * database has several schemas. */
export interface ObjectGroup {
  schema?: string;
  objects: DbObject[];
}

/** The objects whose name or schema hold the query (any case), grouped by
 * schema in their order; a single group without a name when they all have
 * the same schema (or none). */
export function groupObjects(objects: readonly DbObject[], query: string): ObjectGroup[] {
  const q = query.trim().toLowerCase();
  const shown = q
    ? objects.filter((o) => o.name.toLowerCase().includes(q) || (o.schema?.toLowerCase().includes(q) ?? false))
    : [...objects];
  const schemas = new Set(objects.map((o) => o.schema ?? ''));
  if (schemas.size <= 1) return shown.length ? [{ objects: shown }] : [];
  const groups = new Map<string, ObjectGroup>();
  for (const o of shown) {
    const s = o.schema ?? '';
    let g = groups.get(s);
    if (!g) groups.set(s, (g = { ...(s ? { schema: s } : {}), objects: [] }));
    g.objects.push(o);
  }
  return [...groups.values()];
}

/** Where the query is in text (any case), to mark it. */
export function matchRanges(text: string, query: string): MatchRange[] | undefined {
  const q = query.trim().toLowerCase();
  if (!q) return undefined;
  const at = text.toLowerCase().indexOf(q);
  return at < 0 ? undefined : [[at, at + q.length]];
}

const NUMERIC_TYPE =
  /\b(?:tiny|small|medium|big)?int(?:eger|\d+)?\b|\b(?:small|big)?serial\d?\b|\bnumeric\b|\bdecimal\b|\breal\b|\bdouble\b|\bfloat\d*\b|\bmoney\b|^number$/i;

/** Whether a column holds numbers, which the grid aligns to the right. */
export const isNumericType = (type: string): boolean => NUMERIC_TYPE.test(type.trim());

/** How the grid marks a value (its cell's class): NULL faint, binary and
 * documents dimmed. */
export const CellKind = {
  Null: 'null',
  Bytes: 'bytes',
  Truncated: 'truncated',
  Object: 'object',
  Value: 'value',
} as const;
export type CellKind = (typeof CellKind)[keyof typeof CellKind];

export function cellKind(v: unknown): CellKind {
  if (v === null || v === undefined) return CellKind.Null;
  if (isTruncatedCell(v)) return CellKind.Truncated;
  if (isBytesValue(v)) return CellKind.Bytes;
  if (typeof v !== 'object' || isObjectIdValue(v)) return CellKind.Value;
  return CellKind.Object;
}

/** The rows a page shows, counted from 1, and how many there are in all
 * (null when the database does not say). */
export function rowRange(r: Pick<QueryRowsResult, 'page' | 'pageSize' | 'rows' | 'total'>): {
  from: number;
  to: number;
  total: number | null;
} {
  const from = r.rows.length ? (r.page - 1) * r.pageSize + 1 : 0;
  return { from, to: r.rows.length ? from + r.rows.length - 1 : 0, total: r.total };
}

/** How many pages there are; the page itself when the total is unknown. */
export const pageCount = (r: Pick<QueryRowsResult, 'page' | 'pageSize' | 'total'>): number =>
  r.total !== null ? Math.max(1, Math.ceil(r.total / r.pageSize)) : r.page;
