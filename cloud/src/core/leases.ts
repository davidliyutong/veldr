import { CloudError, type CloudServiceContext, type SessionLeaseRecord } from '../types';
import { getAccountById } from './auth';
import { randomId, randomToken, sha256Hex, timingSafeEqualString } from './crypto';
import { getDeviceById } from './devices';
import { getHubById } from './directory';

/** Cloud-discovered session authorization leases have a hard 5-minute max TTL (PLAN.md §8.3). */
export const MAX_LEASE_TTL_MS = 5 * 60_000;

interface LeaseRow {
  id: string;
  account_id: string;
  hub_id: string;
  device_id: string;
  token_hash: string;
  expires_at: number;
  renewed_count: number;
  revoked_at: number | null;
  created_at: number;
  updated_at: number;
}

interface PairingIndexRow {
  revoked_at: number | null;
}

function mapLeaseRow(row: LeaseRow): SessionLeaseRecord {
  return {
    id: row.id,
    accountId: row.account_id,
    hubId: row.hub_id,
    deviceId: row.device_id,
    expiresAt: row.expires_at,
    renewedCount: row.renewed_count,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Verifies live cloud authorization state for (accountId, hubId, deviceId).
 * Rejects immediately if the device, pairing, account, or Hub publication is inactive.
 */
export async function assertCloudSessionAuthorized(
  ctx: CloudServiceContext,
  input: { accountId: string; hubId: string; deviceId: string; requirePairing?: boolean },
): Promise<void> {
  const account = await getAccountById(ctx.db, input.accountId);
  if (!account || account.disabled) {
    throw new CloudError(403, 'account_disabled', 'Account is disabled');
  }

  const device = await getDeviceById(ctx.db, input.deviceId);
  if (!device || device.accountId !== input.accountId) {
    throw new CloudError(404, 'device_not_found', 'Device not found');
  }
  if (device.revokedAt !== null) {
    throw new CloudError(403, 'device_revoked', 'Device has been revoked');
  }

  const hub = await getHubById(ctx.db, input.hubId);
  if (!hub || hub.accountId !== input.accountId) {
    throw new CloudError(404, 'hub_not_found', 'Hub not found');
  }
  if (!hub.published) {
    throw new CloudError(403, 'hub_unpublished', 'Hub is not published to cloud directory');
  }

  const pairing = await ctx.db.first<PairingIndexRow>('SELECT revoked_at FROM hub_device_pairings WHERE hub_id = ? AND device_id = ?', [
    input.hubId,
    input.deviceId,
  ]);
  if (pairing && pairing.revoked_at !== null) {
    throw new CloudError(403, 'pairing_revoked', 'Pairing has been revoked');
  }
  if (input.requirePairing && !pairing) {
    throw new CloudError(403, 'device_not_paired', 'Device is not paired with this Hub');
  }
}

/**
 * Issues a short-lived cloud discovery session lease (strictly <= 5 min TTL).
 */
export async function issueSessionLease(
  ctx: CloudServiceContext,
  input: {
    accountId: string;
    hubId: string;
    deviceId: string;
    ttlMs?: number;
    requirePairing?: boolean;
  },
): Promise<{ lease: SessionLeaseRecord; leaseToken: string; ttlMs: number }> {
  const now = ctx.now();
  await assertCloudSessionAuthorized(ctx, {
    accountId: input.accountId,
    hubId: input.hubId,
    deviceId: input.deviceId,
    requirePairing: input.requirePairing,
  });

  if (input.ttlMs !== undefined && (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0)) {
    throw new CloudError(400, 'invalid_ttl', 'Lease TTL must be positive');
  }
  const ttlMs = Math.min(input.ttlMs ?? MAX_LEASE_TTL_MS, MAX_LEASE_TTL_MS);
  const expiresAt = now + ttlMs;
  const leaseId = randomId('lease');
  const leaseToken = randomToken(32);
  const tokenHash = await sha256Hex(leaseToken);

  await ctx.db.run(
    `INSERT INTO session_leases (
       id, account_id, hub_id, device_id, token_hash, expires_at, renewed_count, revoked_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
    [leaseId, input.accountId, input.hubId, input.deviceId, tokenHash, expiresAt, now, now],
  );

  const row = await ctx.db.first<LeaseRow>('SELECT * FROM session_leases WHERE id = ?', [leaseId]);
  return {
    lease: mapLeaseRow(row!),
    leaseToken,
    ttlMs,
  };
}

/**
 * Renews a cloud discovery session lease by up to 5 minutes.
 * Re-verifies device revocation, pairing status, and Hub publication on every renewal.
 */
export async function renewSessionLease(
  ctx: CloudServiceContext,
  input: { leaseId: string; leaseToken: string; ttlMs?: number },
): Promise<{ lease: SessionLeaseRecord; ttlMs: number }> {
  const now = ctx.now();
  if (!input.leaseToken || input.leaseToken.length > 256) {
    throw new CloudError(401, 'invalid_lease_token', 'Invalid lease token');
  }

  const row = await ctx.db.first<LeaseRow>('SELECT * FROM session_leases WHERE id = ?', [input.leaseId]);
  if (!row) {
    throw new CloudError(404, 'lease_not_found', 'Session lease not found');
  }
  const candidateHash = await sha256Hex(input.leaseToken);
  if (!timingSafeEqualString(candidateHash, row.token_hash)) {
    throw new CloudError(401, 'invalid_lease_token', 'Invalid lease token');
  }

  // Always check live device status first so cloud revocation reports device_revoked immediately.
  const device = await getDeviceById(ctx.db, row.device_id);
  if (!device || device.revokedAt !== null) {
    if (row.revoked_at === null) {
      await ctx.db.run('UPDATE session_leases SET revoked_at = ?, updated_at = ? WHERE id = ?', [now, now, row.id]);
    }
    throw new CloudError(403, 'device_revoked', 'Device has been revoked');
  }

  if (row.revoked_at !== null) {
    throw new CloudError(403, 'lease_revoked', 'Session lease has been revoked');
  }
  if (row.expires_at <= now) {
    throw new CloudError(410, 'lease_expired', 'Session lease has expired');
  }

  try {
    await assertCloudSessionAuthorized(ctx, {
      accountId: row.account_id,
      hubId: row.hub_id,
      deviceId: row.device_id,
    });
  } catch (err) {
    if (err instanceof CloudError && (err.code === 'device_revoked' || err.code === 'pairing_revoked' || err.code === 'account_disabled')) {
      await ctx.db.run('UPDATE session_leases SET revoked_at = ?, updated_at = ? WHERE id = ?', [now, now, row.id]);
    }
    throw err;
  }

  if (input.ttlMs !== undefined && (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0)) {
    throw new CloudError(400, 'invalid_ttl', 'Lease TTL must be positive');
  }
  const ttlMs = Math.min(input.ttlMs ?? MAX_LEASE_TTL_MS, MAX_LEASE_TTL_MS);
  const newExpiresAt = now + ttlMs;

  const updateRes = await ctx.db.run(
    `UPDATE session_leases
     SET expires_at = ?, renewed_count = renewed_count + 1, updated_at = ?
     WHERE id = ? AND revoked_at IS NULL AND expires_at > ?`,
    [newExpiresAt, now, row.id, now],
  );
  if (updateRes.changes !== 1) {
    throw new CloudError(410, 'lease_expired', 'Session lease could not be renewed');
  }

  const updated = await ctx.db.first<LeaseRow>('SELECT * FROM session_leases WHERE id = ?', [row.id]);
  return {
    lease: mapLeaseRow(updated!),
    ttlMs,
  };
}

/**
 * Checks whether a lease is currently active and its device has not been revoked.
 */
export async function verifySessionLease(
  ctx: CloudServiceContext,
  input: { leaseId: string; leaseToken: string },
): Promise<SessionLeaseRecord> {
  const now = ctx.now();
  const row = await ctx.db.first<LeaseRow>('SELECT * FROM session_leases WHERE id = ?', [input.leaseId]);
  if (!row) {
    throw new CloudError(404, 'lease_not_found', 'Session lease not found');
  }
  const candidateHash = await sha256Hex(input.leaseToken);
  if (!timingSafeEqualString(candidateHash, row.token_hash)) {
    throw new CloudError(401, 'invalid_lease_token', 'Invalid lease token');
  }
  const device = await getDeviceById(ctx.db, row.device_id);
  if (!device || device.revokedAt !== null) {
    throw new CloudError(403, 'device_revoked', 'Device has been revoked');
  }
  if (row.revoked_at !== null) {
    throw new CloudError(403, 'lease_revoked', 'Session lease has been revoked');
  }
  if (row.expires_at <= now) {
    throw new CloudError(410, 'lease_expired', 'Session lease has expired');
  }
  await assertCloudSessionAuthorized(ctx, {
    accountId: row.account_id,
    hubId: row.hub_id,
    deviceId: row.device_id,
  });
  return mapLeaseRow(row);
}

export async function revokeSessionLease(ctx: CloudServiceContext, input: { leaseId: string; accountId: string }): Promise<void> {
  const now = ctx.now();
  const res = await ctx.db.run(
    'UPDATE session_leases SET revoked_at = ?, updated_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL',
    [now, now, input.leaseId, input.accountId],
  );
  if (res.changes === 0) {
    const exists = await ctx.db.first<{ id: string }>('SELECT id FROM session_leases WHERE id = ? AND account_id = ?', [
      input.leaseId,
      input.accountId,
    ]);
    if (!exists) throw new CloudError(404, 'lease_not_found', 'Session lease not found');
  }
}
