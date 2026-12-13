// SQLite driver backed by node:sqlite (DatabaseSync), used on machine nodes
// (backend/features/databases/machine.ts) and directly in unit tests.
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
import { Fail } from '#kernel/fail.ts';
import { classifySystemError } from '#shared/lib/syserr.ts';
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
  ConflictFail,
  engineFail,
  extractTruncatedRefs,
  materializeFullCell,
  MAX_CELL_EXPORT_BYTES,
  MAX_CELL_FULL_BYTES,
  normalizeRow,
  normalizeRowsBounded,
  QueryFailCode,
  sanitizeDbError,
  SQLITE_ROWID_COL,
  verifyTruncatedColumns,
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
  type QueryRowsInput,
  type QueryRowsResult,
  type UpdateRowInput,
  type UpdateRowResult,
} from '../types.ts';

interface SqliteTableMeta {
  name: string;
  kind: 'table' | 'view';
  columns: DbColumn[];
  knownColumns: Set<string>;
  /** The columns of the row identity (empty: no single-row edits). */
  primaryKeys: string[];
  /** The rowid's name when the rowid is the identity ("__rowid__"). */
  rowId?: SqliteRowIdName;
}

interface MasterRow {
  name: string;
  type: 'table' | 'view';
}

interface TableInfoRow {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

interface IndexListRow {
  origin: string;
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
    try {
      this.#db = new DatabaseSync(path, { readOnly: this.readOnly, timeout });
      if (!this.readOnly) {
        this.#db.exec('PRAGMA foreign_keys = ON');
      }
    } catch (e) {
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

  #introspectTable(name: string): SqliteTableMeta {
    const db = this.#conn();
    const row = db
      .prepare(`SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name = ? AND name NOT LIKE 'sqlite_%'`)
      .get(name) as MasterRow | undefined;
    if (!row) throw new Fail('not_found', 404, `unknown table: ${name}`);

    const table = quoteSqlIdent('sqlite', row.name);
    const info = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as TableInfoRow[];
    const columns: DbColumn[] = info.map((c) => ({
      name: c.name,
      type: c.type || 'ANY',
      nullable: c.notnull === 0,
      primaryKey: c.pk > 0,
      defaultValue: c.dflt_value,
    }));
    const knownColumns = new Set(columns.map((c) => c.name));
    const meta: SqliteTableMeta = { name: row.name, kind: row.type, columns, knownColumns, primaryKeys: [] };
    if (row.type === 'view') return meta;

    const pk = info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
    // The rowid's alias has no index of its own: any other primary key has one (origin 'pk').
    const rowIdAlias =
      pk.length === 1 && !(db.prepare(`PRAGMA index_list(${table})`).all() as unknown as IndexListRow[]).some((i) => i.origin === 'pk');
    if (pk.length > 0 && (rowIdAlias || pk.every((c) => c.notnull !== 0))) {
      meta.primaryKeys = pk.map((c) => c.name);
      return meta;
    }
    // A WITHOUT ROWID table's primary key is always NOT NULL, so this is a rowid table.
    const names = new Set(columns.map((c) => c.name.toLowerCase()));
    const rowId = SQLITE_ROWID_NAMES.find((n) => !names.has(n));
    if (rowId && !names.has(SQLITE_ROWID_COL)) {
      meta.rowId = rowId;
      meta.primaryKeys = [SQLITE_ROWID_COL];
      knownColumns.add(SQLITE_ROWID_COL);
    }
    return meta;
  }

