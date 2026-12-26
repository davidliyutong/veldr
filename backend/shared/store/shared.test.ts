import { afterAll, afterEach, describe, expect, jest, test } from 'bun:test';
import * as fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DB,
  NewerError,
  NotSharedError,
  UnsafeError,
  configureSharedPoolRetention,
  featureAccess,
  open,
  openShared,
  sharedFeature,
} from './index.ts';
import { LAYOUT, pools } from './shared.ts';

const dirs: string[] = [];
const temp = () => {
  const d = fs.mkdtempSync(join(tmpdir(), 'store-'));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const opened: DB[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
  configureSharedPoolRetention(null);
});

function shared(path: string): DB {
  const db = openShared(path);
  opened.push(db);
  return db;
}

const count = (db: DB, table: string) => db.get<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)!.n;
const pragma = (db: DB, name: string) => Object.values(db.get(`PRAGMA ${name}`) ?? {})[0];

function newer(fn: () => unknown): NewerError {
  try {
    fn();
  } catch (e) {
    if (e instanceof NewerError) return e;
    throw e;
  }
  throw new Error('no NewerError');
}

// A process has one connection per shared database: the handles share it,
// each closes once, and the connection closes with the last one.
test('TestSharedOnePool', () => {
  const path = join(temp(), 'hub.db');
  const a = shared(path);
  const b = shared(path);
  expect(a.sqlite).toBe(b.sqlite);
  a.close();
  a.close(); // a second close of a handle releases nothing more
  expect(() => a.get('SELECT 1')).toThrow('closed');
  expect(b.get('SELECT 1 AS one')).toEqual({ one: 1 }); // not closed with a handle left
  const conn = b.sqlite;
  b.close();
  expect(() => conn.prepare('SELECT 1')).toThrow(); // closed without handles
  // Its pool is gone (the process's other pools, which other test files
  // of the run may hold, are not this test's).
  expect(pools.has(path)).toBe(false);
  // Opened again: a new connection of the same file.
  const c = shared(path);
  expect(c.get('SELECT 1 AS one')).toEqual({ one: 1 });
  expect(c.version).toBe(LAYOUT.length);
  expect(c.readOnly).toBe(false);
  expect(() => openShared('relative.db')).toThrow('not an absolute path');
});

// A database file removed or replaced while a pool is open on it is
// opened anew; the old pool's holders keep it until they close it.
test.skipIf(process.platform === 'win32')('TestSharedFileReplaced', () => {
  const path = join(temp(), 'machine.db');
  const a = shared(path);
  expect(a.migrate('x', ['CREATE TABLE x_t (n INTEGER)'])).toBe(1);
  for (const s of ['', '-wal', '-shm']) fs.rmSync(path + s, { force: true });
  const b = shared(path);
  expect(a.sqlite).not.toBe(b.sqlite);
  expect(b.migrate('x', ['CREATE TABLE x_t (n INTEGER)'])).toBe(1);
  expect(a.get('SELECT 1 AS one')).toEqual({ one: 1 }); // the old pool is still its holder's
});

// Features migrate independently: each step of each feature runs once, a
// new step of one runs alone, and the layout's version stays.
test('TestFeaturesMigrateIndependently', () => {
  const db = shared(join(temp(), 'hub.db'));
  const a1 = 'CREATE TABLE a_runs (n INTEGER); INSERT INTO a_runs VALUES (1)';
  const a2 = 'INSERT INTO a_runs VALUES (2)';
  const b1 = 'CREATE TABLE b_runs (n INTEGER); INSERT INTO b_runs VALUES (1)';
  expect(db.migrate('a', [a1])).toBe(1);
  expect(db.migrate('b', [b1])).toBe(1);
  expect(db.migrate('a', [a1])).toBe(1);
  expect(db.migrate('a', [a1, a2])).toBe(2);
  expect(db.migrate('b', [b1])).toBe(1);
  expect(count(db, 'a_runs')).toBe(2);
  expect(count(db, 'b_runs')).toBe(1);
  expect(pragma(db, 'user_version')).toBe(LAYOUT.length);
  // A failed step changes nothing.
  expect(() => db.migrate('b', [b1, 'INSERT INTO b_runs VALUES (2); CREATE TABLE broken ('])).toThrow('store: b migration 2');
  expect(count(db, 'b_runs')).toBe(1);
  expect(db.migrate('b', [b1])).toBe(1);
  for (const bad of ['', 'A', '1x', 'a-b', 'a b', 'store features', 'x'.repeat(33)]) {
    expect(() => db.migrate(bad, [])).toThrow('bad feature name');
  }
});

