// 100% parameterized query builders and strict identifier / field validation
// for PostgreSQL, MySQL, SQLite and MongoDB.
//
// Security invariants:
//   - Every SQL value (filter values, LIMIT/OFFSET, SET values, INSERT values,
//     key and optimistic-concurrency original values) is passed strictly as a
//     bound driver parameter ($1..$n or ?), never interpolated into SQL text.
//   - Every SQL table, schema and column name is strictly validated (no NUL or
//     control characters, bounded length), checked against the table's
//     introspected schema whitelist, and dialect-quoted.
//   - Every MongoDB field name forbids leading `$` on any path segment, NUL or
//     control characters, and prototype-pollution keys; every filter value is
//     wrapped in an explicit operator ($eq, $ne, $gt, ...), and `like` escapes
//     regex metacharacters so operator injection and ReDoS are impossible.
import { Fail } from '../../../backend/shared/contracts/errors.ts';
import {
  assertNoTruncatedKeyOrChanges,
  coerceSqlParam,
  DEFAULT_PAGE_SIZE,
  isTruncatedRef,
  MAX_FILTERS,
  MAX_IDENT_LEN,
  MAX_PAGE,
  MAX_PAGE_SIZE,
  MAX_SORTS,
  SQLITE_ROWID_COL,
  type FilterOp,
  type RowFilter,
  type RowSort,
} from './types.ts';

export type SqlDialect = 'postgres' | 'mysql' | 'sqlite';

/** The names SQLite accepts for a rowid table's rowid, in the order tried; a
 * column of the same name (in any letter case) hides that name. */
export const SQLITE_ROWID_NAMES = ['_rowid_', 'rowid', 'oid'] as const;
export type SqliteRowIdName = (typeof SQLITE_ROWID_NAMES)[number];

const CTRL_RE = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_MONGO_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

/** Validates a raw SQL identifier before quoting. */
export function assertSqlIdentifier(name: string, label = 'identifier'): string {
  if (typeof name !== 'string' || name.length === 0 || Buffer.byteLength(name, 'utf8') > MAX_IDENT_LEN || CTRL_RE.test(name)) {
    throw new Fail('bad_request', 400, `invalid ${label}`);
  }
  return name;
}

/** Dialect-specific quoting for a validated SQL identifier. */
export function quoteSqlIdent(dialect: SqlDialect, name: string): string {
  assertSqlIdentifier(name);
  if (dialect === 'mysql') return '`' + name.replaceAll('`', '``') + '`';
  return '"' + name.replaceAll('"', '""') + '"';
}

/** Quotes an optional schema and table pair. */
export function qualifyTable(dialect: SqlDialect, table: string, schema?: string): string {
  const t = quoteSqlIdent(dialect, table);
  if (!schema) return t;
  return `${quoteSqlIdent(dialect, schema)}.${t}`;
}

/** Ensures col exists in the introspected column whitelist. */
export function assertKnownColumn(col: string, known: ReadonlySet<string>, label = 'column'): string {
  assertSqlIdentifier(col, label);
  if (!known.has(col)) throw new Fail('bad_request', 400, `unknown ${label}: ${col}`);
  return col;
}

/** Maps a logical column name to its SQL expression: the synthetic SQLite
 * rowid column is the table's rowid under the name `rowId` gives. */
function sqlColumnExpr(dialect: SqlDialect, col: string, rowId?: SqliteRowIdName): string {
  if (dialect === 'sqlite' && col === SQLITE_ROWID_COL && rowId) return rowId;
  return quoteSqlIdent(dialect, col);
}

/** Projects the SQLite rowid as the synthetic rowid column. */
function rowIdProjection(rowId: SqliteRowIdName): string {
  return `${rowId} AS ${quoteSqlIdent('sqlite', SQLITE_ROWID_COL)}`;
}

function returningClause(dialect: SqlDialect, rowId?: SqliteRowIdName): string {
  return dialect === 'sqlite' && rowId ? ` RETURNING ${rowIdProjection(rowId)}, *` : ' RETURNING *';
}

