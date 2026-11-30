import { PAIR_POP_DOMAIN } from '../brand';
import {
  CloudError,
  type CloudServiceContext,
  type DeviceClass,
  type EndpointCandidate,
  type PairingSessionRecord,
  type SigningAlgorithm,
} from '../types';
import { randomId, randomToken, sha256Hex, timingSafeEqualString, utf8Encode, verifyPopSignature } from './crypto';
import {
  getDeviceById,
  registerDevice,
  sanitizeDeviceName,
  validateDeviceClass,
  validatePublicKey,
  validateSigningAlgorithm,
} from './devices';
import { getHubById, validateEndpoints } from './directory';

/** QR pairing sessions have a strict 5-minute maximum TTL (PLAN.md §8.3). */
export const MAX_PAIRING_TTL_MS = 5 * 60_000;

interface PairingSessionRow {
  id: string;
  hub_id: string;
  account_id: string;
  hub_pubkey: string;
  credential_hash: string;
  challenge: string;
  status: 'open' | 'claimed' | 'confirmed' | 'expired' | 'cancelled';
  claimed_device_id: string | null;
  claimed_device_pubkey: string | null;
  claimed_signing_pubkey: string | null;
  claimed_signing_alg: SigningAlgorithm | null;
  claimed_device_class: DeviceClass | null;
  claimed_device_name: string | null;
  claimed_push_pubkey: string | null;
  claimed_pop_verified: number;
  claimed_at: number | null;
  confirmed_by: string | null;
  confirmed_device_id: string | null;
  confirmed_at: number | null;
  expires_at: number;
  created_at: number;
}

export interface QrPairingPayload {
  v: 1;
  sessionId: string;
  hubId: string;
  hubPubkey: string;
  credential: string;
  challenge: string;
  expiresAt: number;
  directEndpoints?: EndpointCandidate[];
}

