import type { SqlBatchStatement, SqlDatabase, SqlParam } from '../db/adapter';
import { CloudError, type CloudServiceContext, type DeviceClass, type DeviceRecord, type SigningAlgorithm } from '../types';
import { base64UrlDecode, randomId } from './crypto';

export const MAX_ACTIVE_DEVICES_PER_ACCOUNT = 64;

interface DeviceRow {
  id: string;
  account_id: string;
  name: string;
  pubkey: string;
  signing_pubkey: string;
  signing_alg: SigningAlgorithm;
  device_class: DeviceClass;
  push_pubkey: string | null;
  revoked_at: number | null;
  last_seen_at: number;
  created_at: number;
}

export function mapDeviceRow(row: DeviceRow): DeviceRecord {
  return {
    id: row.id,
    accountId: row.account_id,
    name: row.name,
    pubkey: row.pubkey,
    signingPubkey: row.signing_pubkey,
    signingAlg: row.signing_alg,
    deviceClass: row.device_class,
    pushPubkey: row.push_pubkey,
    revokedAt: row.revoked_at,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
  };
}

export function validateDeviceClass(value: unknown): DeviceClass {
  if (value === 'desktop' || value === 'mobile') return value;
  throw new CloudError(400, 'invalid_device_class', 'deviceClass must be desktop or mobile');
}

export function validateSigningAlgorithm(value: unknown): SigningAlgorithm {
  if (value === undefined || value === null || value === 'Ed25519') return 'Ed25519';
  if (value === 'ES256') return 'ES256';
  throw new CloudError(400, 'invalid_signing_alg', 'signingAlg must be Ed25519 or ES256');
}

export function validatePublicKey(pubkey: string, fieldName = 'pubkey'): string {
  const trimmed = pubkey.trim();
  if (!trimmed || trimmed.length > 512) {
    throw new CloudError(400, `invalid_${fieldName}`, `Invalid ${fieldName}`);
  }
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as JsonWebKey;
      if (!parsed.kty) throw new Error('missing kty');
      return trimmed;
    } catch {
      throw new CloudError(400, `invalid_${fieldName}`, `Invalid JWK ${fieldName}`);
    }
  }
  try {
    const raw = base64UrlDecode(trimmed);
    if (raw.byteLength < 32 || raw.byteLength > 256) {
      throw new Error('length');
    }
    return trimmed;
  } catch {
    throw new CloudError(400, `invalid_${fieldName}`, `Invalid base64url ${fieldName}`);
  }
}

export function sanitizeDeviceName(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned || cleaned.length > 64) {
    throw new CloudError(400, 'invalid_device_name', 'Device name must be 1..64 characters');
  }
  return cleaned;
}

export async function getDeviceById(db: SqlDatabase, deviceId: string): Promise<DeviceRecord | null> {
  const row = await db.first<DeviceRow>('SELECT * FROM devices WHERE id = ?', [deviceId]);
  return row ? mapDeviceRow(row) : null;
}

export async function requireActiveOwnedDevice(
  db: SqlDatabase,
  accountId: string,
  deviceId: string,
  opts?: { notFoundMessage?: string; revokedMessage?: string },
): Promise<DeviceRecord> {
  const device = await getDeviceById(db, deviceId);
  if (!device || device.accountId !== accountId) {
    throw new CloudError(404, 'device_not_found', opts?.notFoundMessage ?? 'Device not found');
  }
  if (device.revokedAt !== null) {
    throw new CloudError(403, 'device_revoked', opts?.revokedMessage ?? 'Device has been revoked');
  }
  return device;
}

/** A device's registration, validated. */
export interface DeviceRegistration {
  accountId: string;
  name: string;
  pubkey: string;
  signingPubkey: string;
  signingAlg: SigningAlgorithm;
  deviceClass: DeviceClass;
  pushPubkey: string | null;
}