class ParamBinder {
  readonly params: unknown[] = [];
  readonly #dialect: SqlDialect;

  constructor(dialect: SqlDialect) {
    this.#dialect = dialect;
  }

  bind(value: unknown): string {
    this.params.push(coerceSqlParam(value));
    return this.#dialect === 'postgres' ? `$${this.params.length}` : '?';
  }
}

function buildWhereFilter(
  dialect: SqlDialect,
  filters: readonly RowFilter[],
  known: ReadonlySet<string>,
  binder: ParamBinder,
  rowId?: SqliteRowIdName,
): string {
  if (filters.length > MAX_FILTERS) throw new Fail('bad_request', 400, `at most ${MAX_FILTERS} filters allowed`);
  if (filters.length === 0) return '';
  const clauses: string[] = [];
  for (const f of filters) {
    assertKnownColumn(f.column, known, 'filter column');
    const col = sqlColumnExpr(dialect, f.column, rowId);
    clauses.push(filterClause(dialect, col, f.op, f.value, binder));
  }
  return ` WHERE ${clauses.join(' AND ')}`;
}

function filterClause(dialect: SqlDialect, col: string, op: FilterOp, value: unknown, binder: ParamBinder): string {
  switch (op) {
    case 'is_null':
      return `${col} IS NULL`;
    case 'is_not_null':
      return `${col} IS NOT NULL`;
    case 'eq':
      return value === null ? `${col} IS NULL` : `${col} = ${binder.bind(value)}`;
    case 'neq':
      return value === null ? `${col} IS NOT NULL` : `${col} <> ${binder.bind(value)}`;
    case 'gt':
      return `${col} > ${binder.bind(value)}`;
    case 'gte':
      return `${col} >= ${binder.bind(value)}`;
    case 'lt':
      return `${col} < ${binder.bind(value)}`;
    case 'lte':
      return `${col} <= ${binder.bind(value)}`;
    case 'like': {
      const pattern = typeof value === 'string' ? value : String(value ?? '');
      const ph = binder.bind(pattern);
      if (dialect === 'postgres') return `CAST(${col} AS TEXT) ILIKE ${ph}`;
      if (dialect === 'mysql') return `CAST(${col} AS CHAR) LIKE ${ph}`;
      return `CAST(${col} AS TEXT) LIKE ${ph}`;
    }
  }
}

function buildOrderBy(dialect: SqlDialect, sort: readonly RowSort[], known: ReadonlySet<string>, rowId?: SqliteRowIdName): string {
  if (sort.length > MAX_SORTS) throw new Fail('bad_request', 400, `at most ${MAX_SORTS} sort columns allowed`);
  if (sort.length === 0) return '';
  const parts = sort.map((s) => {
    assertKnownColumn(s.column, known, 'sort column');
    const dir = s.dir === 'desc' ? 'DESC' : 'ASC';
    return `${sqlColumnExpr(dialect, s.column, rowId)} ${dir}`;
  });
  return ` ORDER BY ${parts.join(', ')}`;
}

export interface SqlSelectSpec {
  schema?: string;
  table: string;
  knownColumns: ReadonlySet<string>;
  /** Columns to project (if empty, uses knownColumns in iteration order). */
  selectColumns?: readonly string[];
  /** The rowid's name for a SQLite table its rowid identifies: projected as "__rowid__". */
  sqliteRowId?: SqliteRowIdName;
  filters?: readonly RowFilter[];
  sort?: readonly RowSort[];
  page?: number;
  pageSize?: number;
}

export interface BuiltSelectQuery {
  sql: string;
  params: unknown[];
  countSql: string;
  countParams: unknown[];
  page: number;
  pageSize: number;
}

