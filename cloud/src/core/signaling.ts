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
import { getHubById, requireOwnedHub } from './directory';
import { assertCloudSessionAuthorized, issueSessionLease, MAX_LEASE_TTL_MS } from './leases';
import { assertRateLimit, resolveRateLimits } from './rateLimit';
import { requireActiveUserById } from './users';

export const DEFAULT_TICKET_TTL_MS = 60_000;
export const MAX_TICKET_TTL_MS = 120_000;

export const DEFAULT_TURN_TTL_SECONDS = 300;
export const MAX_TURN_TTL_SECONDS = 600;
export const DEFAULT_STUN_ONLY_TTL_SECONDS = 30;
export const DEFAULT_CLOUDFLARE_STUN_URL = 'stun:stun.cloudflare.com:3478';

const CF_TURN_API_ORIGIN = 'https://rtc.live.cloudflare.com';
const CF_TURN_KEY_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const ICE_URI_SCHEME_RE = /^(?:stuns?|turns?):/i;
/** Port 53 STUN/TURN UDP is frequently intercepted or blocked by DNS proxies and mobile carriers. */
const BLOCKED_DNS_PORT_ICE_RE = /^[^?]+:53(?:\?|$)/i;
const MAX_ICE_URLS = 16;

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

function normalizeIceUrls(raw: readonly string[] | undefined): string[] {
  if (!raw?.length) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const u = typeof item === 'string' ? item.trim() : '';
    if (!u || !ICE_URI_SCHEME_RE.test(u) || seen.has(u)) continue;
    seen.add(u);
    out.push(u);
    if (out.length >= MAX_ICE_URLS) break;
  }
  return out;
}

function clampTurnTtl(config: CloudConfig, requested?: number): number {
  const ttl = requested ?? config.turnTtlSeconds ?? DEFAULT_TURN_TTL_SECONDS;
  if (!Number.isFinite(ttl) || ttl <= 0) {
    throw new CloudError(400, 'invalid_turn_ttl', 'TURN TTL must be positive');
  }
  return Math.max(1, Math.min(Math.floor(ttl), MAX_TURN_TTL_SECONDS));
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
  const ttlSeconds = clampTurnTtl(config, input.ttlSeconds);
  const expiresAtSec = Math.floor(input.now / 1000) + ttlSeconds;
  const safeSubject = input.subject.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 96);
  const username = `${expiresAtSec}:${safeSubject}`;
  const alg = config.turnHmacAlgorithm ?? 'SHA-1';
  const credential = await hmacBase64(config.turnSharedSecret, username, alg);

  return {
    urls: normalizeIceUrls([...(config.stunUrls ?? []), ...config.turnUrls]),
    username,
    credential,
    ttlSeconds,
    expiresAt: expiresAtSec * 1000,
  };
}

/** Strips accidental surrounding quotes and whitespace from secret strings. */
function cleanSecretValue(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Calls Cloudflare Realtime TURN API to mint ephemeral STUN/TURN/TURNS credentials:
 *   POST https://rtc.live.cloudflare.com/v1/turn/keys/{keyId}/credentials/generate-ice-servers
 */
export async function generateCloudflareTurnCredentials(
  ctx: Pick<CloudServiceContext, 'config' | 'fetchImpl'>,
  input: { now: number; ttlSeconds?: number },
): Promise<TurnCredentials> {
  const keyId = cleanSecretValue(ctx.config.cfTurnKeyId);
  const apiToken = cleanSecretValue(ctx.config.cfTurnApiToken)
    .replace(/^bearer\s+/i, '')
    .trim();
  if (!keyId || !apiToken) {
    throw new CloudError(500, 'turn_not_configured', 'Cloudflare Realtime TURN credentials are not configured');
  }
  if (!CF_TURN_KEY_ID_RE.test(keyId)) {
    throw new CloudError(500, 'invalid_turn_config', 'Invalid Cloudflare TURN key ID');
  }

  const ttlSeconds = clampTurnTtl(ctx.config, input.ttlSeconds);
  const endpoint = `${CF_TURN_API_ORIGIN}/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`;
  const res = await ctx.fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ ttl: ttlSeconds }),
    redirect: 'error',
  });

  if (!res.ok) {
    let upstream = '';
    let upstreamSlug = '';
    try {
      const text = await res.text();
      let msg = '';
      try {
        const body = JSON.parse(text) as { error?: unknown; message?: unknown };
        if (typeof body?.error === 'string' && body.error.trim()) msg = body.error.trim();
        else if (typeof body?.message === 'string' && body.message.trim()) msg = body.message.trim();
      } catch {
        msg = text.trim();
      }
      if (msg) {
        upstream = `: ${msg.slice(0, 120)}`;
        upstreamSlug = msg
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_+|_+$/g, '')
          .slice(0, 32);
      }
    } catch {
      // ignore unreadable error body
    }
    const diagCode = `cf_turn_http_${res.status}${upstreamSlug ? `_${upstreamSlug}` : ''}(k${keyId.length}/t${apiToken.length})`;
    throw new CloudError(502, diagCode, `Cloudflare TURN API returned HTTP ${res.status}${upstream}`);
  }

  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch {
    throw new CloudError(502, 'turn_provider_error', 'Cloudflare TURN API returned invalid JSON');
  }

  const root = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  const rawIce = root?.iceServers;
  const entries: Array<Record<string, unknown>> = Array.isArray(rawIce)
    ? rawIce.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
    : rawIce && typeof rawIce === 'object'
      ? [rawIce as Record<string, unknown>]
      : [];

  const collectedUrls: string[] = [...(ctx.config.stunUrls ?? [])];
  let username = '';
  let credential = '';

  for (const entry of entries) {
    const rawUrls = entry.urls;
    if (typeof rawUrls === 'string') {
      collectedUrls.push(rawUrls);
    } else if (Array.isArray(rawUrls)) {
      for (const u of rawUrls) {
        if (typeof u === 'string') collectedUrls.push(u);
      }
    }
    if (!username && typeof entry.username === 'string' && entry.username.trim()) {
      username = entry.username.trim();
    }
    if (!credential && typeof entry.credential === 'string' && entry.credential.trim()) {
      credential = entry.credential.trim();
    }
  }

  const urls = normalizeIceUrls(collectedUrls).filter((u) => !BLOCKED_DNS_PORT_ICE_RE.test(u));
  if (urls.length === 0) {
    throw new CloudError(502, 'turn_provider_error', 'Cloudflare TURN API returned no usable ICE servers');
  }

  return {
    urls,
    username,
    credential,
    ttlSeconds,
    expiresAt: input.now + ttlSeconds * 1000,
  };
}