// Tables a newer program migrated further make their feature read-only:
// it reads, migrate throws NewerError, and the other features still write.
test('TestFeatureNewer', () => {
  const db = shared(join(temp(), 'hub.db'));
  db.migrate('a', ['CREATE TABLE a_t (n INTEGER)', 'ALTER TABLE a_t ADD COLUMN m INTEGER']);
  db.exec('INSERT INTO a_t VALUES (1, 2)');
  const e = newer(() => db.migrate('a', ['CREATE TABLE a_t (n INTEGER)']));
  expect(e.version).toBe(2);
  expect(e.message).toContain('a 2, the code knows 1');
  expect(db.get<{ n: number }>('SELECT n FROM a_t')!.n).toBe(1);
  expect(db.migrate('b', ['CREATE TABLE b_t (n INTEGER)'])).toBe(1);
  db.exec('INSERT INTO b_t VALUES (1)');
  db.run("UPDATE store_features SET version = 'bad' WHERE feature = 'b'");
  expect(() => db.migrate('b', ['CREATE TABLE b_t (n INTEGER)'])).toThrow('invalid version');
  expect(db.get("SELECT version FROM store_features WHERE feature = 'b'")).toEqual({ version: 'bad' });
});

test('a feature checks every borrowed handle and releases it even when migration or use fails', () => {
  const path = join(temp(), 'hub.db');
  const db = shared(path);
  const refs = () => db.pool!.refs;
  const first = 'CREATE TABLE a_t (n INTEGER)';
  const seen: number[] = [];
  const use = sharedFeature(path, 'a', [first], (e) => seen.push(e.version));
  expect(() =>
    use(() => {
      throw Error('stopped');
    }),
  ).toThrow('stopped');
  expect(refs()).toBe(1);
  const broken = sharedFeature(path, 'a', [first, 'CREATE TABLE broken ('], () => {});
  expect(() => broken(() => {})).toThrow('migration 2');
  expect(refs()).toBe(1);
  db.migrate('a', [first, 'INSERT INTO a_t VALUES (1)']);
  for (let i = 0; i < 2; i++) expect(use((conn, writable) => [count(conn, 'a_t'), writable])).toEqual([1, false]);
  expect(refs()).toBe(1);
  expect(seen).toEqual([2]);
});

// A database whose layout is newer opens read-only: every feature reads
// and none writes or migrates.
test('TestLayoutNewer', () => {
  const path = join(temp(), 'hub.db');
  const db = shared(path);
  const first = 'CREATE TABLE a_t (n INTEGER)';
  db.migrate('a', [first]);
  db.exec('INSERT INTO a_t VALUES (7)');
  // A rolled-back layout change must not poison the connection.
  expect(() =>
    db.update(() => {
      db.exec('PRAGMA user_version = 99');
      db.migrate('a', [first]);
    }),
  ).toThrow(NewerError);
  expect(db.migrate('a', [first])).toBe(1);
  db.exec('PRAGMA user_version = 99');
  // A later borrower discovers the upgrade while a previous owner is live.
  const borrowed = shared(path);
  expect(borrowed.sqlite).toBe(db.sqlite);
  expect(borrowed.newer?.version).toBe(99);
  expect(db.readOnly).toBe(true);
  expect(db.newer).toBe(borrowed.newer);
  expect(() => db.exec('DELETE FROM a_t')).toThrow();
  const steps = [first, 'ALTER TABLE a_t ADD COLUMN extra INTEGER'];
  expect(() => featureAccess(db, 'a', steps)).toThrow(NewerError);
  expect(featureAccess(db, 'a', steps, 1)).toMatchObject({ writable: false, version: 1 });
  borrowed.close();
  db.close();

  const ro = shared(path);
  expect(ro.newer).toBeInstanceOf(NewerError);
  expect(ro.newer!.message).toContain('layout 99');
  expect(ro.readOnly).toBe(true);
  expect(newer(() => ro.migrate('a', ['CREATE TABLE a_t (n INTEGER)'])).version).toBe(1);
  expect(newer(() => ro.migrate('b', ['CREATE TABLE b_t (n INTEGER)'])).version).toBe(0);
  expect(ro.get<{ n: number }>('SELECT n FROM a_t')!.n).toBe(7);
  expect(() => ro.exec('INSERT INTO a_t VALUES (8)')).toThrow();
  // Another handle of the same pool is read-only too.
  const ro2 = shared(path);
  expect(ro2.newer).toBeInstanceOf(NewerError);
  expect(ro2.readOnly).toBe(true);
  ro.reclaim(); // nothing to do read-only
});

