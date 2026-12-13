// PostgreSQL adapter backed by the `pg` JavaScript driver.
// Every query uses $1..$n bound parameters, schema-whitelisted quoted
// identifiers, and transactional optimistic conflict detection on writes.
// A single-row write addresses its row by the primary key (unique and NOT
// NULL), and is rolled back unless it changed exactly one row.
import { Pool, type PoolConfig } from 'pg';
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

interface PgTableMeta {
  schema: string;
  name: string;
  kind: 'table' | 'view';
  columns: DbColumn[];
  knownColumns: Set<string>;
  primaryKeys: string[];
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
  if (code === '42501') return new Fail('denied', 403, msg);
  if (code === '23505' || code === '23503' || code === '23502' || code === '23514') return new Fail(QueryFailCode.Constraint, 409, msg);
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

  async #introspectTable(schemaRaw: string | undefined, tableRaw: string): Promise<PgTableMeta> {
    const schema = schemaRaw ? assertSqlIdentifier(schemaRaw, 'schema') : 'public';
    const table = assertSqlIdentifier(tableRaw, 'table');
    const tblRes = await this.#pool.query(
      `SELECT table_schema, table_name, table_type
       FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = $2 AND table_type IN ('BASE TABLE', 'VIEW')`,
      [schema, table],
    );
    const tbl = tblRes.rows[0];
    if (!tbl) throw new Fail('not_found', 404, `unknown table: ${schema}.${table}`);

    const colRes = await this.#pool.query(
      `SELECT c.column_name, c.data_type, c.is_nullable, c.column_default,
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

    const columns: DbColumn[] = colRes.rows.map((r) => ({
      name: String(r.column_name),
      type: String(r.data_type ?? 'text'),
      nullable: r.is_nullable === 'YES',
      primaryKey: Boolean(r.is_pk),
      defaultValue: r.column_default !== null && r.column_default !== undefined ? String(r.column_default) : null,
    }));
    const kind = tbl.table_type === 'VIEW' ? 'view' : 'table';
    const primaryKeys =
      kind === 'view'
        ? []
        : colRes.rows
            .filter((r) => Boolean(r.is_pk))
            .sort((a, b) => Number(a.pk_pos ?? 0) - Number(b.pk_pos ?? 0))
            .map((r) => String(r.column_name));

    return {
      schema: String(tbl.table_schema),
      name: String(tbl.table_name),
      kind,
      columns,
      knownColumns: new Set(columns.map((c) => c.name)),
      primaryKeys,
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
        `SELECT c.table_schema, c.table_name, c.column_name, c.data_type, c.is_nullable, c.column_default,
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
        list.push({
          name: String(r.column_name),
          type: String(r.data_type ?? 'text'),
          nullable: r.is_nullable === 'YES',
          primaryKey: Boolean(r.is_pk),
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
      const built = buildSelectQuery('postgres', {
        schema: meta.schema,
        table: meta.name,
        knownColumns: meta.knownColumns,
        selectColumns: meta.columns.map((c) => c.name),
        filters: input.filters,
        sort: input.sort,
        page: input.page,
        pageSize: input.pageSize,
      });
      const countRes = await this.#pool.query(built.countSql, built.countParams);
      const total = Number(countRes.rows[0]?.cnt ?? 0);
      const dataRes = await this.#pool.query(built.sql, built.params);
      const rows = normalizeRowsBounded(dataRes.rows, { primaryKeys: meta.primaryKeys });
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
      throw mapPgError(e);
    }
  }

  async fetchCell(input: FetchCellInput): Promise<FetchCellResult> {
    this.#assertOpen();
    try {
      const meta = await this.#introspectTable(input.schema, input.table);
      const built = buildSelectCellByKeyQuery('postgres', {
        schema: meta.schema,
        table: meta.name,
        knownColumns: meta.knownColumns,
        primaryKeys: meta.primaryKeys,
        key: input.key,
        column: input.column,
      });
      const res = await this.#pool.query(built.sql, built.params);
      if (res.rows.length === 0) throw new Fail('not_found', 404, 'row not found');
      if (res.rows.length > 1) throw ambiguousRowFail(res.rows.length);
      const cap = Math.min(Math.max(1, input.maxBytes ?? MAX_CELL_FULL_BYTES), MAX_CELL_EXPORT_BYTES);
      return materializeFullCell(res.rows[0]![input.column], cap);
    } catch (e) {
      throw mapPgError(e);
    }
  }

  async insertRow(input: InsertRowInput): Promise<InsertRowResult> {
    this.#assertOpen();
    this.#assertWritable();
    try {
      const meta = await this.#introspectTable(input.schema, input.table);
      if (meta.kind === 'view') throw new Fail('read_only', 403, 'cannot insert into a view');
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

  async updateRow(input: UpdateRowInput): Promise<UpdateRowResult> {
    this.#assertOpen();
    this.#assertWritable();
    let client: PgClientLike | undefined;
    try {
      const meta = await this.#introspectTable(input.schema, input.table);
      if (meta.kind === 'view') throw new Fail('read_only', 403, 'cannot update a view');
      const built = buildUpdateQuery('postgres', {
        schema: meta.schema,
        table: meta.name,
        knownColumns: meta.knownColumns,
        primaryKeys: meta.primaryKeys,
        key: input.key,
        original: input.original,
        changes: input.changes,
        returning: true,
      });
      const truncatedRefs = extractTruncatedRefs(input.original);
      const byKey = buildSelectByKeyQuery('postgres', {
        schema: meta.schema,
        table: meta.name,
        knownColumns: meta.knownColumns,
        key: input.key,
      });
      const verifyByKey =
        truncatedRefs.length > 0
          ? buildSelectByKeyQuery('postgres', {
              schema: meta.schema,
              table: meta.name,
              knownColumns: meta.knownColumns,
              key: input.key,
              limit: 2,
              forUpdate: true,
            })
          : undefined;
      client = await this.#pool.connect();
      await client.query('BEGIN');
      if (verifyByKey) {
        const cur = await client.query(verifyByKey.sql, verifyByKey.params);
        if (cur.rows.length === 0) {
          await client.query('ROLLBACK');
          throw new ConflictFail(null);
        }
        if (cur.rows.length > 1) throw ambiguousRowFail(cur.rows.length);
        if (!verifyTruncatedColumns(cur.rows[0]!, truncatedRefs)) {
          await client.query('ROLLBACK');
          throw new ConflictFail(normalizeRow(cur.rows[0]!));
        }
      }
      const res = await client.query(built.sql, built.params);
      const updated = res.rowCount ?? res.rows.length;
      if (updated === 0) {
        const cur = await client.query(byKey.sql, byKey.params);
        await client.query('ROLLBACK');
        throw new ConflictFail(cur.rows[0] ? normalizeRow(cur.rows[0]) : null);
      }
      if (updated > 1) throw ambiguousRowFail(updated);
      await client.query('COMMIT');
      return {
        updated,
        ...(res.rows[0] ? { row: normalizeRow(res.rows[0]) } : {}),
      };
    } catch (e) {
      if (client) {
        await client.query('ROLLBACK').catch(() => {});
      }
      throw mapPgError(e);
    } finally {
      client?.release();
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
    let client: PgClientLike | undefined;
    try {
      const meta = await this.#introspectTable(input.schema, input.table);
      if (meta.kind === 'view') throw new Fail('read_only', 403, 'cannot delete from a view');
      // Every row's statements first: a bad key refuses them all before any runs.
      const queries = input.rows.map((row) => {
        const truncatedRefs = extractTruncatedRefs(row.original);
        return {
          truncatedRefs,
          del: buildDeleteQuery('postgres', {
            schema: meta.schema,
            table: meta.name,
            knownColumns: meta.knownColumns,
            primaryKeys: meta.primaryKeys,
            key: row.key,
            original: row.original,
          }),
          byKey: buildSelectByKeyQuery('postgres', {
            schema: meta.schema,
            table: meta.name,
            knownColumns: meta.knownColumns,
            key: row.key,
          }),
          verifyByKey:
            truncatedRefs.length > 0
              ? buildSelectByKeyQuery('postgres', {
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
      client = await this.#pool.connect();
      await client.query('BEGIN');
      let deleted = 0;
      for (const { del, byKey, verifyByKey, truncatedRefs } of queries) {
        if (verifyByKey) {
          const cur = await client.query(verifyByKey.sql, verifyByKey.params);
          if (cur.rows.length === 0) {
            await client.query('ROLLBACK');
            throw new ConflictFail(null);
          }
          if (cur.rows.length > 1) throw ambiguousRowFail(cur.rows.length);
          if (!verifyTruncatedColumns(cur.rows[0]!, truncatedRefs)) {
            await client.query('ROLLBACK');
            throw new ConflictFail(normalizeRow(cur.rows[0]!));
          }
        }
        const res = await client.query(del.sql, del.params);
        const n = res.rowCount ?? 0;
        if (n === 0) {
          const cur = await client.query(byKey.sql, byKey.params);
          await client.query('ROLLBACK');
          throw new ConflictFail(cur.rows[0] ? normalizeRow(cur.rows[0]) : null);
        }
        if (n > 1) throw ambiguousRowFail(n);
        deleted += n;
      }
      await client.query('COMMIT');
      return { deleted };
    } catch (e) {
      if (client) {
        await client.query('ROLLBACK').catch(() => {});
      }
      throw mapPgError(e);
    } finally {
      client?.release();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#pool.end();
  }
}
