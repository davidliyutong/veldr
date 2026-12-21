// @state sqlite-session | Machine process and opened database | connection close, external edits or schema changes | reopen the selected database and verify row identity | release the handle without deleting the file | User SQLite database
// SQLite driver backed by node:sqlite (DatabaseSync), used on machine nodes
// (plugins/databases/machine/index.ts) and directly in unit tests.
// Opens read-only by default; writes require readOnly: false and perform
// transactional optimistic conflict verification against original row values.
//
// A single-row edit addresses its row by an identity SQLite keeps unique and
// never NULL: a declared primary key whose columns are all NOT NULL (always so
// in a WITHOUT ROWID table) or that is the rowid's alias (INTEGER PRIMARY KEY),
// else the rowid itself (the synthetic "__rowid__" column). An ordinary table's
// other primary keys may hold NULL in any number of rows, so they identify
// nothing. A table with neither (every name of its rowid hidden by a column) is
// not edited row by row. Every update and delete runs in a transaction that is
// rolled back unless it changed exactly one row (a delete of several rows:
// one transaction, exactly one row for each of them).
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { basename } from 'node:path';
import { Fail } from '../../../../backend/shared/lib/fail.ts';
import { classifySystemError } from '../../../../backend/shared/lib/syserr.ts';
import {
  buildDeleteQuery,
  buildInsertQuery,
  buildSelectByKeyQuery,
  buildSelectCellByKeyQuery,
  buildSelectQuery,
  buildUpdateQuery,
  quoteSqlIdent,
  SQLITE_ROWID_NAMES,
  type SqliteRowIdName,
} from '../query.ts';
import {
  ambiguousRowFail,
  assertWriteCapability,
  buildTableCapabilities,
  checkAssignments,
  ColumnWriteMode,
  ConflictFail,
  engineFail,
  extractTruncatedRefs,
  isLongTag,
  isTruncatedRef,
  materializeFullCell,
  normalizeRow,
  normalizeRowsBounded,
  parseSignedInt64,
  QueryFailCode,
  sameCellValue,
  sameStringKeys,
  sanitizeDbError,
  SQLITE_ROWID_COL,
  verifyTruncatedColumns,
  WriteDenyReason,
  WriteWarning,
  type DbColumn,
  type DbDriver,
  type DbObject,
  type DbSchemaResult,
  type DeleteRowInput,
  type DeleteRowResult,
  type DeleteRowsInput,
  type FetchCellInput,
  type FetchCellResult,
  type InsertRowInput,
  type InsertRowResult,
  type LongTag,
  type QueryRowsInput,
  type QueryRowsResult,
  type TableWriteCapabilities,
  type UpdateRowInput,
  type UpdateRowResult,
} from '../types.ts';

interface SqliteTableMeta {
  name: string;
  kind: 'table' | 'view';
  virtual: boolean;
  columns: DbColumn[];
  /** Columns with INTEGER affinity (plus synthetic "__rowid__" when used). */
  intColumns: ReadonlySet<string>;
  /** Columns with no affinity (empty type, BLOB, or STRICT ANY), where INTEGER and TEXT can coexist. */
  untyped: ReadonlySet<string>;
  knownColumns: Set<string>;
  /** The columns of the row identity (empty: no single-row edits). */
  primaryKeys: string[];
  /** The rowid's name when the rowid is the identity ("__rowid__"). */
  rowId?: SqliteRowIdName;
  capabilities: TableWriteCapabilities;
}

interface MasterRow {
  name: string;
  type: 'table' | 'view';
  sql?: string | null;
}

interface TableInfoRow {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
  hidden: number;
}

interface TableListRow {
  schema: string;
  name: string;
  type: string;
  strict: number;
}

interface IndexListRow {
  origin: string;
}

type SqliteAffinity = 'integer' | 'text' | 'none' | 'real' | 'numeric';

