import type { SqlDatabase } from '../db/adapter';
import { CloudError, type CloudServiceContext, type PublicUser, type UserRow } from '../types';
import { randomString } from './crypto';

export const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,31}$/;

export function toPublicUser(u: UserRow): PublicUser {
  return {
    id: u.id,
    username: u.username,
    email: u.email,
    display_name: u.display_name,
    role: u.role,
    status: u.status,
    totp_enabled: u.totp_enabled === 1,
    has_password: Boolean(u.password_hash),
    oidc_linked: Boolean(u.oidc_issuer && u.oidc_subject),
    created_at: u.created_at,
    last_login_at: u.last_login_at,
  };
}

export function validateUsername(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new CloudError(400, 'invalid_username', 'Username is required');
  }
  const s = raw.trim();
  if (!USERNAME_RE.test(s)) {
    throw new CloudError(400, 'invalid_username', "Username must be 2-32 characters: letters, digits, '.', '_', '-'");
  }
  return s;
}

export function validatePassword(raw: unknown, field = 'password'): string {
  if (typeof raw !== 'string' || raw.length < 8 || raw.length > 256) {
    throw new CloudError(400, `invalid_${field}`, `${field} must be 8-256 characters`);
  }
  return raw;
}

export function normalizeEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new CloudError(400, 'invalid_email', 'Valid email address is required');
  }
  return email;
}

export function normalizeOptionalEmail(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new CloudError(400, 'invalid_email', 'Email must be a string');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return normalizeEmail(trimmed);
}

export function normalizeOptionalDisplayName(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new CloudError(400, 'invalid_display_name', 'display_name must be a string');
  }
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned) return null;
  if (cleaned.length > 64) {
    throw new CloudError(400, 'invalid_display_name', 'display_name must be at most 64 characters');
  }
  return cleaned;
}

/** Escape SQLite LIKE wildcards; use with `ESCAPE '\\'`. */
export function likeArg(q: string): string {
  return `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
}

export async function getUserById(db: SqlDatabase, userId: string): Promise<UserRow | null> {
  return db.first<UserRow>('SELECT * FROM users WHERE id = ?', [userId]);
}

export async function hasActiveAdmin(db: SqlDatabase): Promise<boolean> {
  const row = await db.first<{ x: number }>("SELECT 1 AS x FROM users WHERE role = 'admin' AND status = 'active' LIMIT 1");
  return row !== null;
}

export async function otherActiveAdmins(db: SqlDatabase, excludeUserId: string): Promise<number> {
  const row = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active' AND id != ?", [
    excludeUserId,
  ]);
  return row?.n ?? 0;
}

export async function uniqueUsername(db: SqlDatabase, wanted: string): Promise<string> {
  let base = wanted
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 28);
  if (!USERNAME_RE.test(base)) {
    base = `user-${randomString(6).toLowerCase()}`;
  }
  for (let i = 1; i < 50; i++) {
    const candidate = i === 1 ? base : `${base}-${i}`;
    const taken = await db.first<{ x: number }>('SELECT 1 AS x FROM users WHERE username = ? COLLATE NOCASE', [candidate]);
    if (!taken) return candidate;
  }
  return `${base.slice(0, 24)}-${randomString(4).toLowerCase()}`;
}

/**
 * Collects all device IDs and affected hub IDs for a user so signaling DOs
 * can immediately kick every connected client and hub socket on disable/delete.
 */
export async function collectUserSignalingTargets(db: SqlDatabase, userId: string): Promise<{ deviceIds: string[]; hubIds: string[] }> {
  const [devRows, hubRows] = await Promise.all([
    db.all<{ id: string }>('SELECT id FROM devices WHERE account_id = ?', [userId]),
    db.all<{ hub_id: string }>(
      `SELECT DISTINCT hub_id FROM (
         SELECT hub_id FROM hub_directory WHERE account_id = ?
         UNION
         SELECT hub_id FROM hub_device_pairings WHERE account_id = ?
         UNION
         SELECT hub_id FROM session_leases WHERE account_id = ?
         UNION
         SELECT hub_id FROM signaling_tickets WHERE account_id = ?
       )`,
      [userId, userId, userId, userId],
    ),
  ]);
  return {
    deviceIds: devRows.map((r) => r.id),
    hubIds: hubRows.map((r) => r.hub_id),
  };
}

export async function notifyUserSocketsRevoked(
  ctx: CloudServiceContext,
  targets: { deviceIds: string[]; hubIds: string[] },
  reason: string,
): Promise<void> {
  if (!ctx.signalingNotifier || targets.hubIds.length === 0) return;
  const tasks: Promise<void>[] = [];
  for (const deviceId of targets.deviceIds) {
    tasks.push(ctx.signalingNotifier.revokeDevice(deviceId, targets.hubIds));
  }
  if (ctx.signalingNotifier.revokeHub) {
    for (const hubId of targets.hubIds) {
      tasks.push(ctx.signalingNotifier.revokeHub(hubId, reason));
    }
  }
  await Promise.all(tasks);
}
