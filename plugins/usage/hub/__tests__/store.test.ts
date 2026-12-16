// The history in the hub's database: the rows written, a save before the
// history was read back, the merge of what memory recorded meanwhile, rows
// gone, tables of a newer version.
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { openShared } from '../../../../backend/shared/store/index.ts';
import { extended } from '../../../../backend/shared/testdata/extended.ts';
import { History, type Kept } from '../history.ts';
import { hubDBFile, keptJSON, Store } from '../store.ts';
import { WorkerStore } from '../store-worker.ts';
import { acc, removeTempDirs, T0, tempDir, testUsage, win } from '../../tests/fixtures/testing.ts';

afterAll(removeTempDirs);

/** The history the tests start from: an account, its points and an alert. */
function seed(dir: string): void {
  const h = new History();
  h.windows.set(
    'claude:acc-1',
    new Map([
      [
        'weekly|',
        [
          [1799996400, 10],
          [1800000000, 15],
        ],
      ],
    ]),
  );
  h.alerts.set('claude:acc-1|weekly||604800|80', { end: 1800259200 });
  new Store(dbOf(dir), discard).writeHistory(h, [seedAccount()]);
}

const seedAccount = (): Kept => ({
  key: 'claude:acc-1',
  account: acc({ provider: 'claude', id: 'acc-1', status: 'ok', windows: [win('weekly', 15, 1800259200, 604800)] }),
  machines: ['local'],
  fetchedAt: T0,
  seenAt: T0,
  notBefore: 0,
});

extended('a blocked usage transaction leaves the hub thread free to release the writer', async () => {
  const dir = tempDir();
  seed(dir);
  const file = dbOf(dir);
  const store = new WorkerStore(file, discard);
  const db = openShared(file);
  try {
    const loaded = await store.readHistory();
    expect(loaded?.stored.accounts).toHaveLength(1);
    const history = loaded!.stored.history;
    history.windows.set('claude:acc-2', new Map([['session|', [[1800000000, 5]]]]));
    db.exec('BEGIN IMMEDIATE');
    const saving = store.writeHistory(history, loaded!.stored.accounts);
    await Bun.sleep(100);
    db.exec('COMMIT');
    expect(await saving).toBe('saved');
    expect((await store.readHistory())?.stored.history.windows.get('claude:acc-2')?.get('session|')).toEqual([[1800000000, 5]]);
  } finally {
    db.close();
    await store.close();
  }
});

const dbOf = (dir: string) => hubDBFile(join(dir, 'settings-dev.json'));

/** The rows of the history's tables in dir's hub database. */
function rowsIn(dir: string): [number, number, number] {
  const db = openShared(dbOf(dir));
  try {
    const n = (t: string) => Number(db.get<{ n: number }>(`SELECT count(*) AS n FROM ${t}`)!.n);
    return [n('usage_windows'), n('usage_accounts'), n('usage_alerts')];
  } finally {
    db.close();
  }
}

// An account's row: its own members, then where and when it was seen;
// read back as it was.
test('the rows', () => {
  expect(JSON.stringify(keptJSON(seedAccount()))).toBe(
    '{"provider":"claude","id":"acc-1","status":"ok","windows":[{"kind":"weekly","usedPct":15,"resetsAt":1800259200,"windowSec":604800}],' +
      '"key":"claude:acc-1","machines":["local"],"fetchedAt":1800000000,"seenAt":1800000000}',
  );
  const dir = tempDir();
  seed(dir);
  expect(new Store(dbOf(dir), discard).readHistory()?.stored.accounts).toEqual([seedAccount()]);
  expect(hubDBFile('')).toBe('');
  expect(hubDBFile('/x/settings-dev.json').replaceAll('\\', '/')).toMatch(/^\/x\/hub-dev-.+\.db$/);
});

// A save before the history was read back (the read failed) does not
// remove what it did not read: it reads it first, and writes nothing while
// it cannot; once read, what was recorded meanwhile joins it.
test('a save after a failed read', async () => {
  const dir = tempDir();
  seed(dir);
  const file = dbOf(dir);
  // The database cannot be opened: a directory takes its name.
  renameSync(file, file + '.away');
  rmSync(file + '-wal', { force: true });
  rmSync(file + '-shm', { force: true });
  mkdirSync(file, { mode: 0o700 });
  const q = testUsage({ dir, ready: [] });
  await q.u.loadHistory();
  q.u.history.windows.set('claude:acc-2', new Map([['session|', [[1800000100, 5]]]]));
  await q.u.save(); // cannot read: writes nothing
  rmSync(file, { recursive: true });
  renameSync(file + '.away', file);
  expect(rowsIn(dir)).toEqual([1, 1, 1]);
  await q.u.save();
  expect(rowsIn(dir)).toEqual([2, 1, 1]);
  expect([q.u.history.windows.get('claude:acc-1')?.get('weekly|')?.length, q.snap().accounts.length]).toEqual([2, 1]);
});

test('forget during a shared history read retires only the removed account location', async () => {
  const dir = tempDir();
  const a = { ...seedAccount(), machines: ['local', 'box'], issues: [{ machine: 'box', status: 'error' }] };
  new Store(dbOf(dir), discard).writeHistory(new History(), [a]);
  const t = testUsage({ dir });
  const loading = t.u.loadHistory();
  t.u.forget('box');
  await loading;
  expect(t.snap().accounts[0]?.machines).toEqual(['local']);
  expect(t.snap().accounts[0]?.issues).toBeUndefined();
});

