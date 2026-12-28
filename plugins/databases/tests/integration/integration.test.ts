import { describe, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { MongoClient, BSON } from '../../../../backend/shared/vendor/mongodb.ts';
import type { DbConnectionSummary } from '../../shared/types.ts';
import { PostgresDriver } from '../../hub/drivers/postgres.ts';
import { MysqlDriver } from '../../hub/drivers/mysql.ts';
import { MongoDriver } from '../../hub/drivers/mongodb.ts';

const docker = async (...args: string[]) => (await promisify(execFile)('docker', args, { timeout: 120_000 })).stdout.trim();
const host = '127.0.0.1';
const database = 'app';
const summary = (engine: DbConnectionSummary['engine'], port: number, username: string): DbConnectionSummary => ({
  id: 'test',
  name: 'test',
  host,
  port,
  database,
  engine,
  username,
  ssl: false,
  hasPassword: true,
  readOnly: false,
  createdAt: '',
  updatedAt: '',
});

async function server(ports: number[], args: string[], run: (id: string, ports: number[]) => Promise<void>) {
  const id = 'db-test-' + randomUUID();
  await docker('run', '-d', '--rm', '--name', id, ...ports.flatMap((p) => ['-p', host + '::' + p]), ...args);
  try {
    const mapped = await Promise.all(ports.map(async (p) => Number((await docker('port', id, String(p))).split(':').at(-1))));
    await run(id, mapped);
  } finally {
    await docker('rm', '-f', id);
  }
}

async function ready(probe: () => Promise<unknown>) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      await probe();
      return;
    } catch (e) {
      if (Date.now() >= deadline) throw e;
      await Bun.sleep(300);
    }
  }
}

