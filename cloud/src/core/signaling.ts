import {
  CloudError,
  type CloudConfig,
  type CloudServiceContext,
  type DeviceClass,
  type SessionLeaseRecord,
  type SignalingRole,
  type TurnCredentials,
} from '../types';
import { hmacBase64, randomId, randomToken, sha256Hex, timingSafeEqualString } from './crypto';
import { getDeviceById } from './devices';
import { getHubById } from './directory';
import { assertCloudSessionAuthorized, issueSessionLease, MAX_LEASE_TTL_MS } from './leases';
import { assertRateLimit, resolveRateLimits } from './rateLimit';
import { getUserById } from './users';

export const DEFAULT_TICKET_TTL_MS = 60_000;
export const MAX_TICKET_TTL_MS = 120_000;

export const DEFAULT_TURN_TTL_SECONDS = 300;
export const MAX_TURN_TTL_SECONDS = 600;

interface TicketRow {
  id: string;
  ticket_hash: string;
  account_id: string;
  hub_id: string;
  device_id: string | null;
  role: SignalingRole;
  lease_id: string | null;
  expires_at: number;
  redeemed_at: number | null;
  created_at: number;
}

export interface IssuedSignalingTicket {
  ticketId: string;
  ticket: string;
  hubId: string;
  role: SignalingRole;
  deviceId: string | null;
  expiresAt: number;
  lease?: {
    lease: SessionLeaseRecord;
    leaseToken: string;
    ttlMs: number;
  };
  turn: TurnCredentials;
}

export interface RedeemedSignalingPeer {
  ticketId: string;
  accountId: string;
  hubId: string;
  role: SignalingRole;
  peerId: string;
  deviceId: string | null;
  deviceClass: DeviceClass | null;
  leaseId: string | null;
}

/**
 * Generates short-lived TURN REST API HMAC credentials (draft-uberti-behave-turn-rest / coturn).
 * Username format: "<expiryUnixSec>:<subject>".
 */
export async function generateTurnCredentials(
  config: CloudConfig,
  input: { subject: string; now: number; ttlSeconds?: number },
): Promise<TurnCredentials> {
  if (!config.turnSharedSecret) {
    throw new CloudError(500, 'turn_not_configured', 'TURN shared secret is not configured');
  }
  const requestedTtl = input.ttlSeconds ?? config.turnTtlSeconds ?? DEFAULT_TURN_TTL_SECONDS;
  if (!Number.isFinite(requestedTtl) || requestedTtl <= 0) {
    throw new CloudError(400, 'invalid_turn_ttl', 'TURN TTL must be positive');
  }
  const ttlSeconds = Math.min(Math.floor(requestedTtl), MAX_TURN_TTL_SECONDS);
  const expiresAtSec = Math.floor(input.now / 1000) + ttlSeconds;
  const safeSubject = input.subject.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 96);
  const username = `${expiresAtSec}:${safeSubject}`;
  const alg = config.turnHmacAlgorithm ?? 'SHA-1';
  const credential = await hmacBase64(config.turnSharedSecret, username, alg);

  return {
    urls: [...config.turnUrls],
    username,
    credential,
    ttlSeconds,
    expiresAt: expiresAtSec * 1000,
  };
}

/**
 * Verifies a TURN REST API username/credential pair (useful for TURN server checks and tests).
 */
export async function verifyTurnCredentials(
  config: CloudConfig,
  input: { username: string; credential: string; now: number },
): Promise<boolean> {
  if (!config.turnSharedSecret) return false;
  const colonIdx = input.username.indexOf(':');
  if (colonIdx <= 0) return false;
  const expSec = Number(input.username.slice(0, colonIdx));
  if (!Number.isFinite(expSec) || expSec <= Math.floor(input.now / 1000)) return false;
  const alg = config.turnHmacAlgorithm ?? 'SHA-1';
  const expected = await hmacBase64(config.turnSharedSecret, input.username, alg);
  return timingSafeEqualString(expected, input.credential);
}

