// PostgreSQL adapter backed by the `pg` JavaScript driver.
// Every query uses $1..$n bound parameters, schema-whitelisted quoted
// identifiers, and transactional optimistic conflict detection on writes.
// A single-row write addresses its row by the primary key (unique and NOT
// NULL), and is rolled back unless it changed exactly one row.
import { Pool, type PoolConfig } from '../../../../backend/shared/vendor/pg.ts';
import { prepareDeletes, prepareUpdate, readCell, readPage, type SqlTable, type SqlTransaction } from './sql.ts';
import { Fail } from '../../../../backend/plugin-api/errors.ts';
import { classifySystemError } from '../../../../backend/plugin-api/errors.ts';
import { assertSqlIdentifier, buildInsertQuery } from '../../shared/query.ts';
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

/** PostgreSQL built-in types that do not define a SQL `=` operator; optimistic
 * concurrency checks compare them under the FOR UPDATE row lock instead. */
const PG_NON_EQ_TYPES = new Set(['json', 'xml', 'point', 'line', 'lseg', 'box', 'path', 'polygon', 'circle']);

export interface PgQueryResult {
  rows: Record<string, unknown>[];
  rowCount: number | null;
}

export interface PgClientLike {
  query(sql: string, params?: unknown[]): Promise<PgQueryResult>;
  release(): void;
}

export interface PgPoolLike {
  query(sql: string, params?: unknown[]): Promise<PgQueryResult>;
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
}

function read(client: Pick<PgClientLike, 'query'>): SqlTransaction['read'] {
  return async ({ sql, params }) => (await client.query(sql, params)).rows;
}

/** A failure as the hub answers it: the engine's own errors with their
 * message as detail too (EngineFail), the driver's Fails as they are. */
function mapPgError(e: unknown): Fail {
  return e instanceof Fail ? e : engineFail(pgFailure(e));
}

/** The failure of an error of the engine's, its message sanitized. */
function pgFailure(e: unknown): Fail {
  const code = (e as { code?: string })?.code;
  const msg = sanitizeDbError(e);
  if (code === '28P01' || code === '28000') return new Fail('auth_failed', 401, msg);
  if (code === '25006') return new Fail('read_only', 403, msg); // read_only_sql_transaction
  if (code === '42501') return new Fail('denied', 403, msg);
  if (code === '23505' || code === '23503' || code === '23502' || code === '23514') return new Fail(QueryFailCode.Constraint, 409, msg);
  if (code === '40001' || code === '40P01' || code === '55P03') return new Fail('busy', 503, msg); // serialization / deadlock / lock_not_available
  if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'ENOTFOUND') return new Fail('connect_failed', 502, msg);
  const sys = classifySystemError(e);
  if (sys) return new Fail(sys.code, sys.httpStatus, msg);
  return new Fail(QueryFailCode.QueryFailed, 400, msg);
}

export class PostgresDriver implements DbDriver {
  readonly engine = 'postgres' as const;
  readonly readOnly: boolean;
  readonly database: string;
  readonly #pool: PgPoolLike;
  #closed = false;

  constructor(pool: PgPoolLike, opts: { database: string; readOnly: boolean }) {
    this.#pool = pool;
    this.database = opts.database;
    this.readOnly = opts.readOnly;
  }

  static open(summary: DbConnectionSummary, creds: DbCredentials): PostgresDriver {
    const config: PoolConfig = {
      host: summary.host,
      port: summary.port,
      database: summary.database || undefined,
      user: summary.username || undefined,
      password: creds.password || undefined,
      max: 2,
      connectionTimeoutMillis: 10_000,
      idleTimeoutMillis: 60_000,
      query_timeout: 30_000,
      ssl: summary.ssl ? (creds.tlsCa ? { ca: creds.tlsCa, rejectUnauthorized: true } : { rejectUnauthorized: true }) : false,
    };
    const pool = new Pool(config);
    // Prevent uncaught error events on idle backend disconnect.
    pool.on('error', () => {});
    return new PostgresDriver(pool as unknown as PgPoolLike, {
      database: summary.database || 'postgres',
      readOnly: summary.readOnly,
    });
  }

  #assertOpen(): void {
    if (this.#closed) throw new Fail('session_closed', 410, 'database session is closed');
  }

