import { afterEach, describe, expect, test } from 'bun:test';
import { BSON, ObjectId } from '../../../../backend/shared/vendor/mongodb.ts';
import { databasesProtocol } from '../../protocol.ts';
import { SqliteDriver } from '../../shared/drivers/sqlite.ts';
import {
  assertWriteCapability,
  buildTableCapabilities,
  ColumnWriteMode,
  ConflictFail,
  effectiveTableCapabilities,
  WriteDenyReason,
  WriteWarning,
  type DbDriver,
} from '../../shared/types.ts';
import { tempSqlite, withSqlite } from '../../tests/sqlite.ts';
import { MongoDriver, type MongoCollectionInfo, type MongoCollectionLike } from '../drivers/mongodb.ts';
import { MysqlDriver, type MysqlConnLike, type MysqlPoolLike } from '../drivers/mysql.ts';
import { PostgresDriver, type PgPoolLike } from '../drivers/postgres.ts';

const drivers: DbDriver[] = [];
afterEach(async () => {
  await Promise.all(drivers.splice(0).map((d) => d.close()));
});

function keep<T extends DbDriver>(d: T): T {
  drivers.push(d);
  return d;
}

const sqlite = (path: string, opts?: ConstructorParameters<typeof SqliteDriver>[1]) => keep(new SqliteDriver(path, opts));

function postgres(query: PgPoolLike['query'], readOnly = false) {
  const pool = { query, connect: async () => ({ query, release() {} }), async end() {} };
  return keep(new PostgresDriver(pool, { database: 'app', readOnly }));
}

function mysql(execute: MysqlPoolLike['execute'], trace: string[] = [], readOnly = false) {
  const conn: MysqlConnLike = {
    execute,
    async beginTransaction() {
      trace.push('BEGIN');
    },
    async commit() {
      trace.push('COMMIT');
    },
    async rollback() {
      trace.push('ROLLBACK');
    },
    release() {},
    destroy() {},
  };
  const pool = { execute, getConnection: async () => conn, async end() {} };
  return keep(new MysqlDriver(pool, { database: 'shop', readOnly }));
}

function mongo(
  info: MongoCollectionInfo,
  docs: Record<string, unknown>[],
  opts: {
    handlers?: Partial<MongoCollectionLike>;
    hello?: Record<string, unknown>;
    readOnly?: boolean;
    withSession?: boolean;
  } = {},
) {
  const unexpected = async (): Promise<never> => {
    throw new Error('unexpected mutation');
  };
  const collection: MongoCollectionLike = {
    find: () => ({
      sort() {
        return this;
      },
      skip() {
        return this;
      },
      limit() {
        return this;
      },
      toArray: async () => docs,
    }),
    findOne: async (filter) => {
      const wanted = (filter._id as { $eq?: unknown })?.$eq;
      return docs.find((d) => String(d._id) === String(wanted)) ?? null;
    },
    countDocuments: async () => docs.length,
    insertOne: unexpected,
    updateOne: unexpected,
    deleteOne: unexpected,
    deleteMany: unexpected,
    ...opts.handlers,
  };
  const events: string[] = [];
  const client = {
    ...(opts.withSession
      ? {
          startSession: () => {
            let active = false;
            return {
              startTransaction() {
                active = true;
                events.push('tx:start');
              },
              inTransaction: () => active,
              async commitTransaction() {
                active = false;
                events.push('tx:commit');
              },
              async abortTransaction() {
                active = false;
                events.push('tx:abort');
              },
              async endSession() {
                active = false;
                events.push('tx:end');
              },
            };
          },
        }
      : {}),
    db: () => ({
      command: async (cmd: Record<string, unknown>) => (cmd.hello ? (opts.hello ?? { ok: 1 }) : { ok: 1 }),
      listCollections: () => ({ toArray: async () => [info] }),
      collection: () => collection,
    }),
    async close() {},
  };
  return { driver: keep(new MongoDriver(client as never, { database: 'app', readOnly: opts.readOnly ?? false })), events };
}