/** Builds parameterized SELECT + COUNT queries with pagination, filtering and sorting. */
export function buildSelectQuery(dialect: SqlDialect, spec: SqlSelectSpec): BuiltSelectQuery {
  const page = Math.min(MAX_PAGE, Math.max(1, Math.trunc(spec.page ?? 1)));
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(spec.pageSize ?? DEFAULT_PAGE_SIZE)));
  const offset = (page - 1) * pageSize;

  const target = qualifyTable(dialect, spec.table, spec.schema);
  const cols = (spec.selectColumns ?? [...spec.knownColumns]).filter((c) => c !== SQLITE_ROWID_COL);
  for (const c of cols) assertKnownColumn(c, spec.knownColumns, 'select column');

  const projParts = cols.map((c) => quoteSqlIdent(dialect, c));
  if (dialect === 'sqlite' && spec.sqliteRowId) projParts.unshift(rowIdProjection(spec.sqliteRowId));
  const projection = projParts.length > 0 ? projParts.join(', ') : '*';

  const countBinder = new ParamBinder(dialect);
  const countWhere = buildWhereFilter(dialect, spec.filters ?? [], spec.knownColumns, countBinder, spec.sqliteRowId);
  const countSql = `SELECT COUNT(*) AS cnt FROM ${target}${countWhere}`;

  const dataBinder = new ParamBinder(dialect);
  const dataWhere = buildWhereFilter(dialect, spec.filters ?? [], spec.knownColumns, dataBinder, spec.sqliteRowId);
  const orderBy = buildOrderBy(dialect, spec.sort ?? [], spec.knownColumns, spec.sqliteRowId);
  const limitPh = dataBinder.bind(pageSize);
  const offsetPh = dataBinder.bind(offset);
  const sql = `SELECT ${projection} FROM ${target}${dataWhere}${orderBy} LIMIT ${limitPh} OFFSET ${offsetPh}`;

  return {
    sql,
    params: dataBinder.params,
    countSql,
    countParams: countBinder.params,
    page,
    pageSize,
  };
}

export interface BuiltSqlMutation {
  sql: string;
  params: unknown[];
}

/** Builds a 100% parameterized single-row INSERT statement. */
export function buildInsertQuery(
  dialect: SqlDialect,
  spec: {
    schema?: string;
    table: string;
    knownColumns: ReadonlySet<string>;
    values: Record<string, unknown>;
    returning?: boolean;
    sqliteRowId?: SqliteRowIdName;
  },
): BuiltSqlMutation {
  const entries = Object.entries(spec.values).filter(([k]) => k !== SQLITE_ROWID_COL);
  if (entries.length === 0) throw new Fail('bad_request', 400, 'at least one column value is required');
  const target = qualifyTable(dialect, spec.table, spec.schema);
  const binder = new ParamBinder(dialect);
  const cols: string[] = [];
  const placeholders: string[] = [];
  for (const [k, v] of entries) {
    assertKnownColumn(k, spec.knownColumns, 'insert column');
    cols.push(quoteSqlIdent(dialect, k));
    placeholders.push(binder.bind(v));
  }
  let sql = `INSERT INTO ${target} (${cols.join(', ')}) VALUES (${placeholders.join(', ')})`;
  if (spec.returning && (dialect === 'postgres' || dialect === 'sqlite')) sql += returningClause(dialect, spec.sqliteRowId);
  return { sql, params: binder.params };
}

function buildMatchPredicates(
  dialect: SqlDialect,
  record: Record<string, unknown>,
  known: ReadonlySet<string>,
  binder: ParamBinder,
  label: string,
  rowId?: SqliteRowIdName,
): string[] {
  const entries = Object.entries(record);
  if (entries.length === 0) throw new Fail('bad_request', 400, `${label} must not be empty`);
  const clauses: string[] = [];
  for (const [col, val] of entries) {
    assertKnownColumn(col, known, `${label} column`);
    const expr = sqlColumnExpr(dialect, col, rowId);
    if (val === null || val === undefined) clauses.push(`${expr} IS NULL`);
    else if (dialect === 'sqlite' && label === 'original' && typeof val === 'string')
      clauses.push(`${expr} COLLATE BINARY = ${binder.bind(val)}`);
    else clauses.push(`${expr} = ${binder.bind(val)}`);
  }
  return clauses;
}

