import { readFileSync } from 'node:fs';
import type { SqlDatabase } from './adapter';

const MIGRATION_0001_URL = new URL('../../migrations/0001_init.sql', import.meta.url);

export function loadInitialMigrationSql(): string {
  return readFileSync(MIGRATION_0001_URL, 'utf8');
}

/**
 * Applies the D1 migration SQL to a local SQLite adapter (used by the local
 * debug server and test suite).
 */
export async function applyLocalMigrations(db: SqlDatabase): Promise<void> {
  await db.exec(loadInitialMigrationSql());
}

/**
 * Retention sweep removing expired transient rows (OTPs, device codes, OIDC
 * states, pairing sessions, leases, tickets, push deduplication records, and
 * stale rate-limit windows).
 */
export async function pruneExpiredRecords(db: SqlDatabase, now: number): Promise<void> {
  const cutoffRateLimit = now - 24 * 60 * 60 * 1000;
  await db.batch([
    { sql: 'DELETE FROM email_otps WHERE expires_at <= ?', params: [now] },
    { sql: 'DELETE FROM device_codes WHERE expires_at <= ?', params: [now] },
    { sql: 'DELETE FROM oidc_states WHERE expires_at <= ?', params: [now] },
    {
      sql: 'DELETE FROM account_sessions WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)',
      params: [now, cutoffRateLimit],
    },
    { sql: 'DELETE FROM pairing_sessions WHERE expires_at <= ? AND status != ?', params: [now, 'confirmed'] },
    { sql: 'DELETE FROM session_leases WHERE expires_at <= ?', params: [now] },
    { sql: 'DELETE FROM signaling_tickets WHERE expires_at <= ?', params: [now] },
    { sql: 'DELETE FROM push_deliveries WHERE expires_at <= ?', params: [now] },
    { sql: 'DELETE FROM rate_limits WHERE (window_start + window_ms) <= ?', params: [now] },
  ]);
}