export function validateDeviceRegistration(input: {
  accountId: string;
  name: string;
  pubkey: string;
  signingPubkey?: string;
  signingAlg?: SigningAlgorithm;
  deviceClass: DeviceClass;
  pushPubkey?: string | null;
}): DeviceRegistration {
  const name = sanitizeDeviceName(input.name);
  const deviceClass = validateDeviceClass(input.deviceClass);
  const pubkey = validatePublicKey(input.pubkey, 'pubkey');
  const signingAlg = validateSigningAlgorithm(input.signingAlg);
  const signingPubkey = input.signingPubkey ? validatePublicKey(input.signingPubkey, 'signing_pubkey') : pubkey;
  const pushPubkey = input.pushPubkey ? validatePublicKey(input.pushPubkey, 'push_pubkey') : null;
  return { accountId: input.accountId, name, pubkey, signingPubkey, signingAlg, deviceClass, pushPubkey };
}

/** Refuses a new device key when the account has no room for another active device. */
export async function assertDeviceRoom(db: SqlDatabase, accountId: string): Promise<void> {
  const countRow = await db.first<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM devices WHERE account_id = ? AND revoked_at IS NULL', [
    accountId,
  ]);
  if ((countRow?.cnt ?? 0) >= MAX_ACTIVE_DEVICES_PER_ACCOUNT) {
    throw new CloudError(429, 'device_limit_reached', 'Maximum active devices reached for account');
  }
}

const DEVICE_COLUMNS = `id, account_id, name, pubkey, signing_pubkey, signing_alg, device_class,
       push_pubkey, revoked_at, last_seen_at, created_at`;

/** A key the account already has keeps its id and takes the new details, unless revoked. */
const DEVICE_ON_CONFLICT = `ON CONFLICT (account_id, pubkey) DO UPDATE SET
       name = excluded.name,
       signing_pubkey = excluded.signing_pubkey,
       signing_alg = excluded.signing_alg,
       device_class = excluded.device_class,
       push_pubkey = COALESCE(excluded.push_pubkey, devices.push_pubkey),
       last_seen_at = excluded.last_seen_at
     WHERE devices.revoked_at IS NULL`;

function deviceValues(id: string, d: DeviceRegistration, now: number): SqlParam[] {
  return [id, d.accountId, d.name, d.pubkey, d.signingPubkey, d.signingAlg, d.deviceClass, d.pushPubkey, now, now];
}

/**
 * The statement of a batch that registers a device while `when` (an SQL
 * condition with its parameters) holds: a key the account already has keeps
 * its id and takes the new details unless revoked, and a new key needs room
 * for another active device. When either does not hold it writes nothing.
 */
export function registerDeviceStatement(d: DeviceRegistration, now: number, when: SqlBatchStatement): SqlBatchStatement {
  return {
    sql: `INSERT INTO devices (${DEVICE_COLUMNS})
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?
     WHERE (${when.sql})
       AND (EXISTS (SELECT 1 FROM devices WHERE account_id = ? AND pubkey = ?)
            OR (SELECT COUNT(*) FROM devices WHERE account_id = ? AND revoked_at IS NULL) < ?)
     ${DEVICE_ON_CONFLICT}`,
    params: [
      ...deviceValues(randomId('dev'), d, now),
      ...(when.params ?? []),
      d.accountId,
      d.pubkey,
      d.accountId,
      MAX_ACTIVE_DEVICES_PER_ACCOUNT,
    ],
  };
}