  #assertWritable(): void {
    if (this.readOnly) throw new Fail('read_only', 403, 'connection is configured as read-only');
  }

  async #introspectTable(schemaRaw: string | undefined, tableRaw: string): Promise<SqlTable> {
    const schema = schemaRaw ? assertSqlIdentifier(schemaRaw, 'schema') : 'public';
    const table = assertSqlIdentifier(tableRaw, 'table');
    const tblRes = await this.#pool.query(
      `SELECT t.table_schema, t.table_name, t.table_type,
              EXISTS(
                SELECT 1 FROM information_schema.triggers tr
                WHERE tr.event_object_schema = t.table_schema AND tr.event_object_table = t.table_name
              ) AS has_triggers
       FROM information_schema.tables t
       WHERE t.table_schema = $1 AND t.table_name = $2 AND t.table_type IN ('BASE TABLE', 'VIEW')`,
      [schema, table],
    );
    const tbl = tblRes.rows[0];
    if (!tbl) throw new Fail('not_found', 404, `unknown table: ${schema}.${table}`);

    const colRes = await this.#pool.query(
      `SELECT c.column_name, c.data_type, c.is_nullable, c.column_default, c.is_generated, c.identity_generation,
              CASE WHEN k.column_name IS NOT NULL THEN true ELSE false END AS is_pk,
              COALESCE(k.ordinal_position, 0) AS pk_pos
       FROM information_schema.columns c
       LEFT JOIN (
         SELECT kcu.table_schema, kcu.table_name, kcu.column_name, kcu.ordinal_position
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON tc.constraint_name = kcu.constraint_name
          AND tc.table_schema = kcu.table_schema
         WHERE tc.constraint_type = 'PRIMARY KEY'
       ) k ON k.table_schema = c.table_schema AND k.table_name = c.table_name AND k.column_name = c.column_name
       WHERE c.table_schema = $1 AND c.table_name = $2
       ORDER BY c.ordinal_position`,
      [schema, table],
    );

    const columns: DbColumn[] = colRes.rows.map((r) => {
      const generated = r.is_generated === 'ALWAYS' || r.identity_generation === 'ALWAYS';
      return {
        name: String(r.column_name),
        type: String(r.data_type ?? 'text'),
        nullable: r.is_nullable === 'YES',
        primaryKey: Boolean(r.is_pk),
        ...(generated ? { generated: true, writeMode: ColumnWriteMode.ReadOnly } : {}),
        defaultValue: r.column_default !== null && r.column_default !== undefined ? String(r.column_default) : null,
      };
    });
    const kind = tbl.table_type === 'VIEW' ? 'view' : 'table';
    const primaryKeys =
      kind === 'view'
        ? []
        : colRes.rows
            .filter((r) => Boolean(r.is_pk))
            .sort((a, b) => Number(a.pk_pos ?? 0) - Number(b.pk_pos ?? 0))
            .map((r) => String(r.column_name));
    const nonEqColumns = new Set(columns.filter((c) => PG_NON_EQ_TYPES.has(c.type.toLowerCase())).map((c) => c.name));
    const hasTriggers = kind === 'table' && Boolean(tbl.has_triggers);
    const capabilities = buildTableCapabilities({
      denyAll: kind === 'view' ? WriteDenyReason.View : undefined,
      readOnly: this.readOnly,
      hasPrimaryKey: primaryKeys.length > 0,
      warnings: hasTriggers ? [WriteWarning.Triggers] : undefined,
    });

    return {
      schema: String(tbl.table_schema),
      name: String(tbl.table_name),
      kind,
      columns,
      knownColumns: new Set(columns.map((c) => c.name)),
      primaryKeys,
      capabilities,
      ...(nonEqColumns.size > 0 ? { nonEqColumns } : {}),
    };
  }

  async ping(): Promise<void> {
    this.#assertOpen();
    try {
      await this.#pool.query('SELECT 1');
    } catch (e) {
      throw mapPgError(e);
    }
  }

  async schema(): Promise<DbSchemaResult> {
    this.#assertOpen();
    try {
      const tablesRes = await this.#pool.query(
        `SELECT table_schema, table_name, table_type
         FROM information_schema.tables
         WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
           AND table_type IN ('BASE TABLE', 'VIEW')
         ORDER BY table_schema, table_name`,
      );
      const colsRes = await this.#pool.query(
        `SELECT c.table_schema, c.table_name, c.column_name, c.data_type, c.is_nullable, c.column_default, c.is_generated, c.identity_generation,
                CASE WHEN k.column_name IS NOT NULL THEN true ELSE false END AS is_pk
         FROM information_schema.columns c
         LEFT JOIN (
           SELECT kcu.table_schema, kcu.table_name, kcu.column_name
           FROM information_schema.table_constraints tc
           JOIN information_schema.key_column_usage kcu
             ON tc.constraint_name = kcu.constraint_name
            AND tc.table_schema = kcu.table_schema
           WHERE tc.constraint_type = 'PRIMARY KEY'
         ) k ON k.table_schema = c.table_schema AND k.table_name = c.table_name AND k.column_name = c.column_name
         WHERE c.table_schema NOT IN ('pg_catalog', 'information_schema')
         ORDER BY c.table_schema, c.table_name, c.ordinal_position`,
      );
      const byTable = new Map<string, DbColumn[]>();
      for (const r of colsRes.rows) {
        const key = `${String(r.table_schema)}\0${String(r.table_name)}`;
        const list = byTable.get(key) ?? [];
        const generated = r.is_generated === 'ALWAYS' || r.identity_generation === 'ALWAYS';
        list.push({
          name: String(r.column_name),
          type: String(r.data_type ?? 'text'),
          nullable: r.is_nullable === 'YES',
          primaryKey: Boolean(r.is_pk),
          ...(generated ? { generated: true, writeMode: ColumnWriteMode.ReadOnly } : {}),
          defaultValue: r.column_default !== null && r.column_default !== undefined ? String(r.column_default) : null,
        });
        byTable.set(key, list);
      }
      const objects: DbObject[] = tablesRes.rows.map((t) => {
        const schema = String(t.table_schema);
        const name = String(t.table_name);
        return {
          schema,
          name,
          kind: t.table_type === 'VIEW' ? 'view' : 'table',
          columns: byTable.get(`${schema}\0${name}`) ?? [],
        };
      });
      return {
        engine: 'postgres',
        database: this.database,
        readOnly: this.readOnly,
        objects,
      };
    } catch (e) {
      throw mapPgError(e);
    }
  }

  async queryRows(input: QueryRowsInput): Promise<QueryRowsResult> {
    this.#assertOpen();
    try {
      const meta = await this.#introspectTable(input.schema, input.table);
      return {
        ...(await readPage(this.engine, meta, input, read(this.#pool))),
        readOnly: !meta.capabilities.insert.allowed,
        capabilities: meta.capabilities,
      };
    } catch (e) {
      throw mapPgError(e);
    }
  }

  async fetchCell(input: FetchCellInput): Promise<FetchCellResult> {
    this.#assertOpen();
    try {
      const meta = await this.#introspectTable(input.schema, input.table);
      return await readCell(this.engine, meta, input, read(this.#pool));
    } catch (e) {
      throw mapPgError(e);
    }
  }

  async insertRow(input: InsertRowInput): Promise<InsertRowResult> {
    this.#assertOpen();
    this.#assertWritable();
    try {
      const meta = await this.#introspectTable(input.schema, input.table);
      assertWriteCapability(meta.capabilities, 'insert');
      checkAssignments(meta, input.values, 'insert');
      const built = buildInsertQuery('postgres', {
        schema: meta.schema,
        table: meta.name,
        knownColumns: meta.knownColumns,
        values: input.values,
        returning: true,
      });
      const res = await this.#pool.query(built.sql, built.params);
      return {
        inserted: res.rowCount ?? res.rows.length,
        ...(res.rows[0] ? { row: normalizeRow(res.rows[0]) } : {}),
      };
    } catch (e) {
      throw mapPgError(e);
    }
  }

  async #write<T>(
    input: UpdateRowInput | DeleteRowsInput,
    op: WriteOp,
    prepare: (meta: SqlTable) => (tx: SqlTransaction) => Promise<T>,
  ): Promise<T> {
    this.#assertOpen();
    this.#assertWritable();
    let client: PgClientLike | undefined;
    try {
      const meta = await this.#introspectTable(input.schema, input.table);
      assertWriteCapability(meta.capabilities, op);
      const run = prepare(meta);
      const conn = await this.#pool.connect();
      client = conn;
      await conn.query('BEGIN');
      const result = await run({
        read: read(conn),
        async write({ sql, params }) {
          const { rowCount, rows } = await conn.query(sql, params);
          return { count: rowCount ?? (op === 'update' ? rows.length : 0), row: rows[0] };
        },
      });
      await conn.query('COMMIT');
      return result;
    } catch (e) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      throw mapPgError(e);
    } finally {
      client?.release();
    }
  }

  async updateRow(input: UpdateRowInput): Promise<UpdateRowResult> {
    const { count, row } = await this.#write(input, 'update', (meta) => prepareUpdate(this.engine, meta, input));
    return { updated: count, ...(row ? { row: normalizeRow(row) } : {}) };
  }

  async deleteRow(input: DeleteRowInput): Promise<DeleteRowResult> {
    return this.deleteRows({ schema: input.schema, table: input.table, rows: [{ key: input.key, original: input.original }] });
  }

  /** Every row in one transaction: rolled back at the first row that changed,
   * went, or whose key matched more than one row. */
  async deleteRows(input: DeleteRowsInput): Promise<DeleteRowResult> {
    return this.#write(input, input.rows.length > 1 ? 'deleteMany' : 'delete', (meta) => prepareDeletes(this.engine, meta, input));
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#pool.end();
  }
}