export function mapPairingRow(row: PairingSessionRow): PairingSessionRecord {
  return {
    id: row.id,
    hubId: row.hub_id,
    accountId: row.account_id,
    hubPubkey: row.hub_pubkey,
    challenge: row.challenge,
    status: row.status,
    claimedDeviceId: row.claimed_device_id,
    claimedDevicePubkey: row.claimed_device_pubkey,
    claimedSigningPubkey: row.claimed_signing_pubkey,
    claimedSigningAlg: row.claimed_signing_alg,
    claimedDeviceClass: row.claimed_device_class,
    claimedDeviceName: row.claimed_device_name,
    claimedPushPubkey: row.claimed_push_pubkey,
    claimedPopVerified: row.claimed_pop_verified === 1,
    claimedAt: row.claimed_at,
    confirmedBy: row.confirmed_by,
    confirmedDeviceId: row.confirmed_device_id,
    confirmedAt: row.confirmed_at,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

/**
 * Canonical domain-separated Proof-of-Possession message signed by the scanning
 * device to prove possession of its private key and bind both peer public keys.
 */
export function buildPairingPopMessage(input: {
  sessionId: string;
  hubId: string;
  hubPubkey: string;
  devicePubkey: string;
  challenge: string;
}): string {
  return [PAIR_POP_DOMAIN, input.sessionId, input.hubId, input.hubPubkey, input.devicePubkey, input.challenge].join('\n');
}

/**
 * Creates a one-time QR pairing session for a Hub with a strict 5-minute max TTL.
 */
export async function createPairingSession(
  ctx: CloudServiceContext,
  input: {
    accountId: string;
    hubId: string;
    ttlMs?: number;
    directEndpoints?: EndpointCandidate[];
  },
): Promise<{ session: PairingSessionRecord; credential: string; qrPayload: QrPairingPayload }> {
  const now = ctx.now();
  const hub = await getHubById(ctx.db, input.hubId);
  if (!hub) {
    throw new CloudError(404, 'hub_not_found', 'Hub not found');
  }
  if (hub.accountId !== input.accountId) {
    throw new CloudError(403, 'hub_forbidden', 'Hub belongs to another account');
  }

  if (input.ttlMs !== undefined && (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0)) {
    throw new CloudError(400, 'invalid_ttl', 'ttlMs must be positive');
  }
  const effectiveTtlMs = Math.min(input.ttlMs ?? MAX_PAIRING_TTL_MS, MAX_PAIRING_TTL_MS);
  const expiresAt = now + effectiveTtlMs;
  const directEndpoints = input.directEndpoints ? validateEndpoints(input.directEndpoints) : undefined;

  const id = randomId('pair');
  const credential = randomToken(32);
  const credentialHash = await sha256Hex(credential);
  const challenge = randomToken(24);

  await ctx.db.run(
    `INSERT INTO pairing_sessions (
       id, hub_id, account_id, hub_pubkey, credential_hash, challenge, status,
       claimed_pop_verified, expires_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'open', 0, ?, ?)`,
    [id, hub.hubId, input.accountId, hub.hubPubkey, credentialHash, challenge, expiresAt, now],
  );

  const row = await ctx.db.first<PairingSessionRow>('SELECT * FROM pairing_sessions WHERE id = ?', [id]);
  const session = mapPairingRow(row!);
  const qrPayload: QrPairingPayload = {
    v: 1,
    sessionId: session.id,
    hubId: hub.hubId,
    hubPubkey: hub.hubPubkey,
    credential,
    challenge,
    expiresAt,
    ...(directEndpoints && directEndpoints.length > 0 ? { directEndpoints } : {}),
  };

  return { session, credential, qrPayload };
}

export async function getPairingSession(
  ctx: CloudServiceContext,
  input: { sessionId: string; accountId: string },
): Promise<PairingSessionRecord> {
  const now = ctx.now();
  const row = await ctx.db.first<PairingSessionRow>('SELECT * FROM pairing_sessions WHERE id = ? AND account_id = ?', [
    input.sessionId,
    input.accountId,
  ]);
  if (!row) {
    throw new CloudError(404, 'pairing_not_found', 'Pairing session not found');
  }
  if ((row.status === 'open' || row.status === 'claimed') && row.expires_at <= now) {
    await ctx.db.run("UPDATE pairing_sessions SET status = 'expired' WHERE id = ? AND status IN ('open', 'claimed')", [row.id]);
    return { ...mapPairingRow(row), status: 'expired' };
  }
  return mapPairingRow(row);
}

/**
 * Step 2 of QR pairing: scanning device presents the one-time QR credential
 * and proves possession of its private key via a cryptographic signature over
 * the session challenge and both public keys.
 */
export async function claimPairingSession(
  ctx: CloudServiceContext,
  input: {
    sessionId: string;
    accountId: string;
    credential: string;
    deviceId?: string;
    deviceName?: string;
    deviceClass?: DeviceClass;
    devicePubkey?: string;
    signingPubkey?: string;
    signingAlg?: SigningAlgorithm;
    pushPubkey?: string | null;
    popSignature: string;
  },
): Promise<PairingSessionRecord> {
  const now = ctx.now();
  const row = await ctx.db.first<PairingSessionRow>('SELECT * FROM pairing_sessions WHERE id = ?', [input.sessionId]);
  if (!row) {
    throw new CloudError(404, 'pairing_not_found', 'Pairing session not found');
  }
  if (row.account_id !== input.accountId) {
    throw new CloudError(403, 'pairing_forbidden', 'Pairing session belongs to another account');
  }
  if (row.expires_at <= now || row.status === 'expired') {
    if (row.status !== 'expired' && row.status !== 'confirmed') {
      await ctx.db.run("UPDATE pairing_sessions SET status = 'expired' WHERE id = ?", [row.id]);
    }
    throw new CloudError(410, 'pairing_expired', 'QR pairing session has expired');
  }
  if (row.status === 'confirmed') {
    throw new CloudError(409, 'pairing_already_confirmed', 'Pairing session has already been confirmed');
  }
  if (row.status === 'claimed') {
    throw new CloudError(409, 'pairing_already_claimed', 'Pairing session has already been claimed');
  }
  if (row.status === 'cancelled') {
    throw new CloudError(410, 'pairing_cancelled', 'Pairing session was cancelled');
  }

  if (!input.credential || input.credential.length > 256) {
    throw new CloudError(401, 'pairing_invalid_credential', 'Invalid pairing credential');
  }
  const candidateHash = await sha256Hex(input.credential);
  if (!timingSafeEqualString(candidateHash, row.credential_hash)) {
    throw new CloudError(401, 'pairing_invalid_credential', 'Invalid pairing credential');
  }

  let resolvedDeviceId: string | null = null;
  let devicePubkey: string;
  let signingPubkey: string;
  let signingAlg: SigningAlgorithm;
  let deviceClass: DeviceClass;
  let deviceName: string;
  let pushPubkey: string | null = input.pushPubkey ? validatePublicKey(input.pushPubkey, 'push_pubkey') : null;

  if (input.deviceId) {
    const dev = await getDeviceById(ctx.db, input.deviceId);
    if (!dev || dev.accountId !== input.accountId) {
      throw new CloudError(404, 'device_not_found', 'Device not found');
    }
    if (dev.revokedAt !== null) {
      throw new CloudError(403, 'device_revoked', 'Revoked devices cannot pair');
    }
    resolvedDeviceId = dev.id;
    devicePubkey = dev.pubkey;
    signingPubkey = dev.signingPubkey;
    signingAlg = dev.signingAlg;
    deviceClass = dev.deviceClass;
    deviceName = input.deviceName ? sanitizeDeviceName(input.deviceName) : dev.name;
    pushPubkey = pushPubkey ?? dev.pushPubkey;
  } else {
    if (!input.devicePubkey || !input.deviceName || !input.deviceClass) {
      throw new CloudError(400, 'pairing_missing_device_info', 'deviceId or (devicePubkey, deviceName, deviceClass) is required');
    }
    devicePubkey = validatePublicKey(input.devicePubkey, 'device_pubkey');
    signingAlg = validateSigningAlgorithm(input.signingAlg);
    signingPubkey = input.signingPubkey ? validatePublicKey(input.signingPubkey, 'signing_pubkey') : devicePubkey;
    deviceClass = validateDeviceClass(input.deviceClass);
    deviceName = sanitizeDeviceName(input.deviceName);
  }

  if (!input.popSignature || typeof input.popSignature !== 'string') {
    throw new CloudError(401, 'pairing_invalid_pop', 'Proof-of-possession signature is required');
  }

  const canonical = buildPairingPopMessage({
    sessionId: row.id,
    hubId: row.hub_id,
    hubPubkey: row.hub_pubkey,
    devicePubkey,
    challenge: row.challenge,
  });

  const popOk = await verifyPopSignature(signingAlg, signingPubkey, utf8Encode(canonical), input.popSignature);
  if (!popOk) {
    throw new CloudError(401, 'pairing_invalid_pop', 'Proof-of-possession signature verification failed');
  }

  // Atomic single-winner claim transition.
  const claimRes = await ctx.db.run(
    `UPDATE pairing_sessions
     SET status = 'claimed',
         claimed_device_id = ?,
         claimed_device_pubkey = ?,
         claimed_signing_pubkey = ?,
         claimed_signing_alg = ?,
         claimed_device_class = ?,
         claimed_device_name = ?,
         claimed_push_pubkey = ?,
         claimed_pop_verified = 1,
         claimed_at = ?
     WHERE id = ? AND status = 'open' AND expires_at > ?`,
    [resolvedDeviceId, devicePubkey, signingPubkey, signingAlg, deviceClass, deviceName, pushPubkey, now, row.id, now],
  );

  if (claimRes.changes !== 1) {
    const fresh = await ctx.db.first<PairingSessionRow>('SELECT * FROM pairing_sessions WHERE id = ?', [row.id]);
    if (!fresh || fresh.expires_at <= now || fresh.status === 'expired') {
      throw new CloudError(410, 'pairing_expired', 'QR pairing session has expired');
    }
    if (fresh.status === 'confirmed') {
      throw new CloudError(409, 'pairing_already_confirmed', 'Pairing session has already been confirmed');
    }
    throw new CloudError(409, 'pairing_already_claimed', 'Pairing session has already been claimed');
  }

  const updated = await ctx.db.first<PairingSessionRow>('SELECT * FROM pairing_sessions WHERE id = ?', [row.id]);
  return mapPairingRow(updated!);
}

/**
 * Step 3 of QR pairing: Hub operator confirms the claimed device in desktop UI
 * or CLI. Enforces atomic single-winner confirmation so concurrent confirmations
 * can never produce more than one winner.
 */
export async function confirmPairingSession(
  ctx: CloudServiceContext,
  input: {
    sessionId: string;
    accountId: string;
    confirmedBy: string;
    expectedDevicePubkey?: string;
  },
): Promise<{
  session: PairingSessionRecord;
  pairing: {
    hubId: string;
    hubPubkey: string;
    deviceId: string;
    devicePubkey: string;
    deviceClass: DeviceClass;
    deviceName: string;
    pushPubkey: string | null;
    confirmedBy: string;
    confirmedAt: number;
  };
}> {
  const now = ctx.now();
  const confirmedBy = input.confirmedBy.trim().slice(0, 64);
  if (!confirmedBy) {
    throw new CloudError(400, 'invalid_confirmed_by', 'confirmedBy is required');
  }

  const row = await ctx.db.first<PairingSessionRow>('SELECT * FROM pairing_sessions WHERE id = ? AND account_id = ?', [
    input.sessionId,
    input.accountId,
  ]);
  if (!row) {
    throw new CloudError(404, 'pairing_not_found', 'Pairing session not found');
  }
  if (row.status === 'confirmed') {
    throw new CloudError(409, 'pairing_already_confirmed', 'Pairing session has already been confirmed');
  }
  if (row.expires_at <= now || row.status === 'expired') {
    if (row.status !== 'expired') {
      await ctx.db.run("UPDATE pairing_sessions SET status = 'expired' WHERE id = ? AND status != 'confirmed'", [row.id]);
    }
    throw new CloudError(410, 'pairing_expired', 'QR pairing session has expired');
  }
  if (row.status !== 'claimed' || row.claimed_pop_verified !== 1 || !row.claimed_device_pubkey || !row.claimed_device_class) {
    throw new CloudError(409, 'pairing_not_claimed', 'Pairing session has not been claimed with verified PoP');
  }
  if (input.expectedDevicePubkey && input.expectedDevicePubkey !== row.claimed_device_pubkey) {
    throw new CloudError(409, 'pairing_pubkey_mismatch', 'Claimed device public key does not match expected key');
  }

  // Pre-check that the claimed device (if already registered) is not revoked.
  if (row.claimed_device_id) {
    const dev = await getDeviceById(ctx.db, row.claimed_device_id);
    if (!dev || dev.accountId !== input.accountId) {
      throw new CloudError(404, 'device_not_found', 'Claimed device no longer exists');
    }
    if (dev.revokedAt !== null) {
      throw new CloudError(403, 'device_revoked', 'Claimed device has been revoked');
    }
  } else {
    const existingByPub = await ctx.db.first<{ revoked_at: number | null }>(
      'SELECT revoked_at FROM devices WHERE account_id = ? AND pubkey = ?',
      [input.accountId, row.claimed_device_pubkey],
    );
    if (existingByPub && existingByPub.revoked_at !== null) {
      throw new CloudError(403, 'device_revoked', 'Claimed device has been revoked');
    }
  }

  // Atomic single-winner confirmation FIRST: guaranteed at most ONE concurrent caller gets changes === 1.
  const confirmRes = await ctx.db.run(
    `UPDATE pairing_sessions
     SET status = 'confirmed',
         confirmed_by = ?,
         confirmed_at = ?
     WHERE id = ?
       AND account_id = ?
       AND status = 'claimed'
       AND claimed_pop_verified = 1
       AND confirmed_at IS NULL
       AND expires_at > ?`,
    [confirmedBy, now, row.id, input.accountId, now],
  );

  if (confirmRes.changes !== 1) {
    const fresh = await ctx.db.first<PairingSessionRow>('SELECT * FROM pairing_sessions WHERE id = ?', [row.id]);
    if (fresh && fresh.expires_at <= now && fresh.status !== 'confirmed') {
      throw new CloudError(410, 'pairing_expired', 'QR pairing session has expired');
    }
    throw new CloudError(409, 'pairing_already_confirmed', 'Pairing session has already been confirmed');
  }

  // Only the single winner registers/resolves the device and writes the cloud pairing index.
  let deviceId = row.claimed_device_id;
  if (!deviceId) {
    const device = await registerDevice(ctx, {
      accountId: input.accountId,
      name: row.claimed_device_name ?? 'Paired Device',
      pubkey: row.claimed_device_pubkey,
      signingPubkey: row.claimed_signing_pubkey ?? row.claimed_device_pubkey,
      signingAlg: row.claimed_signing_alg ?? 'Ed25519',
      deviceClass: row.claimed_device_class,
      pushPubkey: row.claimed_push_pubkey,
    });
    deviceId = device.id;
  }

  await ctx.db.batch([
    {
      sql: 'UPDATE pairing_sessions SET confirmed_device_id = ? WHERE id = ?',
      params: [deviceId, row.id],
    },
    {
      sql: `INSERT INTO hub_device_pairings (
         hub_id, device_id, account_id, pairing_session_id, device_pubkey, hub_pubkey, push_pubkey, revoked_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT (hub_id, device_id) DO UPDATE SET
         pairing_session_id = excluded.pairing_session_id,
         device_pubkey = excluded.device_pubkey,
         hub_pubkey = excluded.hub_pubkey,
         push_pubkey = COALESCE(excluded.push_pubkey, hub_device_pairings.push_pubkey),
         revoked_at = NULL`,
      params: [row.hub_id, deviceId, input.accountId, row.id, row.claimed_device_pubkey, row.hub_pubkey, row.claimed_push_pubkey, now],
    },
  ]);

  const updated = await ctx.db.first<PairingSessionRow>('SELECT * FROM pairing_sessions WHERE id = ?', [row.id]);
  return {
    session: mapPairingRow(updated!),
    pairing: {
      hubId: row.hub_id,
      hubPubkey: row.hub_pubkey,
      deviceId,
      devicePubkey: row.claimed_device_pubkey,
      deviceClass: row.claimed_device_class,
      deviceName: row.claimed_device_name ?? 'Paired Device',
      pushPubkey: row.claimed_push_pubkey,
      confirmedBy,
      confirmedAt: now,
    },
  };
}