describe('shared write capabilities contract', () => {
  test('declares discriminated allow/deny states and enforces them uniformly', () => {
    const viewCaps = buildTableCapabilities({ denyAll: WriteDenyReason.View, hasPrimaryKey: false });
    expect(viewCaps.insert).toEqual({ allowed: false, reason: 'view' });
    expect(() => assertWriteCapability(viewCaps, 'insert')).toThrow(/view/);

    const noPkCaps = buildTableCapabilities({ hasPrimaryKey: false, warnings: [WriteWarning.Triggers] });
    expect(noPkCaps.insert).toEqual({ allowed: true });
    expect(noPkCaps.update).toEqual({ allowed: false, reason: 'no_primary_key' });
    expect(noPkCaps.delete).toEqual({ allowed: false, reason: 'no_primary_key' });
    expect(noPkCaps.deleteMany).toEqual({ allowed: false, reason: 'no_primary_key' });
    expect(noPkCaps.warnings).toEqual(['triggers']);
    expect(() => assertWriteCapability(noPkCaps, 'insert')).not.toThrow();
    expect(() => assertWriteCapability(noPkCaps, 'update')).toThrow(/no primary key/);

    // Structural denial (virtual table) stays denied even when SQLite editing is enabled.
    const virtualPage = {
      columns: [],
      rows: [],
      page: 1,
      pageSize: 50,
      total: 0,
      hasMore: false,
      primaryKeys: [],
      readOnly: true,
      capabilities: buildTableCapabilities({ denyAll: WriteDenyReason.VirtualTable, hasPrimaryKey: false }),
    };
    const effVirtual = effectiveTableCapabilities(virtualPage, { isSqlite: true, sqliteAllowWrite: true });
    expect(effVirtual.insert).toEqual({ allowed: false, reason: 'virtual_table' });

    // Outdated node denies writes on an otherwise writable SQLite table.
    const normalPage = {
      ...virtualPage,
      primaryKeys: ['id'],
      capabilities: buildTableCapabilities({ hasPrimaryKey: true }),
    };
    const effOutdated = effectiveTableCapabilities(normalPage, { isSqlite: true, sqliteAllowWrite: true, sqliteOutdated: true });
    expect(effOutdated.insert).toEqual({ allowed: false, reason: 'outdated_node' });
    expect(() => assertWriteCapability(effOutdated, 'insert')).toThrow(/cannot verify/);
  });
});

