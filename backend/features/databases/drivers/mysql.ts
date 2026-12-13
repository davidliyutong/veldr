// MySQL adapter backed by the `mysql2/promise` JavaScript driver.
// Every query uses `?` bound parameters, backtick-quoted schema-whitelisted
// identifiers, and transactional optimistic conflict detection on writes.
// A single-row write addresses its row by the columns COLUMN_KEY marks PRI (a
// primary key, or a UNIQUE index that cannot hold NULL in a table without one), and
// is rolled back unless it matched exactly one row (mysql2 sets FOUND_ROWS, so
// affectedRows counts matched rows).
import mysql, { type PoolOptions } from 'mysql2/promise';
import { Fail } from '#kernel/fail.ts';
import { classifySystemError } from '#shared/lib/syserr.ts';
import {
  assertSqlIdentifier,
  buildDeleteQuery,
  buildInsertQuery,
  buildSelectByKeyQuery,
  buildSelectCellByKeyQuery,
  buildSelectQuery,
  buildUpdateQuery,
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
  verifyTruncatedColumns,
  type DbColumn,
  type DbConnectionSummary,
  type DbCredentials,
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

export interface MysqlExecHeader {
  affectedRows: number;
  insertId?: number | bigint;
}

export interface MysqlConnLike {
  execute(sql: string, params?: unknown[]): Promise<[unknown, unknown]>;
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  release(): void;
}

export interface MysqlPoolLike {
  execute(sql: string, params?: unknown[]): Promise<[unknown, unknown]>;
  getConnection(): Promise<MysqlConnLike>;
  end(): Promise<void>;
}

interface MysqlTableMeta {
  schema: string;
  name: string;
  kind: 'table' | 'view';
  columns: DbColumn[];
  knownColumns: Set<string>;
  primaryKeys: string[];
}

/** A failure as the hub answers it: the engine's own errors with their
 * message as detail too (EngineFail), the driver's Fails as they are. */
function mapMysqlError(e: unknown): Fail {
  return e instanceof Fail ? e : engineFail(mysqlFailure(e));
}

/** The failure of an error of the engine's, its message sanitized. */
function mysqlFailure(e: unknown): Fail {
  const code = (e as { code?: string })?.code;
  const msg = sanitizeDbError(e);
  if (code === 'ER_ACCESS_DENIED_ERROR' || code === 'ER_DBACCESS_DENIED_ERROR') return new Fail('auth_failed', 401, msg);
  if (code === 'ER_TABLEACCESS_DENIED_ERROR' || code === 'ER_COLUMNACCESS_DENIED_ERROR') return new Fail('denied', 403, msg);
  if (code === 'ER_DUP_ENTRY' || code === 'ER_NO_REFERENCED_ROW_2' || code === 'ER_ROW_IS_REFERENCED_2') {
    return new Fail(QueryFailCode.Constraint, 409, msg);
  }
  if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'ENOTFOUND') return new Fail('connect_failed', 502, msg);
  const sys = classifySystemError(e);
  if (sys) return new Fail(sys.code, sys.httpStatus, msg);
  return new Fail(QueryFailCode.QueryFailed, 400, msg);
}

export class MysqlDriver implements DbDriver {
  readonly engine = 'mysql' as const;
  readonly readOnly: boolean;
  readonly database: string;
  readonly #pool: MysqlPoolLike;
  #closed = false;

  constructor(pool: MysqlPoolLike, opts: { database: string; readOnly: boolean }) {
    this.#pool = pool;
    this.database = opts.database;
    this.readOnly = opts.readOnly;
  }

  static open(summary: DbConnectionSummary, creds: DbCredentials): MysqlDriver {
    const config: PoolOptions = {
      host: summary.host,
      port: summary.port,
      database: summary.database || undefined,
      user: summary.username || undefined,
      password: creds.password || undefined,
      connectionLimit: 2,
      waitForConnections: true,
      connectTimeout: 10_000,
      ...(summary.ssl ? { ssl: creds.tlsCa ? { ca: creds.tlsCa, rejectUnauthorized: true } : { rejectUnauthorized: true } } : {}),
    };
    const pool = mysql.createPool(config);
    return new MysqlDriver(pool as unknown as MysqlPoolLike, {
      database: summary.database,
      readOnly: summary.readOnly,
    });
  }

  #assertOpen(): void {
    if (this.#closed) throw new Fail('session_closed', 410, 'database session is closed');
  }