/** A single-row write's key names exactly the row identity's columns, none of
 * them NULL or truncated. Each driver chooses an identity that is unique and never NULL, so
 * the key matches one row at most: a NULL would match every row holding NULL
 * there, another column would make the key something other than the identity. */
export function assertRowKey(key: Record<string, unknown>, primaryKeys: readonly string[]): void {
  if (primaryKeys.length === 0) {
    throw new Fail('no_primary_key', 400, 'table has no primary key; single-row edits require a primary key');
  }
  for (const pk of primaryKeys) {
    if (!Object.hasOwn(key, pk)) {
      throw new Fail('bad_request', 400, `missing primary key column: ${pk}`);
    }
    if (key[pk] === null || key[pk] === undefined) {
      throw new Fail('bad_request', 400, `primary key column must not be null: ${pk}`);
    }
    if (isTruncatedRef(key[pk])) {
      throw new Fail('bad_request', 400, `cannot address row because primary key column "${pk}" is truncated`);
    }
  }
  for (const col of Object.keys(key)) {
    if (!primaryKeys.includes(col)) throw new Fail('bad_request', 400, `not a primary key column: ${col}`);
  }
}

/** Builds a 100% parameterized single-row UPDATE with optimistic concurrency
 * predicates requiring every non-truncated column in `original` to match the
 * current DB row (truncated columns and `skipEqColumns` such as PostgreSQL
 * `json`/`xml`/geometric types are verified inside the same transaction under
 * a row lock before executing UPDATE). */
export function buildUpdateQuery(
  dialect: SqlDialect,
  spec: {
    schema?: string;
    table: string;
    knownColumns: ReadonlySet<string>;
    primaryKeys: readonly string[];
    key: Record<string, unknown>;
    original: Record<string, unknown>;
    changes: Record<string, unknown>;
    returning?: boolean;
    sqliteRowId?: SqliteRowIdName;
    /** Columns whose dialect type lacks a SQL `=` operator (verified under row lock instead when non-null). */
    skipEqColumns?: ReadonlySet<string>;
  },
): BuiltSqlMutation {
  assertNoTruncatedKeyOrChanges(spec.key, spec.primaryKeys, spec.original, spec.changes);
  assertRowKey(spec.key, spec.primaryKeys);
  const changeEntries = Object.entries(spec.changes);
  if (changeEntries.length === 0) throw new Fail('bad_request', 400, 'at least one column change is required');
  if (Object.keys(spec.original).length === 0) {
    throw new Fail('bad_request', 400, 'original row snapshot is required for conflict detection');
  }

  const target = qualifyTable(dialect, spec.table, spec.schema);
  const binder = new ParamBinder(dialect);
  const sets: string[] = [];
  for (const [col, val] of changeEntries) {
    if (dialect === 'sqlite' && col === SQLITE_ROWID_COL) {
      throw new Fail('bad_request', 400, 'cannot modify synthetic rowid column');
    }
    assertKnownColumn(col, spec.knownColumns, 'update column');
    sets.push(`${quoteSqlIdent(dialect, col)} = ${binder.bind(val)}`);
  }

  const keyClauses = buildMatchPredicates(dialect, spec.key, spec.knownColumns, binder, 'key', spec.sqliteRowId);
  // Avoid duplicating key predicates already added above while still verifying
  // every non-truncated column provided in `original` (truncated columns and
  // non-equality-comparable columns are verified under the row lock in the same tx).
  const remainingOrig: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(spec.original)) {
    assertKnownColumn(k, spec.knownColumns, 'original column');
    if (isTruncatedRef(v)) continue;
    if (v !== null && v !== undefined && spec.skipEqColumns?.has(k)) continue;
    if (!Object.hasOwn(spec.key, k)) remainingOrig[k] = v;
    else if (spec.key[k] !== v) {
      // Include mismatched original value too so conflict triggers rather than silently ignoring it.
      remainingOrig[k] = v;
    }
  }
  const origClauses =
    Object.keys(remainingOrig).length > 0
      ? buildMatchPredicates(dialect, remainingOrig, spec.knownColumns, binder, 'original', spec.sqliteRowId)
      : [];

  let sql = `UPDATE ${target} SET ${sets.join(', ')} WHERE ${[...keyClauses, ...origClauses].join(' AND ')}`;
  if (spec.returning && (dialect === 'postgres' || dialect === 'sqlite')) sql += returningClause(dialect, spec.sqliteRowId);
  return { sql, params: binder.params };
}

