import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { writeLine } from '../../../../backend/shared/proto/agentproto/index.ts';
import { enableSetting } from '../../../../backend/kernel/config/toggles.ts';
import {
  agentDialer,
  checkGuarded,
  localSpec,
  running,
  sshSpec,
  TEST_ORIGIN,
  testHub,
  testMachines,
  waitFor,
  type TestHubOptions,
} from '../../../../backend/kernel/testing.ts';
import { Fail } from '../../../../backend/kernel/fail.ts';
import { refusal, servePlugin } from '../../../../backend/machine/dispatch.ts';
import type { MachineSide } from '../../../../backend/machine/feature.ts';
import { databasesPlugin, type DatabasesOptions, type DriverOpener } from '../index.ts';
import { SessionManager } from '../sessions.ts';
import { databasesMachine } from '../../machine/index.ts';
import { SqliteDriver } from '../../shared/drivers/sqlite.ts';
import { sqliteMachine, tempSqlite, withSqlite } from '../../tests/sqlite.ts';

const SWITCH = 'plugins.databases.enabled';
const connections = '/api/p/databases/connections';

async function body<T = Record<string, unknown>>(response: Promise<Response>, status = 200): Promise<T> {
  const res = await response;
  expect(res.status).toBe(status);
  return (await res.json()) as T;
}