/** SQLite column affinity (Datatypes §3.1), plus STRICT `ANY` which has no affinity. */
function sqliteAffinity(declaredType: string, strict: boolean): SqliteAffinity {
  const upper = declaredType.toUpperCase();
  if (upper.includes('INT')) return 'integer';
  if (upper.includes('CHAR') || upper.includes('CLOB') || upper.includes('TEXT')) return 'text';
  if (upper.trim() === '' || upper.includes('BLOB')) return 'none';
  if (strict && upper.trim() === 'ANY') return 'none';
  if (upper.includes('REAL') || upper.includes('FLOA') || upper.includes('DOUB')) return 'real';
  return 'numeric';
}

function parseLongTag(
  v: LongTag,
  column: string,
  meta: Pick<SqliteTableMeta, 'intColumns' | 'untyped'>,
  allowAffinityMismatch = false,
): bigint {
  if (!allowAffinityMismatch && !meta.untyped.has(column) && !meta.intColumns.has(column)) {
    throw new Fail('bad_request', 400, `long tag is only valid on integer or untyped columns: ${column}`);
  }
  const n = parseSignedInt64(v.value);
  if (n === undefined) throw new Fail('bad_request', 400, 'invalid 64-bit integer value');
  return n;
}

/** Tags unsafe 64-bit SQLite integers in no-affinity columns with LongTag so
 * the wire representation distinguishes INTEGER from same-digits TEXT. */
function wireRow(raw: Record<string, unknown>, meta: Pick<SqliteTableMeta, 'untyped'>): Record<string, unknown> {
  if (meta.untyped.size === 0) return raw;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (meta.untyped.has(k) && typeof v === 'bigint' && !Number.isSafeInteger(Number(v))) {
      out[k] = { $type: 'long', value: v.toString() } satisfies LongTag;
      changed = true;
    } else {
      out[k] = v;
    }
  }
  return changed ? out : raw;
}

function coerceSqliteIntParams(
  record: Record<string, unknown>,
  meta: Pick<SqliteTableMeta, 'intColumns' | 'untyped'>,
  opts: { allowAffinityMismatch?: boolean } = {},
): Record<string, unknown> {
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (isLongTag(v)) {
      out[k] = parseLongTag(v, k, meta, opts.allowAffinityMismatch);
      changed = true;
      continue;
    }
    if (meta.intColumns.has(k)) {
      const parsed = parseSignedInt64(v);
      if (parsed !== undefined) {
        out[k] = parsed;
        changed = true;
        continue;
      }
    }
    out[k] = v;
  }
  return changed ? out : record;
}

function coerceSqliteFilters(
  filters: QueryRowsInput['filters'],
  meta: Pick<SqliteTableMeta, 'intColumns' | 'untyped'>,
): QueryRowsInput['filters'] {
  if (!filters?.length) return filters;
  let changed = false;
  const next = filters.map((f) => {
    if (f.op === 'is_null' || f.op === 'is_not_null') return f;
    if (isLongTag(f.value)) {
      const parsed = parseLongTag(f.value, f.column, meta);
      changed = true;
      return { ...f, value: f.op === 'like' ? parsed.toString() : parsed };
    }
    if (f.op === 'like') return f;
    if (!meta.intColumns.has(f.column)) return f;
    const parsed = parseSignedInt64(f.value);
    if (parsed === undefined) return f;
    changed = true;
    return { ...f, value: parsed };
  });
  return changed ? next : filters;
}

function exactStatement(db: DatabaseSync, sql: string) {
  const statement = db.prepare(sql);
  statement.setReadBigInts(true);
  return statement;
}

function visibleColumns(db: DatabaseSync, table: string) {
  const info = db.prepare(`PRAGMA table_xinfo(${table})`).all() as unknown as TableInfoRow[];
  return info.filter((c) => c.hidden !== 1);
}