// durable commits and leaves its connection as the others are; update
// rolls back what a failing function did.
test('TestDurableAndUpdate', () => {
  const db = shared(join(temp(), 'hub.db'));
  db.migrate('a', ['CREATE TABLE a_t (n INTEGER)']);
  db.durable((tx) => {
    expect(pragma(tx, 'synchronous')).toBe(2);
    tx.exec('INSERT INTO a_t VALUES (1)');
  });
  expect(pragma(db, 'synchronous')).toBe(1);
  const fail = new Error('no');
  expect(() =>
    db.update((tx) => {
      tx.exec('INSERT INTO a_t VALUES (2)');
      throw fail;
    }),
  ).toThrow(fail);
  expect(() =>
    db.durable((tx) => {
      tx.exec('INSERT INTO a_t VALUES (3)');
      throw fail;
    }),
  ).toThrow(fail);
  expect(pragma(db, 'synchronous')).toBe(1);
  expect(count(db, 'a_t')).toBe(1);
});

// A database of one feature (open) has no features' tables.
test('TestNotShared', () => {
  const db = open(join(temp(), 'chat.db'), { migrations: ['CREATE TABLE t (n)'] });
  opened.push(db);
  expect(() => db.migrate('a', [])).toThrow(NotSharedError);
});

describe.skipIf(process.platform === 'win32')('unix', () => {
  // A shared database is private to the user as any other.
  test('TestSharedPermissions', () => {
    const dir = join(temp(), 'd');
    const path = join(dir, 'hub.db');
    const db = shared(path);
    db.migrate('a', ['CREATE TABLE a_t (n INTEGER)']);
    db.exec('INSERT INTO a_t VALUES (1)');
    for (const [p, want] of [
      [dir, 0o700],
      [path, 0o600],
      [path + '-wal', 0o600],
    ] as const)
      expect([p, fs.statSync(p).mode & 0o777]).toEqual([p, want]);
    const link = join(temp(), 'link.db');
    fs.symlinkSync(path, link);
    expect(() => openShared(link)).toThrow(UnsafeError);
  });

  // A directory that is a link of the user's to a directory of the user's
  // (a dotfile manager's) holds a shared database in its target; the
  // database's file itself is never a link.
  test('TestSharedLinkedDirectory', () => {
    const real = join(temp(), 'real');
    fs.mkdirSync(real, { mode: 0o700 });
    const link = join(temp(), 'config');
    fs.symlinkSync(real, link);
    const db = shared(join(link, 'hub.db'));
    db.migrate('a', ['CREATE TABLE a_t (n INTEGER)']);
    expect(fs.lstatSync(join(real, 'hub.db')).isFile()).toBe(true);
    expect(shared(join(real, 'hub.db')).sqlite).toBe(db.sqlite); // one pool for one file
    // open itself still refuses the linked directory.
    expect(() => open(join(link, 'x.db'))).toThrow(UnsafeError);
  });
});