// What memory recorded before the read joins what was kept: a window's
// earlier points come first, alerts fired meanwhile stay.
test('merge', () => {
  const h = new History();
  h.windows.set(
    'a',
    new Map([
      [
        'w',
        [
          [30, 3],
          [40, 4],
        ],
      ],
    ]),
  );
  h.alerts.set('k1', { end: 9 });
  const s = new History();
  s.windows.set(
    'a',
    new Map([
      [
        'w',
        [
          [10, 1],
          [20, 2],
          [30, 2],
        ],
      ],
      ['v', [[5, 1]]],
    ]),
  );
  s.windows.set('b', new Map([['w', [[1, 1]]]]));
  s.alerts.set('k1', { end: 1 });
  s.alerts.set('k2', { end: 2 });
  h.merge(s);
  expect(h.windows.get('a')!.get('w')).toEqual([
    [10, 1],
    [20, 2],
    [30, 3],
    [40, 4],
  ]);
  expect([h.windows.get('a')!.get('v')?.length, h.windows.get('b')!.get('w')?.length]).toEqual([1, 1]);
  expect([h.alerts.get('k1')!.end, h.alerts.get('k2')!.end]).toEqual([9, 2]);
});

// A save writes what changed and removes what memory no longer has.
test('a rolled-back save retries additions and removals against the original baseline', async () => {
  const dir = tempDir();
  seed(dir);
  const p = testUsage({ dir, ready: [] });
  await p.u.loadHistory();
  p.u.history.windows.set('claude:acc-2', new Map([['session|', [[1800000000, 5]]]]));
  p.u.accounts.clear();
  p.u.history.alerts.clear();
  const db = openShared(dbOf(dir));
  try {
    db.exec("CREATE TRIGGER deny_delete BEFORE DELETE ON usage_accounts BEGIN SELECT RAISE(ABORT, 'blocked'); END;");
    await p.u.save();
    expect(rowsIn(dir)).toEqual([1, 1, 1]);
    db.exec('DROP TRIGGER deny_delete');
  } finally {
    db.close();
  }
  await p.u.save();
  expect(rowsIn(dir)).toEqual([2, 0, 0]);
  const q = testUsage({ dir, ready: [] });
  await q.u.loadHistory();
  expect(q.u.history.windows.get('claude:acc-2')?.get('session|')).toEqual([[1800000000, 5]]);
});

test('a partial history preserves unreadable rows and can still update the visible accounts', () => {
  const dir = tempDir();
  seed(dir);
  const file = dbOf(dir);
  const db = openShared(file);
  try {
    const store = new Store(file, discard);
    db.exec(`INSERT INTO usage_windows VALUES ('other', 'w', 'bad');
             INSERT INTO usage_alerts VALUES ('other', '{');
             INSERT INTO usage_accounts VALUES ('other', '[]');`);
    const { history, accounts } = store.readHistory()!.stored;
    expect(accounts).toEqual([seedAccount()]);
    expect(history.alerts.size).toBe(1);
    expect(history.windows.size).toBe(1);
    history.alerts.set('other', { end: 123 });
    history.windows.clear();
    store.writeHistory(history, [{ ...accounts[0]!, seenAt: T0 + 1 }]);
    expect(rowsIn(dir)).toEqual([1, 2, 2]);
    expect(db.get("SELECT record FROM usage_alerts WHERE key='other'")).toEqual({ record: '{' });
    expect(db.get("SELECT points FROM usage_windows WHERE account='other'")).toEqual({ points: 'bad' });
    expect(db.get("SELECT view FROM usage_accounts WHERE key='other'")).toEqual({ view: '[]' });
    db.run("UPDATE usage_alerts SET record=? WHERE key='other'", JSON.stringify({ end: 99 }));
    const repaired = store.readHistory()!.stored;
    expect(repaired.accounts[0]!.seenAt).toBe(T0 + 1);
    expect(repaired.history.alerts.get('other')).toEqual({ end: 99 });
    repaired.history.alerts.delete('other');
    store.writeHistory(repaired.history, repaired.accounts);
    expect(rowsIn(dir)).toEqual([1, 2, 1]);
  } finally {
    db.close();
  }
});

test('a stale or restarted writer cannot erase another hub’s later history', () => {
  const dir = tempDir();
  seed(dir);
  const file = dbOf(dir);
  const old = new Store(file, discard);
  const stale = old.readHistory()!.stored;
  const other = new Store(file, discard);
  const { history, accounts } = other.readHistory()!.stored;
  history.alerts.set('another', { end: 42 });
  const current = { ...accounts[0]!, seenAt: T0 + 1 };
  expect(other.writeHistory(history, [current])).toBe('saved');
  stale.history.alerts.clear();
  expect(old.writeHistory(stale.history, [])).toBeUndefined();
  const replacement = new Store(file, discard);
  expect(replacement.writeHistory(stale.history, [])).toBe('reload');
  const restored = replacement.readHistory()!.stored;
  expect(restored.accounts).toEqual([current]);
  expect([...restored.history.alerts]).toEqual([['another', { end: 42 }]]);
});

// Tables of a newer version are read, not written.
test('a newer version', async () => {
  const dir = tempDir();
  seed(dir);
  const db = openShared(dbOf(dir));
  db.run("UPDATE store_features SET version = version + 1 WHERE feature = 'usage'");
  db.close();
  const q = testUsage({ dir, ready: [] });
  await q.u.loadHistory();
  expect(q.snap().accounts).toHaveLength(1);
  q.u.accounts.clear();
  await q.u.save();
  expect(rowsIn(dir)[1]).toBe(1);
});