/** Builds a 100% parameterized single-row DELETE with optimistic concurrency
 * predicates requiring every non-truncated column in `original` to match the
 * current DB row (truncated columns and `skipEqColumns` are verified inside
 * the same transaction under a row lock before executing DELETE). */
export function buildDeleteQuery(
  dialect: SqlDialect,
  spec: {
    schema?: string;
    table: string;
    knownColumns: ReadonlySet<string>;
    primaryKeys: readonly string[];
    key: Record<string, unknown>;
    original: Record<string, unknown>;
    sqliteRowId?: SqliteRowIdName;
    /** Columns whose dialect type lacks a SQL `=` operator (verified under row lock instead when non-null). */
    skipEqColumns?: ReadonlySet<string>;
  },
): BuiltSqlMutation {
  assertNoTruncatedKeyOrChanges(spec.key, spec.primaryKeys, spec.original);
  assertRowKey(spec.key, spec.primaryKeys);
  if (Object.keys(spec.original).length === 0) {
    throw new Fail('bad_request', 400, 'original row snapshot is required for conflict detection');
  }
  const target = qualifyTable(dialect, spec.table, spec.schema);
  const binder = new ParamBinder(dialect);
  const keyClauses = buildMatchPredicates(dialect, spec.key, spec.knownColumns, binder, 'key', spec.sqliteRowId);
  const remainingOrig: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(spec.original)) {
    assertKnownColumn(k, spec.knownColumns, 'original column');
    if (isTruncatedRef(v)) continue;
    if (v !== null && v !== undefined && spec.skipEqColumns?.has(k)) continue;
    if (!Object.hasOwn(spec.key, k) || spec.key[k] !== v) remainingOrig[k] = v;
  }
  const origClauses =
    Object.keys(remainingOrig).length > 0
      ? buildMatchPredicates(dialect, remainingOrig, spec.knownColumns, binder, 'original', spec.sqliteRowId)
      : [];
  const sql = `DELETE FROM ${target} WHERE ${[...keyClauses, ...origClauses].join(' AND ')}`;
  return { sql, params: binder.params };
}

/** Builds a parameterized SELECT by primary key to read the current row on conflict
 * or to verify truncated column digests inside a write transaction. */
export function buildSelectByKeyQuery(
  dialect: SqlDialect,
  spec: {
    schema?: string;
    table: string;
    knownColumns: ReadonlySet<string>;
    key: Record<string, unknown>;
    sqliteRowId?: SqliteRowIdName;
    limit?: number;
    forUpdate?: boolean;
  },
): BuiltSqlMutation {
  const target = qualifyTable(dialect, spec.table, spec.schema);
  const binder = new ParamBinder(dialect);
  const clauses = buildMatchPredicates(dialect, spec.key, spec.knownColumns, binder, 'key', spec.sqliteRowId);
  const proj = dialect === 'sqlite' && spec.sqliteRowId ? `${rowIdProjection(spec.sqliteRowId)}, *` : '*';
  const limitPh = binder.bind(spec.limit ?? 1);
  const lock = spec.forUpdate && dialect !== 'sqlite' ? ' FOR UPDATE' : '';
  return {
    sql: `SELECT ${proj} FROM ${target} WHERE ${clauses.join(' AND ')} LIMIT ${limitPh}${lock}`,
    params: binder.params,
  };
}

