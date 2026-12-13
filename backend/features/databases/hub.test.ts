import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, posix } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { discard } from '#shared/lib/log.ts';
import { Op, writeLine, type Header } from '#shared/proto/agentproto/index.ts';
import { enableSetting } from '#kernel/feature.ts';
import { agentDialer, checkGuarded, localSpec, running, sshSpec, TEST_ORIGIN, testHub, testMachines, waitFor } from '#kernel/testing.ts';
import { Fail } from '#kernel/fail.ts';
import { refusal, writeResult } from '#machine/dispatch.ts';
import type { ActionContext, MachineEnv } from '#machine/feature.ts';
import { databasesFeature, type DriverOpener } from './hub.ts';
import { ConnectionStore } from './store.ts';
import { databasesMachine } from './machine.ts';
import { SqliteDriver } from './drivers/sqlite.ts';
import { databasesProtocol } from './protocol.ts';

const SWITCH = 'plugins.databases.enabled';
const ORIGIN = TEST_ORIGIN;

async function body<T = Record<string, unknown>>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'db-hub-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** Uses a real local SQLite DB behind a mock external-engine opener to verify
 * every external connection route end-to-end with zero network calls. */
function sqliteBackedOpener(dbPath: string): { openDriver: DriverOpener; opens: number } {
  const state = { opens: 0 };
  const openDriver: DriverOpener = async (summary) => {
    state.opens++;
    const inner = new SqliteDriver(dbPath, { readOnly: summary.readOnly });
    return {
      engine: summary.engine,
      readOnly: summary.readOnly,
      ping: () => inner.ping(),
      schema: async () => ({ ...(await inner.schema()), engine: summary.engine }),
      queryRows: (q) => inner.queryRows(q),
      fetchCell: (c) => inner.fetchCell(c),
      insertRow: (i) => inner.insertRow(i),
      updateRow: (u) => inner.updateRow(u),
      deleteRow: (d) => inner.deleteRow(d),
      deleteRows: (d) => inner.deleteRows(d),
      close: () => inner.close(),
    };
  };
  return {
    openDriver,
    get opens() {
      return state.opens;
    },
  };
}