describe.skipIf(process.env.INTEGRATION_TESTS !== '1')('live database drivers', () => {
  test('PostgreSQL citext identity, json conflict, generated fields, triggers and a hot standby', async () => {
    const password = randomUUID();
    await server(
      [5432, 5433],
      ['-e', 'POSTGRES_DB=app', '-e', 'POSTGRES_PASSWORD=' + password, 'postgres:17-alpine'],
      async (id, [port, standby]) => {
        const sql = (q: string) =>
          docker(
            'exec',
            '-e',
            'PGPASSWORD=' + password,
            id,
            'psql',
            '-h',
            host,
            '-U',
            'postgres',
            '-d',
            database,
            '-v',
            'ON_ERROR_STOP=1',
            '-c',
            q,
          );
        await ready(() => sql('select 1'));
        await sql(`CREATE EXTENSION citext;
        CREATE TABLE items(k citext PRIMARY KEY, payload json, title text, derived text GENERATED ALWAYS AS (upper(title)) STORED);
        CREATE FUNCTION after_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
        CREATE TRIGGER changed AFTER UPDATE ON items FOR EACH ROW EXECUTE FUNCTION after_update();
        INSERT INTO items VALUES ('key','{"v":1}','one');`);
        const driver = PostgresDriver.open(summary('postgres', port, 'postgres'), { password });
        const table = 'items';
        try {
          const page = await driver.queryRows({ table });
          expect(page.capabilities?.warnings).toContain('triggers');
          expect(page.columns.find((c) => c.name === 'derived')).toMatchObject({ generated: true, writeMode: 'read_only' });
          const change = { table, key: { k: 'key' }, original: page.rows[0], changes: { title: 'two' } };
          expect((await driver.updateRow(change)).updated).toBe(1);
          const original = (await driver.queryRows({ table })).rows[0];
          await sql(`UPDATE items SET payload='{"v":2}'`);
          await expect(driver.updateRow({ ...change, original })).rejects.toMatchObject({ status: 409 });
          const before = (await driver.queryRows({ table })).rows[0];
          await sql("UPDATE items SET k='KEY'");
          await expect(driver.updateRow({ ...change, original: before })).rejects.toMatchObject({ status: 409 });
          await docker(
            'exec',
            '-u',
            'postgres',
            '-e',
            'PGPASSWORD=' + password,
            id,
            'pg_basebackup',
            '-h',
            host,
            '-D',
            '/tmp/standby',
            '-R',
            '-c',
            'fast',
          );
          await docker(
            'exec',
            '-u',
            'postgres',
            id,
            'pg_ctl',
            '-D',
            '/tmp/standby',
            '-o',
            '-p 5433',
            '-l',
            '/tmp/standby.log',
            '-w',
            'start',
          );
          const replica = PostgresDriver.open(summary('postgres', standby, 'postgres'), { password });
          try {
            const row = (await replica.queryRows({ table })).rows[0];
            await expect(replica.updateRow({ ...change, key: { k: 'KEY' }, original: row })).rejects.toMatchObject({ code: 'read_only' });
          } finally {
            await replica.close();
          }
        } finally {
          await driver.close();
        }
      },
    );
  }, 240_000);

  test('MySQL engine and trigger capabilities, strict temporal originals and collation conflicts', async () => {
    const password = randomUUID();
    await server([3306], ['-e', 'MYSQL_ROOT_PASSWORD=' + password, '-e', 'MYSQL_DATABASE=app', 'mysql:8.4'], async (id, [port]) => {
      const sql = (q: string) => docker('exec', '-e', 'MYSQL_PWD=' + password, id, 'mysql', '-h', host, '-uroot', database, '-e', q);
      await ready(() => sql('select 1'));
      expect(await sql('SELECT @@GLOBAL.sql_mode')).toMatch(/STRICT_(ALL|TRANS)_TABLES/);
      await sql(`CREATE TABLE legacy (id int primary key) ENGINE=MyISAM;
        CREATE TABLE items(k varchar(30) PRIMARY KEY, title varchar(30), dt datetime(3), ts timestamp(3)) ENGINE=InnoDB COLLATE=utf8mb4_0900_ai_ci;
        CREATE TRIGGER changed AFTER UPDATE ON items FOR EACH ROW SET @seen=1;
        INSERT INTO items VALUES ('key','one','2025-01-02 03:04:05.123','2025-04-05 06:07:08.456');`);
      const driver = MysqlDriver.open(summary('mysql', port, 'root'), { password });
      try {
        expect((await driver.queryRows({ table: 'legacy' })).capabilities?.insert.allowed).toBe(false);
        const table = 'items';
        const page = await driver.queryRows({ table });
        expect(page.capabilities?.warnings).toContain('triggers');
        const change = { table, key: { k: 'key' }, original: page.rows[0], changes: { title: 'two' } };
        expect((await driver.updateRow(change)).updated).toBe(1);
        for (const title of ['Two', 'Two ']) {
          const original = (await driver.queryRows({ table })).rows[0];
          await sql("UPDATE items SET title='" + title + "'");
          await expect(driver.updateRow({ ...change, original, changes: { title: 'lost' } })).rejects.toMatchObject({ status: 409 });
        }
      } finally {
        await driver.close();
      }
    });
  }, 240_000);

  for (const replica of [false, true])
    test(
      replica ? 'MongoDB replica set rolls back a conflicting batch delete' : 'standalone MongoDB preserves BSON and refuses batch deletes',
      async () => {
        await server([27017], ['mongo:8.0', ...(replica ? ['--replSet', 'rs'] : [])], async (_id, [port]) => {
          const client = new MongoClient('mongodb://' + host + ':' + port, { directConnection: true, serverSelectionTimeoutMS: 10_000 });
          const db = client.db(database);
          const driver = new MongoDriver(client, { database, readOnly: false });
          try {
            if (replica) {
              await client.db('admin').command({ replSetInitiate: { _id: 'rs', members: [{ _id: 0, host: 'localhost:27017' }] } });
              await ready(async () => {
                if (!(await db.command({ hello: 1 })).isWritablePrimary) throw new Error('not primary');
              });
            }
            const table = 'items';
            const items = db.collection(table);
            if (replica) await items.insertMany([{ name: 'a' }, { name: 'b' }]);
            else {
              await items.insertMany([
                {
                  name: 'a',
                  at: new Date('2025-01-01'),
                  price: BSON.Decimal128.fromString('12.30'),
                  big: BSON.Long.fromString('9007199254740995'),
                },
                { name: 'b' },
              ]);
              await db.createCollection('summary', { viewOn: table, pipeline: [] });
              await db.createCollection('metrics', { timeseries: { timeField: 'at' } });
              await db.createCollection('events', { capped: true, size: 4096 });
              for (const name of ['summary', 'metrics'])
                expect((await driver.queryRows({ table: name })).capabilities?.insert.allowed).toBe(false);
              const caps = (await driver.queryRows({ table: 'events' })).capabilities!;
              expect([caps.insert.allowed, caps.update.allowed, caps.delete.allowed, caps.deleteMany.allowed]).toEqual([
                true,
                false,
                false,
                false,
              ]);
              expect((await driver.insertRow({ table: 'events', values: { msg: 'ok' } })).inserted).toBe(1);
              const original = (await driver.queryRows({ table })).rows.find((r) => r.name === 'a')!;
              expect((await driver.updateRow({ table, key: { _id: original._id }, original, changes: { name: 'edited' } })).updated).toBe(
                1,
              );
              const actual = await items.findOne({ name: 'edited' });
              expect(actual?.at).toBeInstanceOf(Date);
              expect(actual?.price).toBeInstanceOf(BSON.Decimal128);
              expect(actual?.big).toBeInstanceOf(BSON.Long);
              expect(actual?.big.toString()).toBe('9007199254740995');
              expect(actual?.price.toString()).toBe('12.30');
              expect(actual?.at.toISOString()).toBe('2025-01-01T00:00:00.000Z');
            }
            const page = await driver.queryRows({ table });
            expect(page.capabilities?.deleteMany.allowed).toBe(replica);
            const rows = page.rows.map((original) => ({ key: { _id: original._id }, original }));
            expect(rows).toHaveLength(2);
            expect((await items.updateOne({ name: rows[1].original.name }, { $set: { name: 'changed' } })).modifiedCount).toBe(1);
            await expect(driver.deleteRows({ table, rows })).rejects.toMatchObject(replica ? { status: 409 } : { code: 'read_only' });
            expect(await items.countDocuments()).toBe(2);
          } finally {
            await driver.close();
          }
        });
      },
      240_000,
    );
});