/** Builds a parameterized single-column SELECT by primary key for on-demand full cell fetch.
 * Projects any string key columns alongside the requested column so callers can
 * verify exact key equality under case- or space-folding collations. */
export function buildSelectCellByKeyQuery(
  dialect: SqlDialect,
  spec: {
    schema?: string;
    table: string;
    knownColumns: ReadonlySet<string>;
    primaryKeys: readonly string[];
    key: Record<string, unknown>;
    column: string;
    sqliteRowId?: SqliteRowIdName;
  },
): BuiltSqlMutation {
  assertRowKey(spec.key, spec.primaryKeys);
  assertKnownColumn(spec.column, spec.knownColumns, 'cell column');
  const target = qualifyTable(dialect, spec.table, spec.schema);
  const binder = new ParamBinder(dialect);
  const clauses = buildMatchPredicates(dialect, spec.key, spec.knownColumns, binder, 'key', spec.sqliteRowId);
  const colExpr = sqlColumnExpr(dialect, spec.column, spec.sqliteRowId);
  const projections = [`${colExpr} AS ${quoteSqlIdent(dialect, spec.column)}`];
  for (const [pk, val] of Object.entries(spec.key)) {
    if ((typeof val === 'string' || typeof val === 'bigint') && pk !== spec.column) {
      projections.push(`${sqlColumnExpr(dialect, pk, spec.sqliteRowId)} AS ${quoteSqlIdent(dialect, pk)}`);
    }
  }
  const limitPh = binder.bind(2);
  return {
    sql: `SELECT ${projections.join(', ')} FROM ${target} WHERE ${clauses.join(' AND ')} LIMIT ${limitPh}`,
    params: binder.params,
  };
}

// ---- MongoDB safe query & mutation builders ----

/** Validates a MongoDB collection name. */
export function assertMongoCollection(name: string): string {
  assertSqlIdentifier(name, 'collection');
  if (name.startsWith('system.') || name.includes('$')) {
    throw new Fail('bad_request', 400, 'invalid collection name');
  }
  return name;
}

/** Validates a MongoDB field name (or dot-path): forbids `$`-prefixed segments,
 * NUL/control chars, empty segments, and prototype-pollution names. */
export function assertMongoField(field: string, label = 'field'): string {
  assertSqlIdentifier(field, label);
  const segs = field.split('.');
  for (const seg of segs) {
    if (!seg || seg.startsWith('$') || FORBIDDEN_MONGO_SEGMENTS.has(seg)) {
      throw new Fail('bad_request', 400, `unsafe MongoDB ${label}: ${field}`);
    }
  }
  return field;
}

/** Escapes regex metacharacters for safe literal substring matching in MongoDB. */
export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Recursively strips/rejects unsafe MongoDB operator keys inside user values
 * when used as literal document fields on insert/update. */
export function sanitizeMongoDoc(doc: Record<string, unknown>, opts: { allowId?: boolean } = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(doc)) {
    assertMongoField(k, 'document field');
    if (k === '_id' && !opts.allowId) {
      throw new Fail('bad_request', 400, 'cannot modify _id');
    }
    out[k] = sanitizeMongoValue(v);
  }
  return out;
}

function sanitizeMongoValue(v: unknown): unknown {
  if (v === null || v === undefined || typeof v !== 'object') return v;
  if (v instanceof Date || v instanceof Uint8Array || Buffer.isBuffer(v)) return v;
  // Preserve genuine BSON class instances (e.g. ObjectId), never plain JSON objects spoofing `_bsontype`.
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null && typeof (v as { _bsontype?: unknown })._bsontype === 'string') {
    return v;
  }
  if (Array.isArray(v)) return v.map(sanitizeMongoValue);
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    assertMongoField(k, 'nested field');
    out[k] = sanitizeMongoValue(val);
  }
  return out;
}

/** Builds a safe MongoDB filter document wrapping every user value in an
 * explicit operator ($eq, $ne, $gt, ...) to eliminate NoSQL operator injection. */
