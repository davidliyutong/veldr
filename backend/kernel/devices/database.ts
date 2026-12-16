// @state pairing-tables | Hub database and pairing namespace | file replacement or migration | check the borrowed handle and its supported columns | permit changes only under the current writer lock | Pairing store
// @state-input shared-database | The current connection and layout decide which pairing tables can be written
import { featureAccess, withShared, type DB } from '#shared/store/index.ts';
import { Fail } from '../fail.ts';

type Tables = ReturnType<typeof featureAccess>;

export function writablePairingTables(tables: Tables) {
  if (!tables.writable) throw new Fail('database_read_only', 409, 'pairing database is read-only');
  return tables.db;
}

export abstract class PairingTables {
  readonly path: string;
  private readonly inspect: (db: DB) => Tables;

  protected constructor(path: string, feature: string, migrations: readonly string[]) {
    this.path = path;
    // Both readers support their first release on a newer, read-only layout.
    this.inspect = (db) => featureAccess(db, feature, migrations, 1);
    withShared(path, this.inspect);
  }

  get readOnly(): boolean {
    return this.withDB(({ writable }) => !writable);
  }

  protected withDB<T>(run: (tables: Tables) => T, mode?: 'update' | 'durable'): T {
    return withShared(this.path, (db) => {
      const tables = this.inspect(db);
      if (!mode || !tables.writable) return run(tables);
      // A concurrent migration can finish while we wait for the writer.
      return db[mode](() => run(this.inspect(db)));
    });
  }

  protected durable<T>(write: (db: DB) => T): T {
    return this.withDB((tables) => write(writablePairingTables(tables)), 'durable');
  }
}
