import { afterEach, describe, expect, test } from 'bun:test';
import { tempSqlite, withSqlite } from '../../tests/sqlite.ts';
import { DatabaseSync } from 'node:sqlite';
import { ObjectId } from '../../../../backend/shared/vendor/mongodb.ts';
import { Fail } from '../../../../backend/kernel/fail.ts';
import { databasesProtocol } from '../../protocol.ts';
import { MongoDriver, buildMongoUri, type MongoCollectionLike } from '../drivers/mongodb.ts';
import { MysqlDriver, type MysqlConnLike, type MysqlPoolLike } from '../drivers/mysql.ts';
import { PostgresDriver, type PgPoolLike } from '../drivers/postgres.ts';
import { mapSqliteError, SqliteDriver } from '../../shared/drivers/sqlite.ts';
import {
  cellDigest,
  ConflictFail,
  isTruncatedRef,
  type TruncatedCell,
  MAX_CELL_PREVIEW_BYTES,
  MAX_ROWS_RESPONSE_BYTES,
  normalizeRowsBounded,
  normalizeValue,
  SQLITE_ROWID_COL,
  sanitizeDbError,
  verifyTruncatedColumns,
  type DbDriver,
} from '../../shared/types.ts';

const isTruncatedCell = (v: unknown): v is TruncatedCell => isTruncatedRef(v) && typeof v.preview === 'string';

const drivers: DbDriver[] = [];
afterEach(async () => {
  await Promise.all(drivers.splice(0).map((driver) => driver.close()));
});

function keep<T extends DbDriver>(driver: T) {
  drivers.push(driver);
  return driver;
}

const sqlite = (path: string, opts?: ConstructorParameters<typeof SqliteDriver>[1]) => keep(new SqliteDriver(path, opts));

function postgres(query: PgPoolLike['query']) {
  const pool = { query, connect: async () => ({ query, release() {} }), async end() {} };
  return keep(new PostgresDriver(pool, { database: 'app', readOnly: false }));
}

function mysql(execute: MysqlPoolLike['execute'], trace: string[] = [], database = 'shop') {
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
  return keep(new MysqlDriver(pool, { database, readOnly: false }));
}