function column(c: TableInfoRow): DbColumn {
  const generated = c.hidden === 2 || c.hidden === 3;
  return {
    name: c.name,
    type: c.type || 'ANY',
    nullable: c.notnull === 0,
    primaryKey: c.pk > 0,
    defaultValue: c.dflt_value,
    ...(generated ? { generated: true, writeMode: ColumnWriteMode.ReadOnly } : {}),
  };
}

function asSqlParams(params: readonly unknown[]): SQLInputValue[] {
  return params.map((v) => {
    if (v === null || v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v === 'number' || typeof v === 'string' || typeof v === 'bigint') return v;
    if (v instanceof Uint8Array || Buffer.isBuffer(v)) return v;
    return JSON.stringify(v);
  });
}

/** A failure as the hub answers it: the engine's own errors with their
 * message as detail too (EngineFail), the driver's Fails as they are. */
export function mapSqliteError(e: unknown): Fail {
  return e instanceof Fail ? e : engineFail(sqliteFailure(e));
}

/** The failure of an error of the engine's, its message sanitized. */
function sqliteFailure(e: unknown): Fail {
  const code = (e as { errcode?: number })?.errcode;
  const msg = sanitizeDbError(e);
  if (typeof code === 'number') {
    const primary = code & 0xff;
    if (primary === 8) return new Fail('read_only', 403, msg); // SQLITE_READONLY
    if (primary === 19) return new Fail(QueryFailCode.Constraint, 409, msg); // SQLITE_CONSTRAINT
    if (primary === 5 || primary === 6) return new Fail('busy', 503, msg); // SQLITE_BUSY / LOCKED
    if (primary === 26) return new Fail('not_sqlite', 400, msg); // SQLITE_NOTADB
  }
  const sys = classifySystemError(e);
  if (sys) return new Fail(sys.code, sys.httpStatus, msg);
  return new Fail(QueryFailCode.QueryFailed, 400, msg);
}

export class SqliteDriver implements DbDriver {
  readonly engine = 'sqlite' as const;
  readonly readOnly: boolean;
  readonly path: string;
  #db: DatabaseSync;
  #closed = false;