  #assertWritable(): void {
    if (this.readOnly) throw new Fail('read_only', 403, 'connection is configured as read-only');
  }

  async #introspectTable(schemaRaw: string | undefined, tableRaw: string): Promise<MysqlTableMeta> {
    const schema = schemaRaw ? assertSqlIdentifier(schemaRaw, 'schema') : this.database;
    const table = assertSqlIdentifier(tableRaw, 'table');
    const [tblRowsRaw] = schema
      ? await this.#pool.execute(
          `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE
           FROM information_schema.TABLES
           WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND TABLE_TYPE IN ('BASE TABLE', 'VIEW')`,
          [schema, table],
        )
      : await this.#pool.execute(
          `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE
           FROM information_schema.TABLES
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND TABLE_TYPE IN ('BASE TABLE', 'VIEW')`,
          [table],
        );
    const tblRows = tblRowsRaw as Record<string, unknown>[];
    const tbl = tblRows[0];
    if (!tbl) throw new Fail('not_found', 404, `unknown table: ${table}`);

    const resolvedSchema = String(tbl.TABLE_SCHEMA);
    const resolvedName = String(tbl.TABLE_NAME);
    const [colRowsRaw] = await this.#pool.execute(
      `SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, ORDINAL_POSITION
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
       ORDER BY ORDINAL_POSITION`,
      [resolvedSchema, resolvedName],
    );
    const colRows = colRowsRaw as Record<string, unknown>[];
    const columns: DbColumn[] = colRows.map((c) => ({
      name: String(c.COLUMN_NAME),
      type: String(c.DATA_TYPE ?? 'varchar'),
      nullable: c.IS_NULLABLE === 'YES',
      primaryKey: c.COLUMN_KEY === 'PRI',
      defaultValue: c.COLUMN_DEFAULT !== null && c.COLUMN_DEFAULT !== undefined ? String(c.COLUMN_DEFAULT) : null,
    }));
    const kind = tbl.TABLE_TYPE === 'VIEW' ? 'view' : 'table';
    const primaryKeys = kind === 'view' ? [] : columns.filter((c) => c.primaryKey).map((c) => c.name);

    return {
      schema: resolvedSchema,
      name: resolvedName,
      kind,
      columns,
      knownColumns: new Set(columns.map((c) => c.name)),
      primaryKeys,
    };
  }

  async ping(): Promise<void> {
    this.#assertOpen();
    try {
      await this.#pool.execute('SELECT 1');
    } catch (e) {
      throw mapMysqlError(e);
    }
  }

  async schema(): Promise<DbSchemaResult> {
    this.#assertOpen();
    try {
      const [tablesRaw] = this.database
        ? await this.#pool.execute(
            `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE
             FROM information_schema.TABLES
             WHERE TABLE_SCHEMA = ? AND TABLE_TYPE IN ('BASE TABLE', 'VIEW')
             ORDER BY TABLE_NAME`,
            [this.database],
          )
        : await this.#pool.execute(
            `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE
             FROM information_schema.TABLES
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE IN ('BASE TABLE', 'VIEW')
             ORDER BY TABLE_NAME`,
          );
      const [colsRaw] = this.database
        ? await this.#pool.execute(
            `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY
             FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = ?
             ORDER BY TABLE_NAME, ORDINAL_POSITION`,
            [this.database],
          )
        : await this.#pool.execute(
            `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY
             FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE()
             ORDER BY TABLE_NAME, ORDINAL_POSITION`,
          );

      const byTable = new Map<string, DbColumn[]>();
      for (const c of colsRaw as Record<string, unknown>[]) {
        const key = `${String(c.TABLE_SCHEMA)}\0${String(c.TABLE_NAME)}`;
        const list = byTable.get(key) ?? [];
        list.push({
          name: String(c.COLUMN_NAME),
          type: String(c.DATA_TYPE ?? 'varchar'),
          nullable: c.IS_NULLABLE === 'YES',
          primaryKey: c.COLUMN_KEY === 'PRI',
          defaultValue: c.COLUMN_DEFAULT !== null && c.COLUMN_DEFAULT !== undefined ? String(c.COLUMN_DEFAULT) : null,
        });
        byTable.set(key, list);
      }

      const objects: DbObject[] = (tablesRaw as Record<string, unknown>[]).map((t) => {
        const schema = String(t.TABLE_SCHEMA);
        const name = String(t.TABLE_NAME);
        return {
          schema,
          name,
          kind: t.TABLE_TYPE === 'VIEW' ? 'view' : 'table',
          columns: byTable.get(`${schema}\0${name}`) ?? [],
        };
      });

      return {
        engine: 'mysql',
        database: this.database,
        readOnly: this.readOnly,
        objects,
      };
    } catch (e) {
      throw mapMysqlError(e);
    }
  }

  async queryRows(input: QueryRowsInput): Promise<QueryRowsResult> {
    this.#assertOpen();
    try {
      const meta = await this.#introspectTable(input.schema, input.table);
      const built = buildSelectQuery('mysql', {
        schema: meta.schema,
        table: meta.name,
        knownColumns: meta.knownColumns,
        selectColumns: meta.columns.map((c) => c.name),
        filters: input.filters,
        sort: input.sort,
        page: input.page,
        pageSize: input.pageSize,
      });
      const [countRaw] = await this.#pool.execute(built.countSql, built.countParams);
      const total = Number((countRaw as Record<string, unknown>[])[0]?.cnt ?? 0);
      const [rowsRaw] = await this.#pool.execute(built.sql, built.params);
      const rows = normalizeRowsBounded(rowsRaw as Record<string, unknown>[], { primaryKeys: meta.primaryKeys });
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
      throw mapMysqlError(e);
    }
  }

  async fetchCell(input: FetchCellInput): Promise<FetchCellResult> {
    this.#assertOpen();
    try {
      const meta = await this.#introspectTable(input.schema, input.table);
      const built = buildSelectCellByKeyQuery('mysql', {
        schema: meta.schema,
        table: meta.name,
        knownColumns: meta.knownColumns,
        primaryKeys: meta.primaryKeys,
        key: input.key,
        column: input.column,
      });
      const [rowsRaw] = await this.#pool.execute(built.sql, built.params);
      const found = rowsRaw as Record<string, unknown>[];
      if (found.length === 0) throw new Fail('not_found', 404, 'row not found');
      if (found.length > 1) throw ambiguousRowFail(found.length);
      const cap = Math.min(Math.max(1, input.maxBytes ?? MAX_CELL_FULL_BYTES), MAX_CELL_EXPORT_BYTES);
      return materializeFullCell(found[0]![input.column], cap);
    } catch (e) {
      throw mapMysqlError(e);
    }
  }

  async insertRow(input: InsertRowInput): Promise<InsertRowResult> {
    this.#assertOpen();
    this.#assertWritable();
    try {
      const meta = await this.#introspectTable(input.schema, input.table);
      if (meta.kind === 'view') throw new Fail('read_only', 403, 'cannot insert into a view');
      const built = buildInsertQuery('mysql', {
        schema: meta.schema,
        table: meta.name,
        knownColumns: meta.knownColumns,
        values: input.values,
      });
      const [hdrRaw] = await this.#pool.execute(built.sql, built.params);
      const hdr = hdrRaw as MysqlExecHeader;
      let row: Record<string, unknown> | undefined;
      if (meta.primaryKeys.length === 1) {
        const pk = meta.primaryKeys[0]!;
        const pkVal = Object.hasOwn(input.values, pk) ? input.values[pk] : hdr.insertId ? Number(hdr.insertId) : undefined;
        if (pkVal !== undefined && pkVal !== null) {
          const sel = buildSelectByKeyQuery('mysql', {
            schema: meta.schema,
            table: meta.name,
            knownColumns: meta.knownColumns,
            key: { [pk]: pkVal },
          });
          const [found] = await this.#pool.execute(sel.sql, sel.params);
          const first = (found as Record<string, unknown>[])[0];
          if (first) row = normalizeRow(first);
        }
      }
      return {
        inserted: hdr.affectedRows ?? 1,
        ...(row ? { row } : {}),
      };
    } catch (e) {
      throw mapMysqlError(e);
    }
  }

  async updateRow(input: UpdateRowInput): Promise<UpdateRowResult> {
    this.#assertOpen();
    this.#assertWritable();
    let conn: MysqlConnLike | undefined;
    try {
      const meta = await this.#introspectTable(input.schema, input.table);
      if (meta.kind === 'view') throw new Fail('read_only', 403, 'cannot update a view');
      const built = buildUpdateQuery('mysql', {
        schema: meta.schema,
        table: meta.name,
        knownColumns: meta.knownColumns,
        primaryKeys: meta.primaryKeys,
        key: input.key,
        original: input.original,
        changes: input.changes,
      });
      const truncatedRefs = extractTruncatedRefs(input.original);
      const byKey = buildSelectByKeyQuery('mysql', {
        schema: meta.schema,
        table: meta.name,
        knownColumns: meta.knownColumns,
        key: input.key,
      });
      const verifyByKey =
        truncatedRefs.length > 0
          ? buildSelectByKeyQuery('mysql', {
              schema: meta.schema,
              table: meta.name,
              knownColumns: meta.knownColumns,
              key: input.key,
              limit: 2,
              forUpdate: true,
            })
          : undefined;
      conn = await this.#pool.getConnection();
      await conn.beginTransaction();
      if (verifyByKey) {
        const [curRaw] = await conn.execute(verifyByKey.sql, verifyByKey.params);
        const curRows = curRaw as Record<string, unknown>[];
        if (curRows.length === 0) {
          await conn.rollback();
          throw new ConflictFail(null);
        }
        if (curRows.length > 1) throw ambiguousRowFail(curRows.length);
        if (!verifyTruncatedColumns(curRows[0]!, truncatedRefs)) {
          await conn.rollback();
          throw new ConflictFail(normalizeRow(curRows[0]!));
        }
      }
      const [hdrRaw] = await conn.execute(built.sql, built.params);
      const hdr = hdrRaw as MysqlExecHeader;
      if ((hdr.affectedRows ?? 0) === 0) {
        const [curRaw] = await conn.execute(byKey.sql, byKey.params);
        const cur = (curRaw as Record<string, unknown>[])[0];
        await conn.rollback();
        throw new ConflictFail(cur ? normalizeRow(cur) : null);
      }
      if (hdr.affectedRows > 1) throw ambiguousRowFail(hdr.affectedRows);
      // Read back the updated row using the possibly-updated key.
      const nextKey: Record<string, unknown> = { ...input.key };
      for (const pk of meta.primaryKeys) {
        if (Object.hasOwn(input.changes, pk)) nextKey[pk] = input.changes[pk];
      }
      const afterKey = buildSelectByKeyQuery('mysql', {
        schema: meta.schema,
        table: meta.name,
        knownColumns: meta.knownColumns,
        key: nextKey,
      });
      const [afterRaw] = await conn.execute(afterKey.sql, afterKey.params);
      const after = (afterRaw as Record<string, unknown>[])[0];
      await conn.commit();
      return {
        updated: hdr.affectedRows,
        ...(after ? { row: normalizeRow(after) } : {}),
      };
    } catch (e) {
      if (conn) await conn.rollback().catch(() => {});
      throw mapMysqlError(e);
    } finally {
      conn?.release();
    }
  }

  async deleteRow(input: DeleteRowInput): Promise<DeleteRowResult> {
    return this.deleteRows({ schema: input.schema, table: input.table, rows: [{ key: input.key, original: input.original }] });
  }

  /** Every row in one transaction: rolled back at the first row that changed,
   * went, or whose key matched more than one row. */
  async deleteRows(input: DeleteRowsInput): Promise<DeleteRowResult> {
    this.#assertOpen();
    this.#assertWritable();
    let conn: MysqlConnLike | undefined;
    try {
      const meta = await this.#introspectTable(input.schema, input.table);
      if (meta.kind === 'view') throw new Fail('read_only', 403, 'cannot delete from a view');
      // Every row's statements first: a bad key refuses them all before any runs.
      const queries = input.rows.map((row) => {
        const truncatedRefs = extractTruncatedRefs(row.original);
        return {
          truncatedRefs,
          del: buildDeleteQuery('mysql', {
            schema: meta.schema,
            table: meta.name,
            knownColumns: meta.knownColumns,
            primaryKeys: meta.primaryKeys,
            key: row.key,
            original: row.original,
          }),
          byKey: buildSelectByKeyQuery('mysql', {
            schema: meta.schema,
            table: meta.name,
            knownColumns: meta.knownColumns,
            key: row.key,
          }),
          verifyByKey:
            truncatedRefs.length > 0
              ? buildSelectByKeyQuery('mysql', {
                  schema: meta.schema,
                  table: meta.name,
                  knownColumns: meta.knownColumns,
                  key: row.key,
                  limit: 2,
                  forUpdate: true,
                })
              : undefined,
        };
      });
      conn = await this.#pool.getConnection();
      await conn.beginTransaction();
      let deleted = 0;
      for (const { del, byKey, verifyByKey, truncatedRefs } of queries) {
        if (verifyByKey) {
          const [curRaw] = await conn.execute(verifyByKey.sql, verifyByKey.params);
          const curRows = curRaw as Record<string, unknown>[];
          if (curRows.length === 0) {
            await conn.rollback();
            throw new ConflictFail(null);
          }
          if (curRows.length > 1) throw ambiguousRowFail(curRows.length);
          if (!verifyTruncatedColumns(curRows[0]!, truncatedRefs)) {
            await conn.rollback();
            throw new ConflictFail(normalizeRow(curRows[0]!));
          }
        }
        const [hdrRaw] = await conn.execute(del.sql, del.params);
        const n = (hdrRaw as MysqlExecHeader).affectedRows ?? 0;
        if (n === 0) {
          const [curRaw] = await conn.execute(byKey.sql, byKey.params);
          const cur = (curRaw as Record<string, unknown>[])[0];
          await conn.rollback();
          throw new ConflictFail(cur ? normalizeRow(cur) : null);
        }
        if (n > 1) throw ambiguousRowFail(n);
        deleted += n;
      }
      await conn.commit();
      return { deleted };
    } catch (e) {
      if (conn) await conn.rollback().catch(() => {});
      throw mapMysqlError(e);
    } finally {
      conn?.release();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#pool.end();
  }
}
