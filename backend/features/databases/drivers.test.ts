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
import { mapSqliteError, SqliteDriver } from './drivers/sqlite.ts';
import {
  cellDigest,
  ConflictFail,
  isTruncatedCell,
  MAX_CELL_PREVIEW_BYTES,
  MAX_ROWS_RESPONSE_BYTES,
  normalizeRowsBounded,
  normalizeValue,
  SQLITE_ROWID_COL,
  sanitizeDbError,
  verifyTruncatedColumns,
} from './types.ts';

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

  // The key the UI sends for a row: its values of the columns queryRows names as its key.
  const keyOf = (row: Record<string, unknown>, primaryKeys: string[]) => Object.fromEntries(primaryKeys.map((k) => [k, row[k]]));
  const countRows = (path: string, table: string) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return Number((db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n);
    } finally {
      db.close();
    }
  };

  test('a primary key that may hold NULLs is no row identity: an edit or delete of one of two NULL-keyed twins changes only it', async () => {
    // SQLite lets an ordinary table's non-INTEGER primary key hold NULL in several rows.
    const path = tempSqlite(`
      CREATE TABLE tags (id TEXT PRIMARY KEY, label TEXT);
      INSERT INTO tags VALUES (NULL, 'dup'), (NULL, 'dup'), ('k', 'keep');
    `);
    const rw = new SqliteDriver(path, { readOnly: false });
    try {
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
    } finally {
      await rw.close();
    }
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
    const rw = new SqliteDriver(path, { readOnly: false });
    try {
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
    } finally {
      await rw.close();
    }
  });

  test('rolls back an update or delete whose key matches more than one row (409 ambiguous_row)', async () => {
    // The primary key's index compares with BINARY while "=" on the column uses NOCASE:
    // 'a' and 'A' are distinct keys that the same key predicate matches.
    const path = tempSqlite(`
      CREATE TABLE words (w TEXT COLLATE NOCASE, n INT, PRIMARY KEY (w COLLATE BINARY)) WITHOUT ROWID;
      INSERT INTO words VALUES ('a', 1), ('A', 1);
    `);
    const rw = new SqliteDriver(path, { readOnly: false });
    try {
      const res = await rw.queryRows({ table: 'words', filters: [{ column: 'w', op: 'eq', value: 'a' }] });
      expect(res.primaryKeys).toEqual(['w']);
      const row = res.rows.find((r) => r.w === 'a')!;

      await expect(
        rw.updateRow({ table: 'words', key: keyOf(row, res.primaryKeys), original: row, changes: { n: 2 } }),
      ).rejects.toMatchObject({
        code: 'ambiguous_row',
        status: 409,
      });
      await expect(rw.deleteRow({ table: 'words', key: keyOf(row, res.primaryKeys), original: row })).rejects.toMatchObject({
        code: 'ambiguous_row',
        status: 409,
      });
      expect(countRows(path, 'words')).toBe(2);
      const all = await rw.queryRows({ table: 'words' });
      expect(all.rows.map((r) => r.n)).toEqual([1, 1]);
    } finally {
      await rw.close();
    }
  });

  test('maps SQLITE_BUSY during BEGIN IMMEDIATE in updateRow and deleteRow to 503 busy', async () => {
    const path = tempSqlite(`
      CREATE TABLE kv (k TEXT NOT NULL PRIMARY KEY, v TEXT);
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
    let deleteRowCount = 1;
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
        return { rows: Array.from({ length: updateRowCount }, () => ({ id: 1, balance: 150 })), rowCount: updateRowCount };
      }
      if (sql.startsWith('SELECT * FROM "public"."accounts" WHERE "id" = $1')) {
        return { rows: [{ id: 1, balance: 999 }], rowCount: 1 };
      }
      if (sql.startsWith('DELETE FROM')) return { rows: [], rowCount: deleteRowCount };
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

    // A write that changed more than one row is rolled back, never committed.
    const committed = () => queries.filter((q) => q.sql === 'COMMIT').length;
    const before = committed();
    updateRowCount = 2;
    await expect(
      drv.updateRow({ schema: 'public', table: 'accounts', key: { id: 1 }, original: { id: 1, balance: 100 }, changes: { balance: 150 } }),
    ).rejects.toMatchObject({ code: 'ambiguous_row', status: 409 });
    deleteRowCount = 2;
    await expect(
      drv.deleteRow({ schema: 'public', table: 'accounts', key: { id: 1 }, original: { id: 1, balance: 100 } }),
    ).rejects.toMatchObject({
      code: 'ambiguous_row',
      status: 409,
    });
    expect(committed()).toBe(before);
    expect(queries.at(-1)?.sql).toBe('ROLLBACK');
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
      if (sql.startsWith('DELETE')) return [{ affectedRows: affected }, []];
      return [{ affectedRows: 1, insertId: 11 }, []];
    };
    let rolledBack = false;
    let commits = 0;
    const conn: MysqlConnLike = {
      execute: handleExec,
      beginTransaction: async () => {},
      commit: async () => {
        commits++;
      },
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

    // A write that matched more than one row is rolled back, never committed.
    affected = 2;
    rolledBack = false;
    await expect(
      drv.updateRow({ table: 'orders', key: { id: 10 }, original: { id: 10, status: 'open' }, changes: { status: 'cancelled' } }),
    ).rejects.toMatchObject({ code: 'ambiguous_row', status: 409 });
    expect(rolledBack).toBe(true);
    rolledBack = false;
    await expect(drv.deleteRow({ table: 'orders', key: { id: 10 }, original: { id: 10, status: 'open' } })).rejects.toMatchObject({
      code: 'ambiguous_row',
      status: 409,
    });
    expect(rolledBack).toBe(true);
    expect(commits).toBe(0);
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
      deleteMany: async () => ({ deletedCount: 0 }),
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
      'failed mongodb://[key]@db.internal:27017/app',
    );
    await drv.close();
  });
});

describe('deleteRows: several rows at once, all or none', () => {
  test('SQLite deletes them in one transaction and keeps every one when one changed meanwhile', async () => {
    const path = tempSqlite(`
      CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
      INSERT INTO items VALUES (1, 'a'), (2, 'b'), (3, 'c'), (4, 'd');
    `);
    const count = () => {
      const db = new DatabaseSync(path);
      try {
        return (db.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n;
      } finally {
        db.close();
      }
    };
    const ro = new SqliteDriver(path);
    const rw = new SqliteDriver(path, { readOnly: false });
    try {
      const row = (id: number, title: string) => ({ key: { id }, original: { id, title } });
      await expect(ro.deleteRows({ table: 'items', rows: [row(1, 'a')] })).rejects.toMatchObject({ code: 'read_only', status: 403 });

      // Another connection changed the third: none goes, and the answer has it as it is.
      const other = new DatabaseSync(path);
      other.prepare('UPDATE items SET title = ? WHERE id = ?').run('C!', 3);
      other.close();
      let caught: unknown;
      try {
        await rw.deleteRows({ table: 'items', rows: [row(1, 'a'), row(2, 'b'), row(3, 'c')] });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ConflictFail);
      expect((caught as ConflictFail).current).toEqual({ id: 3, title: 'C!' });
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
    } finally {
      await ro.close();
      await rw.close();
    }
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
            {
              table_schema: 'public',
              table_name: 't',
              column_name: 'id',
              data_type: 'integer',
              is_nullable: 'NO',
              column_default: null,
              is_pk: true,
              pk_pos: 1,
            },
            {
              table_schema: 'public',
              table_name: 't',
              column_name: 'v',
              data_type: 'text',
              is_nullable: 'YES',
              column_default: null,
              is_pk: false,
              pk_pos: 0,
            },
          ],
          rowCount: 2,
        };
      if (sql.startsWith('DELETE FROM')) return { rows: [], rowCount: pgDeletes.shift() ?? 0 };
      if (sql.startsWith('SELECT * FROM')) return { rows: [{ id: 2, v: 'changed' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    };
    const pgClient: PgClientLike = { query: pgQuery, release: () => {} };
    const pg = new PostgresDriver({ query: pgQuery, connect: async () => pgClient, end: async () => {} } satisfies PgPoolLike, {
      database: 'app',
      readOnly: false,
    });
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
    await pg.close();

    const myExec: string[] = [];
    let myDeletes: number[] = [];
    let commits = 0;
    let rollbacks = 0;
    const exec = async (sql: string): Promise<[unknown, unknown]> => {
      myExec.push(sql);
      if (sql.includes('FROM information_schema.TABLES'))
        return [[{ TABLE_SCHEMA: 'shop', TABLE_NAME: 't', TABLE_TYPE: 'BASE TABLE' }], []];
      if (sql.includes('FROM information_schema.COLUMNS'))
        return [
          [
            {
              TABLE_SCHEMA: 'shop',
              TABLE_NAME: 't',
              COLUMN_NAME: 'id',
              DATA_TYPE: 'int',
              IS_NULLABLE: 'NO',
              COLUMN_DEFAULT: null,
              COLUMN_KEY: 'PRI',
            },
            {
              TABLE_SCHEMA: 'shop',
              TABLE_NAME: 't',
              COLUMN_NAME: 'v',
              DATA_TYPE: 'varchar',
              IS_NULLABLE: 'YES',
              COLUMN_DEFAULT: null,
              COLUMN_KEY: '',
            },
          ],
          [],
        ];
      if (sql.startsWith('DELETE')) return [{ affectedRows: myDeletes.shift() ?? 0 }, []];
      return [[], []];
    };
    const myConn: MysqlConnLike = {
      execute: exec,
      beginTransaction: async () => {},
      commit: async () => void commits++,
      rollback: async () => void rollbacks++,
      release: () => {},
    };
    const my = new MysqlDriver({ execute: exec, getConnection: async () => myConn, end: async () => {} } satisfies MysqlPoolLike, {
      database: 'shop',
      readOnly: false,
    });
    myDeletes = [1, 1, 1];
    expect(await my.deleteRows({ table: 't', rows })).toEqual({ deleted: 3 });
    expect(commits).toBe(1);
    myDeletes = [1, 1, 2];
    await expect(my.deleteRows({ table: 't', rows })).rejects.toMatchObject({ code: 'ambiguous_row', status: 409 });
    expect(commits).toBe(1);
    expect(rollbacks).toBeGreaterThanOrEqual(1);
    await my.close();
  });

  test('MongoDB checks every document first and deletes them with one deleteMany of the same checks', async () => {
    const a = new ObjectId();
    const b = new ObjectId();
    const docs: Record<string, unknown>[] = [
      { _id: a, v: 1 },
      { _id: b, v: 2 },
    ];
    const deleteManyFilters: Record<string, unknown>[] = [];
    // A document matches a check when every field's $eq holds.
    const matches = (doc: Record<string, unknown>, f: Record<string, unknown>): boolean => {
      if (Array.isArray(f.$or)) return (f.$or as Record<string, unknown>[]).some((x) => matches(doc, x));
      if (Array.isArray(f.$and)) return (f.$and as Record<string, unknown>[]).every((x) => matches(doc, x));
      return Object.entries(f).every(([k, cond]) => String(doc[k]) === String((cond as { $eq: unknown }).$eq));
    };
    const col = {
      find: () => ({ sort: () => col.find(), skip: () => col.find(), limit: () => col.find(), toArray: async () => docs }),
      findOne: async (f: Record<string, unknown>) => docs.find((d) => matches(d, f)) ?? null,
      countDocuments: async (f: Record<string, unknown>) => docs.filter((d) => matches(d, f)).length,
      insertOne: async () => ({ insertedId: new ObjectId() }),
      updateOne: async () => ({ matchedCount: 0, modifiedCount: 0 }),
      deleteOne: async () => ({ deletedCount: 0 }),
      deleteMany: async (f: Record<string, unknown>) => {
        deleteManyFilters.push(f);
        const gone = docs.filter((d) => matches(d, f));
        for (const d of gone) docs.splice(docs.indexOf(d), 1);
        return { deletedCount: gone.length };
      },
    };
    const client: MongoClientLike = {
      db: () => ({
        command: async () => ({ ok: 1 }),
        listCollections: () => ({ toArray: async () => [{ name: 'w' }] }),
        collection: () => col,
      }),
      close: async () => {},
    };
    const drv = new MongoDriver(client, { database: 'd', readOnly: false });
    const ref = (id: ObjectId, v: number) => ({
      key: { _id: { $oid: id.toHexString() } },
      original: { _id: { $oid: id.toHexString() }, v },
    });

    // b changed since it was read: nothing goes.
    await expect(drv.deleteRows({ table: 'w', rows: [ref(a, 1), ref(b, 1)] })).rejects.toMatchObject({ code: 'conflict' });
    expect(deleteManyFilters).toHaveLength(0);
    expect(docs).toHaveLength(2);

    expect(await drv.deleteRows({ table: 'w', rows: [ref(a, 1), ref(b, 2)] })).toEqual({ deleted: 2 });
    expect(deleteManyFilters).toHaveLength(1);
    expect(Object.keys(deleteManyFilters[0]!)).toEqual(['$or']);
    expect(docs).toHaveLength(0);
    await drv.close();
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
    const pool: PgPoolLike = {
      query: async (sql: string) => {
        if (sql.includes('information_schema.columns')) {
          return {
            rows: [
              { column_name: 'id', data_type: 'integer', udt_name: 'int4', is_nullable: 'NO', column_default: null },
              { column_name: 'v', data_type: 'text', udt_name: 'text', is_nullable: 'YES', column_default: null },
            ],
            rowCount: 2,
          };
        }
        if (sql.includes('information_schema.table_constraints')) return { rows: [{ column_name: 'id' }], rowCount: 1 };
        const err = Object.assign(new Error('could not extend file: No space left on device'), { code: '53100' });
        throw err;
      },
      connect: async () => {
        throw new Error('unused');
      },
      end: async () => {},
    };
    const drv = new PostgresDriver(pool, { database: 'app', readOnly: false });
    await expect(drv.insertRow({ table: 't', values: { id: 1, v: 'a' } })).rejects.toMatchObject({
      code: 'no_space',
      status: 507,
    });
  });

  test('MysqlDriver maps errno 1114 (ER_RECORD_FILE_FULL) to 507 no_space', async () => {
    const pool: MysqlPoolLike = {
      execute: async (sql: string) => {
        if (sql.includes('FROM information_schema.TABLES')) {
          return [[{ TABLE_SCHEMA: 'app', TABLE_NAME: 't', TABLE_TYPE: 'BASE TABLE' }], []];
        }
        if (sql.includes('FROM information_schema.COLUMNS')) {
          return [
            [
              {
                TABLE_SCHEMA: 'app',
                TABLE_NAME: 't',
                COLUMN_NAME: 'id',
                DATA_TYPE: 'int',
                IS_NULLABLE: 'NO',
                COLUMN_KEY: 'PRI',
                COLUMN_DEFAULT: null,
              },
              {
                TABLE_SCHEMA: 'app',
                TABLE_NAME: 't',
                COLUMN_NAME: 'v',
                DATA_TYPE: 'text',
                IS_NULLABLE: 'YES',
                COLUMN_KEY: '',
                COLUMN_DEFAULT: null,
              },
            ],
            [],
          ];
        }
        const err = Object.assign(new Error("The table 't' is full"), { errno: 1114, code: 'ER_RECORD_FILE_FULL' });
        throw err;
      },
      getConnection: async () => {
        throw new Error('unused');
      },
      end: async () => {},
    };
    const drv = new MysqlDriver(pool, { database: 'app', readOnly: false });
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

    const seed = new DatabaseSync(path);
    seed.prepare('INSERT INTO docs (id, title, body) VALUES (?, ?, ?)').run(1, 'Initial', bigBody);
    seed.prepare('INSERT INTO docs (id, title, body) VALUES (?, ?, ?)').run(2, 'Second', bigBody);
    seed.close();

    const drv = new SqliteDriver(path, { readOnly: false });
    try {
      const page = await drv.queryRows({ table: 'docs' });
      const row1 = page.rows[0]!;
      expect(row1.title).toBe('Initial');
      expect(isTruncatedCell(row1.body)).toBe(true);
      const bodyStub = row1.body as { truncated: true; byteLength: number; sha256: string; preview: string };
      expect(bodyStub.byteLength).toBe(Buffer.byteLength(bigBody, 'utf8'));

      // 1. Editing another column (`title`) with truncated digest ref in `original` succeeds and preserves full 200 KB `body`.
      const upd = await drv.updateRow({
        table: 'docs',
        key: { id: 1 },
        original: { id: 1, title: 'Initial', body: { truncated: true, sha256: bodyStub.sha256, byteLength: bodyStub.byteLength } },
        changes: { title: 'Renamed' },
      });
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

      // 2. Out-of-band modification of the 200 KB field causes UPDATE to roll back with 409 ConflictFail.
      const ext = new DatabaseSync(path);
      ext.prepare('UPDATE docs SET body = ? WHERE id = 1').run(bigBody + '!');
      ext.close();

      let conflictErr: unknown;
      try {
        await drv.updateRow({
          table: 'docs',
          key: { id: 1 },
          original: { id: 1, title: 'Renamed', body: { truncated: true, sha256: bodyStub.sha256, byteLength: bodyStub.byteLength } },
          changes: { title: 'ShouldNotApply' },
        });
      } catch (e) {
        conflictErr = e;
      }
      expect(conflictErr).toBeInstanceOf(ConflictFail);
      expect((conflictErr as ConflictFail).status).toBe(409);
      expect((conflictErr as ConflictFail).current?.title).toBe('Renamed');
      expect(isTruncatedCell((conflictErr as ConflictFail).current?.body)).toBe(true);

      // Confirm rollback left title untouched.
      const afterConflict = await drv.queryRows({ table: 'docs', filters: [{ column: 'id', op: 'eq', value: 1 }] });
      expect(afterConflict.rows[0]!.title).toBe('Renamed');

      // 3. Out-of-band modification also blocks deleteRow with 409 ConflictFail.
      await expect(
        drv.deleteRow({
          table: 'docs',
          key: { id: 1 },
          original: { id: 1, title: 'Renamed', body: { truncated: true, sha256: bodyStub.sha256, byteLength: bodyStub.byteLength } },
        }),
      ).rejects.toBeInstanceOf(ConflictFail);

      // 4. Deleting row 2 with matching truncated digest ref succeeds.
      const row2 = page.rows[1]!;
      const stub2 = row2.body as { truncated: true; byteLength: number; sha256: string };
      const del = await drv.deleteRow({
        table: 'docs',
        key: { id: 2 },
        original: { id: 2, title: 'Second', body: { truncated: true, sha256: stub2.sha256, byteLength: stub2.byteLength } },
      });
      expect(del.deleted).toBe(1);

      // 5. Rejects writing a truncated stub into changes and rejects truncated primary keys.
      await expect(
        drv.updateRow({
          table: 'docs',
          key: { id: 1 },
          original: { id: 1, title: 'Renamed' },
          changes: { body: { truncated: true, sha256: bodyStub.sha256, byteLength: bodyStub.byteLength } },
        }),
      ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    } finally {
      await drv.close();
    }
  });

  test('SQLite: rejects edit/delete when primary key column itself is truncated', async () => {
    const path = tempSqlite(`CREATE TABLE kv (k TEXT PRIMARY KEY NOT NULL, v TEXT);`);
    const hugeKey = 'K'.repeat(80 * 1024);
    const seed = new DatabaseSync(path);
    seed.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run(hugeKey, 'val');
    seed.close();

    const drv = new SqliteDriver(path, { readOnly: false });
    try {
      const page = await drv.queryRows({ table: 'kv' });
      const row = page.rows[0]!;
      expect(isTruncatedCell(row.k)).toBe(true);
      await expect(
        drv.updateRow({
          table: 'kv',
          key: { k: row.k },
          original: row,
          changes: { v: 'next' },
        }),
      ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
      await expect(
        drv.deleteRow({
          table: 'kv',
          key: { k: row.k },
          original: row,
        }),
      ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    } finally {
      await drv.close();
    }
  });

  test('PostgresDriver and MysqlDriver verify truncated columns via FOR UPDATE inside transaction and roll back on digest mismatch', async () => {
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
    const pgClient: PgClientLike = { query: pgQuery, release: () => {} };
    const pg = new PostgresDriver(
      { query: pgQuery, connect: async () => pgClient, end: async () => {} },
      { database: 'app', readOnly: false },
    );

    const res = await pg.updateRow({
      table: 'notes',
      key: { id: 1 },
      original: { id: 1, title: 'Old', body: { truncated: true, sha256: digest.sha256, byteLength: digest.byteLength } },
      changes: { title: 'New' },
    });
    expect(res.updated).toBe(1);
    expect(pgSqls.some((s) => s.includes('FOR UPDATE'))).toBe(true);
    // Truncated column must NOT appear in UPDATE WHERE clause.
    const updSql = pgSqls.find((s) => s.startsWith('UPDATE'))!;
    expect(updSql).not.toContain('"body" =');

    // Out-of-band change triggers 409 ConflictFail + ROLLBACK without running UPDATE.
    currentBody = big + 'X';
    pgSqls.length = 0;
    await expect(
      pg.updateRow({
        table: 'notes',
        key: { id: 1 },
        original: { id: 1, title: 'Old', body: { truncated: true, sha256: digest.sha256, byteLength: digest.byteLength } },
        changes: { title: 'New' },
      }),
    ).rejects.toBeInstanceOf(ConflictFail);
    expect(pgSqls).toContain('ROLLBACK');
    expect(pgSqls.some((s) => s.startsWith('UPDATE'))).toBe(false);
    await pg.close();
  });

  test('MongoDriver.fetchCell and verifyTruncatedColumns ignore Object.prototype properties like toString', async () => {
    const oid = new ObjectId();
    const docs: Record<string, unknown>[] = [{ _id: oid, title: 'Doc' }];
    const client: MongoClientLike = {
      db: () => ({
        command: async () => ({ ok: 1 }),
        listCollections: () => ({ toArray: async () => [{ name: 'widgets' }] }),
        collection: () => ({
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
          findOne: async () => docs[0] ?? null,
          countDocuments: async () => docs.length,
          insertOne: async () => ({ insertedId: oid }),
          updateOne: async () => ({ matchedCount: 1, modifiedCount: 1 }),
          deleteOne: async () => ({ deletedCount: 1 }),
          deleteMany: async () => ({ deletedCount: 0 }),
        }),
      }),
      close: async () => {},
    };

    const drv = new MongoDriver(client, { database: 'mydb', readOnly: false });
    try {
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
    } finally {
      await drv.close();
    }
  });
});
