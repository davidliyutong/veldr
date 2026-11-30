// SQLite driver backed by node:sqlite (DatabaseSync), used on machine nodes
// (backend/features/databases/machine.ts) and directly in unit tests.
// Opens read-only by default; writes require readOnly: false and perform
// transactional optimistic conflict verification against original row values.
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { basename } from 'node:path';
import { Fail } from '#kernel/fail.ts';
import { buildDeleteQuery, buildInsertQuery, buildSelectByKeyQuery, buildSelectQuery, buildUpdateQuery, quoteSqlIdent } from '../query.ts';
import {
  ConflictFail,
  normalizeRow,
  sanitizeDbError,
  SQLITE_ROWID_COL,
  type DbColumn,
  type DbDriver,
  type DbObject,
  type DbSchemaResult,
  type DeleteRowInput,
  type DeleteRowResult,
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
  primaryKeys: string[];
  useSyntheticRowId: boolean;
}

interface MasterRow {
  name: string;
  type: 'table' | 'view';
  sql: string | null;
}

interface TableInfoRow {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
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

function mapSqliteError(e: unknown): Fail {
  if (e instanceof Fail) return e;
  const code = (e as { errcode?: number })?.errcode;
  const msg = sanitizeDbError(e);
  if (typeof code === 'number') {
    const primary = code & 0xff;
    if (primary === 8) return new Fail('read_only', 403, msg); // SQLITE_READONLY
    if (primary === 19) return new Fail('constraint', 409, msg); // SQLITE_CONSTRAINT
    if (primary === 5 || primary === 6) return new Fail('busy', 503, msg); // SQLITE_BUSY / LOCKED
    if (primary === 26) return new Fail('not_sqlite', 400, msg); // SQLITE_NOTADB
  }
  return new Fail('query_failed', 400, msg);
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
      .prepare(`SELECT name, type, sql FROM sqlite_master WHERE type IN ('table', 'view') AND name = ? AND name NOT LIKE 'sqlite_%'`)
      .get(name) as MasterRow | undefined;
    if (!row) throw new Fail('not_found', 404, `unknown table: ${name}`);

    const info = db.prepare(`PRAGMA table_info(${quoteSqlIdent('sqlite', row.name)})`).all() as unknown as TableInfoRow[];
    const columns: DbColumn[] = info.map((c) => ({
      name: c.name,
      type: c.type || 'ANY',
      nullable: c.notnull === 0,
      primaryKey: c.pk > 0,
      defaultValue: c.dflt_value,
    }));
    const pkCols = [...info]
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name);
    const withoutRowId = /\bWITHOUT\s+ROWID\b/i.test(row.sql ?? '');
    const useSyntheticRowId = row.type === 'table' && pkCols.length === 0 && !withoutRowId;
    const knownColumns = new Set(columns.map((c) => c.name));
    const primaryKeys = row.type === 'view' ? [] : pkCols.length > 0 ? pkCols : useSyntheticRowId ? [SQLITE_ROWID_COL] : [];
    if (useSyntheticRowId) knownColumns.add(SQLITE_ROWID_COL);

    return {
      name: row.name,
      kind: row.type,
      columns,
      knownColumns,
      primaryKeys,
      useSyntheticRowId,
    };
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
        includeSqliteRowId: meta.useSyntheticRowId,
        filters: input.filters,
        sort: input.sort,
        page: input.page,
        pageSize: input.pageSize,
      });
      const db = this.#conn();
      const countRow = db.prepare(built.countSql).get(...asSqlParams(built.countParams)) as { cnt?: number | bigint } | undefined;
      const total = countRow?.cnt !== undefined ? Number(countRow.cnt) : 0;
      const rawRows = db.prepare(built.sql).all(...asSqlParams(built.params)) as Record<string, unknown>[];
      const rows = rawRows.map(normalizeRow);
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
        includeSqliteRowId: meta.useSyntheticRowId,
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
        includeSqliteRowId: meta.useSyntheticRowId,
      });
      const byKey = buildSelectByKeyQuery('sqlite', {
        table: meta.name,
        knownColumns: meta.knownColumns,
        key: input.key,
        includeSqliteRowId: meta.useSyntheticRowId,
      });

      db.exec('BEGIN IMMEDIATE');
      inTx = true;
      const updated = db.prepare(built.sql).all(...asSqlParams(built.params)) as Record<string, unknown>[];
      if (updated.length === 0) {
        const cur = db.prepare(byKey.sql).get(...asSqlParams(byKey.params)) as Record<string, unknown> | undefined;
        db.exec('ROLLBACK');
        inTx = false;
        throw new ConflictFail(cur ? normalizeRow(cur) : null);
      }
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
    this.#assertWritable();
    const db = this.#conn();
    let inTx = false;
    try {
      const meta = this.#introspectTable(input.table);
      if (meta.kind === 'view') throw new Fail('read_only', 403, 'cannot delete from a view');
      const built = buildDeleteQuery('sqlite', {
        table: meta.name,
        knownColumns: meta.knownColumns,
        primaryKeys: meta.primaryKeys,
        key: input.key,
        original: input.original,
      });
      const byKey = buildSelectByKeyQuery('sqlite', {
        table: meta.name,
        knownColumns: meta.knownColumns,
        key: input.key,
        includeSqliteRowId: meta.useSyntheticRowId,
      });

      db.exec('BEGIN IMMEDIATE');
      inTx = true;
      const res = db.prepare(built.sql).run(...asSqlParams(built.params));
      if (Number(res.changes) === 0) {
        const cur = db.prepare(byKey.sql).get(...asSqlParams(byKey.params)) as Record<string, unknown> | undefined;
        db.exec('ROLLBACK');
        inTx = false;
        throw new ConflictFail(cur ? normalizeRow(cur) : null);
      }
      db.exec('COMMIT');
      inTx = false;
      return { deleted: Number(res.changes) };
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