describe('databasesFeature (Hub routes, authorization, auditing & SQLite bridge)', () => {
  test('is default OFF and returns 404 plugin_disabled until enabled', async () => {
    const f = databasesFeature();
    expect(f.defaultOff).toBe(true);
    expect(enableSetting(f, 'remote')).toBe(SWITCH);
    expect(enableSetting(f, 'desktop')).toBe(SWITCH);

    const h = testHub({ features: [f], settings: {} });
    const res = await h.request('GET', '/api/p/databases/connections');
    expect(res.status).toBe(404);
    expect((await body(res)).error).toBe('plugin_disabled');

    h.setSetting(SWITCH, true);
    const ok = await h.request('GET', '/api/p/databases/connections');
    expect(ok.status).toBe(200);
  });

  test('enforces Origin checks and view vs operate authorization on every mutating route', async () => {
    const dir = tempDir();
    const dbPath = join(dir, 'ext.db');
    const d = new DatabaseSync(dbPath);
    d.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);');
    d.close();

    const opener = sqliteBackedOpener(dbPath);
    const rw = testHub({ features: [databasesFeature({ openDriver: opener.openDriver })], settings: { [SWITCH]: true } });
    const viewer = testHub({
      features: [databasesFeature({ openDriver: opener.openDriver })],
      settings: { [SWITCH]: true },
      level: 'view',
    });

    const { problems, checked } = await checkGuarded(rw, viewer, { machine: 'local' });
    expect(problems).toEqual([]);
    expect(checked.length).toBeGreaterThanOrEqual(11);

    // A viewer cannot read the connection list either (databases are no
    // operation of a viewer); one who operates can.
    const listRes = await viewer.request('GET', '/api/p/databases/connections');
    expect([listRes.status, (await body(listRes)).error]).toEqual([403, 'forbidden']);
    const operator = testHub({
      features: [databasesFeature({ openDriver: opener.openDriver })],
      settings: { [SWITCH]: true },
      level: 'operate',
    });
    expect((await operator.request('GET', '/api/p/databases/connections')).status).toBe(200);

    // Mobile device class is denied database operations.
    const mobileRes = await rw.hub.fetch(new Request(`${ORIGIN}/api/p/databases/connections`, { headers: { Host: '127.0.0.1:7780' } }), {
      remote: '127.0.0.1',
      desktop: false,
      deviceClass: 'mobile',
    });
    expect(mobileRes.status).toBe(403);
    expect((await body(mobileRes)).error).toBe('device_class_denied');
  });

  test('external connection CRUD, encrypted storage, pagination/filter/sort, 409 conflict and safe audit logs', async () => {
    const dir = tempDir();
    const dbPath = join(dir, 'ext.db');
    const d = new DatabaseSync(dbPath);
    d.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT);
            INSERT INTO users VALUES (1, 'Alice', 'admin'), (2, 'Bob', 'user');`);
    d.close();

    const opener = sqliteBackedOpener(dbPath);
    const h = testHub({ features: [databasesFeature({ openDriver: opener.openDriver })], settings: { [SWITCH]: true } });

    // Create connection with password.
    const createRes = await h.request('POST', '/api/p/databases/connections', {
      origin: ORIGIN,
      body: JSON.stringify({
        name: 'Staging PG',
        engine: 'postgres',
        host: '127.0.0.1',
        port: 5432,
        database: 'staging',
        username: 'postgres',
        password: 'never-log-this-secret',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await body<{ connection: { id: string; hasPassword: boolean } }>(createRes)).connection;
    expect(created.hasPassword).toBe(true);

    // Test connection.
    const testRes = await h.request('POST', `/api/p/databases/connections/${created.id}/test`, { origin: ORIGIN });
    expect(testRes.status).toBe(200);
    expect((await body(testRes)).ok).toBe(true);

    // Schema & filtered rows.
    const schemaRes = await h.request('GET', `/api/p/databases/connections/${created.id}/schema`);
    expect(schemaRes.status).toBe(200);
    expect((await body<{ objects: { name: string }[] }>(schemaRes)).objects[0]?.name).toBe('users');

    const filters = encodeURIComponent(JSON.stringify([{ column: 'role', op: 'eq', value: 'admin' }]));
    const rowsRes = await h.request('GET', `/api/p/databases/connections/${created.id}/rows?table=users&filters=${filters}`);
    expect(rowsRes.status).toBe(200);
    const rowsJson = await body(rowsRes);
    expect(rowsJson.rows).toEqual([{ id: 1, name: 'Alice', role: 'admin' }]);

    // Insert row.
    const insRes = await h.request('POST', `/api/p/databases/connections/${created.id}/rows`, {
      origin: ORIGIN,
      body: JSON.stringify({ table: 'users', values: { id: 3, name: 'Carol', role: 'editor' } }),
    });
    expect(insRes.status).toBe(201);

    // The database's own failures of the user's change and query carry its
    // message as detail; others carry none.
    const dupRes = await h.request('POST', `/api/p/databases/connections/${created.id}/rows`, {
      origin: ORIGIN,
      body: JSON.stringify({ table: 'users', values: { id: 3, name: 'Carol again' } }),
    });
    expect(dupRes.status).toBe(409);
    const dup = await body(dupRes);
    expect(dup.error).toBe('constraint');
    expect(dup.detail).toContain('UNIQUE constraint failed');
    const badColumn = encodeURIComponent(JSON.stringify([{ column: 'nope', op: 'eq', value: 1 }]));
    const badRes = await h.request('GET', `/api/p/databases/connections/${created.id}/rows?table=users&filters=${badColumn}`);
    expect(badRes.status).toBeGreaterThanOrEqual(400);
    expect((await body(badRes)).detail).toBeUndefined();

    // Optimistic conflict on PATCH.
    const conflictRes = await h.request('PATCH', `/api/p/databases/connections/${created.id}/rows`, {
      origin: ORIGIN,
      body: JSON.stringify({
        table: 'users',
        key: { id: 1 },
        original: { id: 1, name: 'Outdated Name', role: 'admin' },
        changes: { name: 'Alice2' },
      }),
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = await body(conflictRes);
    expect(conflictBody.error).toBe('conflict');
    expect(conflictBody.current).toEqual({ id: 1, name: 'Alice', role: 'admin' });

    // Valid update & delete succeed.
    const updRes = await h.request('PATCH', `/api/p/databases/connections/${created.id}/rows`, {
      origin: ORIGIN,
      body: JSON.stringify({
        table: 'users',
        key: { id: 1 },
        original: { id: 1, name: 'Alice', role: 'admin' },
        changes: { name: 'Alice Updated' },
      }),
    });
    expect(updRes.status).toBe(200);

    const delRes = await h.request('POST', `/api/p/databases/connections/${created.id}/rows/delete`, {
      origin: ORIGIN,
      body: JSON.stringify({
        table: 'users',
        key: { id: 3 },
        original: { id: 3, name: 'Carol', role: 'editor' },
      }),
    });
    expect(delRes.status).toBe(200);
    expect((await body(delRes)).deleted).toBe(1);

    // Several rows at once: all or none, each named once, at most a page.
    const many = (rows: unknown) =>
      h.request('POST', `/api/p/databases/connections/${created.id}/rows/delete-many`, {
        origin: ORIGIN,
        body: JSON.stringify({ table: 'users', rows }),
      });
    const ins4 = await h.request('POST', `/api/p/databases/connections/${created.id}/rows`, {
      origin: ORIGIN,
      body: JSON.stringify({ table: 'users', values: { id: 4, name: 'Dan', role: 'user' } }),
    });
    expect(ins4.status).toBe(201);
    const stale = await many([
      { key: { id: 2 }, original: { id: 2, name: 'Bob', role: 'user' } },
      { key: { id: 4 }, original: { id: 4, name: 'Stale', role: 'user' } },
    ]);
    expect(stale.status).toBe(409);
    expect((await body(stale)).current).toEqual({ id: 4, name: 'Dan', role: 'user' });
    const twice = await many([
      { key: { id: 2 }, original: { id: 2 } },
      { key: { id: 2 }, original: { id: 2 } },
    ]);
    expect(twice.status).toBe(400);
    expect((await many([])).status).toBe(400);
    expect((await many(Array.from({ length: 201 }, (_, i) => ({ key: { id: i + 10 }, original: { id: i + 10 } })))).status).toBe(400);
    const left = await body<{ rows: unknown[] }>(await h.request('GET', `/api/p/databases/connections/${created.id}/rows?table=users`));
    expect(left.rows).toHaveLength(3);
    const ok = await many([
      { key: { id: 2 }, original: { id: 2, name: 'Bob', role: 'user' } },
      { key: { id: 4 }, original: { id: 4, name: 'Dan', role: 'user' } },
    ]);
    expect(ok.status).toBe(200);
    expect((await body(ok)).deleted).toBe(2);
    // The audit says how many, never which.
    expect(h.audit.records().some((r) => r.event === 'databases.rows_delete' && r.rows === 2)).toBe(true);
    expect(h.audit.text()).not.toContain('Dan');

    // Explicit session close & connection delete.
    const closeRes = await h.request('DELETE', `/api/p/databases/connections/${created.id}/session`, { origin: ORIGIN });
    expect(closeRes.status).toBe(200);
    expect((await body(closeRes)).closed).toBe(true);

    const rmRes = await h.request('DELETE', `/api/p/databases/connections/${created.id}`, { origin: ORIGIN });
    expect(rmRes.status).toBe(200);

    // Audit records NEVER contain passwords or row data.
    expect(h.audit.text()).not.toContain('never-log-this-secret');
    expect(h.audit.text()).not.toContain('Alice Updated');
    expect(h.audit.records().some((r) => r.event === 'databases.connection_create')).toBe(true);
    expect(h.audit.records().some((r) => r.event === 'databases.row_update')).toBe(true);
  });

  test('arms single-shot session reap timer only while sessions are open and disarms when empty or disabled', async () => {
    const dir = tempDir();
    const dbPath = join(dir, 'ext.db');
    const d = new DatabaseSync(dbPath);
    d.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);');
    d.close();

    const opener = sqliteBackedOpener(dbPath);
    const feature = databasesFeature({ openDriver: opener.openDriver });
    const h = testHub({ features: [feature], settings: { [SWITCH]: true } });
    const stop = running(h.hub);
    try {
      // Zero sessions at startup -> zero reap timer.
      expect(feature.hasReapTimer()).toBe(false);

      const createRes = await h.request('POST', '/api/p/databases/connections', {
        origin: ORIGIN,
        body: JSON.stringify({
          name: 'Local PG',
          engine: 'postgres',
          host: '127.0.0.1',
          port: 5432,
          database: 'db',
          username: 'u',
        }),
      });
      expect(createRes.status).toBe(201);
      const { id } = (await body<{ connection: { id: string } }>(createRes)).connection;
      expect(feature.hasReapTimer()).toBe(false);

      // Opening a session arms the single-shot reap timer.
      expect((await h.request('GET', `/api/p/databases/connections/${id}/schema`)).status).toBe(200);
      expect(feature.sessions()?.size).toBe(1);
      expect(feature.hasReapTimer()).toBe(true);

      // Closing the last session disarms the timer immediately.
      expect((await h.request('DELETE', `/api/p/databases/connections/${id}/session`, { origin: ORIGIN })).status).toBe(200);
      expect(feature.sessions()?.size).toBe(0);
      expect(feature.hasReapTimer()).toBe(false);

      // Disabling the plugin immediately reaps open sessions and disarms the timer.
      expect((await h.request('GET', `/api/p/databases/connections/${id}/schema`)).status).toBe(200);
      expect(feature.hasReapTimer()).toBe(true);
      h.setSetting(SWITCH, false);
      await waitFor('sessions reaped on disable', () => feature.sessions()?.size === 0 && !feature.hasReapTimer());
    } finally {
      await stop();
    }
    expect(feature.hasReapTimer()).toBe(false);
  });

  test('a node of an earlier release, without the action of several rows, is said to be outdated', async () => {
    const dial = agentDialer({
      serve: async (h: Header, conn) => {
        // As dispatch.ts of a node that does not know the action answers.
        await writeLine(conn.stream, refusal(new Fail('bad_params', 400, `unknown action ${JSON.stringify(h.action)}`)));
        conn.reader.release();
        conn.stream.end();
      },
    });
    const machines = testMachines([localSpec(), sshSpec('box')], { dial });
    const stopHub = running(machines);
    const h = testHub({ features: [databasesFeature()], machines, settings: { [SWITCH]: true } });
    try {
      await waitFor('box connected', () => machines.get('box')?.state().status === 'ready');
      const res = await h.request('POST', '/api/m/box/p/databases/sqlite/rows/delete-many', {
        origin: ORIGIN,
        body: JSON.stringify({ path: '/w/a.db', table: 'kv', rows: [{ key: { k: 'a' }, original: { k: 'a' } }], allowWrite: true }),
      });
      expect(res.status).toBe(400);
      expect((await body(res)).error).toBe('outdated');
    } finally {
      await stopHub();
    }
  });

  test('machine SQLite routes bridge to databasesMachine with read-only default and 409 conflict propagation', async () => {
    const root = tempDir();
    const home = join(root, 'home');
    const base = join(home, '.state');
    const work = join(home, 'repo');
    mkdirSync(base, { recursive: true });
    mkdirSync(work, { recursive: true });

    const dbPath = join(work, 'local.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE kv (k TEXT NOT NULL PRIMARY KEY, v TEXT); INSERT INTO kv VALUES ('a', '1');`);
    db.close();

    const ac = new AbortController();
    const expand = (p: string) => (isAbsolute(p) ? p : posix.join(home, p));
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
    const served = databasesMachine().start(env);
    const dial = agentDialer({
      serve: async (h: Header, conn) => {
        if (h.op !== Op.Plugin || h.plugin !== 'databases') {
          await writeLine(conn.stream, { ok: false, error: 'unsupported' });
          return;
        }
        const action = h.action as keyof typeof served.actions;
        const def = databasesProtocol.actions[action];
        const ctx: ActionContext = {
          ...env,
          client: 'hub',
          session: {
            id: 1,
            client: 'hub',
            live: true,
            dialed: () => ({ open: 0, last: 0 }),
            ask: () => Promise.reject(new Error('unused')),
          },
          signal: ac.signal,
        };
        try {
          const params = def.params.parse(h.params ?? {});
          const res = await (served.actions[action] as (p: unknown, c: ActionContext) => Promise<unknown>)(params, ctx);
          await writeLine(conn.stream, { ok: true, plugin: res });
        } catch (err) {
          await writeLine(conn.stream, refusal(err));
        } finally {
          conn.reader.release();
          conn.stream.end();
        }
      },
    });

    const machines = testMachines([localSpec(), sshSpec('box')], { dial });
    const stopHub = running(machines);
    const h = testHub({ features: [databasesFeature()], machines, settings: { [SWITCH]: true } });

    try {
      await waitFor('box connected', () => machines.get('box')?.state().status === 'ready');

      const sRes = await h.request('GET', `/api/m/box/p/databases/sqlite/schema?path=${encodeURIComponent(dbPath)}`);
      expect(sRes.status).toBe(200);
      expect((await body(sRes)).readOnly).toBe(true);

      // Mutation refused with 403 read_only unless allowWrite === true.
      const roRes = await h.request('POST', '/api/m/box/p/databases/sqlite/rows', {
        origin: ORIGIN,
        body: JSON.stringify({ path: dbPath, table: 'kv', values: { k: 'b', v: '2' }, allowWrite: false }),
      });
      expect(roRes.status).toBe(403);
      expect((await body(roRes)).error).toBe('read_only');

      // Explicit allowWrite succeeds.
      const wrRes = await h.request('POST', '/api/m/box/p/databases/sqlite/rows', {
        origin: ORIGIN,
        body: JSON.stringify({ path: dbPath, table: 'kv', values: { k: 'b', v: '2' }, allowWrite: true }),
      });
      expect(wrRes.status).toBe(201);

      // A constraint's refusal carries the database's message as detail
      // across the agent boundary, without the agent's code prefix.
      const dupRes = await h.request('POST', '/api/m/box/p/databases/sqlite/rows', {
        origin: ORIGIN,
        body: JSON.stringify({ path: dbPath, table: 'kv', values: { k: 'b', v: '3' }, allowWrite: true }),
      });
      expect(dupRes.status).toBe(409);
      const dup = await body(dupRes);
      expect(dup.error).toBe('constraint');
      expect(dup.detail).toStartWith('UNIQUE constraint failed');

      // Stale PATCH returns 409 conflict with fresh current row across agent boundary.
      const confRes = await h.request('PATCH', '/api/m/box/p/databases/sqlite/rows', {
        origin: ORIGIN,
        body: JSON.stringify({
          path: dbPath,
          table: 'kv',
          key: { k: 'a' },
          original: { k: 'a', v: 'stale' },
          changes: { v: 'new' },
          allowWrite: true,
        }),
      });
      expect(confRes.status).toBe(409);
      const confJson = await body(confRes);
      expect(confJson.error).toBe('conflict');
      expect(confJson.current).toEqual({ k: 'a', v: '1' });

      // Several rows in one transaction on the machine: refused without
      // allowWrite, all or none, then both.
      const many = (rows: unknown, allowWrite = true) =>
        h.request('POST', '/api/m/box/p/databases/sqlite/rows/delete-many', {
          origin: ORIGIN,
          body: JSON.stringify({ path: dbPath, table: 'kv', rows, allowWrite }),
        });
      const both = [
        { key: { k: 'a' }, original: { k: 'a', v: '1' } },
        { key: { k: 'b' }, original: { k: 'b', v: '2' } },
      ];
      const roMany = await many(both, false);
      expect(roMany.status).toBe(403);
      expect((await body(roMany)).error).toBe('read_only');
      const staleMany = await many([both[0], { key: { k: 'b' }, original: { k: 'b', v: 'stale' } }]);
      expect(staleMany.status).toBe(409);
      expect((await body(staleMany)).current).toEqual({ k: 'b', v: '2' });
      const left = new DatabaseSync(dbPath);
      expect((left.prepare('SELECT COUNT(*) AS n FROM kv').get() as { n: number }).n).toBe(2);
      left.close();
      const okMany = await many(both);
      expect(okMany.status).toBe(200);
      expect((await body(okMany)).deleted).toBe(2);

      const closeRes = await h.request('DELETE', `/api/m/box/p/databases/sqlite/session?path=${encodeURIComponent(dbPath)}`, {
        origin: ORIGIN,
      });
      expect(closeRes.status).toBe(200);
    } finally {
      await stopHub();
      await served.close?.();
      ac.abort();
    }
  });

  test('broadcasts /ws changes on connection, session and row mutations and reloads external databases.json edits', async () => {
    const dir = tempDir();
    const dbPath = join(dir, 'live.db');
    const d = new DatabaseSync(dbPath);
    d.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT);');
    d.close();

    const opener = sqliteBackedOpener(dbPath);
    const store = new ConnectionStore({
      metaFile: join(dir, 'databases.json'),
      credentialsFile: join(dir, 'databases-credentials.json'),
      keyFile: join(dir, 'databases.key'),
      logger: discard,
    });
    const feature = databasesFeature({ store, openDriver: opener.openDriver });
    const h = testHub({ features: [feature], settings: { [SWITCH]: true } });
    const stop = running(h.hub);
    const sent: Array<Record<string, unknown>> = [];
    const handlers = h.hub.pages.connect(
      { send: (d) => void sent.push(JSON.parse(d as string) as Record<string, unknown>), buffered: 0, close() {} },
      { client: 'remote', level: 'admin', who: {} },
    );
    try {
      const createRes = await h.request('POST', '/api/p/databases/connections', {
        origin: ORIGIN,
        body: JSON.stringify({
          name: 'Primary',
          engine: 'postgres',
          host: '127.0.0.1',
          port: 5432,
          database: 'app',
          username: 'app',
          readOnly: false,
        }),
      });
      expect(createRes.status).toBe(201);
      const { id } = (await body<{ connection: { id: string } }>(createRes)).connection;

      const insRes = await h.request('POST', `/api/p/databases/connections/${id}/rows`, {
        origin: ORIGIN,
        body: JSON.stringify({ table: 'items', values: { id: 1, label: 'alpha' } }),
      });
      expect(insRes.status).toBe(201);

      const events = sent.filter((m) => m.t === 'plugin' && m.plugin === 'databases');
      expect(events.some((m) => (m.data as { kind?: string }).kind === 'connections')).toBe(true);
      expect(events.some((m) => (m.data as { kind?: string }).kind === 'table')).toBe(true);

      // External edit on disk reloads connections and pushes `{ kind: 'connections' }`.
      const beforeCount = sent.filter(
        (m) => m.t === 'plugin' && m.plugin === 'databases' && (m.data as { kind?: string }).kind === 'connections',
      ).length;
      writeFileSync(join(dir, 'databases.json'), JSON.stringify({ version: 1, connections: [] }), 'utf8');
      await waitFor(
        'external databases.json reload broadcast',
        () =>
          sent.filter((m) => m.t === 'plugin' && m.plugin === 'databases' && (m.data as { kind?: string }).kind === 'connections').length >
          beforeCount,
      );
      const listed = await body<{ connections: unknown[] }>(await h.request('GET', '/api/p/databases/connections'));
      expect(listed.connections).toHaveLength(0);
    } finally {
      handlers.close?.(1000, '');
      await stop();
    }
  });

  test('supports on-demand single-cell JSON fetch & streaming export for external and SQLite databases', async () => {
    const dir = tempDir();
    const home = join(dir, 'home');
    const base = join(home, '.state');
    const work = join(home, 'work');
    mkdirSync(base, { recursive: true });
    mkdirSync(work, { recursive: true });
    const dbPath = join(work, 'big.db');
    const bigText = 'cell-data-'.repeat(21_000); // 210 KB
    const d = new DatabaseSync(dbPath);
    d.exec('CREATE TABLE blobs (id INTEGER PRIMARY KEY, label TEXT, content TEXT);');
    d.prepare('INSERT INTO blobs (id, label, content) VALUES (?, ?, ?)').run(1, 'doc', bigText);
    d.close();

    const ac = new AbortController();
    const expand = (p: string) => (isAbsolute(p) ? p : posix.join(home, p));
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
    const served = databasesMachine().start(env);
    const opener = sqliteBackedOpener(dbPath);
    const dial = agentDialer({
      serve: async (h: Header, conn) => {
        if (h.op !== Op.Plugin || h.plugin !== 'databases') {
          await writeLine(conn.stream, { ok: false, error: 'unsupported' });
          return;
        }
        const action = h.action as keyof typeof served.actions;
        const def = databasesProtocol.actions[action];
        const ctx: ActionContext = {
          ...env,
          client: 'hub',
          session: {
            id: 1,
            client: 'hub',
            live: true,
            dialed: () => ({ open: 0, last: 0 }),
            ask: () => Promise.reject(new Error('unused')),
          },
          signal: ac.signal,
        };
        try {
          const params = def.params.parse(h.params ?? {});
          const res = await (served.actions[action] as (p: unknown, c: ActionContext) => Promise<unknown>)(params, ctx);
          await writeResult(conn, res);
        } catch (err) {
          await writeLine(conn.stream, refusal(err));
        } finally {
          conn.reader.release();
          conn.stream.end();
        }
      },
    });
    const machines = testMachines([localSpec()], { dial });
    const h = testHub({
      features: [databasesFeature({ openDriver: opener.openDriver })],
      machines,
      settings: { [SWITCH]: true },
    });
    const stop = running(h.hub);
    try {
      await waitFor('local ready', () => machines.get('local')?.state().status === 'ready');

      // 1. Machine SQLite rows truncates 210 KB cell; POST /sqlite/cell returns full JSON & streaming download.
      const rowsRes = await h.request('GET', `/api/m/local/p/databases/sqlite/rows?path=${encodeURIComponent(dbPath)}&table=blobs`);
      expect(rowsRes.status).toBe(200);
      const rowsJson = await body<{ rows: Array<Record<string, unknown>> }>(rowsRes);
      const stub = rowsJson.rows[0]!.content as { truncated: boolean; byteLength: number; sha256: string; preview: string };
      expect(stub.truncated).toBe(true);
      expect(stub.byteLength).toBe(Buffer.byteLength(bigText, 'utf8'));

      const cellRes = await h.request('POST', '/api/m/local/p/databases/sqlite/cell', {
        origin: ORIGIN,
        body: JSON.stringify({ path: dbPath, table: 'blobs', key: { id: 1 }, column: 'content' }),
      });
      expect(cellRes.status).toBe(200);
      const cellJson = await body<{ value: string; byteLength: number; sha256: string; kind: string }>(cellRes);
      expect(cellJson.value).toBe(bigText);
      expect(cellJson.sha256).toBe(stub.sha256);
      expect(cellJson.kind).toBe('text');

      const dlRes = await h.request('POST', '/api/m/local/p/databases/sqlite/cell', {
        origin: ORIGIN,
        body: JSON.stringify({ path: dbPath, table: 'blobs', key: { id: 1 }, column: 'content', download: true }),
      });
      expect(dlRes.status).toBe(200);
      expect(dlRes.headers.get('X-Cell-Sha256')).toBe(stub.sha256);
      expect(dlRes.headers.get('Content-Disposition')).toContain('blobs_content.txt');
      expect(await dlRes.text()).toBe(bigText);

      // 2. External connection POST /connections/:connId/cell works too.
      const createRes = await h.request('POST', '/api/p/databases/connections', {
        origin: ORIGIN,
        body: JSON.stringify({ name: 'Big', engine: 'postgres', host: '127.0.0.1', port: 5432, database: 'app', username: 'u' }),
      });
      const { id } = (await body<{ connection: { id: string } }>(createRes)).connection;
      const extCellRes = await h.request('POST', `/api/p/databases/connections/${id}/cell`, {
        origin: ORIGIN,
        body: JSON.stringify({ table: 'blobs', key: { id: 1 }, column: 'content' }),
      });
      expect(extCellRes.status).toBe(200);
      expect((await body<{ value: string }>(extCellRes)).value).toBe(bigText);
    } finally {
      ac.abort();
      await served.close?.();
      await stop();
    }
  });
});