function mongo(
  table: string,
  docs: Record<string, unknown>[],
  handlers: Partial<MongoCollectionLike>,
  opts: {
    hello?: Record<string, unknown>;
    collectionInfo?: { name: string; type?: string; options?: { capped?: boolean } };
    withSession?: boolean;
  } = {},
) {
  const unexpected = async (): Promise<never> => {
    throw new Error('unexpected document mutation');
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
    ...handlers,
  };
  const info = opts.collectionInfo ?? { name: table };
  const client = {
    ...(opts.withSession
      ? {
          startSession: () => {
            let active = false;
            return {
              startTransaction() {
                active = true;
              },
              inTransaction: () => active,
              async commitTransaction() {
                active = false;
              },
              async abortTransaction() {
                active = false;
              },
              async endSession() {
                active = false;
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
  return keep(new MongoDriver(client as never, { database: 'app', readOnly: false }));
}

/** Return the snapshot that the caller can reload after an optimistic conflict. */
async function conflict(write: Promise<unknown>) {
  try {
    await write;
  } catch (err) {
    if (!(err instanceof ConflictFail)) throw err;
    expect(err.status).toBe(409);
    return err.current;
  }
  throw new Error('expected a database conflict');
}

function countRows(path: string, table: string) {
  return withSqlite(path, (db) => db.prepare(`SELECT count(*) AS n FROM "${table}"`).get()?.n);
}

describe('SqliteDriver (real node:sqlite)', () => {
  test('defaults to read-only, introspects schema, filters, sorts and paginates', async () => {
    const path = tempSqlite(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT, score INTEGER);
      INSERT INTO users VALUES (1, 'Alice', 'admin', 90), (2, 'Bob', 'user', 50), (3, 'Carol', NULL, 75);
      CREATE VIEW active_users AS SELECT id, name FROM users WHERE role IS NOT NULL;
    `);
    const ro = sqlite(path);
    expect(ro.readOnly).toBe(true);
    await ro.ping();
    const s = await ro.schema();
    expect(s.engine).toBe('sqlite');
    expect(s.readOnly).toBe(true);
    expect(s.objects.map((o) => `${o.kind}:${o.name}`)).toEqual(['table:users', 'view:active_users']);

    const page1 = await ro.queryRows({ table: 'users', sort: [{ column: 'score', dir: 'desc' }], page: 1, pageSize: 2 });
    expect(page1.total).toBe(3);
    expect(page1.hasMore).toBe(true);
    expect(page1.primaryKeys).toEqual(['id']);
    expect(page1.rows.map((r) => r.name)).toEqual(['Alice', 'Carol']);

    const filtered = await ro.queryRows({ table: 'users', filters: [{ column: 'role', op: 'is_null' }] });
    expect(filtered.rows).toEqual([{ id: 3, name: 'Carol', role: null, score: 75 }]);

    // Read-only mode blocks every write.
    const target = { table: 'users', key: { id: 1 }, original: { id: 1, name: 'Alice' } };
    const denied = { code: 'read_only', status: 403 };
    await expect(ro.insertRow({ table: 'users', values: { id: 4, name: 'Dan' } })).rejects.toMatchObject(denied);
    await expect(ro.updateRow({ ...target, changes: { name: 'X' } })).rejects.toMatchObject(denied);
    await expect(ro.deleteRow(target)).rejects.toMatchObject(denied);
    await expect(ro.deleteRows({ table: target.table, rows: [target] })).rejects.toMatchObject(denied);
  });

  test('supports insert/update/delete when writable and detects concurrent conflicts (409)', async () => {
    const path = tempSqlite(`
      CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT NOT NULL, note TEXT, raw BLOB);
      INSERT INTO items VALUES (1, 'First', NULL, X'6869');
    `);
    const rw = sqlite(path, { readOnly: false });
    const ins = await rw.insertRow({ table: 'items', values: { id: 2, title: 'Second', note: 'hello' } });
    expect(ins.inserted).toBe(1);
    expect(ins.row?.title).toBe('Second');

    // BLOB column normalizes and round-trips through optimistic update.
    const loaded = await rw.queryRows({ table: 'items', filters: [{ column: 'id', op: 'eq', value: 1 }] });
    const orig = loaded.rows[0]!;
    expect(orig.raw).toEqual({ $type: 'bytes', base64: Buffer.from('hi').toString('base64') });

    const upd = await rw.updateRow({
      table: 'items',
      key: { id: 1 },
      original: orig,
      changes: { title: 'First Updated', note: 'added' },
    });
    expect(upd.updated).toBe(1);
    expect(upd.row?.title).toBe('First Updated');

    withSqlite(path, (db) => db.prepare('UPDATE items SET title = ? WHERE id = ?').run('Changed Concurrently', 1));
    const stale = { table: 'items', key: { id: 1 }, original: upd.row! };
    const changed = await conflict(rw.updateRow({ ...stale, changes: { title: 'My Stale Edit' } }));
    expect(changed?.title).toBe('Changed Concurrently');
    const latest = await conflict(rw.deleteRow(stale));
    expect(latest).toEqual(changed);

    const fresh = { ...stale, original: latest! };
    expect((await rw.deleteRow(fresh)).deleted).toBe(1);
    expect(await conflict(rw.updateRow({ ...fresh, changes: { title: 'Ghost' } }))).toBeNull();
  });

  test('supports tables without explicit primary key via synthetic __rowid__', async () => {
    const path = tempSqlite(`
      CREATE TABLE notes (body TEXT);
      INSERT INTO notes VALUES ('alpha'), ('beta');
    `);
    const rw = sqlite(path, { readOnly: false });
    const res = await rw.queryRows({ table: 'notes' });
    expect(res.primaryKeys).toEqual([SQLITE_ROWID_COL]);
    const first = res.rows[0]!;
    expect(typeof first[SQLITE_ROWID_COL]).toBe('number');

    const updated = await rw.updateRow({
      table: 'notes',
      key: { [SQLITE_ROWID_COL]: first[SQLITE_ROWID_COL] },
      original: first,
      changes: { body: 'alpha-edited' },
    });
    expect(updated.row?.body).toBe('alpha-edited');
  });

  // The key the UI sends for a row: its values of the columns queryRows names as its key.
  const keyOf = (row: Record<string, unknown>, primaryKeys: string[]) => Object.fromEntries(primaryKeys.map((k) => [k, row[k]]));

  test('a primary key that may hold NULLs is no row identity: an edit or delete of one of two NULL-keyed twins changes only it', async () => {
    // SQLite lets an ordinary table's non-INTEGER primary key hold NULL in several rows.
    const path = tempSqlite(`
      CREATE TABLE tags (id TEXT PRIMARY KEY, label TEXT);
      INSERT INTO tags VALUES (NULL, 'dup'), (NULL, 'dup'), ('k', 'keep');
    `);
    const rw = sqlite(path, { readOnly: false });
    const res = await rw.queryRows({ table: 'tags', filters: [{ column: 'id', op: 'is_null' }] });
    expect(res.rows).toHaveLength(2);
    const [first, second] = res.rows as [Record<string, unknown>, Record<string, unknown>];

    const del = await rw.deleteRow({ table: 'tags', key: keyOf(second, res.primaryKeys), original: second });
    expect(del.deleted).toBe(1);
    expect(countRows(path, 'tags')).toBe(2);

    const upd = await rw.updateRow({ table: 'tags', key: keyOf(first, res.primaryKeys), original: first, changes: { label: 'edited' } });
    expect(upd.updated).toBe(1);
    const after = await rw.queryRows({ table: 'tags', sort: [{ column: 'label', dir: 'asc' }] });
    expect(after.rows.map((r) => r.label)).toEqual(['edited', 'keep']);
    expect(res.primaryKeys).toEqual([SQLITE_ROWID_COL]);
  });

  test('chooses a row identity SQLite guarantees unique and not NULL, and refuses edits without one', async () => {
    const path = tempSqlite(`
      CREATE TABLE alias (id INTEGER PRIMARY KEY, v TEXT);
      CREATE TABLE nn (k TEXT NOT NULL PRIMARY KEY, v TEXT);
      CREATE TABLE wr (k TEXT, j INT, v TEXT, PRIMARY KEY (k, j)) WITHOUT ROWID;
      CREATE TABLE descpk (id INTEGER PRIMARY KEY DESC, v TEXT);
      CREATE TABLE shadow (_rowid_ TEXT, v TEXT);
      CREATE TABLE hidden (rowid TEXT, _rowid_ TEXT, oid TEXT);
      INSERT INTO shadow VALUES ('same', 'a'), ('same', 'b');
      INSERT INTO hidden VALUES ('r', 'r', 'o');
      CREATE VIEW v_alias AS SELECT * FROM alias;
    `);
    const rw = sqlite(path, { readOnly: false });
    const keys = async (table: string) => (await rw.queryRows({ table })).primaryKeys;
    expect(await keys('alias')).toEqual(['id']);
    expect(await keys('nn')).toEqual(['k']);
    expect(await keys('wr')).toEqual(['k', 'j']);
    // INTEGER PRIMARY KEY DESC is not the rowid's alias, so it may hold NULLs.
    expect(await keys('descpk')).toEqual([SQLITE_ROWID_COL]);
    expect(await keys('shadow')).toEqual([SQLITE_ROWID_COL]);
    expect(await keys('hidden')).toEqual([]);
    expect(await keys('v_alias')).toEqual([]);

    // A column named _rowid_ hides that name: the rowid is reached by another of its names.
    const shadow = await rw.queryRows({ table: 'shadow', sort: [{ column: 'v', dir: 'asc' }] });
    const a = shadow.rows[0]!;
    expect(a.v).toBe('a');
    const upd = await rw.updateRow({ table: 'shadow', key: keyOf(a, shadow.primaryKeys), original: a, changes: { v: 'a2' } });
    expect(upd.updated).toBe(1);
    const after = await rw.queryRows({ table: 'shadow', sort: [{ column: 'v', dir: 'asc' }] });
    expect(after.rows.map((r) => r.v)).toEqual(['a2', 'b']);

    // Every name of the rowid hidden by a column: no row identity, no single-row edits.
    const row = (await rw.queryRows({ table: 'hidden' })).rows[0]!;
    await expect(rw.updateRow({ table: 'hidden', key: { rowid: 'r' }, original: row, changes: { oid: 'x' } })).rejects.toMatchObject({
      code: 'no_primary_key',
    });
  });

  test('rolls back an update or delete whose key matches more than one row (409 ambiguous_row)', async () => {
    // The primary key's index compares with BINARY while "=" on the column uses NOCASE:
    // 'a' and 'A' are distinct keys that the same key predicate matches.
    const path = tempSqlite(`
      CREATE TABLE words (w TEXT COLLATE NOCASE, n INT, PRIMARY KEY (w COLLATE BINARY)) WITHOUT ROWID;
      INSERT INTO words VALUES ('a', 1), ('A', 1);
    `);
    const rw = sqlite(path, { readOnly: false });
    const res = await rw.queryRows({ table: 'words', filters: [{ column: 'w', op: 'eq', value: 'a' }] });
    expect(res.primaryKeys).toEqual(['w']);
    const row = res.rows.find((r) => r.w === 'a')!;

    const target = { table: 'words', key: keyOf(row, res.primaryKeys), original: row };
    const ambiguous = { code: 'ambiguous_row', status: 409 };
    await expect(rw.updateRow({ ...target, changes: { n: 2 } })).rejects.toMatchObject(ambiguous);
    await expect(rw.deleteRow(target)).rejects.toMatchObject(ambiguous);
    expect(countRows(path, 'words')).toBe(2);
    const all = await rw.queryRows({ table: 'words' });
    expect(all.rows.map((r) => r.n)).toEqual([1, 1]);
  });

  test('maps SQLITE_BUSY during BEGIN IMMEDIATE in updateRow and deleteRow to 503 busy', async () => {
    const path = tempSqlite(`
      CREATE TABLE kv (k TEXT NOT NULL PRIMARY KEY, v TEXT);
      INSERT INTO kv VALUES ('a', '1');
    `);
    const rw = sqlite(path, { readOnly: false, timeoutMs: 1 });
    const locker = new DatabaseSync(path);
    const target = { table: 'kv', key: { k: 'a' }, original: { k: 'a', v: '1' } };
    try {
      locker.exec('BEGIN IMMEDIATE');
      for (const write of [() => rw.updateRow({ ...target, changes: { v: '2' } }), () => rw.deleteRow(target)]) {
        const error = await write().catch((err) => err);
        expect(error).toBeInstanceOf(Fail);
        expect(error).toMatchObject({ code: 'busy', status: 503 });
      }
    } finally {
      locker.close(); // SQLite rolls back the outstanding transaction.
    }
  });
});

describe('PostgresDriver (mock pool)', () => {
  test('executes parameterized queries and handles optimistic 409 conflicts with rollback', async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    let updateRowCount = 1;
    let deleteRowCount = 1;
    const handleQuery = async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (sql.includes('FROM information_schema.tables')) {
        return { rows: [{ table_schema: 'public', table_name: 'accounts', table_type: 'BASE TABLE' }], rowCount: 1 };
      }
      if (sql.includes('FROM information_schema.columns')) {
        const column = { table_schema: 'public', table_name: 'accounts', data_type: 'integer', is_nullable: 'NO', column_default: null };
        return {
          rows: [
            { ...column, column_name: 'id', is_pk: true, pk_pos: 1 },
            { ...column, column_name: 'balance', is_pk: false, pk_pos: 0 },
          ],
          rowCount: 2,
        };
      }
      if (sql.startsWith('SELECT COUNT(*)')) return { rows: [{ cnt: '1' }], rowCount: 1 };
      if (sql.startsWith('SELECT "id", "balance"')) return { rows: [{ id: 1, balance: 100 }], rowCount: 1 };
      if (sql.startsWith('INSERT INTO')) return { rows: [{ id: 2, balance: 50 }], rowCount: 1 };
      if (sql.startsWith('UPDATE')) {
        return { rows: Array.from({ length: updateRowCount }, () => ({ id: 1, balance: 150 })), rowCount: updateRowCount };
      }
      if (sql.startsWith('SELECT * FROM "public"."accounts" WHERE "id" = $1')) {
        return { rows: [{ id: 1, balance: 999 }], rowCount: 1 };
      }
      if (sql.startsWith('DELETE FROM')) return { rows: [], rowCount: deleteRowCount };
      return { rows: [], rowCount: 0 };
    };
    const drv = postgres(handleQuery);
    const sc = await drv.schema();
    expect(sc.objects[0]?.name).toBe('accounts');

    const rows = await drv.queryRows({ schema: 'public', table: 'accounts', filters: [{ column: 'balance', op: 'gte', value: 10 }] });
    expect(rows.rows).toEqual([{ id: 1, balance: 100 }]);
    expect(queries.some((q) => q.sql.includes('"balance" >= $1') && q.params?.[0] === 10)).toBe(true);

    const ins = await drv.insertRow({ schema: 'public', table: 'accounts', values: { id: 2, balance: 50 } });
    expect(ins.row).toEqual({ id: 2, balance: 50 });

    updateRowCount = 0;
    const target = { schema: 'public', table: 'accounts', key: { id: 1 }, original: { id: 1, balance: 100 } };
    const update = () => drv.updateRow({ ...target, changes: { balance: 150 } });
    expect(await conflict(update())).toEqual({ id: 1, balance: 999 });
    expect(queries.at(-1)?.sql).toBe('ROLLBACK');

    // A write that changed more than one row is rolled back, never committed.
    const committed = () => queries.filter((q) => q.sql === 'COMMIT').length;
    const before = committed();
    updateRowCount = 2;
    const ambiguous = { code: 'ambiguous_row', status: 409 };
    await expect(update()).rejects.toMatchObject(ambiguous);
    expect(queries.at(-1)?.sql).toBe('ROLLBACK');
    deleteRowCount = 2;
    await expect(drv.deleteRow(target)).rejects.toMatchObject(ambiguous);
    expect(committed()).toBe(before);
    expect(queries.at(-1)?.sql).toBe('ROLLBACK');
  });
});

describe('MysqlDriver (mock pool)', () => {
  test('executes parameterized queries and detects optimistic conflicts', async () => {
    const executed: Array<{ sql: string; params?: unknown[] }> = [];
    let transactions: string | undefined = 'YES';
    let affected = 1;
    const handleExec = async (sql: string, params?: unknown[]): Promise<[unknown, unknown]> => {
      executed.push({ sql, params });
      if (sql.includes('FROM information_schema.TABLES')) {
        return [[{ TABLE_SCHEMA: 'shop', TABLE_NAME: 'orders', TABLE_TYPE: 'BASE TABLE', TRANSACTIONS: transactions }], []];
      }
      if (sql.includes('FROM information_schema.COLUMNS')) {
        const column = { TABLE_SCHEMA: 'shop', TABLE_NAME: 'orders', IS_NULLABLE: 'NO', COLUMN_DEFAULT: null };
        return [
          [
            { ...column, COLUMN_NAME: 'id', DATA_TYPE: 'int', COLUMN_KEY: 'PRI' },
            { ...column, COLUMN_NAME: 'status', DATA_TYPE: 'varchar', COLUMN_KEY: '' },
          ],
          [],
        ];
      }
      if (sql.startsWith('SELECT COUNT(*)')) return [[{ cnt: 1 }], []];
      if (sql.startsWith('SELECT `id`, `status`')) return [[{ id: 10, status: 'open' }], []];
      if (sql.startsWith('UPDATE')) return [{ affectedRows: affected }, []];
      if (sql.includes('FOR UPDATE') && affected === 2) return [[{ id: 10, status: 'open' }], []];
      if (sql.startsWith('SELECT * FROM `shop`.`orders`')) return [[{ id: 10, status: 'shipped' }], []];
      if (sql.startsWith('DELETE')) return [{ affectedRows: affected }, []];
      return [{ affectedRows: 1, insertId: 11 }, []];
    };
    const transactionsSeen: string[] = [];
    const drv = mysql(handleExec, transactionsSeen);
    const rows = await drv.queryRows({ table: 'orders', filters: [{ column: 'status', op: 'eq', value: 'open' }] });
    expect(rows.rows).toEqual([{ id: 10, status: 'open' }]);
    expect(executed.some((e) => e.sql.includes('`status` = ?') && e.params?.[0] === 'open')).toBe(true);

    affected = 0;
    const target = { table: 'orders', key: { id: 10 }, original: { id: 10, status: 'open' } };
    const update = () => drv.updateRow({ ...target, changes: { status: 'cancelled' } });
    expect(await conflict(update())).toEqual({ id: 10, status: 'shipped' });

    affected = 2;
    const ambiguous = { code: 'ambiguous_row', status: 409 };
    await expect(update()).rejects.toMatchObject(ambiguous);
    await expect(drv.deleteRow(target)).rejects.toMatchObject(ambiguous);
    expect(transactionsSeen).toEqual(['BEGIN', 'ROLLBACK', 'BEGIN', 'ROLLBACK', 'BEGIN', 'ROLLBACK']);
    // Changing storage engines between browsing and submitting invalidates the page's permission.
    expect(rows.readOnly).toBe(false);
    for (transactions of ['NO', undefined]) {
      executed.length = 0;
      await expect(drv.insertRow({ table: 'orders', values: { status: 'open' } })).rejects.toMatchObject({ code: 'read_only' });
      expect(executed[0]?.sql).toBe('SELECT 1 FROM `shop`.`orders` LIMIT 0');
      expect(executed.some(({ sql }) => sql.startsWith('INSERT'))).toBe(false);
      expect(await drv.queryRows({ table: 'orders' })).toMatchObject({ readOnly: true, readOnlyReason: 'transactions' });
    }
  });
});

describe('MongoDriver (mock client)', () => {
  test('supports ObjectId round-trips, safe filtering and optimistic conflict detection', async () => {
    const oid = new ObjectId();
    const docs: Record<string, unknown>[] = [{ _id: oid, name: 'Alpha', v: 1 }];
    let lastUpdateFilter: Record<string, unknown> | undefined;

    const drv = mongo('widgets', docs, {
      updateOne: async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
        lastUpdateFilter = filter;
        // Simulate concurrent change when original v !== current v.
        const stale = (clause: Record<string, unknown>): boolean => {
          if (Array.isArray(clause.$and)) return clause.$and.some(stale);
          const version = clause.v as { $eq: unknown } | undefined;
          return !!version && version.$eq !== docs[0]!.v;
        };
        if (stale(filter)) return { matchedCount: 0, modifiedCount: 0 };
        Object.assign(docs[0]!, (update.$set as Record<string, unknown>) ?? {});
        return { matchedCount: 1, modifiedCount: 1 };
      },
    });
    const sc = await drv.schema();
    expect(sc.objects[0]?.kind).toBe('collection');

    const res = await drv.queryRows({ table: 'widgets' });
    expect(res.rows[0]!._id).toEqual({ $oid: oid.toHexString() });

    const key = { _id: { $oid: oid.toHexString() } };
    const target = { table: 'widgets', key, original: { ...key, name: 'Alpha', v: 1 } };
    const upd = await drv.updateRow({ ...target, changes: { name: 'Alpha2', v: 2 } });
    expect(upd.row?.name).toBe('Alpha2');
    expect(lastUpdateFilter).toBeDefined();

    const stale = { ...target, original: { ...key, v: 1 } };
    expect((await conflict(drv.updateRow({ ...stale, changes: { name: 'Stale' } })))?.v).toBe(2);

    // URI encoding escapes special characters & error sanitizer redacts userinfo.
    const uri = buildMongoUri(
      {
        id: 'db_0123456789abcdef',
        name: 'M',
        engine: 'mongodb',
        host: '127.0.0.1',
        port: 27017,
        database: 'app',
        username: 'u@1',
        ssl: false,
        hasPassword: true,
        readOnly: false,
        createdAt: '',
        updatedAt: '',
      },
      { password: 'p:a/s@s' },
    );
    expect(uri).toBe('mongodb://u%401:p%3Aa%2Fs%40s@127.0.0.1:27017/app');
    expect(sanitizeDbError(new Error('failed mongodb://alice:secret@db.internal:27017/app'))).toBe(
      'failed mongodb://[key]@db.internal:27017/app',
    );
  });
});

describe('deleteRows: several rows at once, all or none', () => {
  test('SQLite deletes them in one transaction and keeps every one when one changed meanwhile', async () => {
    const path = tempSqlite(`
      CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
      INSERT INTO items VALUES (1, 'a'), (2, 'b'), (3, 'c'), (4, 'd');
    `);
    const count = () => countRows(path, 'items');
    const rw = sqlite(path, { readOnly: false });
    const row = (id: number, title: string) => ({ key: { id }, original: { id, title } });

    // Another connection changed the third: none goes, and the answer has it as it is.
    withSqlite(path, (db) => db.prepare('UPDATE items SET title = ? WHERE id = ?').run('C!', 3));
    const current = await conflict(rw.deleteRows({ table: 'items', rows: [row(1, 'a'), row(2, 'b'), row(3, 'c')] }));
    expect(current).toEqual({ id: 3, title: 'C!' });
    expect(count()).toBe(4);

    // A key that names no key column refuses them all before any runs.
    await expect(
      rw.deleteRows({ table: 'items', rows: [row(1, 'a'), { key: { title: 'b' }, original: { title: 'b' } }] }),
    ).rejects.toMatchObject({
      status: 400,
    });
    expect(count()).toBe(4);

    const res = await rw.deleteRows({ table: 'items', rows: [row(1, 'a'), row(2, 'b'), row(3, 'C!')] });
    expect(res.deleted).toBe(3);
    expect(count()).toBe(1);
  });

  test('PostgreSQL and MySQL run every DELETE in one transaction and roll back at the first stale row', async () => {
    const pgQueries: string[] = [];
    let pgDeletes: number[] = [];
    const pgQuery = async (sql: string) => {
      pgQueries.push(sql);
      if (sql.includes('FROM information_schema.tables'))
        return { rows: [{ table_schema: 'public', table_name: 't', table_type: 'BASE TABLE' }], rowCount: 1 };
      if (sql.includes('FROM information_schema.columns'))
        return {
          rows: [
            { column_name: 'id', data_type: 'integer', is_nullable: 'NO', is_pk: true, pk_pos: 1 },
            { column_name: 'v', data_type: 'text', is_nullable: 'YES', is_pk: false, pk_pos: 0 },
          ],
          rowCount: 2,
        };
      if (sql.includes('FOR UPDATE')) return { rows: [{ v: 'x' }], rowCount: 1 };
      if (sql.startsWith('DELETE FROM')) return { rows: [], rowCount: pgDeletes.shift() ?? 0 };
      if (sql.startsWith('SELECT * FROM')) return { rows: [{ id: 2, v: 'changed' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    };
    const pg = postgres(pgQuery);
    const rows = [1, 2, 3].map((id) => ({ key: { id }, original: { id, v: 'x' } }));
    pgDeletes = [1, 1, 1];
    expect(await pg.deleteRows({ schema: 'public', table: 't', rows })).toEqual({ deleted: 3 });
    const tx = pgQueries.filter((q) => q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK' || q.startsWith('DELETE'));
    expect(tx.map((q) => (q.startsWith('DELETE') ? 'DELETE' : q))).toEqual(['BEGIN', 'DELETE', 'DELETE', 'DELETE', 'COMMIT']);
    pgQueries.length = 0;
    pgDeletes = [1, 0];
    await expect(pg.deleteRows({ schema: 'public', table: 't', rows })).rejects.toMatchObject({
      code: 'conflict',
      current: { id: 2, v: 'changed' },
    });
    expect(pgQueries).toContain('ROLLBACK');
    expect(pgQueries).not.toContain('COMMIT');
    expect(pgQueries.filter((q) => q.startsWith('DELETE'))).toHaveLength(2);

    let myDeletes: number[] = [];
    const mysqlTransactions: string[] = [];
    const exec = async (sql: string): Promise<[unknown, unknown]> => {
      if (sql.includes('FROM information_schema.TABLES'))
        return [[{ TABLE_SCHEMA: 'shop', TABLE_NAME: 't', TABLE_TYPE: 'BASE TABLE', TRANSACTIONS: 'YES' }], []];
      if (sql.includes('FROM information_schema.COLUMNS'))
        return [
          [
            { COLUMN_NAME: 'id', DATA_TYPE: 'int', IS_NULLABLE: 'NO', COLUMN_KEY: 'PRI' },
            { COLUMN_NAME: 'v', DATA_TYPE: 'varchar', IS_NULLABLE: 'YES', COLUMN_KEY: '' },
          ],
          [],
        ];
      if (sql.includes('FOR UPDATE')) return [[{ v: 'x' }], []];
      if (sql.startsWith('DELETE')) {
        mysqlTransactions.push('DELETE');
        return [{ affectedRows: myDeletes.shift() ?? 0 }, []];
      }
      return [[], []];
    };
    const my = mysql(exec, mysqlTransactions);
    myDeletes = [1, 1, 1];
    expect(await my.deleteRows({ table: 't', rows })).toEqual({ deleted: 3 });
    expect(mysqlTransactions).toEqual(['BEGIN', 'DELETE', 'DELETE', 'DELETE', 'COMMIT']);
    mysqlTransactions.length = 0;
    myDeletes = [1, 1, 2];
    await expect(my.deleteRows({ table: 't', rows })).rejects.toMatchObject({ code: 'ambiguous_row', status: 409 });
    expect(mysqlTransactions).toEqual(['BEGIN', 'DELETE', 'DELETE', 'DELETE', 'ROLLBACK']);
  });

  test('MongoDB checks every document inside a snapshot transaction on a replica set and restricts multi-row delete on standalone', async () => {
    const a = new ObjectId();
    const b = new ObjectId();
    const docs: Record<string, unknown>[] = [
      { _id: a, v: 1 },
      { _id: b, v: 2 },
    ];
    const deleteManyFilters: Record<string, unknown>[] = [];
    const comparisons: unknown[] = [];
    // A document matches a check when every field's $eq holds.
    const matches = (doc: Record<string, unknown>, f: Record<string, unknown>): boolean => {
      if (Array.isArray(f.$or)) return (f.$or as Record<string, unknown>[]).some((x) => matches(doc, x));
      if (Array.isArray(f.$and)) return (f.$and as Record<string, unknown>[]).every((x) => matches(doc, x));
      return Object.entries(f).every(([k, cond]) => String(doc[k]) === String((cond as { $eq: unknown }).$eq));
    };
    const handlers: Partial<MongoCollectionLike> = {
      findOne: async (f: Record<string, unknown>) => docs.find((d) => matches(d, f)) ?? null,
      countDocuments: async (f: Record<string, unknown>, options?: unknown) => {
        comparisons.push(options);
        return docs.filter((d) => matches(d, f)).length;
      },
      deleteMany: async (f: Record<string, unknown>, options?: unknown) => {
        comparisons.push(options);
        deleteManyFilters.push(f);
        const gone = docs.filter((d) => matches(d, f));
        for (const d of gone) docs.splice(docs.indexOf(d), 1);
        return { deletedCount: gone.length };
      },
    };
    const ref = (id: ObjectId, v: number) => ({
      key: { _id: { $oid: id.toHexString() } },
      original: { _id: { $oid: id.toHexString() }, v },
    });

    // Standalone MongoDB cannot guarantee all-or-nothing batch deletes.
    const standalone = mongo('w', docs, handlers);
    expect((await standalone.queryRows({ table: 'w' })).capabilities?.deleteMany).toEqual({
      allowed: false,
      reason: 'transactions',
    });
    await expect(standalone.deleteRows({ table: 'w', rows: [ref(a, 1), ref(b, 2)] })).rejects.toMatchObject({
      code: 'read_only',
      status: 403,
    });
    expect(deleteManyFilters).toHaveLength(0);
    expect(docs).toHaveLength(2);

    // Replica set runs every check and deleteMany inside one snapshot transaction.
    comparisons.length = 0;
    const rs = mongo('w', docs, handlers, { hello: { ok: 1, setName: 'rs0' }, withSession: true });
    expect((await rs.queryRows({ table: 'w' })).capabilities?.deleteMany).toEqual({ allowed: true });

    // b changed since it was read: nothing goes.
    await expect(rs.deleteRows({ table: 'w', rows: [ref(a, 1), ref(b, 1)] })).rejects.toMatchObject({ code: 'conflict' });
    expect(deleteManyFilters).toHaveLength(0);
    expect(docs).toHaveLength(2);

    expect(await rs.deleteRows({ table: 'w', rows: [ref(a, 1), ref(b, 2)] })).toEqual({ deleted: 2 });
    expect(
      comparisons.filter((c) => c !== undefined).every((c) => (c as { collation?: unknown }).collation && 'session' in (c as object)),
    ).toBe(true);
    expect(deleteManyFilters).toHaveLength(1);
    expect(Object.keys(deleteManyFilters[0]!)).toEqual(['$or']);
    expect(docs).toHaveLength(0);
  });
});

describe('system error classification (ENOSPC / SQLITE_FULL / PG 53100 / MySQL 1114)', () => {
  test('SqliteDriver maps real node:sqlite SQLITE_FULL to 507 no_space', () => {
    const mem = new DatabaseSync(':memory:');
    mem.exec('PRAGMA page_size = 1024; PRAGMA max_page_count = 2; CREATE TABLE blobs (id INTEGER PRIMARY KEY, body TEXT NOT NULL);');
    let rawErr: unknown;
    try {
      mem.prepare('INSERT INTO blobs (id, body) VALUES (?, ?)').run(1, 'x'.repeat(65536));
    } catch (e) {
      rawErr = e;
    } finally {
      mem.close();
    }
    expect(rawErr).toBeDefined();
    const mapped = mapSqliteError(rawErr);
    expect(mapped.code).toBe('no_space');
    expect(mapped.status).toBe(507);
  });

  test('PostgresDriver maps SQLSTATE 53100 (disk_full) to 507 no_space', async () => {
    const drv = postgres(async () => {
      throw Object.assign(new Error('could not extend file: No space left on device'), { code: '53100' });
    });
    await expect(drv.insertRow({ table: 't', values: { id: 1, v: 'a' } })).rejects.toMatchObject({
      code: 'no_space',
      status: 507,
    });
  });

  test('MysqlDriver maps errno 1114 (ER_RECORD_FILE_FULL) to 507 no_space', async () => {
    const drv = mysql(async (sql) => {
      if (sql.includes('FROM information_schema.TABLES')) {
        return [[{ TABLE_SCHEMA: 'shop', TABLE_NAME: 't', TABLE_TYPE: 'BASE TABLE', TRANSACTIONS: 'YES' }], []];
      }
      if (sql.includes('FROM information_schema.COLUMNS')) {
        return [
          [
            { COLUMN_NAME: 'id', DATA_TYPE: 'int', IS_NULLABLE: 'NO', COLUMN_KEY: 'PRI' },
            { COLUMN_NAME: 'v', DATA_TYPE: 'text', IS_NULLABLE: 'YES', COLUMN_KEY: '' },
          ],
          [],
        ];
      }
      if (sql.startsWith('SELECT 1 FROM')) return [[], []];
      throw Object.assign(new Error("The table 't' is full"), { errno: 1114, code: 'ER_RECORD_FILE_FULL' });
    });
    await expect(drv.insertRow({ table: 't', values: { id: 1, v: 'a' } })).rejects.toMatchObject({
      code: 'no_space',
      status: 507,
    });
  });
});

describe('cell & response byte caps and safe truncated row editing', () => {
  test('normalizeValue caps text and binary cells at 64 KiB and normalizeRowsBounded enforces total response cap', () => {
    const bigText = 'A'.repeat(200 * 1024);
    const truncText = normalizeValue(bigText);
    expect(isTruncatedCell(truncText)).toBe(true);
    if (isTruncatedCell(truncText)) {
      expect(truncText.byteLength).toBe(200 * 1024);
      expect(truncText.sha256).toBe(cellDigest(bigText).sha256);
      expect(truncText.preview.length).toBeLessThanOrEqual(1024);
      expect(truncText.preview.startsWith('AAAA')).toBe(true);
    }

    const bigBin = Buffer.alloc(100 * 1024, 0xab);
    const truncBin = normalizeValue(bigBin);
    expect(isTruncatedCell(truncBin)).toBe(true);
    if (isTruncatedCell(truncBin)) {
      expect(truncBin.byteLength).toBe(100 * 1024);
      expect(truncBin.sha256).toBe(cellDigest(bigBin).sha256);
      expect(truncBin.preview.startsWith('abab')).toBe(true);
    }

    // Small values <= MAX_CELL_PREVIEW_BYTES stay un-truncated.
    expect(normalizeValue('x'.repeat(MAX_CELL_PREVIEW_BYTES))).toBe('x'.repeat(MAX_CELL_PREVIEW_BYTES));

    // Total response cap downgrades remaining large cells so total payload stays <= cap.
    expect(MAX_ROWS_RESPONSE_BYTES).toBe(16 * 1024 * 1024);
    const manyRows = Array.from({ length: 20 }, (_, i) => ({ id: i, payload: 'z'.repeat(10 * 1024) }));
    const bounded = normalizeRowsBounded(manyRows, { maxResponseBytes: 32 * 1024, primaryKeys: ['id'] });
    expect(bounded).toHaveLength(20);
    expect(Buffer.byteLength(JSON.stringify(bounded), 'utf8')).toBeLessThanOrEqual(32 * 1024);
    expect(isTruncatedCell(bounded[19]!.payload)).toBe(true);
    // Primary key stays intact.
    expect(bounded[19]!.id).toBe(19);

    // Uncompressibly oversized response fails with 413 too_large.
    expect(() => normalizeRowsBounded(manyRows, { maxResponseBytes: 64 })).toThrow(/exceeds 64 byte limit/);
  });

  test('SQLite: 200 KB TEXT column row editing other columns & delete succeed, and out-of-band large-field edit causes conflict rollback', async () => {
    const path = tempSqlite(`CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL);`);
    const bigBody = 'hello-world-'.repeat(17_500); // ~210 KB
    expect(Buffer.byteLength(bigBody, 'utf8')).toBeGreaterThan(200 * 1024);

    withSqlite(path, (db) => {
      const insert = db.prepare('INSERT INTO docs (id, title, body) VALUES (?, ?, ?)');
      insert.run(1, 'Initial', bigBody);
      insert.run(2, 'Second', bigBody);
    });

    const drv = sqlite(path, { readOnly: false });
    const page = await drv.queryRows({ table: 'docs' });
    const row1 = page.rows[0]!;
    expect(row1.title).toBe('Initial');
    expect(isTruncatedCell(row1.body)).toBe(true);
    const bodyStub = row1.body as { truncated: true; byteLength: number; sha256: string; preview: string };
    expect(bodyStub.byteLength).toBe(Buffer.byteLength(bigBody, 'utf8'));

    const ref = { truncated: true, sha256: bodyStub.sha256, byteLength: bodyStub.byteLength };
    const target = { table: 'docs', key: { id: 1 } };
    const original = { id: 1, title: 'Initial', body: ref };
    const upd = await drv.updateRow({ ...target, original, changes: { title: 'Renamed' } });
    expect(upd.updated).toBe(1);
    expect(upd.row?.title).toBe('Renamed');
    expect(isTruncatedCell(upd.row?.body)).toBe(true);

    // Verify full body is still intact on demand via fetchCell.
    const cell = await drv.fetchCell({ table: 'docs', key: { id: 1 }, column: 'body' });
    expect(cell.value).toBe(bigBody);
    expect(cell.sha256).toBe(bodyStub.sha256);
    expect(cell.byteLength).toBe(bodyStub.byteLength);
    expect(cell.kind).toBe('text');

    // fetchCell enforces its own maxBytes cap.
    await expect(drv.fetchCell({ table: 'docs', key: { id: 1 }, column: 'body', maxBytes: 1024 })).rejects.toMatchObject({
      code: 'too_large',
      status: 413,
    });

    // A concurrent edit to the hidden body invalidates both update and delete.
    withSqlite(path, (db) => db.prepare('UPDATE docs SET body = ? WHERE id = 1').run(bigBody + '!'));
    const stale = { ...target, original: { ...original, title: 'Renamed' } };
    const current = await conflict(drv.updateRow({ ...stale, changes: { title: 'ShouldNotApply' } }));
    expect(current?.title).toBe('Renamed');
    expect(isTruncatedCell(current?.body)).toBe(true);

    // Confirm rollback left title untouched.
    const afterConflict = await drv.queryRows({ table: 'docs', filters: [{ column: 'id', op: 'eq', value: 1 }] });
    expect(afterConflict.rows[0]!.title).toBe('Renamed');

    await expect(drv.deleteRow(stale)).rejects.toBeInstanceOf(ConflictFail);
    const row2 = page.rows[1]!;
    const stub2 = row2.body as { truncated: true; byteLength: number; sha256: string };
    const del = await drv.deleteRow({
      table: 'docs',
      key: { id: 2 },
      original: { id: 2, title: 'Second', body: { truncated: true, sha256: stub2.sha256, byteLength: stub2.byteLength } },
    });
    expect(del.deleted).toBe(1);

    // Previews can prove what was read, but must never replace the full value.
    await expect(drv.updateRow({ ...target, original: { id: 1, title: 'Renamed' }, changes: { body: ref } })).rejects.toMatchObject({
      code: 'bad_request',
      status: 400,
    });
  });

  test('SQLite: rejects edit/delete when primary key column itself is truncated', async () => {
    const path = tempSqlite(`CREATE TABLE kv (k TEXT PRIMARY KEY NOT NULL, v TEXT);`);
    const hugeKey = 'K'.repeat(80 * 1024);
    withSqlite(path, (db) => db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run(hugeKey, 'val'));

    const drv = sqlite(path, { readOnly: false });
    const page = await drv.queryRows({ table: 'kv' });
    const row = page.rows[0]!;
    expect(isTruncatedCell(row.k)).toBe(true);
    const target = { table: 'kv', key: { k: row.k }, original: row };
    const invalid = { code: 'bad_request', status: 400 };
    await expect(drv.updateRow({ ...target, changes: { v: 'next' } })).rejects.toMatchObject(invalid);
    await expect(drv.deleteRow(target)).rejects.toMatchObject(invalid);
  });

  test('PostgresDriver verifies truncated columns via FOR UPDATE and rolls back on digest mismatch', async () => {
    const big = 'P'.repeat(100 * 1024);
    const digest = cellDigest(big);
    let currentBody = big;
    const pgSqls: string[] = [];

    const pgQuery = async (sql: string) => {
      pgSqls.push(sql);
      if (sql.includes('FROM information_schema.tables')) {
        return { rows: [{ table_schema: 'public', table_name: 'notes', table_type: 'BASE TABLE' }], rowCount: 1 };
      }
      if (sql.includes('FROM information_schema.columns')) {
        return {
          rows: [
            { column_name: 'id', data_type: 'integer', is_nullable: 'NO', column_default: null, is_pk: true, pk_pos: 1 },
            { column_name: 'title', data_type: 'text', is_nullable: 'NO', column_default: null, is_pk: false, pk_pos: 0 },
            { column_name: 'body', data_type: 'text', is_nullable: 'NO', column_default: null, is_pk: false, pk_pos: 0 },
          ],
          rowCount: 3,
        };
      }
      if (sql.includes('FOR UPDATE')) {
        return { rows: [{ id: 1, title: 'Old', body: currentBody }], rowCount: 1 };
      }
      if (sql.startsWith('UPDATE')) {
        return { rows: [{ id: 1, title: 'New', body: currentBody }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    };
    const pg = postgres(pgQuery);

    const edit = {
      table: 'notes',
      key: { id: 1 },
      original: { id: 1, title: 'Old', body: { truncated: true, sha256: digest.sha256, byteLength: digest.byteLength } },
      changes: { title: 'New' },
    };
    const res = await pg.updateRow(edit);
    expect(res.updated).toBe(1);
    expect(pgSqls.some((s) => s.includes('FOR UPDATE'))).toBe(true);
    // Truncated column must NOT appear in UPDATE WHERE clause.
    const updSql = pgSqls.find((s) => s.startsWith('UPDATE'))!;
    expect(updSql).not.toContain('"body" =');

    // Out-of-band change triggers 409 ConflictFail + ROLLBACK without running UPDATE.
    currentBody = big + 'X';
    pgSqls.length = 0;
    await expect(pg.updateRow(edit)).rejects.toBeInstanceOf(ConflictFail);
    expect(pgSqls).toContain('ROLLBACK');
    expect(pgSqls.some((s) => s.startsWith('UPDATE'))).toBe(false);
  });

  test('MongoDriver.fetchCell and verifyTruncatedColumns ignore Object.prototype properties like toString', async () => {
    const oid = new ObjectId();
    const docs: Record<string, unknown>[] = [{ _id: oid, title: 'Doc' }];
    const drv = mongo('widgets', docs, {});
    const cell = await drv.fetchCell({
      table: 'widgets',
      key: { _id: { $oid: oid.toHexString() } },
      column: 'toString',
    });
    expect(cell).toMatchObject({ kind: 'null', value: null });

    const nullDigest = cellDigest(null);
    expect(
      verifyTruncatedColumns({ title: 'Doc' }, [
        ['toString', { truncated: true, byteLength: nullDigest.byteLength, sha256: nullDigest.sha256 }],
      ]),
    ).toBe(true);
    expect(verifyTruncatedColumns({ title: 'Doc' }, [['valueOf', { truncated: true, byteLength: 99, sha256: 'a'.repeat(64) }]])).toBe(
      false,
    );
  });
});

describe('server row fidelity', () => {
  for (const engine of ['mysql', 'postgres'] as const)
    test(engine + ' compares the locked key and text exactly and rejects generated assignments', async () => {
      const trace: string[] = [];
      const current = { id: 'A', name: 'ALICE', display: 'ALICE' };
      function answer(sql: string) {
        trace.push(sql);
        if (sql.includes('information_schema.tables')) return [{ table_schema: 'public', table_name: 'people', table_type: 'BASE TABLE' }];
        if (sql.includes('information_schema.TABLES'))
          return [{ TABLE_SCHEMA: 'public', TABLE_NAME: 'people', TABLE_TYPE: 'BASE TABLE', TRANSACTIONS: 'YES' }];
        if (sql.includes('information_schema.columns'))
          return Object.keys(current).map((column_name) => ({
            column_name,
            data_type: 'text',
            is_pk: column_name === 'id',
            is_generated: column_name === 'display' ? 'ALWAYS' : 'NEVER',
          }));
        if (sql.includes('information_schema.COLUMNS'))
          return Object.keys(current).map((COLUMN_NAME) => ({
            COLUMN_NAME,
            DATA_TYPE: 'varchar',
            COLUMN_KEY: COLUMN_NAME === 'id' ? 'PRI' : '',
            EXTRA: COLUMN_NAME === 'display' ? 'STORED GENERATED' : 'DEFAULT_GENERATED',
          }));
        if (sql.includes('FOR UPDATE')) return [current];
        return [];
      }
      const query = async (sql: string) => ({ rows: answer(sql), rowCount: 1 });
      const execute: MysqlPoolLike['execute'] = async (sql) => [answer(sql), []];
      const driver = engine === 'mysql' ? mysql(execute, trace, 'public') : postgres(query);
      const table = 'people';
      const page = await driver.queryRows({ table });
      expect(page.columns.filter((c) => c.generated).map((c) => c.name)).toEqual(['display']);
      const key = { id: 'A' };
      await expect(driver.insertRow({ table, values: { display: 'X' } })).rejects.toMatchObject({ code: 'bad_request' });
      await expect(driver.updateRow({ table, key, original: current, changes: { display: 'X' } })).rejects.toMatchObject({
        code: 'bad_request',
      });
      for (const original of [
        { ...current, id: 'a' },
        { ...current, name: 'Alice' },
      ]) {
        const row = { table, key: { id: original.id }, original };
        await expect(driver.updateRow({ ...row, changes: { name: 'Alicia' } })).rejects.toMatchObject({ code: 'conflict', current });
        await expect(driver.deleteRow(row)).rejects.toMatchObject({ code: 'conflict', current });
      }
      expect(trace.filter((sql) => sql.includes('FOR UPDATE'))).toHaveLength(4);
      expect(trace.some((sql) => /^(UPDATE|DELETE|INSERT|COMMIT)/.test(sql))).toBe(false);
      expect(trace).toContain('ROLLBACK');
    });

  test('MySQL reads the inserted row by its exact large auto-increment value', async () => {
    const id = '9007199254740995';
    const execute: MysqlPoolLike['execute'] = async (sql, params) => {
      if (sql.includes('information_schema.TABLES'))
        return [[{ TABLE_SCHEMA: 'shop', TABLE_NAME: 'items', TABLE_TYPE: 'BASE TABLE', TRANSACTIONS: 'YES' }], []];
      if (sql.includes('information_schema.COLUMNS'))
        return [[{ COLUMN_NAME: 'id', COLUMN_KEY: 'PRI', DATA_TYPE: 'bigint' }, { COLUMN_NAME: 'name' }], []];
      if (sql.startsWith('INSERT')) return [{ affectedRows: 1, insertId: id }, []];
      return [params?.[0] === id ? [{ id, name: 'new' }] : [], []];
    };
    const driver = mysql(execute);
    expect((await driver.insertRow({ table: 'items', values: { name: 'new' } })).row).toEqual({ id, name: 'new' });
  });
});

describe('SQLite fidelity', () => {
  test('case-only concurrent updates conflict on update and delete', async () => {
    const d = sqlite(tempSqlite("CREATE TABLE t(id INTEGER PRIMARY KEY,name TEXT COLLATE NOCASE);INSERT INTO t VALUES(1,'ALICE');"), {
      readOnly: false,
    });
    const target = { table: 't', key: { id: 1 }, original: { id: 1, name: 'Alice' } };
    await expect(d.updateRow({ ...target, changes: { name: 'new' } })).rejects.toBeInstanceOf(ConflictFail);
    await expect(d.deleteRow(target)).rejects.toBeInstanceOf(ConflictFail);
  });
  test('large integer keys survive reading, editing and returning', async () => {
    const d = sqlite(
      tempSqlite('CREATE TABLE t(id INTEGER PRIMARY KEY,n INTEGER); INSERT INTO t VALUES(9007199254740993,9223372036854775807);'),
      { readOnly: false },
    );
    const original = { id: '9007199254740993', n: '9223372036854775807' };
    expect((await d.queryRows({ table: 't' })).rows).toEqual([original]);
    expect((await d.fetchCell({ table: 't', key: { id: original.id }, column: 'n' })).value).toBe(original.n);
    expect((await d.updateRow({ table: 't', key: { id: original.id }, original, changes: { n: 1 } })).row).toEqual({
      id: original.id,
      n: 1,
    });
  });
  test('ordinary sqliteX tables and generated columns are visible but generated values cannot be assigned', async () => {
    const d = sqlite(
      tempSqlite(
        "CREATE TABLE sqliteX(id INTEGER PRIMARY KEY,name TEXT,upper_name TEXT AS (upper(name)) STORED); INSERT INTO sqliteX VALUES(1,'cat');",
      ),
      { readOnly: false },
    );
    const schema = databasesProtocol.actions.schema.result.parse(await d.schema());
    expect(schema.objects.map((o) => o.name)).toEqual(['sqliteX']);
    expect(schema.objects[0]?.columns?.[2]?.generated).toBe(true);
    const result = databasesProtocol.actions.rows.result.parse(await d.queryRows({ table: 'sqliteX' }));
    expect(result.rows[0]?.upper_name).toBe('CAT');
    expect(result.columns[2]).toMatchObject({ generated: true });
    await expect(
      d.updateRow({ table: 'sqliteX', key: { id: 1 }, original: result.rows[0]!, changes: { upper_name: 'X' } }),
    ).rejects.toMatchObject({ code: 'bad_request' });
  });

  test('writes only edited columns so untouched column-scoped SQLite triggers do not fire and MongoDB $set omits untouched fields', async () => {
    const path = tempSqlite(`
      CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT NOT NULL, secret TEXT NOT NULL, count INTEGER NOT NULL);
      CREATE TABLE touched_cols (col TEXT NOT NULL);
      CREATE TRIGGER tr_secret AFTER UPDATE OF secret ON docs BEGIN
        INSERT INTO touched_cols (col) VALUES ('secret');
      END;
      CREATE TRIGGER tr_count AFTER UPDATE OF count ON docs BEGIN
        INSERT INTO touched_cols (col) VALUES ('count');
      END;
      INSERT INTO docs VALUES (1, 'Orig', 'keep-me', 42);
    `);
    const drv = sqlite(path, { readOnly: false });
    const row = (await drv.queryRows({ table: 'docs' })).rows[0]!;
    const upd = await drv.updateRow({
      table: 'docs',
      key: { id: 1 },
      original: row,
      changes: { title: 'Edited' },
    });
    expect(upd.row).toEqual({ id: 1, title: 'Edited', secret: 'keep-me', count: 42 });
    expect(withSqlite(path, (db) => db.prepare('SELECT col FROM touched_cols').all())).toEqual([]);

    const oid = new ObjectId();
    const docs: Record<string, unknown>[] = [{ _id: oid, title: 'Orig', secret: 'keep-me', count: 42 }];
    let capturedUpdate: Record<string, unknown> | undefined;
    const mdrv = mongo('docs', docs, {
      updateOne: async (_filter, update) => {
        capturedUpdate = update;
        Object.assign(docs[0]!, (update.$set as Record<string, unknown>) ?? {});
        return { matchedCount: 1, modifiedCount: 1 };
      },
    });
    const key = { _id: { $oid: oid.toHexString() } };
    await mdrv.updateRow({
      table: 'docs',
      key,
      original: { ...key, title: 'Orig', secret: 'keep-me', count: 42 },
      changes: { title: 'Edited' },
    });
    expect(capturedUpdate).toEqual({ $set: { title: 'Edited' } });
  });

  test('distinguishes adjacent unsafe 64-bit integer keys 9007199254740992 and 9007199254740993 across INTEGER and untyped primary keys', async () => {
    const id992 = '9007199254740992';
    const id993 = '9007199254740993';
    const nextVal = '9007199254740995';
    const long992 = { $type: 'long', value: id992 };
    const long993 = { $type: 'long', value: id993 };
    const longNext = { $type: 'long', value: nextVal };
    const path = tempSqlite(`
      CREATE TABLE accounts (id INTEGER PRIMARY KEY, balance INTEGER NOT NULL, owner TEXT NOT NULL);
      INSERT INTO accounts VALUES (9007199254740992, 9007199254740992, 'Alice'), (9007199254740993, 9007199254740993, 'Bob');
      CREATE TABLE dyn_pk (k NOT NULL PRIMARY KEY, note TEXT NOT NULL);
      INSERT INTO dyn_pk VALUES (9007199254740992, 'row-992'), (9007199254740993, 'row-993');
      CREATE TABLE mixed_pk (k NOT NULL PRIMARY KEY, note TEXT NOT NULL);
      INSERT INTO mixed_pk VALUES (9007199254740993, 'as-int'), ('9007199254740993', 'as-text');
    `);
    const drv = sqlite(path, { readOnly: false });

    // Filter, fetchCell, conflict check (off by 1), update, and delete hit ONLY 9007199254740993, never 9007199254740992.
    const filtered = await drv.queryRows({ table: 'accounts', filters: [{ column: 'id', op: 'eq', value: id993 }] });
    expect(filtered.rows).toEqual([{ id: id993, balance: id993, owner: 'Bob' }]);
    expect((await drv.fetchCell({ table: 'accounts', key: { id: id993 }, column: 'owner' })).value).toBe('Bob');

    // Off-by-1 stale balance beyond MAX_SAFE_INTEGER must conflict.
    const stale = await conflict(
      drv.updateRow({
        table: 'accounts',
        key: { id: id993 },
        original: { id: id993, balance: id992, owner: 'Bob' },
        changes: { owner: 'Wrong' },
      }),
    );
    expect(stale).toEqual({ id: id993, balance: id993, owner: 'Bob' });

    const upd = await drv.updateRow({
      table: 'accounts',
      key: { id: id993 },
      original: filtered.rows[0]!,
      changes: { balance: nextVal },
    });
    expect(upd.row).toEqual({ id: id993, balance: nextVal, owner: 'Bob' });
    const allAccounts = await drv.queryRows({ table: 'accounts', sort: [{ column: 'id', dir: 'asc' }] });
    expect(allAccounts.rows).toEqual([
      { id: id992, balance: id992, owner: 'Alice' },
      { id: id993, balance: nextVal, owner: 'Bob' },
    ]);

    // Untyped (no-affinity) primary key tags unsafe integers with LongTag across queryRows, fetchCell, insert, update, and delete.
    const dynPage = await drv.queryRows({ table: 'dyn_pk', sort: [{ column: 'note', dir: 'asc' }] });
    expect(dynPage.rows).toEqual([
      { k: long992, note: 'row-992' },
      { k: long993, note: 'row-993' },
    ]);
    expect((await drv.fetchCell({ table: 'dyn_pk', key: { k: long993 }, column: 'note' })).value).toBe('row-993');
    expect((await drv.fetchCell({ table: 'dyn_pk', key: { k: long993 }, column: 'k' })).value).toEqual(long993);
    const dynUpd = await drv.updateRow({
      table: 'dyn_pk',
      key: { k: long993 },
      original: dynPage.rows[1]!,
      changes: { note: 'row-993-edited' },
    });
    expect(dynUpd.row).toEqual({ k: long993, note: 'row-993-edited' });
    expect((await drv.deleteRow({ table: 'dyn_pk', key: { k: long993 }, original: dynUpd.row! })).deleted).toBe(1);
    expect((await drv.queryRows({ table: 'dyn_pk' })).rows).toEqual([{ k: long992, note: 'row-992' }]);

    // Inserting with LongTag stores INTEGER and rejects invalid/out-of-range LongTag values.
    const dynIns = await drv.insertRow({ table: 'dyn_pk', values: { k: longNext, note: 'row-995' } });
    expect(dynIns.row).toEqual({ k: longNext, note: 'row-995' });
    expect(withSqlite(path, (db) => db.prepare("SELECT typeof(k) AS t FROM dyn_pk WHERE note = 'row-995'").get())).toEqual({
      t: 'integer',
    });
    for (const bad of ['9223372036854775808', '-9223372036854775809', '007', 'abc']) {
      await expect(drv.insertRow({ table: 'dyn_pk', values: { k: { $type: 'long', value: bad }, note: 'bad' } })).rejects.toMatchObject({
        code: 'bad_request',
        status: 400,
      });
    }

    // Coexistence: untyped PK holding both INTEGER 9007199254740993 and TEXT '9007199254740993' addresses each independently.
    const mixedPage = await drv.queryRows({ table: 'mixed_pk', sort: [{ column: 'note', dir: 'asc' }] });
    expect(mixedPage.rows).toEqual([
      { k: long993, note: 'as-int' },
      { k: id993, note: 'as-text' },
    ]);
    expect((await drv.fetchCell({ table: 'mixed_pk', key: { k: long993 }, column: 'note' })).value).toBe('as-int');
    expect((await drv.fetchCell({ table: 'mixed_pk', key: { k: id993 }, column: 'note' })).value).toBe('as-text');
    expect((await drv.queryRows({ table: 'mixed_pk', filters: [{ column: 'k', op: 'eq', value: long993 }] })).rows).toEqual([
      { k: long993, note: 'as-int' },
    ]);
    expect((await drv.queryRows({ table: 'mixed_pk', filters: [{ column: 'k', op: 'eq', value: id993 }] })).rows).toEqual([
      { k: id993, note: 'as-text' },
    ]);

    const updInt = await drv.updateRow({
      table: 'mixed_pk',
      key: { k: long993 },
      original: mixedPage.rows[0]!,
      changes: { note: 'as-int-edited' },
    });
    expect(updInt.row).toEqual({ k: long993, note: 'as-int-edited' });
    expect((await drv.fetchCell({ table: 'mixed_pk', key: { k: id993 }, column: 'note' })).value).toBe('as-text');

    const updText = await drv.updateRow({
      table: 'mixed_pk',
      key: { k: id993 },
      original: mixedPage.rows[1]!,
      changes: { note: 'as-text-edited' },
    });
    expect(updText.row).toEqual({ k: id993, note: 'as-text-edited' });
    expect((await drv.fetchCell({ table: 'mixed_pk', key: { k: long993 }, column: 'note' })).value).toBe('as-int-edited');

    expect((await drv.deleteRow({ table: 'mixed_pk', key: { k: long993 }, original: updInt.row! })).deleted).toBe(1);
    expect((await drv.queryRows({ table: 'mixed_pk' })).rows).toEqual([{ k: id993, note: 'as-text-edited' }]);
    expect((await drv.deleteRow({ table: 'mixed_pk', key: { k: id993 }, original: updText.row! })).deleted).toBe(1);
    expect((await drv.queryRows({ table: 'mixed_pk' })).rows).toEqual([]);
  });

  test('detects storage-type-only ABA swaps (INTEGER <-> TEXT) on untyped and STRICT ANY primary keys', async () => {
    const digits = '9007199254740993';
    const path = tempSqlite(`
      CREATE TABLE untyped_aba (k NOT NULL PRIMARY KEY, note TEXT NOT NULL);
      INSERT INTO untyped_aba VALUES (9007199254740993, 'same');
      CREATE TABLE strict_aba (k ANY NOT NULL PRIMARY KEY, note TEXT NOT NULL) STRICT;
      INSERT INTO strict_aba VALUES (9007199254740993, 'same');
    `);
    const drv = sqlite(path, { readOnly: false });

    for (const table of ['untyped_aba', 'strict_aba'] as const) {
      // Read INTEGER row, then swap it out-of-band to same-digits TEXT with identical other columns.
      const intRow = (await drv.queryRows({ table })).rows[0]!;
      expect(intRow).toEqual({ k: { $type: 'long', value: digits }, note: 'same' });
      withSqlite(path, (db) => {
        db.exec(`DELETE FROM ${table}; INSERT INTO ${table} VALUES ('${digits}', 'same');`);
      });

      await expect(drv.updateRow({ table, key: { k: intRow.k }, original: intRow, changes: { note: 'wrong' } })).rejects.toBeInstanceOf(
        ConflictFail,
      );
      await expect(drv.deleteRows({ table, rows: [{ key: { k: intRow.k }, original: intRow }] })).rejects.toBeInstanceOf(ConflictFail);
      expect(withSqlite(path, (db) => db.prepare(`SELECT typeof(k) AS t, note FROM ${table}`).all())).toEqual([
        { t: 'text', note: 'same' },
      ]);

      // Reverse: read TEXT row, then swap it out-of-band to INTEGER with identical other columns.
      const textRow = (await drv.queryRows({ table })).rows[0]!;
      expect(textRow).toEqual({ k: digits, note: 'same' });
      withSqlite(path, (db) => {
        db.exec(`DELETE FROM ${table}; INSERT INTO ${table} VALUES (${digits}, 'same');`);
      });

      await expect(drv.updateRow({ table, key: { k: textRow.k }, original: textRow, changes: { note: 'wrong' } })).rejects.toBeInstanceOf(
        ConflictFail,
      );
      await expect(drv.deleteRows({ table, rows: [{ key: { k: textRow.k }, original: textRow }] })).rejects.toBeInstanceOf(ConflictFail);
      expect(withSqlite(path, (db) => db.prepare(`SELECT typeof(k) AS t, note FROM ${table}`).all())).toEqual([
        { t: 'integer', note: 'same' },
      ]);
    }
  });

  test('handles unsafe 64-bit integer keys on non-STRICT ANY, NUMERIC, DECIMAL, and BLOB primary keys by SQLite affinity', async () => {
    const id993 = '9007199254740993';
    const path = tempSqlite(`
      CREATE TABLE any_pk (k ANY NOT NULL PRIMARY KEY, note TEXT NOT NULL);
      INSERT INTO any_pk VALUES (9007199254740993, 'orig');
      CREATE TABLE num_pk (k NUMERIC NOT NULL PRIMARY KEY, note TEXT NOT NULL);
      INSERT INTO num_pk VALUES (9007199254740993, 'orig');
      CREATE TABLE dec_pk (k DECIMAL(20,0) NOT NULL PRIMARY KEY, note TEXT NOT NULL);
      INSERT INTO dec_pk VALUES (9007199254740993, 'orig');
      CREATE TABLE blob_pk (k BLOB NOT NULL PRIMARY KEY, note TEXT NOT NULL);
      INSERT INTO blob_pk VALUES (9007199254740993, 'orig');
    `);
    const drv = sqlite(path, { readOnly: false });

    // Non-STRICT ANY, NUMERIC, and DECIMAL(20,0) have NUMERIC affinity: plain decimal string, single exact match.
    for (const table of ['any_pk', 'num_pk', 'dec_pk'] as const) {
      const page = await drv.queryRows({ table });
      expect(page.rows).toEqual([{ k: id993, note: 'orig' }]);
      expect((await drv.fetchCell({ table, key: { k: id993 }, column: 'note' })).value).toBe('orig');
      const upd = await drv.updateRow({
        table,
        key: { k: id993 },
        original: page.rows[0]!,
        changes: { note: 'edited' },
      });
      expect(upd.row).toEqual({ k: id993, note: 'edited' });
      expect((await drv.deleteRow({ table, key: { k: id993 }, original: upd.row! })).deleted).toBe(1);
      expect((await drv.queryRows({ table })).rows).toEqual([]);
    }

    // BLOB affinity has no affinity: unsafe integer carries LongTag and round-trips cleanly.
    const long993 = { $type: 'long', value: id993 };
    const blobPage = await drv.queryRows({ table: 'blob_pk' });
    expect(blobPage.rows).toEqual([{ k: long993, note: 'orig' }]);
    expect((await drv.fetchCell({ table: 'blob_pk', key: { k: long993 }, column: 'note' })).value).toBe('orig');
    const blobUpd = await drv.updateRow({
      table: 'blob_pk',
      key: { k: long993 },
      original: blobPage.rows[0]!,
      changes: { note: 'edited' },
    });
    expect(blobUpd.row).toEqual({ k: long993, note: 'edited' });
    expect((await drv.deleteRow({ table: 'blob_pk', key: { k: long993 }, original: blobUpd.row! })).deleted).toBe(1);
    expect((await drv.queryRows({ table: 'blob_pk' })).rows).toEqual([]);
  });

  test('rejects LongTag on non-integer affinity SQLite columns (TEXT, REAL) while still binding it on no-affinity columns', async () => {
    const long993 = { $type: 'long', value: '9007199254740993' };
    const path = tempSqlite(`
      CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT, r REAL, u);
      INSERT INTO t VALUES (1, 'old', 1.5, 'init');
    `);
    const drv = sqlite(path, { readOnly: false });
    const row = (await drv.queryRows({ table: 't' })).rows[0]!;
    const badReq = { code: 'bad_request', status: 400 };

    await expect(drv.updateRow({ table: 't', key: { id: 1 }, original: row, changes: { v: long993 } })).rejects.toMatchObject(badReq);
    await expect(drv.updateRow({ table: 't', key: { id: 1 }, original: row, changes: { r: long993 } })).rejects.toMatchObject(badReq);
    await expect(drv.insertRow({ table: 't', values: { id: 2, v: long993, r: 2.5, u: 'x' } })).rejects.toMatchObject(badReq);
    await expect(drv.queryRows({ table: 't', filters: [{ column: 'v', op: 'eq', value: long993 }] })).rejects.toMatchObject(badReq);

    expect(withSqlite(path, (db) => db.prepare('SELECT id, v, typeof(v) AS vt, r, typeof(r) AS rt FROM t').all())).toEqual([
      { id: 1, v: 'old', vt: 'text', r: 1.5, rt: 'real' },
    ]);

    const upd = await drv.updateRow({ table: 't', key: { id: 1 }, original: row, changes: { u: long993 } });
    expect(upd.row).toEqual({ id: 1, v: 'old', r: 1.5, u: long993 });
    expect(withSqlite(path, (db) => db.prepare('SELECT typeof(u) AS ut FROM t WHERE id = 1').get())).toEqual({ ut: 'integer' });
  });

  test('returns 409 conflict when previous original or key carries LongTag after column affinity changed to TEXT, while keeping 400 for changes and values', async () => {
    const id993 = '9007199254740993';
    const long993 = { $type: 'long', value: id993 };
    const path = tempSqlite(`
      CREATE TABLE t (id INTEGER PRIMARY KEY, val, note TEXT NOT NULL);
      INSERT INTO t VALUES (1, ${id993}, 'orig');
      CREATE TABLE pk_t (k NOT NULL PRIMARY KEY, note TEXT NOT NULL);
      INSERT INTO pk_t VALUES (${id993}, 'orig');
    `);
    const drv = sqlite(path, { readOnly: false });
    const row = (await drv.queryRows({ table: 't' })).rows[0]!;
    const pkRow = (await drv.queryRows({ table: 'pk_t' })).rows[0]!;
    expect(row).toEqual({ id: 1, val: long993, note: 'orig' });
    expect(pkRow).toEqual({ k: long993, note: 'orig' });

    // Schema changes out-of-band while editor is open: untyped columns become TEXT.
    withSqlite(path, (db) => {
      db.exec(`
        DROP TABLE t;
        CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT, note TEXT NOT NULL);
        INSERT INTO t VALUES (1, '${id993}', 'orig');
        DROP TABLE pk_t;
        CREATE TABLE pk_t (k TEXT NOT NULL PRIMARY KEY, note TEXT NOT NULL);
        INSERT INTO pk_t VALUES ('${id993}', 'orig');
      `);
    });

    // Stale `original` LongTag on non-PK column conflicts (409) with current row on update and delete.
    expect(await conflict(drv.updateRow({ table: 't', key: { id: 1 }, original: row, changes: { note: 'edited' } }))).toEqual({
      id: 1,
      val: id993,
      note: 'orig',
    });
    expect(await conflict(drv.deleteRow({ table: 't', key: { id: 1 }, original: row }))).toEqual({
      id: 1,
      val: id993,
      note: 'orig',
    });

    // Stale `key` + `original` LongTag on PK column conflicts (409) with current row on update and delete.
    expect(await conflict(drv.updateRow({ table: 'pk_t', key: { k: pkRow.k }, original: pkRow, changes: { note: 'edited' } }))).toEqual({
      k: id993,
      note: 'orig',
    });
    expect(await conflict(drv.deleteRow({ table: 'pk_t', key: { k: pkRow.k }, original: pkRow }))).toEqual({
      k: id993,
      note: 'orig',
    });

    // Writing a LongTag in `changes` or `values` (`next`) still fails with 400 bad_request.
    await expect(
      drv.updateRow({ table: 't', key: { id: 1 }, original: { id: 1, val: id993, note: 'orig' }, changes: { val: long993 } }),
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    await expect(drv.insertRow({ table: 't', values: { id: 2, val: long993, note: 'x' } })).rejects.toMatchObject({
      code: 'bad_request',
      status: 400,
    });
    // Malformed LongTag in `original` still fails with 400 bad_request.
    await expect(
      drv.updateRow({
        table: 't',
        key: { id: 1 },
        original: { id: 1, val: { $type: 'long', value: 'not-an-int' }, note: 'orig' },
        changes: { note: 'edited' },
      }),
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
  });

  test('rejects float64-rounded 64-bit integer key mismatch (9007199254740992 for 9007199254740993) on Postgres and MySQL fetchCell and updateRow', async () => {
    const id992 = '9007199254740992';
    const id993 = '9007199254740993';
    for (const engine of ['mysql', 'postgres'] as const) {
      const trace: string[] = [];
      const roundedRow = { id: id992, label: 'wrong-row' };
      function answer(sql: string) {
        trace.push(sql);
        if (sql.includes('information_schema.tables')) return [{ table_schema: 'public', table_name: 'bigs', table_type: 'BASE TABLE' }];
        if (sql.includes('information_schema.TABLES'))
          return [{ TABLE_SCHEMA: 'public', TABLE_NAME: 'bigs', TABLE_TYPE: 'BASE TABLE', TRANSACTIONS: 'YES' }];
        if (sql.includes('information_schema.columns'))
          return [
            { column_name: 'id', data_type: 'bigint', is_nullable: 'NO', is_pk: true, pk_pos: 1 },
            { column_name: 'label', data_type: 'text', is_nullable: 'NO', is_pk: false, pk_pos: 0 },
          ];
        if (sql.includes('information_schema.COLUMNS'))
          return [
            { COLUMN_NAME: 'id', DATA_TYPE: 'bigint', IS_NULLABLE: 'NO', COLUMN_KEY: 'PRI' },
            { COLUMN_NAME: 'label', DATA_TYPE: 'varchar', IS_NULLABLE: 'NO', COLUMN_KEY: '' },
          ];
        if (sql.includes('FOR UPDATE') || sql.includes('AS "label"') || sql.includes('AS `label`')) return [roundedRow];
        return [];
      }
      const drv =
        engine === 'mysql'
          ? mysql(async (sql) => [answer(sql), []], trace, 'public')
          : postgres(async (sql) => ({ rows: answer(sql), rowCount: 1 }));

      await expect(drv.fetchCell({ table: 'bigs', key: { id: id993 }, column: 'label' })).rejects.toMatchObject({
        code: 'not_found',
        status: 404,
      });
      const cur = await conflict(
        drv.updateRow({
          table: 'bigs',
          key: { id: id993 },
          original: { id: id993, label: 'wrong-row' },
          changes: { label: 'mutated' },
        }),
      );
      expect(cur).toEqual(roundedRow);
      expect(trace.some((s) => s.startsWith('UPDATE'))).toBe(false);
    }
  });

  test('detects case-only concurrent conflicts on SQLite sibling updates, NOCASE primary keys, and rolls back batch deleteRows', async () => {
    const path = tempSqlite(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT COLLATE NOCASE NOT NULL, role TEXT NOT NULL);
      INSERT INTO users VALUES (1, 'Alice', 'user'), (2, 'Bob', 'user');
      CREATE TABLE ci_pk (k TEXT NOT NULL PRIMARY KEY COLLATE NOCASE, role TEXT NOT NULL);
      INSERT INTO ci_pk VALUES ('ALICE', 'user');
    `);
    const drv = sqlite(path, { readOnly: false });
    const page = await drv.queryRows({ table: 'users', sort: [{ column: 'id', dir: 'asc' }] });
    const [alice, bob] = page.rows as [Record<string, unknown>, Record<string, unknown>];

    // Concurrent case-only change to `name` ('Alice' -> 'alice') must block editing sibling column `role`.
    withSqlite(path, (db) => db.prepare("UPDATE users SET name = 'alice' WHERE id = 1").run());
    const cur = await conflict(drv.updateRow({ table: 'users', key: { id: 1 }, original: alice, changes: { role: 'admin' } }));
    expect(cur).toEqual({ id: 1, name: 'alice', role: 'user' });
    expect((await drv.queryRows({ table: 'users', filters: [{ column: 'id', op: 'eq', value: 1 }] })).rows[0]).toEqual({
      id: 1,
      name: 'alice',
      role: 'user',
    });

    // Batch deleteRows: row 2 changed case ('Bob' -> 'bob') -> entire batch rolls back, keeping both rows.
    withSqlite(path, (db) => db.prepare("UPDATE users SET name = 'bob' WHERE id = 2").run());
    const batchCur = await conflict(
      drv.deleteRows({
        table: 'users',
        rows: [
          { key: { id: 1 }, original: { id: 1, name: 'alice', role: 'user' } },
          { key: { id: 2 }, original: bob },
        ],
      }),
    );
    expect(batchCur).toEqual({ id: 2, name: 'bob', role: 'user' });
    expect(countRows(path, 'users')).toBe(2);

    // COLLATE NOCASE primary key whose casing changed ('Alice' vs 'ALICE') conflicts on update and delete.
    const pkTarget = { table: 'ci_pk', key: { k: 'Alice' }, original: { k: 'Alice', role: 'user' } };
    expect(await conflict(drv.updateRow({ ...pkTarget, changes: { role: 'admin' } }))).toEqual({ k: 'ALICE', role: 'user' });
    expect(await conflict(drv.deleteRow(pkTarget))).toEqual({ k: 'ALICE', role: 'user' });
    expect((await drv.queryRows({ table: 'ci_pk' })).rows).toEqual([{ k: 'ALICE', role: 'user' }]);
  });

  test('enforces simple binary collation in MongoDriver so case-only concurrent changes conflict instead of overwriting', async () => {
    const oid = new ObjectId();
    const docs: Record<string, unknown>[] = [{ _id: oid, name: 'alice', role: 'user' }];
    const seenCollations: unknown[] = [];

    // Simulate a MongoDB collection with a case-insensitive default collation (strength: 2)
    // that compares case-sensitively ONLY when `{ collation: { locale: 'simple' } }` is passed.
    const eqValue = (actual: unknown, expected: unknown, simple: boolean): boolean => {
      if (typeof actual === 'string' && typeof expected === 'string') {
        return simple ? actual === expected : actual.toLowerCase() === expected.toLowerCase();
      }
      return String(actual) === String(expected);
    };
    const matches = (doc: Record<string, unknown>, filter: Record<string, unknown>, simple: boolean): boolean => {
      if (Array.isArray(filter.$and)) return (filter.$and as Record<string, unknown>[]).every((c) => matches(doc, c, simple));
      return Object.entries(filter).every(([k, cond]) => eqValue(doc[k], (cond as { $eq: unknown }).$eq, simple));
    };

    const drv = mongo('users', docs, {
      updateOne: async (filter, update, options) => {
        seenCollations.push(options?.collation);
        const simple = options?.collation?.locale === 'simple';
        const hit = docs.find((d) => matches(d, filter, simple));
        if (!hit) return { matchedCount: 0, modifiedCount: 0 };
        Object.assign(hit, (update.$set as Record<string, unknown>) ?? {});
        return { matchedCount: 1, modifiedCount: 1 };
      },
      deleteOne: async (filter, options) => {
        seenCollations.push(options?.collation);
        const simple = options?.collation?.locale === 'simple';
        const idx = docs.findIndex((d) => matches(d, filter, simple));
        if (idx < 0) return { deletedCount: 0 };
        docs.splice(idx, 1);
        return { deletedCount: 1 };
      },
    });

    const key = { _id: { $oid: oid.toHexString() } };
    const stale = { table: 'users', key, original: { ...key, name: 'Alice', role: 'user' } };
    const updCur = await conflict(drv.updateRow({ ...stale, changes: { role: 'admin' } }));
    expect(updCur).toEqual({ ...key, name: 'alice', role: 'user' });
    const delCur = await conflict(drv.deleteRow(stale));
    expect(delCur).toEqual({ ...key, name: 'alice', role: 'user' });
    expect(docs).toEqual([{ _id: oid, name: 'alice', role: 'user' }]);
    expect(seenCollations).toEqual([{ locale: 'simple' }, { locale: 'simple' }]);
  });
});
