import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, posix } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { discard } from '#shared/lib/log.ts';
import type { ActionContext, MachineEnv } from '#machine/feature.ts';
import { databasesMachine } from './machine.ts';

const dirs: string[] = [];
function setupEnv() {
  const root = mkdtempSync(join(tmpdir(), 'db-mach-'));
  dirs.push(root);
  const home = join(root, 'home');
  const base = join(home, '.state');
  const work = join(home, 'project');
  mkdirSync(base, { recursive: true });
  mkdirSync(work, { recursive: true });

  const dbPath = join(work, 'app.sqlite3');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT NOT NULL, done INTEGER DEFAULT 0);`);
  db.exec(`INSERT INTO tasks VALUES (1, 'Write tests', 0), (2, 'Ship feature', 1);`);
  db.close();

  const ac = new AbortController();
  const expand = (p: string) => {
    if (!p) throw new Error('empty path');
    if (p === '~') return home;
    if (p.startsWith('~/')) return posix.join(home, p.slice(2));
    return isAbsolute(p) ? p : posix.join(home, p);
  };
  const env: MachineEnv = {
    instance: 'test',
    home,
    base,
    host: join(base, 'hosts', 'h'),
    run: join(base, 'run'),
    logger: discard,
    expand,
    environ: () => ({}),
    hcSocket: '',
    coreKind: async () => null,
    runHidden: async () => {},
    killHidden: async () => false,
    sessions: () => [],
    signal: ac.signal,
  };
  const ctx: ActionContext = {
    ...env,
    client: 'hub-1',
    session: { id: 1, client: 'hub-1', live: true, dialed: () => ({ open: 0, last: 0 }), ask: () => Promise.reject(new Error('unused')) },
    signal: ac.signal,
  };
  return { root, home, base, work, dbPath, env, ctx, abort: () => ac.abort() };
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('databasesMachine (Node SQLite)', () => {
  test('opens SQLite read-only by default, edits only with allowWrite, and detects conflicts', async () => {
    const e = setupEnv();
    const served = databasesMachine().start(e.env);
    try {
      const schema = await served.actions.schema({ path: e.dbPath }, e.ctx);
      expect(schema.readOnly).toBe(true);
      expect(schema.objects.map((o) => o.name)).toEqual(['tasks']);

      const rows = await served.actions.rows({ path: e.dbPath, table: 'tasks', sort: [{ column: 'id', dir: 'asc' }] }, e.ctx);
      expect(rows.rows).toHaveLength(2);
      expect(rows.readOnly).toBe(true);

      // Writes refused when allowWrite is false.
      await expect(
        served.actions.insert({ path: e.dbPath, table: 'tasks', values: { id: 3, title: 'Nope' }, allowWrite: false }, e.ctx),
      ).rejects.toMatchObject({ code: 'read_only' });

      // Explicit allowWrite enables insert, update and delete.
      const ins = await served.actions.insert(
        { path: e.dbPath, table: 'tasks', values: { id: 3, title: 'Added', done: 0 }, allowWrite: true },
        e.ctx,
      );
      expect(ins.inserted).toBe(1);

      // Concurrent modification triggers encoded conflict error carrying fresh row.
      const ext = new DatabaseSync(e.dbPath);
      ext.prepare('UPDATE tasks SET title = ? WHERE id = ?').run('External Edit', 1);
      ext.close();

      await expect(
        served.actions.update(
          {
            path: e.dbPath,
            table: 'tasks',
            key: { id: 1 },
            original: { id: 1, title: 'Write tests', done: 0 },
            changes: { title: 'Stale' },
            allowWrite: true,
          },
          e.ctx,
        ),
      ).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('External Edit') });

      const closed = await served.actions.close({ path: e.dbPath }, e.ctx);
      expect(closed.closed).toBe(true);
    } finally {
      await served.close?.();
      e.abort();
    }
  });

  test('validates paths safely (blocks data dir, symlinks to data dir, directories and non-SQLite files)', async () => {
    const e = setupEnv();
    const internalDb = join(e.base, 'hub.db');
    const db = new DatabaseSync(internalDb);
    db.exec('CREATE TABLE secret (x TEXT);');
    db.close();

    const symlinkToInternal = join(e.work, 'escape.db');
    symlinkSync(internalDb, symlinkToInternal);

    const textFile = join(e.work, 'notadb.db');
    writeFileSync(textFile, 'hello this is definitely not a sqlite file');

    const served = databasesMachine().start(e.env);
    try {
      await expect(served.actions.schema({ path: internalDb }, e.ctx)).rejects.toMatchObject({ code: 'refused' });
      await expect(served.actions.schema({ path: symlinkToInternal }, e.ctx)).rejects.toMatchObject({ code: 'refused' });
      await expect(served.actions.schema({ path: e.work }, e.ctx)).rejects.toMatchObject({ code: 'not_a_file' });
      await expect(served.actions.schema({ path: textFile }, e.ctx)).rejects.toMatchObject({ code: 'not_sqlite' });
      await expect(served.actions.schema({ path: join(e.work, 'missing.db') }, e.ctx)).rejects.toMatchObject({ code: 'not_found' });
    } finally {
      await served.close?.();
      e.abort();
    }
  });

  test('bounds concurrent SQLite sessions and reaps idle handles', async () => {
    const e = setupEnv();
    let clock = 1_000;
    const db2 = join(e.work, 'second.db');
    const d = new DatabaseSync(db2);
    d.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);');
    d.close();

    const served = databasesMachine({ maxSessions: 1, idleMs: 2_000, now: () => clock }).start(e.env);
    try {
      await served.actions.schema({ path: e.dbPath }, e.ctx);
      await expect(served.actions.schema({ path: db2 }, e.ctx)).rejects.toMatchObject({ code: 'too_many_sessions' });

      clock += 3_000;
      await served.housekeep?.(new Date(clock));
      const s2 = await served.actions.schema({ path: db2 }, e.ctx);
      expect(s2.objects[0]?.name).toBe('t');
    } finally {
      await served.close?.();
      e.abort();
    }
  });
});
