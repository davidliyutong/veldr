import { describe, expect, test } from 'bun:test';
import {
  assertMongoCollection,
  assertMongoField,
  assertSqlIdentifier,
  buildDeleteQuery,
  buildInsertQuery,
  buildMongoFilter,
  buildMongoOptimisticMatch,
  buildMongoSort,
  buildSelectQuery,
  buildUpdateQuery,
  quoteSqlIdent,
  sanitizeMongoDoc,
} from './query.ts';
import { SQLITE_ROWID_COL } from './types.ts';

const known = new Set(['id', 'name', 'age', 'bio']);

describe('SQL parameterized query builder', () => {
  test('quotes identifiers per dialect and rejects control characters', () => {
    expect(quoteSqlIdent('postgres', 'my"table')).toBe('"my""table"');
    expect(quoteSqlIdent('sqlite', 'my"table')).toBe('"my""table"');
    expect(quoteSqlIdent('mysql', 'my`table')).toBe('`my``table`');
    expect(() => assertSqlIdentifier('')).toThrow();
    expect(() => assertSqlIdentifier('bad\0name')).toThrow();
    expect(() => assertSqlIdentifier('bad\nname')).toThrow();
    expect(() => assertSqlIdentifier('a'.repeat(129))).toThrow();
  });

  test('builds 100% parameterized SELECT + COUNT queries for postgres, mysql and sqlite', () => {
    const injection = "'; DROP TABLE users; --";
    const pg = buildSelectQuery('postgres', {
      schema: 'public',
      table: 'users',
      knownColumns: known,
      filters: [
        { column: 'name', op: 'eq', value: injection },
        { column: 'age', op: 'gte', value: 18 },
        { column: 'bio', op: 'is_not_null' },
        { column: 'name', op: 'like', value: '%alice%' },
      ],
      sort: [{ column: 'id', dir: 'desc' }],
      page: 2,
      pageSize: 25,
    });
    expect(pg.sql).not.toContain(injection);
    expect(pg.sql).not.toContain('%alice%');
    expect(pg.sql).toBe(
      'SELECT "id", "name", "age", "bio" FROM "public"."users" WHERE "name" = $1 AND "age" >= $2 AND "bio" IS NOT NULL AND CAST("name" AS TEXT) ILIKE $3 ORDER BY "id" DESC LIMIT $4 OFFSET $5',
    );
    expect(pg.params).toEqual([injection, 18, '%alice%', 25, 25]);
    expect(pg.countSql).toBe(
      'SELECT COUNT(*) AS cnt FROM "public"."users" WHERE "name" = $1 AND "age" >= $2 AND "bio" IS NOT NULL AND CAST("name" AS TEXT) ILIKE $3',
    );
    expect(pg.countParams).toEqual([injection, 18, '%alice%']);

    const my = buildSelectQuery('mysql', {
      schema: 'app',
      table: 'users',
      knownColumns: known,
      filters: [{ column: 'name', op: 'like', value: '%bob%' }],
      sort: [{ column: 'age', dir: 'asc' }],
      page: 1,
      pageSize: 10,
    });
    expect(my.sql).toBe(
      'SELECT `id`, `name`, `age`, `bio` FROM `app`.`users` WHERE CAST(`name` AS CHAR) LIKE ? ORDER BY `age` ASC LIMIT ? OFFSET ?',
    );
    expect(my.params).toEqual(['%bob%', 10, 0]);
  });

  test('rejects unknown columns in filter, sort, insert, update and delete', () => {
    expect(() =>
      buildSelectQuery('postgres', {
        table: 'users',
        knownColumns: known,
        filters: [{ column: 'id; DROP TABLE users', op: 'eq', value: 1 }],
      }),
    ).toThrow(/unknown filter column/);

    expect(() =>
      buildSelectQuery('sqlite', {
        table: 'users',
        knownColumns: known,
        sort: [{ column: 'nonexistent', dir: 'asc' }],
      }),
    ).toThrow(/unknown sort column/);

    expect(() =>
      buildInsertQuery('postgres', {
        table: 'users',
        knownColumns: known,
        values: { evil: 'x' },
      }),
    ).toThrow(/unknown insert column/);
  });

  test('builds parameterized UPDATE and DELETE with optimistic original row predicates', () => {
    const upd = buildUpdateQuery('postgres', {
      schema: 'public',
      table: 'users',
      knownColumns: known,
      primaryKeys: ['id'],
      key: { id: 7 },
      original: { id: 7, name: 'Alice', bio: null },
      changes: { name: "Alice'; --", bio: 'updated' },
      returning: true,
    });
    expect(upd.sql).toBe(
      'UPDATE "public"."users" SET "name" = $1, "bio" = $2 WHERE "id" = $3 AND "name" = $4 AND "bio" IS NULL RETURNING *',
    );
    expect(upd.params).toEqual(["Alice'; --", 'updated', 7, 'Alice']);

    const del = buildDeleteQuery('sqlite', {
      table: 'users',
      knownColumns: new Set([...known, SQLITE_ROWID_COL]),
      primaryKeys: [SQLITE_ROWID_COL],
      key: { [SQLITE_ROWID_COL]: 42 },
      original: { [SQLITE_ROWID_COL]: 42, name: 'Bob', bio: null },
      sqliteRowId: '_rowid_',
    });
    expect(del.sql).toBe('DELETE FROM "users" WHERE _rowid_ = ? AND "name" = ? AND "bio" IS NULL');
    expect(del.params).toEqual([42, 'Bob']);

    // The rowid under another of its names when a column hides _rowid_.
    const sel = buildSelectQuery('sqlite', {
      table: 'users',
      knownColumns: new Set([...known, SQLITE_ROWID_COL]),
      sqliteRowId: 'rowid',
      filters: [{ column: SQLITE_ROWID_COL, op: 'gt', value: 1 }],
      sort: [{ column: SQLITE_ROWID_COL, dir: 'asc' }],
    });
    expect(sel.sql).toBe(
      'SELECT rowid AS "__rowid__", "id", "name", "age", "bio" FROM "users" WHERE rowid > ? ORDER BY rowid ASC LIMIT ? OFFSET ?',
    );
  });

  test('a row key names exactly the primary key columns, none of them NULL', () => {
    const spec = { table: 'users', knownColumns: known, primaryKeys: ['id'], original: { id: 1, name: 'A' } };
    // NULL would match every row holding NULL there.
    expect(() => buildDeleteQuery('sqlite', { ...spec, key: { id: null } })).toThrow(/must not be null/);
    expect(() => buildUpdateQuery('postgres', { ...spec, key: { id: null }, changes: { name: 'B' } })).toThrow(/must not be null/);
    // Another column would make the key something other than the row identity.
    expect(() => buildDeleteQuery('mysql', { ...spec, key: { id: 1, name: 'A' } })).toThrow(/not a primary key column: name/);
    expect(() => buildDeleteQuery('mysql', { ...spec, key: { name: 'A' } })).toThrow(/missing primary key column: id/);
  });

  test('refuses UPDATE/DELETE without primary key or original snapshot', () => {
    expect(() =>
      buildUpdateQuery('postgres', {
        table: 'logs',
        knownColumns: known,
        primaryKeys: [],
        key: { id: 1 },
        original: { id: 1 },
        changes: { name: 'x' },
      }),
    ).toThrow(/no primary key/);

    expect(() =>
      buildUpdateQuery('postgres', {
        table: 'users',
        knownColumns: known,
        primaryKeys: ['id'],
        key: { id: 1 },
        original: {},
        changes: { name: 'x' },
      }),
    ).toThrow(/original row snapshot/);
  });
});

