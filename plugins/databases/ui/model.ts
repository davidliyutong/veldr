// The database viewer's state that is not React's: the connection form
// and the row editor, the key of a row, how the navigator groups and
// filters tables, how the grid aligns and marks values, and the range of
// rows a page shows.
import type { MatchRange } from '@workspace/ui/match';
import {
  ColumnWriteMode,
  DEFAULT_PORTS,
  Engine,
  isBsonScalarTag,
  isBytesValue,
  isObjectIdValue,
  isTruncatedCell,
  parseCellInput,
  toOriginalRef,
  valueToInput,
  type CreateConnectionBody,
  type DbColumn,
  type DbConnectionSummary,
  type DbEngine,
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

/** Whether a column is generated / non-assignable by the client. */
export const isReadOnlyColumn = (c: DbColumn): boolean => Boolean(c.generated || c.writeMode === ColumnWriteMode.ReadOnly);

/** Mutually exclusive states of a field in the row editor. */
export type RowField =
  | { kind: 'plain'; text: string; isNull: boolean }
  | {
      kind: 'truncated';
      text: string;
      isNull: false;
      truncated: Pick<TruncatedCellValue, 'byteLength' | 'sha256' | 'preview'>;
      loadingFull: boolean;
    }
  | { kind: 'loaded'; text: string; isNull: boolean; loadedValue: unknown };

/** What the row dialog does: add a row, or change one. */
export const EditorMode = {
  Insert: 'insert',
  Edit: 'edit',
} as const;
export type EditorMode = (typeof EditorMode)[keyof typeof EditorMode];

export type InsertEditorState = {
  /** Monotonic per-open identifier so reloading or switching rows resets dirty baseline & aborts late fetches. */
  id: number;
  mode: typeof EditorMode.Insert;
  fields: Record<string, RowField>;
};

export type EditEditorState = {
  id: number;
  mode: typeof EditorMode.Edit;
  original: Record<string, unknown>;
  key: Record<string, unknown>;
  fields: Record<string, RowField>;
};

export type RowEditorState = InsertEditorState | EditEditorState;

export function openInsertEditorState(id: number, columns: readonly DbColumn[]): InsertEditorState {
  const fields: Record<string, RowField> = {};
  for (const c of columns) {
    if (isReadOnlyColumn(c)) continue;
    fields[c.name] = { kind: 'plain', text: '', isNull: c.nullable };
  }
  return { id, mode: EditorMode.Insert, fields };
}

export function openEditEditorState(
  id: number,
  columns: readonly DbColumn[],
  row: Record<string, unknown>,
  primaryKeys: readonly string[],
): EditEditorState {
  const fields: Record<string, RowField> = {};
  for (const c of columns) {
    if (isReadOnlyColumn(c)) continue;
    const v = row[c.name];
    if (isTruncatedCell(v)) {
      fields[c.name] = {
        kind: 'truncated',
        text: v.preview,
        isNull: false,
        truncated: { byteLength: v.byteLength, sha256: v.sha256, preview: v.preview },
        loadingFull: false,
      };
    } else {
      fields[c.name] = { kind: 'plain', text: valueToInput(v), isNull: v === null || v === undefined };
    }
  }
  return {
    id,
    mode: EditorMode.Edit,
    original: toOriginalRef(row),
    key: extractKey(row, primaryKeys),
    fields,
  };
}

export function updateEditorField(
  state: RowEditorState | null,
  openId: number,
  column: string,
  patch: { text: string; isNull: boolean },
): RowEditorState | null {
  if (!state || state.id !== openId) return state;
  const cur = state.fields[column];
  if (cur?.kind === 'truncated') return state;
  const next: RowField =
    cur?.kind === 'loaded'
      ? { kind: 'loaded', text: patch.text, isNull: patch.isNull, loadedValue: cur.loadedValue }
      : { kind: 'plain', text: patch.text, isNull: patch.isNull };
  return { ...state, fields: { ...state.fields, [column]: next } };
}

export function startFieldLoad(state: RowEditorState | null, openId: number, column: string): RowEditorState | null {
  if (!state || state.id !== openId) return state;
  const cur = state.fields[column];
  if (!cur || cur.kind !== 'truncated' || cur.loadingFull) return state;
  return { ...state, fields: { ...state.fields, [column]: { ...cur, loadingFull: true } } };
}

export function completeFieldLoad(state: RowEditorState | null, openId: number, column: string, value: unknown): RowEditorState | null {
  if (!state || state.id !== openId) return state;
  const cur = state.fields[column];
  if (!cur || cur.kind !== 'truncated') return state;
  return {
    ...state,
    fields: {
      ...state.fields,
      [column]: {
        kind: 'loaded',
        text: valueToInput(value),
        isNull: value === null || value === undefined,
        loadedValue: value,
      },
    },
  };
}

export function failFieldLoad(state: RowEditorState | null, openId: number, column: string): RowEditorState | null {
  if (!state || state.id !== openId) return state;
  const cur = state.fields[column];
  if (!cur || cur.kind !== 'truncated' || !cur.loadingFull) return state;
  return { ...state, fields: { ...state.fields, [column]: { ...cur, loadingFull: false } } };
}

/** Computes ONLY the edited columns for an update request, leaving untouched,
 * read-only and still-truncated columns out of `changes`. */
export function diffEditorChanges(state: EditEditorState, columns: readonly DbColumn[], engine: DbEngine): Record<string, unknown> {
  const changes: Record<string, unknown> = {};
  for (const c of columns) {
    if (isReadOnlyColumn(c)) continue;
    const f = state.fields[c.name];
    if (!f || f.kind === 'truncated') continue;
    const origVal = f.kind === 'loaded' ? (f.loadedValue ?? null) : (state.original[c.name] ?? null);
    if (f.isNull === (origVal === null) && (f.isNull || f.text === valueToInput(origVal))) continue;
    const nextVal = parseCellInput(f.text, c.type, f.isNull, engine, origVal);
    if (JSON.stringify(nextVal) !== JSON.stringify(origVal)) {
      changes[c.name] = nextVal;
    }
  }
  return changes;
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
  if (typeof v !== 'object' || isObjectIdValue(v) || isBsonScalarTag(v)) return CellKind.Value;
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
