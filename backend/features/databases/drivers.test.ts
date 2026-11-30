import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ObjectId } from 'mongodb';
import { Fail } from '#kernel/fail.ts';
import { MongoDriver, buildMongoUri, type MongoClientLike } from './drivers/mongodb.ts';
import { MysqlDriver, type MysqlConnLike, type MysqlPoolLike } from './drivers/mysql.ts';
import { PostgresDriver, type PgClientLike, type PgPoolLike } from './drivers/postgres.ts';
import { SqliteDriver } from './drivers/sqlite.ts';
import { ConflictFail, SQLITE_ROWID_COL, sanitizeDbError } from './types.ts';

const dirs: string[] = [];
function tempSqlite(setupSql: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'db-drv-'));
  dirs.push(dir);
  const path = join(dir, 'sample.sqlite');
  const db = new DatabaseSync(path);
  db.exec(setupSql);
  db.close();
  return path;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('SqliteDriver (real node:sqlite)', () => {
  test('defaults to read-only, introspects schema, filters, sorts and paginates', async () => {
    const path = tempSqlite(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT, score INTEGER);
      INSERT INTO users VALUES (1, 'Alice', 'admin', 90), (2, 'Bob', 'user', 50), (3, 'Carol', NULL, 75);
      CREATE VIEW active_users AS SELECT id, name FROM users WHERE role IS NOT NULL;
    `);
    const ro = new SqliteDriver(path);
    try {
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
      await expect(ro.insertRow({ table: 'users', values: { id: 4, name: 'Dan' } })).rejects.toMatchObject({
        code: 'read_only',
        status: 403,
      });
      await expect(
        ro.updateRow({ table: 'users', key: { id: 1 }, original: { id: 1, name: 'Alice' }, changes: { name: 'X' } }),
      ).rejects.toMatchObject({ code: 'read_only', status: 403 });
      await expect(ro.deleteRow({ table: 'users', key: { id: 1 }, original: { id: 1, name: 'Alice' } })).rejects.toMatchObject({
        code: 'read_only',
        status: 403,
      });
    } finally {
      await ro.close();
    }
  });

  test('supports insert/update/delete when writable and detects concurrent conflicts (409)', async () => {
    const path = tempSqlite(`
      CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT NOT NULL, note TEXT, raw BLOB);
      INSERT INTO items VALUES (1, 'First', NULL, X'6869');
    `);
    const rw = new SqliteDriver(path, { readOnly: false });
    try {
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

      // Simulate a concurrent modification from another connection.
      const other = new DatabaseSync(path);
      other.prepare('UPDATE items SET title = ? WHERE id = ?').run('Changed Concurrently', 1);
      other.close();

      // Stale update must fail with 409 ConflictFail carrying the fresh current row.
      let caught: unknown;
      try {
        await rw.updateRow({
          table: 'items',
          key: { id: 1 },
          original: upd.row!,
          changes: { title: 'My Stale Edit' },
        });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ConflictFail);
      expect((caught as ConflictFail).status).toBe(409);
      expect((caught as ConflictFail).current?.title).toBe('Changed Concurrently');

      // Stale delete must also fail with 409 ConflictFail and NOT delete the row.
      let delCaught: unknown;
      try {
        await rw.deleteRow({ table: 'items', key: { id: 1 }, original: upd.row! });
      } catch (e) {
        delCaught = e;
      }
      expect(delCaught).toBeInstanceOf(ConflictFail);
      expect((delCaught as ConflictFail).current?.title).toBe('Changed Concurrently');

      // Delete with up-to-date snapshot succeeds.
      const delOk = await rw.deleteRow({ table: 'items', key: { id: 1 }, original: (delCaught as ConflictFail).current! });
      expect(delOk.deleted).toBe(1);

      // Subsequent update on deleted row reports conflict with current: null.
      let goneCaught: unknown;
      try {
        await rw.updateRow({
          table: 'items',
          key: { id: 1 },
          original: (delCaught as ConflictFail).current!,
          changes: { title: 'Ghost' },
        });
      } catch (e) {
        goneCaught = e;
      }
      expect(goneCaught).toBeInstanceOf(ConflictFail);
      expect((goneCaught as ConflictFail).current).toBeNull();
    } finally {
      await rw.close();
    }
  });

  test('supports tables without explicit primary key via synthetic __rowid__', async () => {
    const path = tempSqlite(`
      CREATE TABLE notes (body TEXT);
      INSERT INTO notes VALUES ('alpha'), ('beta');
    `);
    const rw = new SqliteDriver(path, { readOnly: false });
    try {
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
    } finally {
      await rw.close();
    }
  });

  test('maps SQLITE_BUSY during BEGIN IMMEDIATE in updateRow and deleteRow to 503 busy', async () => {
    const path = tempSqlite(`
      CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT);
      INSERT INTO kv VALUES ('a', '1');
    `);
    const locker = new DatabaseSync(path);
    const rw = new SqliteDriver(path, { readOnly: false, timeoutMs: 1 });
    try {
      locker.exec('BEGIN IMMEDIATE');

      let updErr: unknown;
      try {
        await rw.updateRow({
          table: 'kv',
          key: { k: 'a' },
          original: { k: 'a', v: '1' },
          changes: { v: '2' },
        });
      } catch (e) {
        updErr = e;
      }
      expect(updErr).toBeInstanceOf(Fail);
      expect((updErr as Fail).code).toBe('busy');
      expect((updErr as Fail).status).toBe(503);

      let delErr: unknown;
      try {
        await rw.deleteRow({
          table: 'kv',
          key: { k: 'a' },
          original: { k: 'a', v: '1' },
        });
      } catch (e) {
        delErr = e;
      }
      expect(delErr).toBeInstanceOf(Fail);
      expect((delErr as Fail).code).toBe('busy');
      expect((delErr as Fail).status).toBe(503);
    } finally {
      try {
        locker.exec('ROLLBACK');
      } catch {
        // already rolled back
      }
      locker.close();
      await rw.close();
    }
  });
});

describe('PostgresDriver (mock pool)', () => {
  test('executes parameterized queries and handles optimistic 409 conflicts with rollback', async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    let updateRowCount = 1;
    const handleQuery = async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (sql.includes('FROM information_schema.tables') && sql.includes('table_name = $2')) {
        return { rows: [{ table_schema: 'public', table_name: 'accounts', table_type: 'BASE TABLE' }], rowCount: 1 };
      }
      if (sql.includes('FROM information_schema.tables')) {
        return { rows: [{ table_schema: 'public', table_name: 'accounts', table_type: 'BASE TABLE' }], rowCount: 1 };
      }
      if (sql.includes('FROM information_schema.columns')) {
        return {
          rows: [
            {
              table_schema: 'public',
              table_name: 'accounts',
              column_name: 'id',
              data_type: 'integer',
              is_nullable: 'NO',
              column_default: null,
              is_pk: true,
              pk_pos: 1,
            },
            {
              table_schema: 'public',
              table_name: 'accounts',
              column_name: 'balance',
              data_type: 'integer',
              is_nullable: 'NO',
              column_default: null,
              is_pk: false,
              pk_pos: 0,
            },
          ],
          rowCount: 2,
        };
      }
      if (sql.startsWith('SELECT COUNT(*)')) return { rows: [{ cnt: '1' }], rowCount: 1 };
      if (sql.startsWith('SELECT "id", "balance"')) return { rows: [{ id: 1, balance: 100 }], rowCount: 1 };
      if (sql.startsWith('INSERT INTO')) return { rows: [{ id: 2, balance: 50 }], rowCount: 1 };
      if (sql.startsWith('UPDATE')) {
        return updateRowCount ? { rows: [{ id: 1, balance: 150 }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      if (sql.startsWith('SELECT * FROM "public"."accounts" WHERE "id" = $1')) {
        return { rows: [{ id: 1, balance: 999 }], rowCount: 1 };
      }
      if (sql.startsWith('DELETE FROM')) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    };
    const client: PgClientLike = { query: handleQuery, release: () => {} };
    const pool: PgPoolLike = { query: handleQuery, connect: async () => client, end: async () => {} };

    const drv = new PostgresDriver(pool, { database: 'app', readOnly: false });
    const sc = await drv.schema();
    expect(sc.objects[0]?.name).toBe('accounts');

    const rows = await drv.queryRows({ schema: 'public', table: 'accounts', filters: [{ column: 'balance', op: 'gte', value: 10 }] });
    expect(rows.rows).toEqual([{ id: 1, balance: 100 }]);
    expect(queries.some((q) => q.sql.includes('"balance" >= $1') && q.params?.[0] === 10)).toBe(true);

    const ins = await drv.insertRow({ schema: 'public', table: 'accounts', values: { id: 2, balance: 50 } });
    expect(ins.row).toEqual({ id: 2, balance: 50 });

    updateRowCount = 0;
    let err: unknown;
    try {
      await drv.updateRow({
        schema: 'public',
        table: 'accounts',
        key: { id: 1 },
        original: { id: 1, balance: 100 },
        changes: { balance: 150 },
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConflictFail);
    expect((err as ConflictFail).current).toEqual({ id: 1, balance: 999 });
    expect(queries.some((q) => q.sql === 'ROLLBACK')).toBe(true);
    await drv.close();
  });
});

describe('MysqlDriver (mock pool)', () => {
  test('executes parameterized queries and detects optimistic conflicts', async () => {
    const executed: Array<{ sql: string; params?: unknown[] }> = [];
    let affected = 1;
    const handleExec = async (sql: string, params?: unknown[]): Promise<[unknown, unknown]> => {
      executed.push({ sql, params });
      if (sql.includes('FROM information_schema.TABLES')) {
        return [[{ TABLE_SCHEMA: 'shop', TABLE_NAME: 'orders', TABLE_TYPE: 'BASE TABLE' }], []];
      }
      if (sql.includes('FROM information_schema.COLUMNS')) {
        return [
          [
            {
              TABLE_SCHEMA: 'shop',
              TABLE_NAME: 'orders',
              COLUMN_NAME: 'id',
              DATA_TYPE: 'int',
              IS_NULLABLE: 'NO',
              COLUMN_DEFAULT: null,
              COLUMN_KEY: 'PRI',
            },
            {
              TABLE_SCHEMA: 'shop',
              TABLE_NAME: 'orders',
              COLUMN_NAME: 'status',
              DATA_TYPE: 'varchar',
              IS_NULLABLE: 'NO',
              COLUMN_DEFAULT: null,
              COLUMN_KEY: '',
            },
          ],
          [],
        ];
      }
      if (sql.startsWith('SELECT COUNT(*)')) return [[{ cnt: 1 }], []];
      if (sql.startsWith('SELECT `id`, `status`')) return [[{ id: 10, status: 'open' }], []];
      if (sql.startsWith('UPDATE')) return [{ affectedRows: affected }, []];
      if (sql.startsWith('SELECT * FROM `shop`.`orders`')) return [[{ id: 10, status: 'shipped' }], []];
      return [{ affectedRows: 1, insertId: 11 }, []];
    };
    let rolledBack = false;
    const conn: MysqlConnLike = {
      execute: handleExec,
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {
        rolledBack = true;
      },
      release: () => {},
    };
    const pool: MysqlPoolLike = { execute: handleExec, getConnection: async () => conn, end: async () => {} };

    const drv = new MysqlDriver(pool, { database: 'shop', readOnly: false });
    const rows = await drv.queryRows({ table: 'orders', filters: [{ column: 'status', op: 'eq', value: 'open' }] });
    expect(rows.rows).toEqual([{ id: 10, status: 'open' }]);
    expect(executed.some((e) => e.sql.includes('`status` = ?') && e.params?.[0] === 'open')).toBe(true);

    affected = 0;
    let err: unknown;
    try {
      await drv.updateRow({
        table: 'orders',
        key: { id: 10 },
        original: { id: 10, status: 'open' },
        changes: { status: 'cancelled' },
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConflictFail);
    expect((err as ConflictFail).current).toEqual({ id: 10, status: 'shipped' });
    expect(rolledBack).toBe(true);
    await drv.close();
  });
});

describe('MongoDriver (mock client)', () => {
  test('supports ObjectId round-trips, safe filtering and optimistic conflict detection', async () => {
    const oid = new ObjectId();
    const docs: Record<string, unknown>[] = [{ _id: oid, name: 'Alpha', v: 1 }];
    let lastUpdateFilter: Record<string, unknown> | undefined;

    const col = {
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
      findOne: async (filter: Record<string, unknown>) => {
        const wanted = (filter._id as { $eq?: unknown })?.$eq;
        return docs.find((d) => String(d._id) === String(wanted)) ?? null;
      },
      countDocuments: async () => docs.length,
      insertOne: async (doc: Record<string, unknown>) => {
        const id = doc._id ?? new ObjectId();
        docs.push({ _id: id, ...doc });
        return { insertedId: id };
      },
      updateOne: async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
        lastUpdateFilter = filter;
        // Simulate concurrent change when original v !== current v.
        const clauses = (filter.$and as Record<string, unknown>[]) ?? [filter];
        const origV = clauses.find((c) => 'v' in c)?.v as { $eq?: unknown } | undefined;
        if (origV && origV.$eq !== docs[0]!.v) return { matchedCount: 0, modifiedCount: 0 };
        Object.assign(docs[0]!, (update.$set as Record<string, unknown>) ?? {});
        return { matchedCount: 1, modifiedCount: 1 };
      },
      deleteOne: async () => ({ deletedCount: 1 }),
    };
    const client: MongoClientLike = {
      db: () => ({
        command: async () => ({ ok: 1 }),
        listCollections: () => ({ toArray: async () => [{ name: 'widgets' }] }),
        collection: () => col,
      }),
      close: async () => {},
    };

    const drv = new MongoDriver(client, { database: 'mydb', readOnly: false });
    const sc = await drv.schema();
    expect(sc.objects[0]?.kind).toBe('collection');

    const res = await drv.queryRows({ table: 'widgets' });
    expect(res.rows[0]!._id).toEqual({ $oid: oid.toHexString() });

    // Update succeeds with matching original snapshot.
    const upd = await drv.updateRow({
      table: 'widgets',
      key: { _id: { $oid: oid.toHexString() } },
      original: { _id: { $oid: oid.toHexString() }, name: 'Alpha', v: 1 },
      changes: { name: 'Alpha2', v: 2 },
    });
    expect(upd.row?.name).toBe('Alpha2');
    expect(lastUpdateFilter).toBeDefined();

    // Stale original v: 1 fails with 409 ConflictFail carrying current doc.
    let err: unknown;
    try {
      await drv.updateRow({
        table: 'widgets',
        key: { _id: { $oid: oid.toHexString() } },
        original: { _id: { $oid: oid.toHexString() }, v: 1 },
        changes: { name: 'Stale' },
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConflictFail);
    expect((err as ConflictFail).current?.v).toBe(2);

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
      'failed mongodb://***@db.internal:27017/app',
    );
    await drv.close();
  });
});
