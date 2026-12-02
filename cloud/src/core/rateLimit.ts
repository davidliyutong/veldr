import type { SqlDatabase } from '../db/adapter';
import { CloudError, type CloudConfig, type RateLimitPolicy } from '../types';

export const DEFAULT_RATE_LIMITS: RateLimitPolicy = {
  setupPerCaller: { limit: 15, windowMs: 15 * 60_000 },
  loginPerCaller: { limit: 30, windowMs: 15 * 60_000 },
  loginPerIdentity: { limit: 10, windowMs: 15 * 60_000 },
  totpManagePerUser: { limit: 5, windowMs: 15 * 60_000 },
  deviceCodeStartPerCaller: { limit: 15, windowMs: 15 * 60_000 },
  deviceCodePollPerCode: { limit: 60, windowMs: 10 * 60_000 },
  ticketIssuePerAccount: { limit: 60, windowMs: 60_000 },
  ticketIssuePerDevice: { limit: 30, windowMs: 60_000 },
  pushRelayPerRouting: { limit: 120, windowMs: 60_000 },
};

export function resolveRateLimits(config: CloudConfig): RateLimitPolicy {
  return {
    ...DEFAULT_RATE_LIMITS,
    ...config.rateLimits,
  };
}

export interface RateLimitResult {
  allowed: boolean;
  count: number;
  remaining: number;
  resetAt: number;
  retryAfterSec: number;
}

interface RateLimitRow {
  count: number;
  window_start: number;
  window_ms: number;
}

/**
 * Atomically increments a fixed-window rate-limit bucket in SQLite/D1.
 * Expired windows are reset in the same atomic UPSERT statement.
 */
export async function checkRateLimit(
  db: SqlDatabase,
  bucketKey: string,
  limit: number,
  windowMs: number,
  now: number,
): Promise<RateLimitResult> {
  const row = await db.first<RateLimitRow>(
    `INSERT INTO rate_limits (bucket_key, count, window_start, window_ms)
     VALUES (?, 1, ?, ?)
     ON CONFLICT (bucket_key) DO UPDATE SET
       count = CASE
         WHEN (rate_limits.window_start + rate_limits.window_ms) <= excluded.window_start THEN 1
         ELSE rate_limits.count + 1
       END,
       window_start = CASE
         WHEN (rate_limits.window_start + rate_limits.window_ms) <= excluded.window_start THEN excluded.window_start
         ELSE rate_limits.window_start
       END,
       window_ms = excluded.window_ms
     RETURNING count, window_start, window_ms`,
    [bucketKey, now, windowMs],
  );

  const count = row?.count ?? 1;
  const windowStart = row?.window_start ?? now;
  const activeWindowMs = row?.window_ms ?? windowMs;
  const resetAt = windowStart + activeWindowMs;
  const allowed = count <= limit;
  const remaining = Math.max(0, limit - count);
  const retryAfterSec = allowed ? 0 : Math.max(1, Math.ceil((resetAt - now) / 1000));

  return { allowed, count, remaining, resetAt, retryAfterSec };
}

export async function assertRateLimit(
  db: SqlDatabase,
  bucketKey: string,
  limit: number,
  windowMs: number,
  now: number,
  errorCode = 'rate_limited',
  status = 429,
): Promise<RateLimitResult> {
  const res = await checkRateLimit(db, bucketKey, limit, windowMs, now);
  if (!res.allowed) {
    throw new CloudError(status, errorCode, 'Too many requests', {
      retryAfterSec: res.retryAfterSec,
      resetAt: res.resetAt,
    });
  }
  return res;
}