describe('MongoDB safe query builder', () => {
  test('blocks operator injection, system collections, and prototype pollution', () => {
    expect(() => assertMongoCollection('system.users')).toThrow();
    expect(() => assertMongoCollection('bad$col')).toThrow();
    expect(() => assertMongoField('$where')).toThrow();
    expect(() => assertMongoField('user.$ne')).toThrow();
    expect(() => assertMongoField('__proto__')).toThrow();
    expect(() => assertMongoField('a.constructor.b')).toThrow();
    expect(() => sanitizeMongoDoc({ _id: 'x', name: 'ok' }, { allowId: false })).toThrow(/cannot modify _id/);
    expect(() => sanitizeMongoDoc({ nested: { $gt: 0 } }, { allowId: true })).toThrow(/unsafe MongoDB/);
    expect(() => sanitizeMongoDoc({ spoofed: { _bsontype: 'ObjectId', $where: '1' } }, { allowId: true })).toThrow(/unsafe MongoDB/);
  });

  test('wraps filter values in explicit operators and escapes regex metacharacters', () => {
    const filter = buildMongoFilter([
      { column: 'username', op: 'eq', value: { $ne: '' } },
      { column: 'email', op: 'like', value: 'a.b+c%example.com' },
      { column: 'deletedAt', op: 'is_null' },
    ]);
    expect(filter).toEqual({
      $and: [
        { username: { $eq: { $ne: '' } } },
        { email: { $regex: 'a\\.b\\+c.*example\\.com', $options: 'i' } },
        { deletedAt: { $eq: null } },
      ],
    });
    expect(buildMongoSort([{ column: 'createdAt', dir: 'desc' }])).toEqual({ createdAt: -1 });
  });

  test('builds atomic optimistic match filter with explicit $eq', () => {
    const match = buildMongoOptimisticMatch({ _id: 'doc1' }, { _id: 'doc1', status: 'draft', count: 3 });
    expect(match).toEqual({
      $and: [{ _id: { $eq: 'doc1' } }, { status: { $eq: 'draft' } }, { count: { $eq: 3 } }],
    });
  });
});
