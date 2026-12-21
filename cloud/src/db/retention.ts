import type { SqlDatabase } from './adapter';

/**
 * Retention sweep removing expired transient rows (sessions, device codes,
 * pairing sessions, leases, tickets, push deduplication records, and stale
 * rate-limit windows). Runtime-agnostic (no Node built-ins) so it runs in
 * both Cloudflare Workers Cron triggers and the local Bun server.
 */
export async function pruneExpiredRecords(db: SqlDatabase, now: number): Promise<void> {
  const cutoffRevoked = now - 24 * 60 * 60 * 1000;
  await db.batch([
    {
      sql: 'DELETE FROM sessions WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)',
      params: [now, cutoffRevoked],
    },
    { sql: 'DELETE FROM hub_sessions WHERE expires_at <= ?', params: [now] },
    { sql: 'DELETE FROM device_codes WHERE expires_at <= ?', params: [now] },
    { sql: 'DELETE FROM pairing_sessions WHERE expires_at <= ? AND status != ?', params: [now, 'confirmed'] },
    { sql: 'DELETE FROM session_leases WHERE expires_at <= ?', params: [now] },
    { sql: 'DELETE FROM signaling_tickets WHERE expires_at <= ?', params: [now] },
    { sql: 'DELETE FROM push_deliveries WHERE expires_at <= ?', params: [now] },
    { sql: 'DELETE FROM rate_limits WHERE (window_start + window_ms) <= ?', params: [now] },
  ]);
}