  async ping(): Promise<void> {
    try {
      this.#conn().prepare('SELECT 1').get();
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  async schema(): Promise<DbSchemaResult> {
    try {
      const db = this.#conn();
      const masters = db
        .prepare(
          `SELECT name, type, sql FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name`,
        )
        .all() as unknown as MasterRow[];
      const objects: DbObject[] = masters.map((m) => {
        const info = db.prepare(`PRAGMA table_info(${quoteSqlIdent('sqlite', m.name)})`).all() as unknown as TableInfoRow[];
        return {
          name: m.name,
          kind: m.type,
          columns: info.map((c) => ({
            name: c.name,
            type: c.type || 'ANY',
            nullable: c.notnull === 0,
            primaryKey: c.pk > 0,
            defaultValue: c.dflt_value,
          })),
        };
      });
      return {
        engine: 'sqlite',
        database: basename(this.path),
        readOnly: this.readOnly,
        objects,
      };
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  async queryRows(input: QueryRowsInput): Promise<QueryRowsResult> {
    try {
      const meta = this.#introspectTable(input.table);
      const built = buildSelectQuery('sqlite', {
        table: meta.name,
        knownColumns: meta.knownColumns,
        selectColumns: meta.columns.map((c) => c.name),
        sqliteRowId: meta.rowId,
        filters: input.filters,
        sort: input.sort,
        page: input.page,
        pageSize: input.pageSize,
      });
      const db = this.#conn();
      const countRow = db.prepare(built.countSql).get(...asSqlParams(built.countParams)) as { cnt?: number | bigint } | undefined;
      const total = countRow?.cnt !== undefined ? Number(countRow.cnt) : 0;
      const rawRows = db.prepare(built.sql).all(...asSqlParams(built.params)) as Record<string, unknown>[];
      const rows = normalizeRowsBounded(rawRows, { primaryKeys: meta.primaryKeys });
      return {
        columns: meta.columns,
        rows,
        page: built.page,
        pageSize: built.pageSize,
        total,
        hasMore: (built.page - 1) * built.pageSize + rows.length < total,
        primaryKeys: meta.primaryKeys,
        readOnly: this.readOnly || meta.kind === 'view',
      };
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  async fetchCell(input: FetchCellInput): Promise<FetchCellResult> {
    try {
      const meta = this.#introspectTable(input.table);
      const built = buildSelectCellByKeyQuery('sqlite', {
        table: meta.name,
        knownColumns: meta.knownColumns,
        primaryKeys: meta.primaryKeys,
        key: input.key,
        column: input.column,
        sqliteRowId: meta.rowId,
      });
      const db = this.#conn();
      const found = db.prepare(built.sql).all(...asSqlParams(built.params)) as Record<string, unknown>[];
      if (found.length === 0) throw new Fail('not_found', 404, 'row not found');
      if (found.length > 1) throw ambiguousRowFail(found.length);
      const cap = Math.min(Math.max(1, input.maxBytes ?? MAX_CELL_FULL_BYTES), MAX_CELL_EXPORT_BYTES);
      return materializeFullCell(found[0]![input.column], cap);
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  async insertRow(input: InsertRowInput): Promise<InsertRowResult> {
    this.#assertWritable();
    try {
      const meta = this.#introspectTable(input.table);
      if (meta.kind === 'view') throw new Fail('read_only', 403, 'cannot insert into a view');
      const built = buildInsertQuery('sqlite', {
        table: meta.name,
        knownColumns: meta.knownColumns,
        values: input.values,
        returning: true,
        sqliteRowId: meta.rowId,
      });
      const db = this.#conn();
      const inserted = db.prepare(built.sql).get(...asSqlParams(built.params)) as Record<string, unknown> | undefined;
      return {
        inserted: 1,
        ...(inserted ? { row: normalizeRow(inserted) } : {}),
      };
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  async updateRow(input: UpdateRowInput): Promise<UpdateRowResult> {
    this.#assertWritable();
    const db = this.#conn();
    let inTx = false;
    try {
      const meta = this.#introspectTable(input.table);
      if (meta.kind === 'view') throw new Fail('read_only', 403, 'cannot update a view');
      const built = buildUpdateQuery('sqlite', {
        table: meta.name,
        knownColumns: meta.knownColumns,
        primaryKeys: meta.primaryKeys,
        key: input.key,
        original: input.original,
        changes: input.changes,
        returning: true,
        sqliteRowId: meta.rowId,
      });
      const truncatedRefs = extractTruncatedRefs(input.original);
      const byKey = buildSelectByKeyQuery('sqlite', {
        table: meta.name,
        knownColumns: meta.knownColumns,
        key: input.key,
        sqliteRowId: meta.rowId,
        limit: truncatedRefs.length > 0 ? 2 : 1,
      });

      db.exec('BEGIN IMMEDIATE');
      inTx = true;
      if (truncatedRefs.length > 0) {
        const curRows = db.prepare(byKey.sql).all(...asSqlParams(byKey.params)) as Record<string, unknown>[];
        if (curRows.length === 0) {
          db.exec('ROLLBACK');
          inTx = false;
          throw new ConflictFail(null);
        }
        if (curRows.length > 1) throw ambiguousRowFail(curRows.length);
        if (!verifyTruncatedColumns(curRows[0]!, truncatedRefs)) {
          db.exec('ROLLBACK');
          inTx = false;
          throw new ConflictFail(normalizeRow(curRows[0]!));
        }
      }
      const updated = db.prepare(built.sql).all(...asSqlParams(built.params)) as Record<string, unknown>[];
      if (updated.length === 0) {
        const cur = db.prepare(byKey.sql).get(...asSqlParams(byKey.params)) as Record<string, unknown> | undefined;
        db.exec('ROLLBACK');
        inTx = false;
        throw new ConflictFail(cur ? normalizeRow(cur) : null);
      }
      if (updated.length > 1) throw ambiguousRowFail(updated.length);
      db.exec('COMMIT');
      inTx = false;
      return {
        updated: updated.length,
        row: normalizeRow(updated[0]!),
      };
    } catch (e) {
      if (inTx) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // already rolled back
        }
      }
      throw mapSqliteError(e);
    }
  }

  async deleteRow(input: DeleteRowInput): Promise<DeleteRowResult> {
    return this.deleteRows({ table: input.table, rows: [{ key: input.key, original: input.original }] });
  }

  /** Every row in one transaction: rolled back at the first row that changed,
   * went, or whose key matched more than one row. */
  async deleteRows(input: DeleteRowsInput): Promise<DeleteRowResult> {
    this.#assertWritable();
    const db = this.#conn();
    let inTx = false;
    try {
      const meta = this.#introspectTable(input.table);
      if (meta.kind === 'view') throw new Fail('read_only', 403, 'cannot delete from a view');
      // Every row's statements first: a bad key refuses them all before any runs.
      const queries = input.rows.map((row) => {
        const truncatedRefs = extractTruncatedRefs(row.original);
        return {
          truncatedRefs,
          del: buildDeleteQuery('sqlite', {
            table: meta.name,
            knownColumns: meta.knownColumns,
            primaryKeys: meta.primaryKeys,
            key: row.key,
            original: row.original,
            sqliteRowId: meta.rowId,
          }),
          byKey: buildSelectByKeyQuery('sqlite', {
            table: meta.name,
            knownColumns: meta.knownColumns,
            key: row.key,
            sqliteRowId: meta.rowId,
            limit: truncatedRefs.length > 0 ? 2 : 1,
          }),
        };
      });

      db.exec('BEGIN IMMEDIATE');
      inTx = true;
      let deleted = 0;
      for (const { del, byKey, truncatedRefs } of queries) {
        if (truncatedRefs.length > 0) {
          const curRows = db.prepare(byKey.sql).all(...asSqlParams(byKey.params)) as Record<string, unknown>[];
          if (curRows.length === 0) {
            db.exec('ROLLBACK');
            inTx = false;
            throw new ConflictFail(null);
          }
          if (curRows.length > 1) throw ambiguousRowFail(curRows.length);
          if (!verifyTruncatedColumns(curRows[0]!, truncatedRefs)) {
            db.exec('ROLLBACK');
            inTx = false;
            throw new ConflictFail(normalizeRow(curRows[0]!));
          }
        }
        const n = Number(db.prepare(del.sql).run(...asSqlParams(del.params)).changes);
        if (n === 0) {
          const cur = db.prepare(byKey.sql).get(...asSqlParams(byKey.params)) as Record<string, unknown> | undefined;
          db.exec('ROLLBACK');
          inTx = false;
          throw new ConflictFail(cur ? normalizeRow(cur) : null);
        }
        if (n > 1) throw ambiguousRowFail(n);
        deleted += n;
      }
      db.exec('COMMIT');
      inTx = false;
      return { deleted };
    } catch (e) {
      if (inTx) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // already rolled back
        }
      }
      throw mapSqliteError(e);
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
}