export async function registerDevice(
  ctx: CloudServiceContext,
  input: {
    accountId: string;
    name: string;
    pubkey: string;
    signingPubkey?: string;
    signingAlg?: SigningAlgorithm;
    deviceClass: DeviceClass;
    pushPubkey?: string | null;
  },
): Promise<DeviceRecord> {
  const now = ctx.now();
  const reg = validateDeviceRegistration(input);
  const { name, pubkey, signingPubkey, signingAlg, deviceClass, pushPubkey } = reg;

  const existing = await ctx.db.first<DeviceRow>('SELECT * FROM devices WHERE account_id = ? AND pubkey = ?', [input.accountId, pubkey]);
  if (existing) {
    if (existing.revoked_at !== null) {
      throw new CloudError(403, 'device_revoked', 'Device key has been revoked');
    }
    await ctx.db.run(
      `UPDATE devices
       SET name = ?, signing_pubkey = ?, signing_alg = ?, device_class = ?,
           push_pubkey = COALESCE(?, push_pubkey), last_seen_at = ?
       WHERE id = ?`,
      [name, signingPubkey, signingAlg, deviceClass, pushPubkey, now, existing.id],
    );
    const updated = await ctx.db.first<DeviceRow>('SELECT * FROM devices WHERE id = ?', [existing.id]);
    return mapDeviceRow(updated!);
  }

  await assertDeviceRoom(ctx.db, input.accountId);

  await ctx.db.run(
    `INSERT INTO devices (${DEVICE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
     ${DEVICE_ON_CONFLICT}`,
    deviceValues(randomId('dev'), reg, now),
  );
  const inserted = await ctx.db.first<DeviceRow>('SELECT * FROM devices WHERE account_id = ? AND pubkey = ?', [input.accountId, pubkey]);
  if (!inserted || inserted.revoked_at !== null) {
    throw new CloudError(403, 'device_revoked', 'Device key has been revoked');
  }
  return mapDeviceRow(inserted);
}

export async function listDevices(ctx: CloudServiceContext, accountId: string): Promise<DeviceRecord[]> {
  const rows = await ctx.db.all<DeviceRow>('SELECT * FROM devices WHERE account_id = ? ORDER BY created_at DESC', [accountId]);
  return rows.map(mapDeviceRow);
}

/**
 * Cloud-side device revocation. Immediately invalidates all active leases,
 * unused signaling tickets, pairings, push subscriptions, and device-bound
 * sessions, and notifies live signaling Hubs to disconnect the device.
 */
export async function revokeDevice(
  ctx: CloudServiceContext,
  input: { accountId: string; deviceId: string },
): Promise<{ device: DeviceRecord; affectedHubIds: string[] }> {
  const now = ctx.now();
  const existing = await ctx.db.first<DeviceRow>('SELECT * FROM devices WHERE id = ? AND account_id = ?', [
    input.deviceId,
    input.accountId,
  ]);
  if (!existing) {
    throw new CloudError(404, 'device_not_found', 'Device not found');
  }

  const hubRows = await ctx.db.all<{ hub_id: string }>(
    `SELECT DISTINCT hub_id FROM (
       SELECT hub_id FROM hub_device_pairings WHERE device_id = ?
       UNION
       SELECT hub_id FROM session_leases WHERE device_id = ?
       UNION
       SELECT hub_id FROM signaling_tickets WHERE device_id = ?
     )`,
    [input.deviceId, input.deviceId, input.deviceId],
  );
  const affectedHubIds = hubRows.map((r) => r.hub_id);

  await ctx.db.batch([
    {
      sql: 'UPDATE devices SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? AND account_id = ?',
      params: [now, input.deviceId, input.accountId],
    },
    {
      sql: 'UPDATE session_leases SET revoked_at = ?, updated_at = ? WHERE device_id = ? AND revoked_at IS NULL',
      params: [now, now, input.deviceId],
    },
    {
      sql: 'UPDATE signaling_tickets SET redeemed_at = ? WHERE device_id = ? AND redeemed_at IS NULL',
      params: [now, input.deviceId],
    },
    {
      sql: 'UPDATE hub_device_pairings SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL',
      params: [now, input.deviceId],
    },
    {
      sql: 'UPDATE push_subscriptions SET disabled_at = ?, updated_at = ? WHERE device_id = ? AND disabled_at IS NULL',
      params: [now, now, input.deviceId],
    },
    {
      sql: 'UPDATE sessions SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL',
      params: [now, input.deviceId],
    },
  ]);

  if (ctx.signalingNotifier && affectedHubIds.length > 0) {
    await ctx.signalingNotifier.revokeDevice(input.deviceId, affectedHubIds);
  }

  const updated = await ctx.db.first<DeviceRow>('SELECT * FROM devices WHERE id = ?', [input.deviceId]);
  return {
    device: mapDeviceRow(updated!),
    affectedHubIds,
  };
}
