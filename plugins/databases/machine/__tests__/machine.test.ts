import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SqliteDriver } from '../../shared/drivers/sqlite.ts';
import { sqliteMachine, tempSqlite, withSqlite } from '../../tests/sqlite.ts';
import { databasesMachine, type DatabasesMachineOptions } from '../index.ts';

const controllers: AbortController[] = [];
afterEach(() => {
  for (const stop of controllers.splice(0)) stop.abort();
});

function machine(options?: DatabasesMachineOptions) {
  const env = sqliteMachine();
  controllers.push(env.stop);
  const served = databasesMachine(options).start(env.ctx);
  return { ...env, served, actions: served.actions };
}

describe('databasesMachine (Node SQLite)', () => {
  test('opens read-only, requires allowWrite and reports the current row on conflict', async () => {
    const { ctx, work, actions } = machine();
    const path = tempSqlite(
      `
      CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT NOT NULL, done INTEGER DEFAULT 0);
      INSERT INTO tasks VALUES (1, 'Write tests', 0), (2, 'Ship feature', 1);
    `,
      join(work, 'app.sqlite3'),
    );
    const schema = await actions.schema({ path }, ctx);
    expect(schema).toMatchObject({ readOnly: true, objects: [{ name: 'tasks' }] });
    const rows = await actions.rows({ path, table: 'tasks', sort: [{ column: 'id', dir: 'asc' }] }, ctx);
    expect(rows.fileId).toBe(schema.fileId);
    expect(rows.rows).toHaveLength(2);
    expect(rows.readOnly).toBe(true);

    const target = { file: { path, fileId: rows.fileId! }, table: 'tasks' };
    const insert = { ...target, values: { id: 3, title: 'Added', done: 0 } };
    await expect(actions.insert({ ...insert, allowWrite: false }, ctx)).rejects.toMatchObject({ code: 'read_only' });
    expect(await actions.insert({ ...insert, allowWrite: true }, ctx)).toMatchObject({ inserted: 1 });

    withSqlite(path, (db) => db.exec("UPDATE tasks SET title = 'External Edit' WHERE id = 1"));
    const edit = { ...target, key: { id: 1 }, original: rows.rows[0]!, changes: { title: 'Stale' }, allowWrite: true };
    await expect(actions.update(edit, ctx)).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('External Edit') });
    expect(await actions.close({ path }, ctx)).toEqual({ closed: true });
  });

  test('another window reading the replacement cannot authorize an old edit of an identical row', async () => {
    const { ctx, work, actions } = machine({ maxSessions: 1 });
    const sql = 'CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1);';
    const path = tempSqlite(sql, join(work, 'active.db'));
    const read = () => actions.rows({ path, table: 't' }, ctx);
    const old = await read();
    renameSync(tempSqlite(sql + ' INSERT INTO t VALUES (2)', join(work, 'new.db')), path);
    const current = await read();
    expect(current.rows).toHaveLength(2);
    expect(current.fileId).not.toBe(old.fileId);
    const remove = (fileId: string) =>
      actions.delete(
        {
          file: { path, fileId },
          table: 't',
          key: { id: 1 },
          original: old.rows[0]!,
          allowWrite: true,
        },
        ctx,
      );
    await expect(remove(old.fileId!)).rejects.toMatchObject({ code: 'session_closed' });
    expect((await remove(current.fileId!)).deleted).toBe(1);
  });

  test('refuses protected paths and requires a regular SQLite file', async () => {
    const { work, ctx, actions } = machine();
    const internal = tempSqlite('CREATE TABLE secret (x TEXT)', join(ctx.base, 'hub.db'));
    const alias = join(work, 'escape.db');
    symlinkSync(internal, alias);
    const text = join(work, 'notadb.db');
    writeFileSync(text, 'not a sqlite file');
    for (const [path, code] of [
      [internal, 'refused'],
      [alias, 'refused'],
      [work, 'not_a_file'],
      [text, 'not_sqlite'],
      [join(work, 'missing.db'), 'not_found'],
    ] as const) {
      await expect(actions.schema({ path }, ctx)).rejects.toMatchObject({ code });
    }
  });

  test('concurrent opens share one handle, mode switches release it and shutdown prevents late opens', async () => {
    const { ctx, work, served, actions, stop } = machine({ maxSessions: 1 });
    const path = tempSqlite('CREATE TABLE t (n INTEGER)', join(work, 'switch.db'));
    const open = (allowWrite: boolean) => actions.schema({ path, allowWrite }, ctx);
    const close = spyOn(SqliteDriver.prototype, 'closeSync');
    try {
      const same = await Promise.all([open(false), open(false)]);
      expect(same.map((s) => s.readOnly)).toEqual([true, true]);
      expect(close).not.toHaveBeenCalled();
      const switched = await Promise.all([open(true), open(false)]);
      expect(switched.map((s) => s.readOnly)).toEqual([false, true]);
      expect(close).toHaveBeenCalledTimes(2);

      const active = open(false);
      stop.abort();
      await served.close?.();
      expect((await active).readOnly).toBe(true);
      await expect(open(false)).rejects.toMatchObject({ code: 'session_closed' });
      expect(close).toHaveBeenCalledTimes(3);
    } finally {
      stop.abort();
      close.mockRestore();
    }
  });

  test('different paths compete for capacity until the idle handle is reaped', async () => {
    let clock = 1_000;
    const { work, ctx, actions, served } = machine({ maxSessions: 1, idleMs: 2_000, now: () => clock });
    const first = tempSqlite('CREATE TABLE a (id INTEGER)', join(work, 'first.db'));
    const second = tempSqlite('CREATE TABLE b (id INTEGER)', join(work, 'second.db'));
    await actions.schema({ path: first }, ctx);
    await expect(actions.schema({ path: second }, ctx)).rejects.toMatchObject({ code: 'too_many_sessions' });
    expect(await served.canSuspend?.()).toBe(false);
    clock += 3_000;
    await served.housekeep?.(new Date(clock));
    expect(await served.canSuspend?.()).toBe(true);
    expect((await actions.schema({ path: second }, ctx)).objects[0]?.name).toBe('b');
  });
});