/** Keep the external engine's identity on the wire while executing locally. */
function sqliteOpener(path: string): DriverOpener {
  return async (summary) => {
    const inner = new SqliteDriver(path, { readOnly: summary.readOnly });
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
}

function databaseHub(options: DatabasesOptions = {}, env: Pick<TestHubOptions, 'machines' | 'storage'> = {}) {
  const feature = databasesPlugin(options);
  const h = testHub({ ...env, catalog: [feature], settings: { [SWITCH]: true } });
  const send = (method: string, path: string, payload?: unknown) =>
    h.request(method, path, { origin: TEST_ORIGIN, body: JSON.stringify(payload) });

  async function create(password?: string) {
    const data = {
      name: 'Staging PG',
      engine: 'postgres',
      host: '127.0.0.1',
      port: 5432,
      database: 'staging',
      username: 'postgres',
      password,
    };
    const { connection } = await body<{ connection: { id: string; hasPassword: boolean } }>(send('POST', connections, data), 201);
    expect(connection.hasPassword).toBe(!!password);
    return { id: connection.id, url: `${connections}/${connection.id}` };
  }
  return { ...h, feature, send, create };
}

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function machineHub(dial: ReturnType<typeof agentDialer>, machine = 'box', openDriver?: DriverOpener) {
  const machines = testMachines(machine === 'local' ? [localSpec()] : [localSpec(), sshSpec(machine)], { dial });
  const h = databaseHub({ openDriver }, { machines });
  cleanups.push(running(h.hub));
  await waitFor('machine connected', () => machines.get(machine)?.ready === true);
  return { ...h, sqlite: `/api/m/${machine}/p/databases/sqlite` };
}

function sqliteBridge() {
  const { ctx, work, stop } = sqliteMachine();
  const machine: MachineSide = databasesMachine();
  const served = machine.start(ctx);
  const features = new Map([[machine.protocol.id, { protocol: machine.protocol, served }]]);
  cleanups.push(async () => {
    stop.abort();
    await served.close?.();
  });
  const dial = agentDialer({
    serve: (header, conn) => servePlugin(conn, header, features, (signal) => ({ ...ctx, signal }), ctx.signal, discard),
  });
  return { work, dial };
}

describe('database routes', () => {
  test('guards mutations from foreign origins and serves paired phones while enabled', async () => {
    const feature = databasesPlugin();
    expect(enableSetting(feature.declarations())).toBe(SWITCH);
    const h = testHub({ catalog: [feature] });
    expect((await h.request('GET', connections)).status).toBe(200);
    await h.setSetting(SWITCH, false);
    expect(await body(h.request('GET', connections), 404)).toMatchObject({ error: 'plugin_disabled' });
    await h.setSetting(SWITCH, true);
    expect((await h.request('GET', connections)).status).toBe(200);
    expect((await h.request('GET', connections, { deviceClass: 'mobile' })).status).toBe(200);
    const { problems, checked } = await checkGuarded(h, { machine: 'local' });
    expect(problems).toEqual([]);
    expect(checked.length).toBeGreaterThanOrEqual(11);
  });

  test('external CRUD reports constraints and stale rows without leaking row values or credentials to the audit', async () => {
    const path = tempSqlite(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT);
      INSERT INTO users VALUES (1, 'Alice', 'admin'), (2, 'Bob', 'user');
    `);
    const h = databaseHub({ openDriver: sqliteOpener(path) });
    const secret = 'never-log-this-secret';
    const { url } = await h.create(secret);
    const rows = url + '/rows';
    expect(await body(h.send('POST', url + '/test'))).toMatchObject({ ok: true });
    expect(await body(h.request('GET', url + '/schema'))).toMatchObject({ engine: 'postgres', objects: [{ name: 'users' }] });

    const alice = { id: 1, name: 'Alice', role: 'admin' };
    const bob = { id: 2, name: 'Bob', role: 'user' };
    const carol = { id: 3, name: 'Carol', role: 'editor' };
    const dan = { id: 4, name: 'Dan', role: 'user' };
    const filter = (column: string, value: unknown) => {
      const q = new URLSearchParams({ table: 'users', filters: JSON.stringify([{ column, op: 'eq', value }]) });
      return h.request('GET', rows + '?' + q);
    };
    expect((await body(filter('role', 'admin'))).rows).toEqual([alice]);
    const insert = (values: typeof alice) => h.send('POST', rows, { table: 'users', values });
    expect((await insert(carol)).status).toBe(201);

    // Only the database's own error carries its message as detail.
    const duplicate = await body(insert({ ...carol, name: 'Carol again' }), 409);
    expect(duplicate.error).toBe('constraint');
    expect(duplicate.detail).toContain('UNIQUE constraint failed');
    const badColumn = await filter('nope', 1);
    expect(badColumn.status).toBeGreaterThanOrEqual(400);
    expect(await badColumn.json()).not.toHaveProperty('detail');

    const target = (original: typeof alice) => ({ key: { id: original.id }, original });
    const edit = (original: typeof alice) =>
      h.send('PATCH', rows, { table: 'users', ...target(original), changes: { name: 'Alice Updated' } });
    expect(await body(edit({ ...alice, name: 'Outdated' }), 409)).toMatchObject({ error: 'conflict', current: alice });
    expect((await edit(alice)).status).toBe(200);
    expect(await body(h.send('POST', rows + '/delete', { table: 'users', ...target(carol) }))).toMatchObject({ deleted: 1 });

    const many = (rowsToDelete: unknown[]) => h.send('POST', rows + '/delete-many', { table: 'users', rows: rowsToDelete });
    expect((await insert(dan)).status).toBe(201);
    const stale = await body(many([target(bob), target({ ...dan, name: 'Stale' })]), 409);
    expect(stale.current).toEqual(dan);
    expect((await many([target(bob), target(bob)])).status).toBe(400);
    expect((await many([])).status).toBe(400);
    const oversized = Array.from({ length: 201 }, (_, i) => target({ ...bob, id: i + 10 }));
    expect((await many(oversized)).status).toBe(400);
    expect((await body(h.request('GET', rows + '?table=users'))).rows).toHaveLength(3);
    expect((await body(many([target(bob), target(dan)]))).deleted).toBe(2);

    expect((await body(h.send('DELETE', url + '/session'))).closed).toBe(true);
    expect((await h.send('DELETE', url)).status).toBe(200);
    for (const value of [secret, 'Dan', 'Alice Updated']) expect(h.audit.text()).not.toContain(value);
    expect(h.audit.records().some((r) => r.event === 'databases.rows_delete' && r.rows === 2)).toBe(true);
    expect(h.audit.records().some((r) => r.event === 'databases.connection_create')).toBe(true);
    expect(h.audit.records().some((r) => r.event === 'databases.row_update')).toBe(true);
  });

  test('probes share the session limit, but only pooled sessions keep an idle timer', async () => {
    const h = databaseHub({
      openDriver: sqliteOpener(tempSqlite('CREATE TABLE t (id INTEGER PRIMARY KEY)')),
      sessions: new SessionManager({ logger: discard, maxSessions: () => 1 }),
    });
    const { feature } = h;
    const stop = running(h.hub);
    try {
      expect(feature.hasReapTimer()).toBe(false);
      const { url } = await h.create();
      expect(feature.hasReapTimer()).toBe(false);
      const schema = () => h.request('GET', url + '/schema');
      expect((await schema()).status).toBe(200);
      expect(feature.sessions()?.size).toBe(1);
      expect(feature.hasReapTimer()).toBe(true);
      expect((await body(h.send('POST', url + '/test'), 429)).error).toBe('too_many_sessions');
      expect((await h.send('DELETE', url + '/session')).status).toBe(200);
      expect((await body(h.send('POST', url + '/test'))).ok).toBe(true);
      expect(feature.sessions()?.size).toBe(0);
      expect(feature.hasReapTimer()).toBe(false);
      expect((await schema()).status).toBe(200);
      expect(feature.hasReapTimer()).toBe(true);
      await h.setSetting(SWITCH, false);
      await waitFor('sessions reaped on disable', () => feature.sessions()?.size === 0 && !feature.hasReapTimer());
    } finally {
      await stop();
    }
    expect(feature.hasReapTimer()).toBe(false);
  });

  test('older nodes cannot silently ignore file identity or fall back to individual deletes', async () => {
    const calls: unknown[] = [];
    const dial = agentDialer({
      serve: async (header, conn) => {
        calls.push(header.params);
        const reason = header.action === 'insert' ? 'databases.insert: missing path' : `unknown action ${JSON.stringify(header.action)}`;
        await writeLine(conn.stream, refusal(new Fail('bad_params', 400, reason)));
        conn.reader.release();
        conn.stream.end();
      },
    });
    const h = await machineHub(dial);
    const file = { path: '/w/a.db', fileId: 'prior-read' };
    const target = { ...file, table: 'kv', allowWrite: true };
    expect((await body(h.send('POST', h.sqlite + '/rows', { ...target, values: { k: 'a' } }), 400)).error).toBe('outdated');
    const request = h.send('POST', h.sqlite + '/rows/delete-many', {
      ...target,
      rows: [{ key: { k: 'a' }, original: { k: 'a' } }],
    });
    expect((await body(request, 400)).error).toBe('outdated');
    expect(calls).toHaveLength(2);
    for (const params of calls) {
      expect(params).not.toHaveProperty('path');
      expect(params).toMatchObject({ file });
    }
  });

  test('machine SQLite routes enforce read-only defaults and return conflicts across the agent boundary', async () => {
    const { work, dial } = sqliteBridge();
    const path = tempSqlite(
      "CREATE TABLE kv (k TEXT NOT NULL PRIMARY KEY, v TEXT); INSERT INTO kv VALUES ('a', '1');",
      join(work, 'local.sqlite'),
    );
    const h = await machineHub(dial);
    const query = '?path=' + encodeURIComponent(path);
    const schema = await body(h.request('GET', h.sqlite + '/schema' + query));
    expect(schema.readOnly).toBe(true);
    const rows = h.sqlite + '/rows';
    const { fileId } = await body(h.request('GET', rows + query + '&table=kv'));
    expect(fileId).toBe(schema.fileId);
    const target = { path, table: 'kv', fileId };
    const invalid = (id?: string) => h.send('POST', rows, { ...target, fileId: id, values: { k: 'b', v: 'old' }, allowWrite: true });
    expect((await invalid()).status).toBe(400);
    expect((await body(invalid('stale'), 410)).error).toBe('session_closed');
    const insert = (v: string, allowWrite: boolean) => h.send('POST', rows, { ...target, values: { k: 'b', v }, allowWrite });
    expect((await body(insert('2', false), 403)).error).toBe('read_only');
    expect((await insert('2', true)).status).toBe(201);

    const duplicate = await body(insert('3', true), 409);
    expect(duplicate.error).toBe('constraint');
    expect(duplicate.detail).toStartWith('UNIQUE constraint failed');

    const row = (k: string, v: string) => ({ key: { k }, original: { k, v } });
    const a = row('a', '1');
    const b = row('b', '2');
    const patch = h.send('PATCH', rows, { ...target, ...row('a', 'stale'), changes: { v: 'new' }, allowWrite: true });
    expect(await body(patch, 409)).toMatchObject({ error: 'conflict', current: a.original });

    const many = (second: typeof b, allowWrite = true) =>
      h.send('POST', rows + '/delete-many', { ...target, rows: [a, second], allowWrite });
    expect((await body(many(b, false), 403)).error).toBe('read_only');
    expect((await body(many(row('b', 'stale')), 409)).current).toEqual(b.original);
    expect(withSqlite(path, (db) => db.prepare('SELECT COUNT(*) AS n FROM kv').get()?.n)).toBe(2);
    expect((await body(many(b))).deleted).toBe(2);
    expect((await h.send('DELETE', h.sqlite + '/session' + query)).status).toBe(200);
  });

  test('external changes broadcast and retire only the affected session, including a switch to read-only', async () => {
    const dir = tempDir('db-live-');
    const openDriver = sqliteOpener(tempSqlite('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)'));
    const h = databaseHub({ openDriver }, { storage: { settingsPath: join(dir, 'settings.json'), hubId: 'database-test' } });
    cleanups.push(running(h.hub));
    const events: string[] = [];
    const handlers = h.hub.pages.connect(
      {
        send(data) {
          const msg = JSON.parse(String(data));
          if (msg.t === 'plugin' && msg.plugin === 'databases') events.push(msg.data.kind);
        },
        buffered: 0,
        close() {},
      },
      { client: 'remote', who: {} },
    );
    cleanups.push(() => handlers.close?.(1000, ''));

    const a = await h.create();
    const b = await h.create();
    const insert = (id: number) => h.send('POST', a.url + '/rows', { table: 'items', values: { id, label: 'alpha' } });
    expect((await insert(1)).status).toBe(201);
    expect((await h.request('GET', b.url + '/schema')).status).toBe(200);
    expect(events).toContain('connections');
    expect(events).toContain('table');
    const file = h.feature.store()!.metaFile;
    const metadata = JSON.parse(readFileSync(file, 'utf8'));
    metadata.connections.find((item: { id: string }) => item.id === a.id).readOnly = true;
    events.length = 0;
    writeFileSync(file, JSON.stringify(metadata));
    await waitFor('external connection reload', () => events.includes('connections'));
    expect(h.feature.sessions()?.list()).toMatchObject([{ connId: b.id }]);
    expect((await body(insert(2), 403)).error).toBe('read_only');

    writeFileSync(file, '{');
    expect((await body(h.request('GET', connections), 500)).error).toBe('corrupt');
    expect(h.feature.store()!.list()).toHaveLength(2);
    expect((await body(insert(3), 500)).error).toBe('corrupt');

    writeFileSync(file, JSON.stringify({ version: 1, connections: [] }));
    expect((await body(h.request('GET', connections))).connections).toEqual([]);
    expect(h.feature.sessions()?.list()).toEqual([]);
  });

  test('a deleted connection cannot reopen while its driver is still closing', async () => {
    const closing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const open = sqliteOpener(tempSqlite('CREATE TABLE t (n INTEGER)'));
    const h = databaseHub({
      openDriver: async (summary, credentials) => {
        const driver = await open(summary, credentials);
        return {
          ...driver,
          async close() {
            closing.resolve();
            await release.promise;
            await driver.close();
          },
        };
      },
    });
    const { url } = await h.create();
    const schema = () => h.request('GET', url + '/schema');
    expect((await schema()).status).toBe(200);
    const deleting = h.send('DELETE', url);
    try {
      await closing.promise;
      expect((await body(schema(), 404)).error).toBe('not_found');
    } finally {
      release.resolve();
    }
    expect((await deleting).status).toBe(200);
    expect(h.feature.sessions()?.size).toBe(0);
  });

  test('a truncated cell is available as JSON and as a streaming download on both routes', async () => {
    const { work, dial } = sqliteBridge();
    const path = tempSqlite('CREATE TABLE blobs (id INTEGER PRIMARY KEY, content TEXT)', join(work, 'big.db'));
    const value = 'cell-data-'.repeat(21_000);
    withSqlite(path, (db) => db.prepare('INSERT INTO blobs VALUES (1, ?)').run(value));
    const h = await machineHub(dial, 'local', sqliteOpener(path));
    const { url } = await h.create();

    for (const [base, location] of [
      [h.sqlite, { path }],
      [url, {}],
    ] as const) {
      const query = new URLSearchParams({ ...location, table: 'blobs' });
      const page = await body<{ rows: Array<{ content: { sha256: string } }> }>(h.request('GET', base + '/rows?' + query));
      const stub = page.rows[0]!.content;
      expect(stub).toMatchObject({ truncated: true, byteLength: Buffer.byteLength(value) });
      const cell = { ...location, table: 'blobs', key: { id: 1 }, column: 'content' };
      const json = await body(h.send('POST', base + '/cell', cell));
      expect(json).toMatchObject({ value, kind: 'text', sha256: stub.sha256 });
      const download = await h.send('POST', base + '/cell', { ...cell, download: true });
      expect(download.status).toBe(200);
      expect(download.headers.get('X-Cell-Sha256')).toBe(stub.sha256);
      expect(download.headers.get('Content-Disposition')).toContain('blobs_content.txt');
      expect(await download.text()).toBe(value);
    }
  });
});
