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
} from '../../shared/query.ts';
import { SQLITE_ROWID_COL } from '../../shared/types.ts';

const known = new Set(['id', 'name', 'age', 'bio']);
const users = { table: 'users', knownColumns: known };
const identity = { ...users, primaryKeys: ['id'], key: { id: 1 }, original: { id: 1, name: 'A' } };

describe('SQL parameterized query builder', () => {
  test('quotes identifiers per dialect and rejects control characters', () => {
    expect(quoteSqlIdent('postgres', 'my"table')).toBe('"my""table"');
    expect(quoteSqlIdent('sqlite', 'my"table')).toBe('"my""table"');
    expect(quoteSqlIdent('mysql', 'my`table')).toBe('`my``table`');
    for (const value of ['', 'bad\0name', 'bad\nname', 'a'.repeat(129)]) expect(() => assertSqlIdentifier(value)).toThrow();
  });

  test('binds SELECT and COUNT parameters separately from pagination', () => {
    const injection = "'; DROP TABLE users; --";
    const pg = buildSelectQuery('postgres', {
      schema: 'public',
      ...users,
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
      ...users,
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
    const filters = [{ column: 'id; DROP TABLE users', op: 'eq', value: 1 }] as const;
    const sort = [{ column: 'nonexistent', dir: 'asc' }] as const;
    const values = { evil: 'x' };
    expect(() => buildSelectQuery('postgres', { ...users, filters: [...filters] })).toThrow(/unknown filter column/);
    expect(() => buildSelectQuery('sqlite', { ...users, sort: [...sort] })).toThrow(/unknown sort column/);
    expect(() => buildInsertQuery('postgres', { ...users, values })).toThrow(/unknown insert column/);
    expect(() => buildUpdateQuery('postgres', { ...identity, changes: values })).toThrow(/unknown update column/);
    expect(() => buildDeleteQuery('sqlite', { ...identity, original: values })).toThrow(/unknown original column/);
  });

  test('builds parameterized UPDATE and DELETE with optimistic original row predicates', () => {
    const upd = buildUpdateQuery('postgres', {
      schema: 'public',
      ...users,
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
    expect(del.sql).toBe('DELETE FROM "users" WHERE _rowid_ = ? AND "name" COLLATE BINARY = ? AND "bio" IS NULL');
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

  test('emits only changed columns in SET while keeping untouched columns in WHERE across postgres, mysql, and sqlite', () => {
    const spec = {
      ...users,
      primaryKeys: ['id'],
      key: { id: 7 },
      original: { id: 7, name: 'Alice', age: 30, bio: 'unchanged' },
      changes: { name: 'Alicia' },
    };
    const pg = buildUpdateQuery('postgres', { schema: 'public', ...spec });
    expect(pg.sql).toBe('UPDATE "public"."users" SET "name" = $1 WHERE "id" = $2 AND "name" = $3 AND "age" = $4 AND "bio" = $5');
    expect(pg.params).toEqual(['Alicia', 7, 'Alice', 30, 'unchanged']);

    const my = buildUpdateQuery('mysql', { schema: 'app', ...spec });
    expect(my.sql).toBe('UPDATE `app`.`users` SET `name` = ? WHERE `id` = ? AND `name` = ? AND `age` = ? AND `bio` = ?');
    expect(my.params).toEqual(['Alicia', 7, 'Alice', 30, 'unchanged']);

    const sq = buildUpdateQuery('sqlite', spec);
    expect(sq.sql).toBe(
      'UPDATE "users" SET "name" = ? WHERE "id" = ? AND "name" COLLATE BINARY = ? AND "age" = ? AND "bio" COLLATE BINARY = ?',
    );
    expect(sq.params).toEqual(['Alicia', 7, 'Alice', 30, 'unchanged']);
  });

  test('a row key names exactly the primary key columns, none of them NULL', () => {
    // NULL would match every row holding NULL there.
    expect(() => buildDeleteQuery('sqlite', { ...identity, key: { id: null } })).toThrow(/must not be null/);
    expect(() => buildUpdateQuery('postgres', { ...identity, key: { id: null }, changes: { name: 'B' } })).toThrow(/must not be null/);
    // Another column would make the key something other than the row identity.
    expect(() => buildDeleteQuery('mysql', { ...identity, key: { id: 1, name: 'A' } })).toThrow(/not a primary key column: name/);
    expect(() => buildDeleteQuery('mysql', { ...identity, key: { name: 'A' } })).toThrow(/missing primary key column: id/);
  });

  test('refuses UPDATE/DELETE without primary key or original snapshot', () => {
    const update = (target: Parameters<typeof buildDeleteQuery>[1]) => buildUpdateQuery('postgres', { ...target, changes: { name: 'x' } });
    const remove = (target: Parameters<typeof buildDeleteQuery>[1]) => buildDeleteQuery('postgres', target);
    for (const write of [update, remove]) {
      expect(() => write({ ...identity, primaryKeys: [] })).toThrow(/no primary key/);
      expect(() => write({ ...identity, original: {} })).toThrow(/original row snapshot/);
    }
  });
});

describe('MongoDB safe query builder', () => {
  test('blocks operator injection, system collections, and prototype pollution', () => {
    for (const name of ['system.users', 'bad$col']) expect(() => assertMongoCollection(name)).toThrow();
    for (const field of ['$where', 'user.$ne', '__proto__', 'a.constructor.b']) expect(() => assertMongoField(field)).toThrow();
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
      $and: [
        { _id: { $eq: 'doc1', $not: { $type: 'array' } } },
        { status: { $eq: 'draft', $not: { $type: 'array' } } },
        { count: { $eq: 3, $not: { $type: 'array' } } },
      ],
    });
  });
});
