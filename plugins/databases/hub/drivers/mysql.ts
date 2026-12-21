// MySQL adapter backed by the `mysql2/promise` JavaScript driver.
// Every query uses `?` bound parameters, backtick-quoted schema-whitelisted
// identifiers, and transactional optimistic conflict detection on writes.
// A single-row write addresses its row by the columns COLUMN_KEY marks PRI (a
// primary key, or a UNIQUE index that cannot hold NULL in a table without one), and
// is rolled back unless it matched exactly one row (mysql2 sets FOUND_ROWS, so
// affectedRows counts matched rows).
import { mysql, type PoolOptions } from '../../../../backend/shared/vendor/mysql.ts';
import { prepareDeletes, prepareUpdate, readCell, readPage, type SqlTable, type SqlTransaction } from './sql.ts';
import { Fail } from '../../../../backend/plugin-api/errors.ts';
import { classifySystemError } from '../../../../backend/plugin-api/errors.ts';
import { assertSqlIdentifier, qualifyTable, buildInsertQuery, buildSelectByKeyQuery } from '../../shared/query.ts';
import {
  assertWriteCapability,
  buildTableCapabilities,
  checkAssignments,
  ColumnWriteMode,
  engineFail,
  normalizeRow,
  QueryFailCode,
  sanitizeDbError,
  WriteDenyReason,
  WriteWarning,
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
  type WriteOp,
} from '../../shared/types.ts';

export interface MysqlExecHeader {
  affectedRows: number;
  insertId?: number | bigint | string;
}

export interface MysqlConnLike {
  execute(sql: string, params?: unknown[]): Promise<[unknown, unknown]>;
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  release(): void;
  destroy(): void;
}

export interface MysqlPoolLike {
  execute(sql: string, params?: unknown[]): Promise<[unknown, unknown]>;
  getConnection(): Promise<MysqlConnLike>;
  end(): Promise<void>;
}

interface MysqlTableMeta extends SqlTable {
  transactional: boolean;
}

function read(conn: Pick<MysqlConnLike, 'execute'>): SqlTransaction['read'] {
  return async ({ sql, params }) => (await conn.execute(sql, params))[0] as Record<string, unknown>[];
}

function transaction(conn: MysqlConnLike): SqlTransaction {
  return {
    read: read(conn),
    async write({ sql, params }) {
      const [header] = await conn.execute(sql, params);
      return { count: (header as MysqlExecHeader).affectedRows ?? 0 };
    },
  };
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
  if (code === 'ER_OPTION_PREVENTS_STATEMENT') return new Fail('read_only', 403, msg);
  if (code === 'ER_TABLEACCESS_DENIED_ERROR' || code === 'ER_COLUMNACCESS_DENIED_ERROR') return new Fail('denied', 403, msg);
  if (code === 'ER_NO_SUCH_TABLE') return new Fail('not_found', 404, msg);
  if (
    code === 'ER_DUP_ENTRY' ||
    code === 'ER_NO_REFERENCED_ROW_2' ||
    code === 'ER_ROW_IS_REFERENCED_2' ||
    code === 'ER_CHECK_CONSTRAINT_VIOLATED' ||
    code === 'ER_BAD_NULL_ERROR' ||
    code === 'ER_NO_DEFAULT_FOR_FIELD'
  ) {
    return new Fail(QueryFailCode.Constraint, 409, msg);
  }
  if (code === 'ER_LOCK_WAIT_TIMEOUT' || code === 'ER_LOCK_DEADLOCK') return new Fail('busy', 503, msg);
  if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'ENOTFOUND') return new Fail('connect_failed', 502, msg);
  const sys = classifySystemError(e);
  if (sys) return new Fail(sys.code, sys.httpStatus, msg);
  return new Fail(QueryFailCode.QueryFailed, 400, msg);
}