export function buildMongoFilter(
  filters: readonly RowFilter[],
  coerce: (field: string, val: unknown) => unknown = (_f, v) => v,
): Record<string, unknown> {
  if (filters.length > MAX_FILTERS) throw new Fail('bad_request', 400, `at most ${MAX_FILTERS} filters allowed`);
  if (filters.length === 0) return {};
  const clauses: Record<string, unknown>[] = [];
  for (const f of filters) {
    const field = assertMongoField(f.column, 'filter field');
    const val = coerce(field, f.value);
    switch (f.op) {
      case 'is_null':
        clauses.push({ [field]: { $eq: null } });
        break;
      case 'is_not_null':
        clauses.push({ [field]: { $ne: null } });
        break;
      case 'eq':
        clauses.push({ [field]: { $eq: val } });
        break;
      case 'neq':
        clauses.push({ [field]: { $ne: val } });
        break;
      case 'gt':
        clauses.push({ [field]: { $gt: val } });
        break;
      case 'gte':
        clauses.push({ [field]: { $gte: val } });
        break;
      case 'lt':
        clauses.push({ [field]: { $lt: val } });
        break;
      case 'lte':
        clauses.push({ [field]: { $lte: val } });
        break;
      case 'like': {
        const text = typeof val === 'string' ? val : String(val ?? '');
        // Convert SQL-style % wildcards to .* after escaping regex metacharacters.
        const escaped = text
          .split('%')
          .map((part) => escapeRegex(part))
          .join('.*');
        clauses.push({ [field]: { $regex: escaped, $options: 'i' } });
        break;
      }
    }
  }
  return clauses.length === 1 ? clauses[0]! : { $and: clauses };
}

export function buildMongoSort(sort: readonly RowSort[]): Record<string, 1 | -1> {
  if (sort.length > MAX_SORTS) throw new Fail('bad_request', 400, `at most ${MAX_SORTS} sort fields allowed`);
  const out: Record<string, 1 | -1> = {};
  for (const s of sort) {
    const field = assertMongoField(s.column, 'sort field');
    out[field] = s.dir === 'desc' ? -1 : 1;
  }
  return out;
}

// Ordinary query equality can find a scalar inside an array and can
// match null against a missing field. An edit must compare the field
// itself. Keep the _id equality indexable and bind arrays as literals.
export function mongoSnapshotField(field: string, value: unknown): Record<string, unknown> {
  assertMongoField(field, 'snapshot field');
  if (Array.isArray(value)) return { $expr: { $eq: ['$' + field, { $literal: value }] } };
  return { [field]: { $eq: value, ...(value === null ? { $exists: true } : {}), $not: { $type: 'array' } } };
}

/** Builds an atomic MongoDB match filter combining `_id` key and optimistic
 * non-truncated `original` field values, every field wrapped in explicit `$eq`. */
export function buildMongoOptimisticMatch(
  key: Record<string, unknown>,
  original: Record<string, unknown>,
  coerce: (field: string, val: unknown) => unknown = (_f, v) => v,
): Record<string, unknown> {
  if (!Object.hasOwn(key, '_id')) {
    throw new Fail('bad_request', 400, 'missing _id key for MongoDB document');
  }
  assertNoTruncatedKeyOrChanges(key, ['_id'], original);
  const origEntries = Object.entries(original);
  if (origEntries.length === 0) {
    throw new Fail('bad_request', 400, 'original document snapshot is required for conflict detection');
  }
  const clauses: Record<string, unknown>[] = [];
  for (const [k, v] of Object.entries(key)) {
    assertMongoField(k, 'key field');
    clauses.push(mongoSnapshotField(k, coerce(k, v)));
  }
  for (const [k, v] of origEntries) {
    assertMongoField(k, 'original field');
    if (isTruncatedRef(v)) continue;
    if (Object.hasOwn(key, k) && key[k] === v) continue;
    clauses.push(mongoSnapshotField(k, coerce(k, v)));
  }
  return clauses.length === 1 ? clauses[0]! : { $and: clauses };
}