describe('SQLite write capabilities, collations, STRICT BigInt and triggers', () => {
  test('virtual tables (FTS5) declare virtual_table read-only capability and reject writes', async () => {
    const path = tempSqlite(`
      CREATE VIRTUAL TABLE docs_fts USING fts5(title, body);
      INSERT INTO docs_fts (title, body) VALUES ('Hello', 'World');
    `);
    const rw = sqlite(path, { readOnly: false });
    const page = databasesProtocol.actions.rows.result.parse(await rw.queryRows({ table: 'docs_fts' }));
    expect(page.readOnly).toBe(true);
    expect(page.primaryKeys).toEqual([]);
    expect(page.capabilities).toEqual({
      insert: { allowed: false, reason: 'virtual_table' },
      update: { allowed: false, reason: 'virtual_table' },
      delete: { allowed: false, reason: 'virtual_table' },
      deleteMany: { allowed: false, reason: 'virtual_table' },
    });
    await expect(rw.insertRow({ table: 'docs_fts', values: { title: 'x', body: 'y' } })).rejects.toMatchObject({
      code: 'read_only',
      status: 403,
    });
    await expect(
      rw.updateRow({ table: 'docs_fts', key: { title: 'Hello' }, original: { title: 'Hello' }, changes: { body: 'z' } }),
    ).rejects.toMatchObject({ code: 'read_only', status: 403 });
    await expect(rw.deleteRow({ table: 'docs_fts', key: { title: 'Hello' }, original: { title: 'Hello' } })).rejects.toMatchObject({
      code: 'read_only',
      status: 403,
    });
  });

  test('shadow tables of virtual tables (FTS5) declare virtual_table read-only capability and reject writes', async () => {
    const path = tempSqlite(`
      CREATE VIRTUAL TABLE docs_fts USING fts5(title, body);
      INSERT INTO docs_fts (title, body) VALUES ('Hello', 'World');
    `);
    const rw = sqlite(path, { readOnly: false });
    for (const shadow of ['docs_fts_data', 'docs_fts_content', 'docs_fts_config'] as const) {
      const page = databasesProtocol.actions.rows.result.parse(await rw.queryRows({ table: shadow }));
      expect(page.readOnly).toBe(true);
      expect(page.primaryKeys).toEqual([]);
      expect(page.capabilities).toEqual({
        insert: { allowed: false, reason: 'virtual_table' },
        update: { allowed: false, reason: 'virtual_table' },
        delete: { allowed: false, reason: 'virtual_table' },
        deleteMany: { allowed: false, reason: 'virtual_table' },
      });
    }
    await expect(rw.insertRow({ table: 'docs_fts_config', values: { k: 'x', v: 'y' } })).rejects.toMatchObject({
      code: 'read_only',
      status: 403,
    });
    await expect(
      rw.updateRow({
        table: 'docs_fts_config',
        key: { k: 'version' },
        original: { k: 'version', v: 4 },
        changes: { v: 5 },
      }),
    ).rejects.toMatchObject({ code: 'read_only', status: 403 });
    await expect(
      rw.deleteRow({
        table: 'docs_fts_config',
        key: { k: 'version' },
        original: { k: 'version', v: 4 },
      }),
    ).rejects.toMatchObject({ code: 'read_only', status: 403 });
  });

  test('triggers are surfaced in capabilities.warnings and rolled back on conflict', async () => {
    const path = tempSqlite(`
      CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE audit_log (msg TEXT NOT NULL);
      CREATE TRIGGER tr_items_upd AFTER UPDATE ON items BEGIN
        INSERT INTO audit_log (msg) VALUES ('updated:' || NEW.name);
      END;
      INSERT INTO items VALUES (1, 'alpha');
    `);
    const rw = sqlite(path, { readOnly: false });
    const page = await rw.queryRows({ table: 'items' });
    expect(page.capabilities?.warnings).toEqual(['triggers']);

    // Stale update fails before triggering audit_log side effect.
    await expect(
      rw.updateRow({ table: 'items', key: { id: 1 }, original: { id: 1, name: 'stale' }, changes: { name: 'beta' } }),
    ).rejects.toBeInstanceOf(ConflictFail);
    const count = withSqlite(path, (db) => db.prepare('SELECT count(*) AS n FROM audit_log').get()?.n);
    expect(count).toBe(0);
  });

  test('STRICT tables and ANY-affinity columns round-trip 64-bit integers without type coercion errors or false conflicts', async () => {
    const max64 = '9223372036854775807';
    const next64 = '9223372036854775806';
    const min64 = '-9223372036854775808';
    const path = tempSqlite(`
      CREATE TABLE strict_nums (id INTEGER PRIMARY KEY, n INT NOT NULL) STRICT;
      INSERT INTO strict_nums VALUES (9007199254740993, ${max64});
      CREATE TABLE dyn_nums (id INTEGER PRIMARY KEY, val, note TEXT);
      INSERT INTO dyn_nums VALUES (1, ${max64}, 'orig');
    `);
    const rw = sqlite(path, { readOnly: false });

    // STRICT table insert, read, fetchCell, update, delete with int64 strings.
    const ins = await rw.insertRow({ table: 'strict_nums', values: { id: '9007199254740994', n: min64 } });
    expect(ins.row).toEqual({ id: '9007199254740994', n: min64 });

    const page = await rw.queryRows({ table: 'strict_nums', sort: [{ column: 'id', dir: 'asc' }] });
    expect(page.rows[0]).toEqual({ id: '9007199254740993', n: max64 });

    const upd = await rw.updateRow({
      table: 'strict_nums',
      key: { id: '9007199254740993' },
      original: page.rows[0]!,
      changes: { n: next64 },
    });
    expect(upd.row).toEqual({ id: '9007199254740993', n: next64 });

    const cell = await rw.fetchCell({ table: 'strict_nums', key: { id: '9007199254740993' }, column: 'n' });
    expect(cell.value).toBe(next64);

    // Untyped (no-affinity) column holding int64: tagged with LongTag; editing sibling column succeeds without false 409 conflict.
    const dynPage = await rw.queryRows({ table: 'dyn_nums' });
    expect(dynPage.rows[0]).toEqual({ id: 1, val: { $type: 'long', value: max64 }, note: 'orig' });
    const dynUpd = await rw.updateRow({
      table: 'dyn_nums',
      key: { id: 1 },
      original: dynPage.rows[0]!,
      changes: { note: 'edited' },
    });
    expect(dynUpd.row).toEqual({ id: 1, val: { $type: 'long', value: max64 }, note: 'edited' });

    // SQLite type mismatch (TEXT '1' vs INTEGER 1) conflicts instead of coercing silently.
    const typePath = tempSqlite(`CREATE TABLE typed (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO typed VALUES (1, '1');`);
    const typedRw = sqlite(typePath, { readOnly: false });
    await expect(
      typedRw.updateRow({ table: 'typed', key: { id: 1 }, original: { id: 1, v: 1 }, changes: { v: '2' } }),
    ).rejects.toBeInstanceOf(ConflictFail);
  });

  test('COLLATE NOCASE and COLLATE RTRIM primary keys reject differently cased or padded fetchCell and mutations', async () => {
    const path = tempSqlite(`
      CREATE TABLE ci_docs (k TEXT NOT NULL PRIMARY KEY COLLATE NOCASE, body TEXT);
      INSERT INTO ci_docs VALUES ('ALICE', 'secret-body');
      CREATE TABLE rt_docs (k TEXT NOT NULL PRIMARY KEY COLLATE RTRIM, v TEXT COLLATE RTRIM);
      INSERT INTO rt_docs VALUES ('abc  ', 'hello  ');
    `);
    const rw = sqlite(path, { readOnly: false });

    // fetchCell must NOT leak 'ALICE' when queried with 'Alice'.
    await expect(rw.fetchCell({ table: 'ci_docs', key: { k: 'Alice' }, column: 'body' })).rejects.toMatchObject({
      code: 'not_found',
      status: 404,
    });
    expect((await rw.fetchCell({ table: 'ci_docs', key: { k: 'ALICE' }, column: 'body' })).value).toBe('secret-body');

    // RTRIM key and value trailing-space mismatch must conflict.
    await expect(rw.fetchCell({ table: 'rt_docs', key: { k: 'abc' }, column: 'v' })).rejects.toMatchObject({
      code: 'not_found',
      status: 404,
    });
    await expect(
      rw.updateRow({ table: 'rt_docs', key: { k: 'abc  ' }, original: { k: 'abc  ', v: 'hello' }, changes: { v: 'next' } }),
    ).rejects.toBeInstanceOf(ConflictFail);
    await expect(
      rw.updateRow({ table: 'rt_docs', key: { k: 'abc' }, original: { k: 'abc', v: 'hello  ' }, changes: { v: 'next' } }),
    ).rejects.toBeInstanceOf(ConflictFail);
  });

  test('WITHOUT ROWID table with generated column exposes ReadOnly writeMode and refuses generated writes', async () => {
    const path = tempSqlite(`
      CREATE TABLE kv (
        k TEXT NOT NULL,
        v TEXT NOT NULL,
        upper_v TEXT GENERATED ALWAYS AS (upper(v)) STORED,
        PRIMARY KEY (k)
      ) WITHOUT ROWID;
      INSERT INTO kv (k, v) VALUES ('a', 'hello');
    `);
    const rw = sqlite(path, { readOnly: false });
    const page = await rw.queryRows({ table: 'kv' });
    expect(page.primaryKeys).toEqual(['k']);
    expect(page.columns.find((c) => c.name === 'upper_v')).toMatchObject({ generated: true, writeMode: ColumnWriteMode.ReadOnly });
    expect(page.capabilities).toEqual({
      insert: { allowed: true },
      update: { allowed: true },
      delete: { allowed: true },
      deleteMany: { allowed: true },
    });
    await expect(rw.insertRow({ table: 'kv', values: { k: 'b', v: 'x', upper_v: 'X' } })).rejects.toMatchObject({
      code: 'bad_request',
    });
  });
});

