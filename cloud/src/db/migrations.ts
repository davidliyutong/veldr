import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SqlDatabase } from './adapter';
export { pruneExpiredRecords } from './retention';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));
const MIGRATION_0001_URL = new URL('../../migrations/0001_init.sql', import.meta.url);

export function loadInitialMigrationSql(): string {
  return readFileSync(MIGRATION_0001_URL, 'utf8');
}

export function loadLocalMigrations(): Array<{ name: string; sql: string }> {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));
  return files.map((name) => ({
    name,
    sql: readFileSync(join(MIGRATIONS_DIR, name), 'utf8'),
  }));
}

/**
 * Applies pending D1 migration SQL files in order to a local SQLite adapter
 * (used by the local dev server and test suite), tracking applied files so
 * repeated startups against a persistent SQLite file are idempotent.
 */
export async function applyLocalMigrations(db: SqlDatabase): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS _local_migrations (
      name TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
  `);
  const appliedRows = await db.all<{ name: string }>('SELECT name FROM _local_migrations');
  const applied = new Set(appliedRows.map((row) => row.name));

  for (const migration of loadLocalMigrations()) {
    if (applied.has(migration.name)) continue;
    await db.exec(migration.sql);
    await db.run('INSERT INTO _local_migrations (name, applied_at) VALUES (?, ?)', [migration.name, Date.now()]);
  }
}