/**
 * Issues a single-use signaling WebSocket connection ticket plus short-lived TURN credentials.
 * For client connections, enforces device non-revocation, Hub publication, and issues a <=5 min lease.
 */
export async function issueSignalingTicket(
  ctx: CloudServiceContext,
  input: {
    accountId: string;
    hubId: string;
    role: SignalingRole;
    deviceId?: string | null;
    requirePairing?: boolean;
    leaseTtlMs?: number;
  },
): Promise<IssuedSignalingTicket> {
  const now = ctx.now();
  if (input.role !== 'client' && input.role !== 'hub') {
    throw new CloudError(400, 'invalid_role', 'Signaling role must be client or hub');
  }

  const limits = resolveRateLimits(ctx.config);
  await assertRateLimit(
    ctx.db,
    `ticket_issue_account:${input.accountId}`,
    limits.ticketIssuePerAccount.limit,
    limits.ticketIssuePerAccount.windowMs,
    now,
    'ticket_rate_limited',
  );

  let leaseBundle: { lease: SessionLeaseRecord; leaseToken: string; ttlMs: number } | undefined;
  let deviceId: string | null = null;

  if (input.role === 'client') {
    if (!input.deviceId) {
      throw new CloudError(400, 'device_id_required', 'deviceId is required for client signaling tickets');
    }
    deviceId = input.deviceId;
    await assertRateLimit(
      ctx.db,
      `ticket_issue_device:${deviceId}`,
      limits.ticketIssuePerDevice.limit,
      limits.ticketIssuePerDevice.windowMs,
      now,
      'ticket_rate_limited',
    );
    await assertCloudSessionAuthorized(ctx, {
      accountId: input.accountId,
      hubId: input.hubId,
      deviceId,
      requirePairing: input.requirePairing,
    });
    leaseBundle = await issueSessionLease(ctx, {
      accountId: input.accountId,
      hubId: input.hubId,
      deviceId,
      ttlMs: input.leaseTtlMs !== undefined ? Math.min(input.leaseTtlMs, MAX_LEASE_TTL_MS) : MAX_LEASE_TTL_MS,
      requirePairing: input.requirePairing,
    });
  } else {
    const user = await getUserById(ctx.db, input.accountId);
    if (!user || user.status !== 'active') {
      throw new CloudError(403, 'account_disabled', 'Account is disabled');
    }
    const hub = await getHubById(ctx.db, input.hubId);
    if (!hub || hub.accountId !== input.accountId) {
      throw new CloudError(404, 'hub_not_found', 'Hub not found');
    }
    if (!hub.published) {
      throw new CloudError(403, 'hub_unpublished', 'Hub must be published before connecting to cloud signaling');
    }
  }

  const ticketId = randomId('tkt');
  const ticket = randomToken(32);
  const ticketHash = await sha256Hex(ticket);
  const ticketTtlMs = Math.min(ctx.config.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS, MAX_TICKET_TTL_MS);
  const expiresAt = now + ticketTtlMs;

  await ctx.db.run(
    `INSERT INTO signaling_tickets (
       id, ticket_hash, account_id, hub_id, device_id, role, lease_id, expires_at, redeemed_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    [ticketId, ticketHash, input.accountId, input.hubId, deviceId, input.role, leaseBundle?.lease.id ?? null, expiresAt, now],
  );

  const turn: TurnCredentials =
    ctx.config.turnSharedSecret || ctx.config.turnUrls.length > 0
      ? await generateTurnCredentials(ctx.config, {
          subject: deviceId ? `${input.hubId}:${deviceId}` : `${input.hubId}:hub`,
          now,
        })
      : { urls: [], username: '', credential: '', ttlSeconds: 0, expiresAt: now };

  return {
    ticketId,
    ticket,
    hubId: input.hubId,
    role: input.role,
    deviceId,
    expiresAt,
    ...(leaseBundle ? { lease: leaseBundle } : {}),
    turn,
  };
}

/**
 * Issues standalone short-lived TURN credentials for an authorized device or Hub.
 * Rejects revoked devices immediately.
 */
export async function issueTurnCredentialsForAccount(
  ctx: CloudServiceContext,
  input: { accountId: string; hubId: string; deviceId?: string | null; ttlSeconds?: number },
): Promise<TurnCredentials> {
  const now = ctx.now();
  if (input.deviceId) {
    await assertCloudSessionAuthorized(ctx, {
      accountId: input.accountId,
      hubId: input.hubId,
      deviceId: input.deviceId,
    });
  } else {
    const hub = await getHubById(ctx.db, input.hubId);
    if (!hub || hub.accountId !== input.accountId) {
      throw new CloudError(404, 'hub_not_found', 'Hub not found');
    }
    if (!hub.published) {
      throw new CloudError(403, 'hub_unpublished', 'Hub is not published');
    }
  }

  return generateTurnCredentials(ctx.config, {
    subject: input.deviceId ? `${input.hubId}:${input.deviceId}` : `${input.hubId}:hub`,
    now,
    ttlSeconds: input.ttlSeconds,
  });
}

/**
 * Atomically redeems a one-time signaling ticket prior to WebSocket upgrade.
 * Re-checks live device/hub revocation before allowing connection.
 */
export async function redeemSignalingTicket(
  ctx: CloudServiceContext,
  input: { hubId: string; ticket: string },
): Promise<RedeemedSignalingPeer> {
  const now = ctx.now();
  if (!input.ticket || input.ticket.length > 256) {
    throw new CloudError(401, 'ticket_invalid', 'Invalid signaling ticket');
  }
  const ticketHash = await sha256Hex(input.ticket);
  const row = await ctx.db.first<TicketRow>('SELECT * FROM signaling_tickets WHERE ticket_hash = ? AND hub_id = ?', [
    ticketHash,
    input.hubId,
  ]);
  if (!row) {
    throw new CloudError(401, 'ticket_invalid', 'Invalid signaling ticket');
  }

  let deviceClass: DeviceClass | null = null;
  if (row.role === 'client') {
    if (!row.device_id) {
      throw new CloudError(401, 'ticket_invalid', 'Client ticket missing device binding');
    }
    const device = await getDeviceById(ctx.db, row.device_id);
    if (!device || device.revokedAt !== null) {
      throw new CloudError(403, 'device_revoked', 'Device has been revoked');
    }
    if (row.redeemed_at !== null) {
      throw new CloudError(401, 'ticket_already_used', 'Signaling ticket has already been redeemed');
    }
    if (row.expires_at <= now) {
      throw new CloudError(410, 'ticket_expired', 'Signaling ticket has expired');
    }
    await assertCloudSessionAuthorized(ctx, {
      accountId: row.account_id,
      hubId: row.hub_id,
      deviceId: row.device_id,
    });
    deviceClass = device.deviceClass;
  } else {
    if (row.redeemed_at !== null) {
      throw new CloudError(401, 'ticket_already_used', 'Signaling ticket has already been redeemed');
    }
    if (row.expires_at <= now) {
      throw new CloudError(410, 'ticket_expired', 'Signaling ticket has expired');
    }
    const hub = await getHubById(ctx.db, row.hub_id);
    if (!hub || !hub.published) {
      throw new CloudError(403, 'hub_unpublished', 'Hub is not published');
    }
  }

  // Atomic single-use redemption ensures a ticket can never establish two connections.
  const redeemRes = await ctx.db.run(
    `UPDATE signaling_tickets
     SET redeemed_at = ?
     WHERE id = ? AND hub_id = ? AND redeemed_at IS NULL AND expires_at > ?`,
    [now, row.id, input.hubId, now],
  );
  if (redeemRes.changes !== 1) {
    throw new CloudError(401, 'ticket_already_used', 'Signaling ticket has already been redeemed');
  }

  return {
    ticketId: row.id,
    accountId: row.account_id,
    hubId: row.hub_id,
    role: row.role,
    peerId: row.role === 'hub' ? `hub:${row.hub_id}` : randomId('peer'),
    deviceId: row.device_id,
    deviceClass,
    leaseId: row.lease_id,
  };
}