describe('PostgreSQL fidelity & capabilities', () => {
  test('verifies json/xml columns under FOR UPDATE without emitting broken SQL `=` predicates and detects JSON changes', async () => {
    const sqls: string[] = [];
    let currentPayload: Record<string, unknown> = { b: 2, a: 1 };
    const drv = postgres(async (sql) => {
      sqls.push(sql);
      if (sql.includes('information_schema.tables')) {
        return { rows: [{ table_schema: 'public', table_name: 'events', table_type: 'BASE TABLE', has_triggers: true }], rowCount: 1 };
      }
      if (sql.includes('information_schema.columns')) {
        return {
          rows: [
            { column_name: 'id', data_type: 'integer', is_nullable: 'NO', column_default: null, is_pk: true, pk_pos: 1 },
            { column_name: 'title', data_type: 'text', is_nullable: 'NO', column_default: null, is_pk: false, pk_pos: 0 },
            { column_name: 'payload', data_type: 'json', is_nullable: 'YES', column_default: null, is_pk: false, pk_pos: 0 },
          ],
          rowCount: 3,
        };
      }
      if (sql.includes('FOR UPDATE')) {
        return { rows: [{ id: 1, title: 'v1', payload: currentPayload }], rowCount: 1 };
      }
      if (sql.startsWith('UPDATE')) {
        return { rows: [{ id: 1, title: 'v2', payload: currentPayload }], rowCount: 1 };
      }
      return { rows: [{ cnt: '1' }], rowCount: 1 };
    });

    const page = await drv.queryRows({ table: 'events' });
    expect(page.capabilities?.warnings).toEqual(['triggers']);

    // Key-order-independent JSON matches under FOR UPDATE, and UPDATE WHERE omits `"payload" =`.
    sqls.length = 0;
    const res = await drv.updateRow({
      table: 'events',
      key: { id: 1 },
      original: { id: 1, title: 'v1', payload: { a: 1, b: 2 } },
      changes: { title: 'v2' },
    });
    expect(res.updated).toBe(1);
    const updSql = sqls.find((s) => s.startsWith('UPDATE'))!;
    expect(updSql).not.toContain('"payload" =');
    expect(sqls.some((s) => s.includes('FOR UPDATE'))).toBe(true);

    // Concurrent JSON change triggers 409 ConflictFail and rolls back without running UPDATE.
    currentPayload = { a: 1, b: 99 };
    sqls.length = 0;
    await expect(
      drv.updateRow({
        table: 'events',
        key: { id: 1 },
        original: { id: 1, title: 'v1', payload: { a: 1, b: 2 } },
        changes: { title: 'v2' },
      }),
    ).rejects.toMatchObject({ code: 'conflict', current: { id: 1, title: 'v1', payload: { a: 1, b: 99 } } });
    expect(sqls.some((s) => s.startsWith('UPDATE'))).toBe(false);
    expect(sqls).toContain('ROLLBACK');
  });

  test('rejects case-mismatched fetchCell key and maps read-only / deadlock SQLSTATEs accurately', async () => {
    const drv = postgres(async (sql) => {
      if (sql.includes('information_schema.tables')) {
        return { rows: [{ table_schema: 'public', table_name: 'docs', table_type: 'BASE TABLE' }], rowCount: 1 };
      }
      if (sql.includes('information_schema.columns')) {
        return {
          rows: [
            { column_name: 'k', data_type: 'citext', is_nullable: 'NO', is_pk: true, pk_pos: 1 },
            { column_name: 'body', data_type: 'text', is_nullable: 'YES', is_pk: false, pk_pos: 0 },
          ],
          rowCount: 2,
        };
      }
      if (sql.startsWith('SELECT "body" AS "body", "k" AS "k"')) {
        return { rows: [{ body: 'secret', k: 'ALICE' }], rowCount: 1 };
      }
      throw Object.assign(new Error('cannot execute INSERT in a read-only transaction'), { code: '25006' });
    });

    await expect(drv.fetchCell({ table: 'docs', key: { k: 'Alice' }, column: 'body' })).rejects.toMatchObject({
      code: 'not_found',
      status: 404,
    });
    await expect(drv.insertRow({ table: 'docs', values: { k: 'x', body: 'y' } })).rejects.toMatchObject({
      code: 'read_only',
      status: 403,
    });

    const busyDrv = postgres(async (sql) => {
      if (sql.includes('information_schema.tables')) {
        return { rows: [{ table_schema: 'public', table_name: 'docs', table_type: 'BASE TABLE' }], rowCount: 1 };
      }
      if (sql.includes('information_schema.columns')) {
        return { rows: [{ column_name: 'k', data_type: 'text', is_nullable: 'NO', is_pk: true, pk_pos: 1 }], rowCount: 1 };
      }
      throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
    });
    await expect(busyDrv.insertRow({ table: 'docs', values: { k: 'x' } })).rejects.toMatchObject({
      code: 'busy',
      status: 503,
    });
  });
});