  constructor(path: string, opts: { readOnly?: boolean; timeoutMs?: number } = {}) {
    this.path = path;
    this.readOnly = opts.readOnly ?? true;
    const timeout = opts.timeoutMs ?? 5000;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(path, { readOnly: this.readOnly, timeout });
      if (!this.readOnly) db.exec('PRAGMA foreign_keys = ON');
      this.#db = db;
    } catch (e) {
      db?.close();
      throw mapSqliteError(e);
    }
  }

  #conn(): DatabaseSync {
    if (this.#closed) throw new Fail('session_closed', 410, 'database session is closed');
    return this.#db;
  }

  #assertWritable(): void {
    if (this.readOnly) {
      throw new Fail('read_only', 403, 'SQLite database is open in read-only mode; enable editing first');
    }
  }

  #run<T>(fn: (db: DatabaseSync) => T): T {
    try {
      return fn(this.#conn());
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  #runWritable<T>(fn: (db: DatabaseSync) => T): T {
    this.#assertWritable();
    return this.#run(fn);
  }

  #inImmediateTx<T>(db: DatabaseSync, fn: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    let inTx = true;
    try {
      const result = fn();
      db.exec('COMMIT');
      inTx = false;
      return result;
    } catch (e) {
      if (inTx) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // already rolled back
        }
      }
      throw e;
    }
  }

  #verifyRowForMutation(
    db: DatabaseSync,
    meta: SqliteTableMeta,
    key: Record<string, unknown>,
    coercedKey: Record<string, unknown>,
    original: Record<string, unknown>,
    truncatedRefs: ReturnType<typeof extractTruncatedRefs>,
  ): ReturnType<typeof buildSelectByKeyQuery> {
    const byKey = buildSelectByKeyQuery('sqlite', {
      table: meta.name,
      knownColumns: meta.knownColumns,
      key: coercedKey,
      sqliteRowId: meta.rowId,
      limit: 2,
    });
    const curRows = exactStatement(db, byKey.sql).all(...asSqlParams(byKey.params)) as Record<string, unknown>[];
    if (curRows.length === 0) throw new ConflictFail(null);
    if (curRows.length > 1) throw ambiguousRowFail(curRows.length);
    const current = wireRow(curRows[0]!, meta);
    if (!sameStringKeys(current, key) || !verifyTruncatedColumns(current, truncatedRefs)) {
      throw new ConflictFail(normalizeRow(current));
    }
    for (const [col, expected] of Object.entries(original)) {
      if (isTruncatedRef(expected)) continue;
      if (!Object.hasOwn(current, col) || !sameCellValue(current[col], expected)) {
        throw new ConflictFail(normalizeRow(current));
      }
    }
    return byKey;
  }

  #throwConflictWithCurrent(db: DatabaseSync, meta: SqliteTableMeta, byKey: ReturnType<typeof buildSelectByKeyQuery>): never {
    const cur = exactStatement(db, byKey.sql).get(...asSqlParams(byKey.params)) as Record<string, unknown> | undefined;
    throw new ConflictFail(cur ? normalizeRow(wireRow(cur, meta)) : null);
  }

  #introspectTable(name: string): SqliteTableMeta {
    const db = this.#conn();
    const row = db
      .prepare(`SELECT name, type, sql FROM sqlite_master WHERE type IN ('table', 'view') AND name = ? AND lower(name) NOT GLOB 'sqlite_*'`)
      .get(name) as MasterRow | undefined;
    if (!row) throw new Fail('not_found', 404, `unknown table: ${name}`);

    const table = quoteSqlIdent('sqlite', row.name);
    const info = visibleColumns(db, table);
    const columns = info.map(column);
    const tableList =
      row.type === 'table'
        ? (db.prepare(`PRAGMA table_list(${table})`).all() as unknown as TableListRow[]).find((t) => t.schema === 'main')
        : undefined;
    const virtual =
      row.type === 'table' &&
      (/^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(row.sql ?? '') || tableList?.type === 'virtual' || tableList?.type === 'shadow');
    const strict = row.type === 'table' && !virtual && Boolean(tableList && tableList.strict !== 0);
    const intColumns = new Set<string>();
    const untyped = new Set<string>();
    for (const c of info) {
      const affinity = sqliteAffinity(c.type, strict);
      if (affinity === 'integer') intColumns.add(c.name);
      else if (affinity === 'none') untyped.add(c.name);
    }
    const knownColumns = new Set(columns.map((c) => c.name));
    let primaryKeys: string[] = [];
    let rowId: SqliteRowIdName | undefined;

    if (row.type === 'table' && !virtual) {
      const pk = info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
      // The rowid's alias has no index of its own: any other primary key has one (origin 'pk').
      const rowIdAlias =
        pk.length === 1 && !(db.prepare(`PRAGMA index_list(${table})`).all() as unknown as IndexListRow[]).some((i) => i.origin === 'pk');
      if (pk.length > 0 && (rowIdAlias || pk.every((c) => c.notnull !== 0))) {
        primaryKeys = pk.map((c) => c.name);
      } else {
        // A WITHOUT ROWID table's primary key is always NOT NULL, so this is a rowid table.
        const names = new Set(columns.map((c) => c.name.toLowerCase()));
        const foundRowId = SQLITE_ROWID_NAMES.find((n) => !names.has(n));
        if (foundRowId && !names.has(SQLITE_ROWID_COL)) {
          rowId = foundRowId;
          primaryKeys = [SQLITE_ROWID_COL];
          knownColumns.add(SQLITE_ROWID_COL);
          intColumns.add(SQLITE_ROWID_COL);
        }
      }
    }

    const hasTriggers =
      row.type === 'table' &&
      !virtual &&
      Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND lower(tbl_name) = lower(?) LIMIT 1`).get(row.name));

    const capabilities = buildTableCapabilities({
      denyAll: row.type === 'view' ? WriteDenyReason.View : virtual ? WriteDenyReason.VirtualTable : undefined,
      hasPrimaryKey: primaryKeys.length > 0,
      warnings: hasTriggers ? [WriteWarning.Triggers] : undefined,
    });

    return {
      name: row.name,
      kind: row.type,
      virtual,
      columns,
      intColumns,
      untyped,
      knownColumns,
      primaryKeys,
      ...(rowId ? { rowId } : {}),
      capabilities,
    };
  }

  async ping(): Promise<void> {
    this.#run((db) => {
      db.prepare('SELECT 1').get();
    });
  }

  async schema(): Promise<DbSchemaResult> {
    return this.#run((db) => {
      const masters = db
        .prepare(
          `SELECT name, type, sql FROM sqlite_master WHERE type IN ('table', 'view') AND lower(name) NOT GLOB 'sqlite_*' ORDER BY type, name`,
        )
        .all() as unknown as MasterRow[];
      const objects: DbObject[] = masters.map((m) => ({
        name: m.name,
        kind: m.type,
        columns: visibleColumns(db, quoteSqlIdent('sqlite', m.name)).map(column),
      }));
      return { engine: 'sqlite', database: basename(this.path), readOnly: this.readOnly, objects };
    });
  }

  async queryRows(input: QueryRowsInput): Promise<QueryRowsResult> {
    return this.#run((db) => {
      const meta = this.#introspectTable(input.table);
      const built = buildSelectQuery('sqlite', {
        table: meta.name,
        knownColumns: meta.knownColumns,
        selectColumns: meta.columns.map((c) => c.name),
        sqliteRowId: meta.rowId,
        filters: coerceSqliteFilters(input.filters, meta),
        sort: input.sort,
        page: input.page,
        pageSize: input.pageSize,
      });
      const countRow = db.prepare(built.countSql).get(...asSqlParams(built.countParams)) as { cnt?: number | bigint } | undefined;
      const total = countRow?.cnt !== undefined ? Number(countRow.cnt) : 0;
      const rawRows = exactStatement(db, built.sql).all(...asSqlParams(built.params)) as Record<string, unknown>[];
      const rows = normalizeRowsBounded(
        rawRows.map((r) => wireRow(r, meta)),
        { primaryKeys: meta.primaryKeys },
      );
      return {
        columns: meta.columns,
        rows,
        page: built.page,
        pageSize: built.pageSize,
        total,
        hasMore: (built.page - 1) * built.pageSize + rows.length < total,
        primaryKeys: meta.primaryKeys,
        readOnly: this.readOnly || !meta.capabilities.insert.allowed,
        capabilities: meta.capabilities,
      };
    });
  }

  async fetchCell(input: FetchCellInput): Promise<FetchCellResult> {
    return this.#run((db) => {
      const meta = this.#introspectTable(input.table);
      const coercedKey = coerceSqliteIntParams(input.key, meta);
      const built = buildSelectCellByKeyQuery('sqlite', {
        table: meta.name,
        knownColumns: meta.knownColumns,
        primaryKeys: meta.primaryKeys,
        key: coercedKey,
        column: input.column,
        sqliteRowId: meta.rowId,
      });
      const found = exactStatement(db, built.sql).all(...asSqlParams(built.params)) as Record<string, unknown>[];
      if (found.length === 0) throw new Fail('not_found', 404, 'row not found');
      if (found.length > 1) throw ambiguousRowFail(found.length);
      const row = wireRow(found[0]!, meta);
      if (!sameStringKeys(row, input.key)) throw new Fail('not_found', 404, 'row not found');
      return materializeFullCell(row[input.column], input.maxBytes);
    });
  }

  async insertRow(input: InsertRowInput): Promise<InsertRowResult> {
    return this.#runWritable((db) => {
      const meta = this.#introspectTable(input.table);
      assertWriteCapability(meta.capabilities, 'insert');
      checkAssignments(meta, input.values, 'insert');
      const built = buildInsertQuery('sqlite', {
        table: meta.name,
        knownColumns: meta.knownColumns,
        values: coerceSqliteIntParams(input.values, meta),
        returning: true,
        sqliteRowId: meta.rowId,
      });
      const inserted = exactStatement(db, built.sql).get(...asSqlParams(built.params)) as Record<string, unknown> | undefined;
      return { inserted: 1, ...(inserted ? { row: normalizeRow(wireRow(inserted, meta)) } : {}) };
    });
  }

  async updateRow(input: UpdateRowInput): Promise<UpdateRowResult> {
    return this.#runWritable((db) => {
      const meta = this.#introspectTable(input.table);
      assertWriteCapability(meta.capabilities, 'update');
      checkAssignments(meta, input.changes, 'update');
      const coercedChanges = coerceSqliteIntParams(input.changes, meta);
      const coercedKey = coerceSqliteIntParams(input.key, meta, { allowAffinityMismatch: true });
      // Validate inputs before opening the write transaction.
      const built = buildUpdateQuery('sqlite', {
        table: meta.name,
        knownColumns: meta.knownColumns,
        primaryKeys: meta.primaryKeys,
        key: coercedKey,
        original: coerceSqliteIntParams(input.original, meta, { allowAffinityMismatch: true }),
        changes: coercedChanges,
        returning: true,
        sqliteRowId: meta.rowId,
      });
      const truncatedRefs = extractTruncatedRefs(input.original);

      return this.#inImmediateTx(db, () => {
        const byKey = this.#verifyRowForMutation(db, meta, input.key, coercedKey, input.original, truncatedRefs);
        const updated = exactStatement(db, built.sql).all(...asSqlParams(built.params)) as Record<string, unknown>[];
        if (updated.length === 0) this.#throwConflictWithCurrent(db, meta, byKey);
        if (updated.length > 1) throw ambiguousRowFail(updated.length);
        return { updated: updated.length, row: normalizeRow(wireRow(updated[0]!, meta)) };
      });
    });
  }

  async deleteRow(input: DeleteRowInput): Promise<DeleteRowResult> {
    return this.deleteRows({ table: input.table, rows: [{ key: input.key, original: input.original }] });
  }

  /** Every row in one transaction: rolled back at the first row that changed,
   * went, or whose key matched more than one row. */
  async deleteRows(input: DeleteRowsInput): Promise<DeleteRowResult> {
    return this.#runWritable((db) => {
      const meta = this.#introspectTable(input.table);
      assertWriteCapability(meta.capabilities, input.rows.length > 1 ? 'deleteMany' : 'delete');
      // Every row's statements first: a bad key refuses them all before any runs.
      const prepared = input.rows.map((row) => {
        const coercedKey = coerceSqliteIntParams(row.key, meta, { allowAffinityMismatch: true });
        const del = buildDeleteQuery('sqlite', {
          table: meta.name,
          knownColumns: meta.knownColumns,
          primaryKeys: meta.primaryKeys,
          key: coercedKey,
          original: coerceSqliteIntParams(row.original, meta, { allowAffinityMismatch: true }),
          sqliteRowId: meta.rowId,
        });
        return { del, truncatedRefs: extractTruncatedRefs(row.original), key: row.key, original: row.original, coercedKey };
      });

      return this.#inImmediateTx(db, () => {
        let deleted = 0;
        for (const item of prepared) {
          const byKey = this.#verifyRowForMutation(db, meta, item.key, item.coercedKey, item.original, item.truncatedRefs);
          const n = Number(db.prepare(item.del.sql).run(...asSqlParams(item.del.params)).changes);
          if (n === 0) this.#throwConflictWithCurrent(db, meta, byKey);
          if (n > 1) throw ambiguousRowFail(n);
          deleted += n;
        }
        return { deleted };
      });
    });
  }

  /** The machine can switch modes without yielding between close and open. */
  closeSync(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  async close(): Promise<void> {
    this.closeSync();
  }
}