// A database whose rows went gives their pages back once they are many; a
// few stay for the next rows.
test('TestReclaim', () => {
  const db = shared(join(temp(), 'machine.db'));
  expect(pragma(db, 'auto_vacuum')).toBe(2);
  db.migrate('a', ['CREATE TABLE a_t (b BLOB)']);
  const blob = new Uint8Array(1 << 20);
  db.update((tx) => {
    for (let i = 0; i < 10; i++) tx.run('INSERT INTO a_t VALUES (?)', blob);
  });
  const pages = () => [Number(pragma(db, 'page_count')), Number(pragma(db, 'freelist_count'))] as const;
  const [full] = pages();
  db.exec('DELETE FROM a_t WHERE rowid > 8');
  db.reclaim();
  let [n, free] = pages();
  expect([n, free > 0]).toEqual([full, true]); // 2 MiB: kept
  db.exec('DELETE FROM a_t');
  db.reclaim();
  [n, free] = pages();
  expect(n * 4).toBeLessThanOrEqual(full);
  expect(free).toBe(0);
});

describe('configureSharedPoolRetention', () => {
  test('reuses idle connections, tracks stats, and releases explicitly', () => {
    const retention = configureSharedPoolRetention({ idleMs: 30_000, maxPools: 4 });
    const path = join(temp(), 'retained.db');

    const a = openShared(path);
    const conn = a.sqlite;
    expect(a.migrate('x', ['CREATE TABLE x_t (n INTEGER)'])).toBe(1);
    a.run('INSERT INTO x_t VALUES (?)', 42);
    a.close();

    // Retained warm after refs hit 0.
    expect(pools.has(path)).toBe(true);
    expect(retention.stats()).toEqual({ hits: 0, misses: 1, evicted: 0, retained: 1 });

    // Reopening reuses the exact same SQLite connection and counts as a hit.
    const b = openShared(path);
    expect(b.sqlite).toBe(conn);
    expect(b.get<{ n: number }>('SELECT n FROM x_t')).toEqual({ n: 42 });
    expect(retention.stats()).toEqual({ hits: 1, misses: 1, evicted: 0, retained: 0 });
    b.close();
    expect(retention.stats()).toEqual({ hits: 1, misses: 1, evicted: 0, retained: 1 });

    // Explicit release closes the idle connection immediately.
    retention.release(path);
    expect(pools.has(path)).toBe(false);
    expect(retention.stats()).toEqual({ hits: 1, misses: 1, evicted: 0, retained: 0 });
    expect(() => conn.prepare('SELECT 1')).toThrow();
  });

  test.skipIf(process.platform === 'win32')('DB deleted or replaced while idle closes old FD and opens new inode', () => {
    const retention = configureSharedPoolRetention({ idleMs: 30_000 });
    const path = join(temp(), 'replaced.db');

    const a = openShared(path);
    const conn1 = a.sqlite;
    expect(a.migrate('x', ['CREATE TABLE x_t (n INTEGER)'])).toBe(1);
    a.run('INSERT INTO x_t VALUES (1)');
    a.close();
    expect(retention.stats()).toEqual({ hits: 0, misses: 1, evicted: 0, retained: 1 });

    // Delete the DB and journals while idle.
    for (const s of ['', '-wal', '-shm', '-journal']) fs.rmSync(path + s, { force: true });

    const b = openShared(path);
    const conn2 = b.sqlite;
    expect(conn2).not.toBe(conn1);
    // Old idle connection was closed immediately (0 leaked FDs).
    expect(() => conn1.prepare('SELECT 1')).toThrow();
    expect(b.migrate('x', ['CREATE TABLE x_t (n INTEGER)'])).toBe(1);
    expect(count(b, 'x_t')).toBe(0);
    b.close();
    expect(retention.stats()).toEqual({ hits: 0, misses: 2, evicted: 0, retained: 1 });

    // Replace the DB file atomically with a brand-new file at a different inode while idle.
    const replacement = join(temp(), 'other.db');
    const ext = open(replacement, { migrations: LAYOUT });
    ext.close();
    for (const s of ['-wal', '-shm', '-journal']) fs.rmSync(path + s, { force: true });
    fs.renameSync(replacement, path);

    const c = openShared(path);
    expect(c.sqlite).not.toBe(conn2);
    expect(() => conn2.prepare('SELECT 1')).toThrow();
    c.close();
    expect(retention.stats().misses).toBe(3);
  });

  test.skipIf(process.platform === 'win32')(
    'reusing an idle pool whose -wal was swapped for a symlink throws UnsafeError and closes old FD',
    () => {
      const retention = configureSharedPoolRetention({ idleMs: 30_000 });
      const dir = temp();
      const path = join(dir, 'guarded.db');
      const decoy = join(dir, 'decoy');
      fs.writeFileSync(decoy, 'x', { mode: 0o600 });

      const a = openShared(path);
      const conn = a.sqlite;
      a.migrate('x', ['CREATE TABLE x_t (n INTEGER)']);
      a.run('INSERT INTO x_t VALUES (1)');
      a.close();
      expect(pools.has(path)).toBe(true);

      // Replace -wal with a symlink while the pool sits idle.
      fs.rmSync(path + '-wal', { force: true });
      fs.symlinkSync(decoy, path + '-wal');

      expect(() => openShared(path)).toThrow(UnsafeError);
      expect(pools.has(path)).toBe(false);
      expect(retention.stats().retained).toBe(0);
      expect(() => conn.prepare('SELECT 1')).toThrow();
    },
  );

  test('external PRAGMA user_version and store_features bumps while idle flip reused connection to read-only', () => {
    const retention = configureSharedPoolRetention({ idleMs: 30_000 });
    const path = join(temp(), 'version-bump.db');
    const step1 = 'CREATE TABLE a_t (n INTEGER)';

    const a = openShared(path);
    const conn = a.sqlite;
    expect(a.migrate('a', [step1])).toBe(1);
    a.run('INSERT INTO a_t VALUES (7)');
    a.close();
    expect(retention.stats()).toEqual({ hits: 0, misses: 1, evicted: 0, retained: 1 });

    // External writer bumps feature version in store_features while idle.
    const ext = new DatabaseSync(path);
    try {
      ext.exec("UPDATE store_features SET version = 2 WHERE feature = 'a'");

      const b = openShared(path);
      expect(b.sqlite).toBe(conn);
      expect(b.readOnly).toBe(false);
      expect(featureAccess(b, 'a', [step1])).toMatchObject({ writable: false, version: 2 });
      b.close();
      expect(retention.stats().hits).toBe(1);

      // External writer bumps PRAGMA user_version above LAYOUT.length while idle.
      ext.exec('PRAGMA user_version = 99');

      const c = openShared(path);
      expect(c.sqlite).toBe(conn);
      expect(c.readOnly).toBe(true);
      expect(c.newer).toBeInstanceOf(NewerError);
      expect(c.newer?.version).toBe(99);
      expect(c.get<{ n: number }>('SELECT n FROM a_t')).toEqual({ n: 7 });
      expect(() => c.exec('INSERT INTO a_t VALUES (8)')).toThrow();
      c.close();
      expect(retention.stats().hits).toBe(2);
    } finally {
      ext.close();
    }
  });

  test('idle timeout and maxPools LRU cap evict idle connections cleanly', () => {
    jest.useFakeTimers();
    try {
      const retention = configureSharedPoolRetention({ idleMs: 5_000, maxPools: 2 });
      const dir = temp();
      const p1 = join(dir, 'one.db');
      const p2 = join(dir, 'two.db');
      const p3 = join(dir, 'three.db');

      const d1 = openShared(p1);
      const c1 = d1.sqlite;
      d1.close();
      const d2 = openShared(p2);
      const c2 = d2.sqlite;
      d2.close();
      expect(retention.stats()).toEqual({ hits: 0, misses: 2, evicted: 0, retained: 2 });

      // Touch p1 so p2 becomes least-recently-used.
      const d1b = openShared(p1);
      expect(d1b.sqlite).toBe(c1);
      d1b.close();

      // Opening and releasing p3 exceeds maxPools=2 and evicts p2 (LRU).
      const d3 = openShared(p3);
      const c3 = d3.sqlite;
      d3.close();
      expect(pools.has(p2)).toBe(false);
      expect(pools.has(p1)).toBe(true);
      expect(pools.has(p3)).toBe(true);
      expect(() => c2.prepare('SELECT 1')).toThrow();
      expect(retention.stats()).toEqual({ hits: 1, misses: 3, evicted: 1, retained: 2 });

      // Advancing past idleMs evicts all remaining idle connections.
      jest.advanceTimersByTime(5_000);
      expect(pools.has(p1)).toBe(false);
      expect(pools.has(p3)).toBe(false);
      expect(() => c1.prepare('SELECT 1')).toThrow();
      expect(() => c3.prepare('SELECT 1')).toThrow();
      expect(retention.stats()).toEqual({ hits: 1, misses: 3, evicted: 3, retained: 0 });
    } finally {
      jest.useRealTimers();
    }
  });

  test('poisoned connection (SQLITE_FULL or dangling transaction) closes on release instead of parking', () => {
    const retention = configureSharedPoolRetention({ idleMs: 30_000 });
    const path1 = join(temp(), 'poison-full.db');
    const db1 = openShared(path1);
    const conn1 = db1.sqlite;
    db1.migrate('x', ['CREATE TABLE x_t (b TEXT)']);
    db1.exec('PRAGMA max_page_count = 3');
    expect(() => db1.run('INSERT INTO x_t VALUES (?)', 'x'.repeat(65_536))).toThrow();
    db1.close();
    expect(pools.has(path1)).toBe(false);
    expect(retention.stats().retained).toBe(0);
    expect(() => conn1.prepare('SELECT 1')).toThrow();

    // Uncommitted raw transaction left open also closes instead of parking.
    const path2 = join(temp(), 'poison-tx.db');
    const db2 = openShared(path2);
    const conn2 = db2.sqlite;
    db2.exec('BEGIN');
    db2.close();
    expect(pools.has(path2)).toBe(false);
    expect(retention.stats().retained).toBe(0);
    expect(() => conn2.prepare('SELECT 1')).toThrow();
  });

  test('poisoning SQLite errors in DB.prepare (run/get/all/iterate), ROLLBACK, and writableLayout evict the pool', () => {
    const retention = configureSharedPoolRetention({ idleMs: 30_000 });

    // 1. DB.prepare() run / get / all / iterate hitting real SQLITE_FULL poisons the pool.
    const modes = ['run', 'get', 'all', 'iterate'] as const;
    for (const mode of modes) {
      const p = join(temp(), `poison-prep-${mode}.db`);
      const db = openShared(p);
      const conn = db.sqlite;
      db.migrate('x', ['CREATE TABLE x_t (b TEXT)']);
      db.exec('PRAGMA max_page_count = 3');
      const payload = 'x'.repeat(65_536);
      const st = db.prepare(mode === 'run' ? 'INSERT INTO x_t VALUES (?)' : 'INSERT INTO x_t VALUES (?) RETURNING b');
      expect(() => {
        if (mode === 'run') st.run(payload);
        else if (mode === 'get') st.get(payload);
        else if (mode === 'all') st.all(payload);
        else st.iterate(payload).next();
      }).toThrow();
      db.close();
      expect(pools.has(p)).toBe(false);
      expect(retention.stats().retained).toBe(0);
      expect(() => conn.prepare('SELECT 1')).toThrow();
    }

    // 2. Mid-iteration SQLITE_CORRUPT inside DB.prepare().iterate().next() poisons the pool.
    {
      const p = join(temp(), 'poison-iter-mid.db');
      const db = openShared(p);
      const conn = db.sqlite;
      db.migrate('x', ['CREATE TABLE x_t (n INTEGER)']);
      db.run('INSERT INTO x_t VALUES (1)');
      const origPrepare = conn.prepare.bind(conn);
      conn.prepare = ((sql: string) => {
        const real = origPrepare(sql);
        const origIter = real.iterate.bind(real);
        real.iterate = ((...args: unknown[]) => {
          const it = origIter(...(args as []));
          let step = 0;
          return {
            [Symbol.iterator]() {
              return this;
            },
            next() {
              if (step++ === 0) return it.next();
              throw Object.assign(new Error('database disk image is malformed'), { errcode: 11 });
            },
            return(v?: unknown) {
              return it.return ? it.return(v as never) : { done: true as const, value: undefined };
            },
          };
        }) as typeof real.iterate;
        return real;
      }) as typeof conn.prepare;
      try {
        const iter = db.prepare('SELECT n FROM x_t').iterate();
        expect(iter.next()).toEqual({ done: false, value: { n: 1 } });
        expect(() => iter.next()).toThrow('malformed');
      } finally {
        conn.prepare = origPrepare;
      }
      db.close();
      expect(pools.has(p)).toBe(false);
      expect(retention.stats().retained).toBe(0);
      expect(() => conn.prepare('SELECT 1')).toThrow();
    }

    // 3. ROLLBACK throwing a poisoning SQLite error after a normal JS error in fn poisons even when isTransaction is false.
    {
      const p = join(temp(), 'poison-rollback.db');
      const db = openShared(p);
      const conn = db.sqlite;
      const origExec = conn.exec.bind(conn);
      conn.exec = ((sql: string) => {
        if (sql === 'ROLLBACK') {
          origExec(sql); // leaves isTransaction === false before throwing I/O error
          throw Object.assign(new Error('disk I/O error'), { errcode: 10 });
        }
        return origExec(sql);
      }) as typeof conn.exec;
      try {
        expect(() =>
          db.update(() => {
            throw new Error('normal failure');
          }),
        ).toThrow('normal failure');
      } finally {
        conn.exec = origExec;
      }
      expect(db.pool?.poisoned).toBe(true);
      db.close();
      expect(pools.has(p)).toBe(false);
      expect(retention.stats().retained).toBe(0);
      expect(() => conn.prepare('SELECT 1')).toThrow();
    }

    // 4. writableLayout() poisoning error during openShared reuse (refs > 0) poisons the pool.
    {
      const p = join(temp(), 'poison-reuse-layout.db');
      const db = openShared(p);
      const conn = db.sqlite;
      const origPrepare = conn.prepare.bind(conn);
      conn.prepare = ((sql: string) => {
        if (sql.includes('user_version')) {
          throw Object.assign(new Error('disk I/O error'), { errcode: 10 });
        }
        return origPrepare(sql);
      }) as typeof conn.prepare;
      try {
        expect(() => openShared(p)).toThrow('disk I/O error');
      } finally {
        conn.prepare = origPrepare;
      }
      expect(db.pool?.poisoned).toBe(true);
      db.close();
      expect(pools.has(p)).toBe(false);
      expect(retention.stats().retained).toBe(0);
      expect(() => conn.prepare('SELECT 1')).toThrow();
    }

    // 5. writableLayout() poisoning error during migrateFeature poisons the pool.
    {
      const p = join(temp(), 'poison-migrate-layout.db');
      const db = openShared(p);
      const conn = db.sqlite;
      const origPrepare = conn.prepare.bind(conn);
      conn.prepare = ((sql: string) => {
        if (sql.includes('user_version')) {
          throw Object.assign(new Error('database disk image is malformed'), { errcode: 11 });
        }
        return origPrepare(sql);
      }) as typeof conn.prepare;
      try {
        expect(() => db.migrate('a', ['CREATE TABLE a_t (n INTEGER)'])).toThrow('malformed');
      } finally {
        conn.prepare = origPrepare;
      }
      expect(db.pool?.poisoned).toBe(true);
      db.close();
      expect(pools.has(p)).toBe(false);
      expect(retention.stats().retained).toBe(0);
      expect(() => conn.prepare('SELECT 1')).toThrow();
    }
  });
});