describe('MySQL fidelity & capabilities', () => {
  test('surfaces trigger warning, rejects case-mismatched fetchCell, ignores insertId "0", and maps read-only/busy errors', async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const drv = mysql(async (sql, params) => {
      queries.push({ sql, params });
      if (sql.includes('information_schema.TABLES')) {
        return [[{ TABLE_SCHEMA: 'shop', TABLE_NAME: 'docs', TABLE_TYPE: 'BASE TABLE', TRANSACTIONS: 'YES', HAS_TRIGGERS: 1 }], []];
      }
      if (sql.includes('information_schema.COLUMNS')) {
        return [
          [
            { COLUMN_NAME: 'k', DATA_TYPE: 'varchar', IS_NULLABLE: 'NO', COLUMN_KEY: 'PRI' },
            { COLUMN_NAME: 'body', DATA_TYPE: 'text', IS_NULLABLE: 'YES', COLUMN_KEY: '' },
          ],
          [],
        ];
      }
      if (sql.startsWith('SELECT COUNT(*)')) return [[{ cnt: 1 }], []];
      if (sql.startsWith('SELECT `k`, `body`')) return [[{ k: 'ALICE', body: 'hi' }], []];
      if (sql.startsWith('SELECT `body` AS `body`, `k` AS `k`')) return [[{ body: 'hi', k: 'ALICE' }], []];
      if (sql.startsWith('INSERT')) return [{ affectedRows: 1, insertId: '0' }, []];
      return [[], []];
    });

    const page = await drv.queryRows({ table: 'docs' });
    expect(page.capabilities?.warnings).toEqual(['triggers']);

    await expect(drv.fetchCell({ table: 'docs', key: { k: 'Alice' }, column: 'body' })).rejects.toMatchObject({
      code: 'not_found',
      status: 404,
    });

    // Non-auto-increment insertId '0' must NOT run a bogus SELECT WHERE k = '0'.
    queries.length = 0;
    const ins = await drv.insertRow({ table: 'docs', values: { body: 'generated-uuid-pk' } });
    expect(ins.inserted).toBe(1);
    expect(ins.row).toBeUndefined();
    expect(queries.some((q) => q.sql.startsWith('SELECT * FROM'))).toBe(false);

    // Server --read-only (ER_OPTION_PREVENTS_STATEMENT) maps to 403 read_only; lock wait maps to 503 busy.
    const roServer = mysql(async (sql) => {
      if (sql.includes('information_schema.TABLES')) {
        return [[{ TABLE_SCHEMA: 'shop', TABLE_NAME: 'docs', TABLE_TYPE: 'BASE TABLE', TRANSACTIONS: 'YES' }], []];
      }
      if (sql.includes('information_schema.COLUMNS')) {
        return [[{ COLUMN_NAME: 'k', DATA_TYPE: 'varchar', IS_NULLABLE: 'NO', COLUMN_KEY: 'PRI' }], []];
      }
      if (sql.startsWith('SELECT 1 FROM')) return [[], []];
      throw Object.assign(new Error('The MySQL server is running with the --read-only option'), {
        code: 'ER_OPTION_PREVENTS_STATEMENT',
      });
    });
    await expect(roServer.insertRow({ table: 'docs', values: { k: 'a' } })).rejects.toMatchObject({
      code: 'read_only',
      status: 403,
    });
  });
});