/**
 * Resolves ICE/TURN credentials in priority order:
 *   1. Cloudflare Realtime TURN API (`CF_TURN_KEY_ID` + `CF_TURN_API_TOKEN`)
 *   2. Coturn HMAC REST credentials (`TURN_SHARED_SECRET` + `TURN_URLS`)
 *   3. STUN-only fallback (`STUN_URLS`, e.g. `stun:stun.cloudflare.com:3478`)
 *   4. Empty (for signaling tickets) or `turn_not_configured` (for standalone `/v1/turn/credentials`)
 */
async function resolveIceCredentials(
  ctx: Pick<CloudServiceContext, 'config' | 'fetchImpl'>,
  input: { subject: string; now: number; ttlSeconds?: number; throwIfEmpty?: boolean },
): Promise<TurnCredentials> {
  const { config } = ctx;
  const stunOnly = normalizeIceUrls(config.stunUrls);

  let fallbackReason: string | undefined;
  if (config.cfTurnKeyId && config.cfTurnApiToken) {
    try {
      return await generateCloudflareTurnCredentials(ctx, {
        now: input.now,
        ttlSeconds: input.ttlSeconds,
      });
    } catch (err) {
      const code = err instanceof CloudError ? `${err.code} (${err.status}): ${err.message}` : String(err);
      fallbackReason = err instanceof CloudError ? err.code : 'cf_turn_fetch_error';
      console.error(`[cloud] Cloudflare Realtime TURN credential fetch failed; falling back: ${code}`);
      // Fall back to coturn or STUN if Cloudflare Realtime TURN API is temporarily unavailable.
      if (!config.turnSharedSecret && stunOnly.length === 0 && input.throwIfEmpty) {
        throw err;
      }
    }
  }

  if (config.turnSharedSecret || config.turnUrls.length > 0) {
    return generateTurnCredentials(config, {
      subject: input.subject,
      now: input.now,
      ttlSeconds: input.ttlSeconds,
    });
  }

  if (stunOnly.length > 0) {
    const ttlSeconds = Math.min(clampTurnTtl(config, input.ttlSeconds), DEFAULT_STUN_ONLY_TTL_SECONDS);
    return {
      urls: stunOnly,
      username: '',
      credential: '',
      ttlSeconds,
      expiresAt: input.now + ttlSeconds * 1000,
      ...(fallbackReason ? { fallbackReason } : {}),
    };
  }

  if (input.throwIfEmpty) {
    throw new CloudError(500, 'turn_not_configured', 'TURN shared secret is not configured');
  }

  return {
    urls: [],
    username: '',
    credential: '',
    ttlSeconds: 0,
    expiresAt: input.now,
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
    registrationId?: string;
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
    await requireActiveUserById(ctx.db, input.accountId);
    const hub = await requireOwnedHub(ctx.db, input.accountId, input.hubId);
    if (!hub.published) {
      throw new CloudError(403, 'hub_unpublished', 'Hub must be published before connecting to cloud signaling');
    }
  }

  const ticketId = randomId('tkt');
  const ticket = randomToken(32);
  const ticketHash = await sha256Hex(ticket);
  const ticketTtlMs = Math.min(ctx.config.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS, MAX_TICKET_TTL_MS);
  const expiresAt = now + ticketTtlMs;

  const issued = await ctx.db.run(
    `INSERT INTO signaling_tickets (
       id, ticket_hash, account_id, hub_id, device_id, role, lease_id, expires_at, redeemed_at, created_at
     ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?
       WHERE ? IS NULL OR EXISTS (SELECT 1 FROM hub_registrations r JOIN hub_directory h ON h.hub_id=r.hub_id
         WHERE r.id=? AND r.hub_id=? AND h.published=1)`,
    [
      ticketId,
      ticketHash,
      input.accountId,
      input.hubId,
      deviceId,
      input.role,
      leaseBundle?.lease.id ?? null,
      expiresAt,
      now,
      input.registrationId ?? null,
      input.registrationId ?? null,
      input.hubId,
    ],
  );
  if (!issued.changes) throw new CloudError(401, 'registration_revoked', 'Hub registration is inactive');

  const turn: TurnCredentials = await resolveIceCredentials(ctx, {
    subject: deviceId ? `${input.hubId}:${deviceId}` : `${input.hubId}:hub`,
    now,
    throwIfEmpty: false,
  });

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
    const hub = await requireOwnedHub(ctx.db, input.accountId, input.hubId);
    if (!hub.published) {
      throw new CloudError(403, 'hub_unpublished', 'Hub is not published');
    }
  }

  return resolveIceCredentials(ctx, {
    subject: input.deviceId ? `${input.hubId}:${input.deviceId}` : `${input.hubId}:hub`,
    now,
    ttlSeconds: input.ttlSeconds,
    throwIfEmpty: true,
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
