import { readFileSync } from 'node:fs';
import type { SqlDatabase } from './adapter';
export { pruneExpiredRecords } from './retention';

const MIGRATION_0001_URL = new URL('../../migrations/0001_init.sql', import.meta.url);

export function loadInitialMigrationSql(): string {
  return readFileSync(MIGRATION_0001_URL, 'utf8');
}

/**
 * Applies the D1 migration SQL to a local SQLite adapter (used by the local
 * dev server and test suite).
 */
export async function applyLocalMigrations(db: SqlDatabase): Promise<void> {
  await db.exec(loadInitialMigrationSql());
}