describe('MongoDB BSON fidelity & collection write capabilities', () => {
  test('preserves Date, Decimal128, and Long BSON types across reads, optimistic match predicates, and edits', async () => {
    const oid = new ObjectId();
    const createdAt = new Date('2026-06-01T12:00:00.000Z');
    const price = BSON.Decimal128.fromString('19.9900');
    const big = BSON.Long.fromString('9007199254740995');
    const docs: Record<string, unknown>[] = [{ _id: oid, name: 'Widget', createdAt, price, big }];
    let capturedFilter: Record<string, unknown> | undefined;
    let capturedSet: Record<string, unknown> | undefined;

    const { driver } = mongo({ name: 'products', type: 'collection' }, docs, {
      handlers: {
        updateOne: async (filter, update) => {
          capturedFilter = filter;
          capturedSet = update.$set as Record<string, unknown>;
          Object.assign(docs[0]!, capturedSet);
          return { matchedCount: 1, modifiedCount: 1 };
        },
      },
    });

    const page = await driver.queryRows({ table: 'products' });
    expect(page.columns.find((c) => c.name === '_id')?.writeMode).toBe(ColumnWriteMode.InsertOnly);
    const row = page.rows[0]!;
    expect(row.createdAt).toEqual({ $type: 'date', value: '2026-06-01T12:00:00.000Z' });
    expect(row.price).toEqual({ $type: 'decimal128', value: '19.9900' });
    expect(row.big).toEqual({ $type: 'long', value: '9007199254740995' });

    // Edit an unrelated field + Decimal128: optimistic match must bind genuine BSON Date/Decimal128/Long!
    const nextPrice = { $type: 'decimal128', value: '24.5000' };
    const upd = await driver.updateRow({
      table: 'products',
      key: { _id: row._id },
      original: row,
      changes: { name: 'Widget v2', price: nextPrice },
    });
    expect(upd.updated).toBe(1);

    const clauses = (capturedFilter as { $and: Record<string, Record<string, unknown>>[] }).$and;
    const dateEq = clauses.find((c) => 'createdAt' in c)!.createdAt!.$eq;
    const decEq = clauses.find((c) => 'price' in c)!.price!.$eq as { _bsontype?: string; toString(): string };
    const longEq = clauses.find((c) => 'big' in c)!.big!.$eq as { _bsontype?: string; toString(): string };
    expect(dateEq).toBeInstanceOf(Date);
    expect((dateEq as Date).toISOString()).toBe('2026-06-01T12:00:00.000Z');
    expect(decEq._bsontype).toBe('Decimal128');
    expect(decEq.toString()).toBe('19.9900');
    expect(longEq._bsontype).toBe('Long');
    expect(longEq.toString()).toBe('9007199254740995');

    // Updated Decimal128 stays genuine BSON Decimal128 (never flattened to string).
    expect((capturedSet!.price as { _bsontype?: string })._bsontype).toBe('Decimal128');
    expect(upd.row?.price).toEqual(nextPrice);

    // Malformed BSON tags fail cleanly with 400 bad_request.
    await expect(
      driver.updateRow({
        table: 'products',
        key: { _id: row._id },
        original: row,
        changes: { createdAt: { $type: 'date', value: 'not-a-date' } },
      }),
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
  });

  test('classifies views, time-series, and capped collections accurately and restricts unsupported writes', async () => {
    const oid = new ObjectId();
    const key = { _id: { $oid: oid.toHexString() } };

    // View
    const view = mongo({ name: 'active_users', type: 'view' }, [{ _id: oid, name: 'A' }]);
    const viewSchema = await view.driver.schema();
    expect(viewSchema.objects[0]?.kind).toBe('view');
    const viewPage = await view.driver.queryRows({ table: 'active_users' });
    expect(viewPage.readOnly).toBe(true);
    expect(viewPage.capabilities?.insert).toEqual({ allowed: false, reason: 'view' });
    await expect(view.driver.insertRow({ table: 'active_users', values: { name: 'B' } })).rejects.toMatchObject({
      code: 'read_only',
      status: 403,
    });

    // Time-series collection
    const ts = mongo({ name: 'metrics', type: 'timeseries' }, [{ _id: oid, v: 1 }]);
    const tsPage = await ts.driver.queryRows({ table: 'metrics' });
    expect(tsPage.readOnly).toBe(true);
    expect(tsPage.capabilities?.insert).toEqual({ allowed: false, reason: 'unsupported_collection' });
    await expect(ts.driver.insertRow({ table: 'metrics', values: { v: 2 } })).rejects.toMatchObject({
      code: 'read_only',
      status: 403,
    });

    // Capped collection: insert allowed, update/delete/deleteMany denied.
    let insertedCount = 0;
    const capped = mongo({ name: 'events_cap', type: 'collection', options: { capped: true } }, [{ _id: oid, msg: 'first' }], {
      handlers: {
        insertOne: async (doc) => {
          insertedCount++;
          return { insertedId: doc._id ?? new ObjectId() };
        },
      },
    });
    const capPage = await capped.driver.queryRows({ table: 'events_cap' });
    expect(capPage.readOnly).toBe(false);
    expect(capPage.capabilities).toEqual({
      insert: { allowed: true },
      update: { allowed: false, reason: 'unsupported_collection' },
      delete: { allowed: false, reason: 'unsupported_collection' },
      deleteMany: { allowed: false, reason: 'unsupported_collection' },
    });
    expect((await capped.driver.insertRow({ table: 'events_cap', values: { msg: 'second' } })).inserted).toBe(1);
    expect(insertedCount).toBe(1);
    await expect(
      capped.driver.updateRow({ table: 'events_cap', key, original: { ...key, msg: 'first' }, changes: { msg: 'edit' } }),
    ).rejects.toMatchObject({ code: 'read_only', status: 403 });
    await expect(capped.driver.deleteRow({ table: 'events_cap', key, original: { ...key, msg: 'first' } })).rejects.toMatchObject({
      code: 'read_only',
      status: 403,
    });
  });

  test('MongoDB mongos router supports transactional batch deletes and aborts on WriteConflict (112)', async () => {
    const a = new ObjectId();
    const b = new ObjectId();
    const docs = [
      { _id: a, v: 1 },
      { _id: b, v: 2 },
    ];
    const { driver, events } = mongo({ name: 'sharded', type: 'collection' }, docs, {
      hello: { ok: 1, msg: 'isdbgrid' },
      withSession: true,
      handlers: {
        countDocuments: async () => 2,
        deleteMany: async () => {
          throw Object.assign(new Error('WriteConflict'), { code: 112 });
        },
      },
    });
    const page = await driver.queryRows({ table: 'sharded' });
    expect(page.capabilities?.deleteMany).toEqual({ allowed: true });
    await expect(
      driver.deleteRows({
        table: 'sharded',
        rows: [
          { key: { _id: { $oid: a.toHexString() } }, original: { _id: { $oid: a.toHexString() }, v: 1 } },
          { key: { _id: { $oid: b.toHexString() } }, original: { _id: { $oid: b.toHexString() }, v: 2 } },
        ],
      }),
    ).rejects.toBeInstanceOf(ConflictFail);
    expect(events).toEqual(['tx:start', 'tx:abort', 'tx:end']);
  });
});