export function mysqlPoolOptions(summary: DbConnectionSummary, creds: DbCredentials): PoolOptions {
  return {
    supportBigNumbers: true,
    bigNumberStrings: true,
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
}

function mysqlColumn(c: Record<string, unknown>): DbColumn {
  const generated = /(?:VIRTUAL|STORED) GENERATED/i.test(String(c.EXTRA));
  return {
    name: String(c.COLUMN_NAME),
    type: String(c.DATA_TYPE ?? 'varchar'),
    nullable: c.IS_NULLABLE === 'YES',
    primaryKey: c.COLUMN_KEY === 'PRI',
    ...(generated ? { generated: true, writeMode: ColumnWriteMode.ReadOnly } : {}),
    defaultValue: c.COLUMN_DEFAULT !== null && c.COLUMN_DEFAULT !== undefined ? String(c.COLUMN_DEFAULT) : null,
  };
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
    const config = mysqlPoolOptions(summary, creds);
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

  async #introspectTable(
    schemaRaw: string | undefined,
    tableRaw: string,
    source: Pick<MysqlPoolLike, 'execute'> = this.#pool,
  ): Promise<MysqlTableMeta> {
    const schema = schemaRaw ? assertSqlIdentifier(schemaRaw, 'schema') : this.database;
    const table = assertSqlIdentifier(tableRaw, 'table');
    const [tblRowsRaw] = await source.execute(
      `SELECT t.TABLE_SCHEMA, t.TABLE_NAME, t.TABLE_TYPE, e.TRANSACTIONS,
              EXISTS(
                SELECT 1 FROM information_schema.TRIGGERS tr
                WHERE tr.EVENT_OBJECT_SCHEMA = t.TABLE_SCHEMA AND tr.EVENT_OBJECT_TABLE = t.TABLE_NAME
              ) AS HAS_TRIGGERS
       FROM information_schema.TABLES AS t
       LEFT JOIN information_schema.ENGINES AS e ON e.ENGINE = t.ENGINE
       WHERE t.TABLE_SCHEMA = ${schema ? '?' : 'DATABASE()'} AND t.TABLE_NAME = ? AND t.TABLE_TYPE IN ('BASE TABLE', 'VIEW')`,
      schema ? [schema, table] : [table],
    );
    const tblRows = tblRowsRaw as Record<string, unknown>[];
    const tbl = tblRows[0];
    if (!tbl) throw new Fail('not_found', 404, `unknown table: ${table}`);

    const resolvedSchema = String(tbl.TABLE_SCHEMA);
    const resolvedName = String(tbl.TABLE_NAME);
    const [colRowsRaw] = await source.execute(
      `SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, COLUMN_KEY, ORDINAL_POSITION
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
       ORDER BY ORDINAL_POSITION`,
      [resolvedSchema, resolvedName],
    );
    const colRows = colRowsRaw as Record<string, unknown>[];
    const columns: DbColumn[] = colRows.map(mysqlColumn);
    const kind = tbl.TABLE_TYPE === 'VIEW' ? 'view' : 'table';
    const transactional = kind === 'table' && tbl.TRANSACTIONS === 'YES';
    const primaryKeys = kind === 'view' ? [] : columns.filter((c) => c.primaryKey).map((c) => c.name);
    const hasTriggers = transactional && Boolean(Number(tbl.HAS_TRIGGERS ?? 0));
    const capabilities = buildTableCapabilities({
      denyAll: kind === 'view' ? WriteDenyReason.View : !transactional ? WriteDenyReason.Transactions : undefined,
      readOnly: this.readOnly,
      hasPrimaryKey: primaryKeys.length > 0,
      warnings: hasTriggers ? [WriteWarning.Triggers] : undefined,
    });

    return {
      schema: resolvedSchema,
      name: resolvedName,
      kind,
      transactional,
      columns,
      knownColumns: new Set(columns.map((c) => c.name)),
      primaryKeys,
      capabilities,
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
            `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, COLUMN_KEY
             FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = ?
             ORDER BY TABLE_NAME, ORDINAL_POSITION`,
            [this.database],
          )
        : await this.#pool.execute(
            `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, COLUMN_KEY
             FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE()
             ORDER BY TABLE_NAME, ORDINAL_POSITION`,
          );

      const byTable = new Map<string, DbColumn[]>();
      for (const c of colsRaw as Record<string, unknown>[]) {
        const key = `${String(c.TABLE_SCHEMA)}\0${String(c.TABLE_NAME)}`;
        const list = byTable.get(key) ?? [];
        list.push(mysqlColumn(c));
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
      return {
        ...(await readPage(this.engine, meta, input, read(this.#pool))),
        readOnly: !meta.capabilities.insert.allowed,
        ...(meta.kind === 'table' && !meta.transactional ? { readOnlyReason: 'transactions' as const } : {}),
        capabilities: meta.capabilities,
      };
    } catch (e) {
      throw mapMysqlError(e);
    }
  }

  async fetchCell(input: FetchCellInput): Promise<FetchCellResult> {
    this.#assertOpen();
    try {
      const meta = await this.#introspectTable(input.schema, input.table);
      return await readCell(this.engine, meta, input, read(this.#pool));
    } catch (e) {
      throw mapMysqlError(e);
    }
  }

  async #write<T>(
    input: { schema?: string; table: string },
    op: WriteOp,
    run: (conn: MysqlConnLike, meta: MysqlTableMeta) => Promise<T>,
  ): Promise<T> {
    this.#assertOpen();
    this.#assertWritable();
    let conn: MysqlConnLike | undefined;
    try {
      const target = qualifyTable('mysql', input.table, input.schema || this.database);
      conn = await this.#pool.getConnection();
      await conn.beginTransaction();
      // Pin the target's metadata until commit before trusting its engine or keys.
      await conn.execute(`SELECT 1 FROM ${target} LIMIT 0`);
      const meta = await this.#introspectTable(input.schema, input.table, conn);
      assertWriteCapability(meta.capabilities, op);
      const result = await run(conn, meta);
      await conn.commit();
      return result;
    } catch (e) {
      if (conn) {
        try {
          await conn.rollback();
        } catch {
          // Never lend a connection whose transaction may still be open.
          conn.destroy();
          conn = undefined;
        }
      }
      throw mapMysqlError(e);
    } finally {
      conn?.release();
    }
  }

  async insertRow(input: InsertRowInput): Promise<InsertRowResult> {
    return this.#write(input, 'insert', async (conn, meta) => {
      checkAssignments(meta, input.values, 'insert');
      const built = buildInsertQuery('mysql', {
        schema: meta.schema,
        table: meta.name,
        knownColumns: meta.knownColumns,
        values: input.values,
      });
      const [hdrRaw] = await conn.execute(built.sql, built.params);
      const hdr = hdrRaw as MysqlExecHeader;
      let row: Record<string, unknown> | undefined;
      if (meta.primaryKeys.length === 1) {
        const pk = meta.primaryKeys[0]!;
        const hasInsertId = hdr.insertId !== undefined && hdr.insertId !== null && String(hdr.insertId) !== '0';
        const pkVal = Object.hasOwn(input.values, pk) ? input.values[pk] : hasInsertId ? String(hdr.insertId) : undefined;
        if (pkVal !== undefined && pkVal !== null) {
          const sel = buildSelectByKeyQuery('mysql', {
            schema: meta.schema,
            table: meta.name,
            knownColumns: meta.knownColumns,
            key: { [pk]: pkVal },
          });
          const [found] = await conn.execute(sel.sql, sel.params);
          const first = (found as Record<string, unknown>[])[0];
          if (first) row = normalizeRow(first);
        }
      }
      return {
        inserted: hdr.affectedRows ?? 1,
        ...(row ? { row } : {}),
      };
    });
  }

  async updateRow(input: UpdateRowInput): Promise<UpdateRowResult> {
    return this.#write(input, 'update', async (conn, meta) => {
      const { count } = await prepareUpdate(this.engine, meta, input)(transaction(conn));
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
      return {
        updated: count,
        ...(after ? { row: normalizeRow(after) } : {}),
      };
    });
  }

  async deleteRow(input: DeleteRowInput): Promise<DeleteRowResult> {
    return this.deleteRows({ schema: input.schema, table: input.table, rows: [{ key: input.key, original: input.original }] });
  }

  /** Every row in one transaction: rolled back at the first row that changed,
   * went, or whose key matched more than one row. */
  async deleteRows(input: DeleteRowsInput): Promise<DeleteRowResult> {
    return this.#write(input, input.rows.length > 1 ? 'deleteMany' : 'delete', (conn, meta) =>
      prepareDeletes(this.engine, meta, input)(transaction(conn)),
    );
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#pool.end();
  }
}
