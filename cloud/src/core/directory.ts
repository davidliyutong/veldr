// @state cloud-directory | Account and registered hub | endpoint changes or a new generation | reread the directory record | preserve concurrent endpoint writes | Cloud directory database
import type { SqlDatabase } from '../db/adapter';
import { CloudError, type CloudServiceContext, type EndpointCandidate, type HubDirectoryRecord } from '../types';
import { randomId } from './crypto';
import { validatePublicKey } from './devices';

export const MAX_HUBS_PER_ACCOUNT = 32;
export const MAX_ENDPOINTS_PER_HUB = 16;

interface HubRow {
  registration_id?: string | null;
  hub_id: string;
  account_id: string;
  name: string;
  hub_pubkey: string;
  published: number;
  endpoints_json: string;
  version: string | null;
  online: number;
  generation: number;
  last_seen_at: number;
  created_at: number;
  updated_at: number;
}

export function mapHubRow(row: HubRow): HubDirectoryRecord {
  let endpoints: EndpointCandidate[] = [];
  try {
    const parsed = JSON.parse(row.endpoints_json);
    if (Array.isArray(parsed)) endpoints = parsed as EndpointCandidate[];
  } catch {
    endpoints = [];
  }
  return {
    hubId: row.hub_id,
    ...(row.registration_id ? { registrationId: row.registration_id } : {}),
    accountId: row.account_id,
    name: row.name,
    hubPubkey: row.hub_pubkey,
    published: row.published === 1,
    endpoints,
    version: row.version,
    online: row.online === 1,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function sanitizeHubName(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned || cleaned.length > 64) {
    throw new CloudError(400, 'invalid_hub_name', 'Hub name must be 1..64 characters');
  }
  return cleaned;
}

function validateHubId(raw: string): string {
  const id = raw.trim();
  if (!id || id.length > 64 || !/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new CloudError(400, 'invalid_hub_id', 'Invalid hubId format');
  }
  return id;
}

export function validateEndpoints(endpoints: EndpointCandidate[] | undefined): EndpointCandidate[] {
  if (endpoints == null) return [];
  if (!Array.isArray(endpoints) || endpoints.length > MAX_ENDPOINTS_PER_HUB) {
    throw new CloudError(400, 'invalid_endpoints', `Endpoints must be an array of at most ${MAX_ENDPOINTS_PER_HUB} candidates`);
  }
  const normalized: EndpointCandidate[] = [];
  for (const ep of endpoints) {
    if (!ep || (ep.kind !== 'wss' && ep.kind !== 'rtc' && ep.kind !== 'lan')) {
      throw new CloudError(400, 'invalid_endpoint_kind', 'Endpoint kind must be wss, rtc, or lan');
    }
    const priority = typeof ep.priority === 'number' && Number.isFinite(ep.priority) ? Math.floor(ep.priority) : 100;
    let url: string | undefined;
    if (ep.url !== undefined) {
      if (typeof ep.url !== 'string' || ep.url.length > 512) {
        throw new CloudError(400, 'invalid_endpoint_url', 'Invalid endpoint URL');
      }
      let parsed: URL;
      try {
        parsed = new URL(ep.url);
      } catch {
        throw new CloudError(400, 'invalid_endpoint_url', 'Malformed endpoint URL');
      }
      if (parsed.username || parsed.password) {
        throw new CloudError(400, 'invalid_endpoint_url', 'Endpoint URL must not contain credentials');
      }
      if (ep.kind === 'wss' && parsed.protocol !== 'wss:') {
        throw new CloudError(400, 'invalid_endpoint_url', 'wss endpoints must use the wss: scheme');
      }
      if (ep.kind === 'lan' && parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
        throw new CloudError(400, 'invalid_endpoint_url', 'lan endpoints must use ws: or wss:');
      }
      url = parsed.toString();
    } else if (ep.kind === 'wss') {
      throw new CloudError(400, 'invalid_endpoint_url', 'wss endpoints require a url');
    }

    const certPin = ep.certPin !== undefined ? String(ep.certPin).trim() : undefined;
    if (certPin !== undefined && (certPin.length === 0 || certPin.length > 128)) {
      throw new CloudError(400, 'invalid_cert_pin', 'Invalid endpoint certPin');
    }

    normalized.push({
      kind: ep.kind,
      ...(url ? { url } : {}),
      ...(certPin ? { certPin } : {}),
      priority,
    });
  }
  normalized.sort((a, b) => a.priority - b.priority);
  return normalized;
}

export async function getHubById(db: SqlDatabase, hubId: string): Promise<HubDirectoryRecord | null> {
  const row = await db.first<HubRow>('SELECT * FROM hub_directory WHERE hub_id = ?', [hubId]);
  return row ? mapHubRow(row) : null;
}

export async function requireOwnedHub(db: SqlDatabase, accountId: string, hubId: string): Promise<HubDirectoryRecord> {
  const hub = await getHubById(db, hubId);
  if (!hub || hub.accountId !== accountId) {
    throw new CloudError(404, 'hub_not_found', 'Hub not found');
  }
  return hub;
}

interface HubMetadata {
  registrationId?: string;
  accountId: string;
  hubId: string;
  endpoints?: EndpointCandidate[];
  version?: string | null;
}

interface Registration {
  name: string;
  hubPubkey: string;
}

/** Only registration can create or retarget a row. Other changes must still
 * match the registration read before the write. Omitted fields are resolved
 * inside the statement, so concurrent edits of different columns compose. */
async function writeHub(
  ctx: CloudServiceContext,
  input: HubMetadata,
  published?: boolean,
  registration?: Registration,
): Promise<HubDirectoryRecord> {
  const { db } = ctx;
  const { accountId, hubId } = input;
  const now = ctx.now();
  const previous = await db.first<Pick<HubRow, 'account_id' | 'hub_pubkey' | 'created_at'>>(
    'SELECT account_id, hub_pubkey, created_at FROM hub_directory WHERE hub_id = ?',
    [hubId],
  );
  if (previous && previous.account_id !== accountId) throw new CloudError(403, 'hub_forbidden', 'Hub belongs to another account');

  const endpoints = input.endpoints === undefined ? null : JSON.stringify(validateEndpoints(input.endpoints));
  const version = input.version?.trim().slice(0, 64) || null;
  const visible = published === undefined ? null : Number(published);
  if (previous) {
    const updated = await db.first<HubRow>(
      `UPDATE hub_directory SET
         name = COALESCE(?, name), hub_pubkey = COALESCE(?, hub_pubkey),
         published = COALESCE(?, published), endpoints_json = COALESCE(?, endpoints_json),
         version = CASE WHEN ? THEN ? ELSE version END,
         last_seen_at = MAX(last_seen_at, ?), updated_at = MAX(updated_at, ?)
       WHERE hub_id = ? AND account_id = ? AND hub_pubkey = ? AND created_at = ?
         AND EXISTS (SELECT 1 FROM users WHERE id = hub_directory.account_id AND status = 'active')
         AND (? IS NULL OR EXISTS (SELECT 1 FROM hub_registrations r WHERE r.hub_id=hub_directory.hub_id AND r.id=?))
         AND (? = hub_pubkey OR NOT EXISTS (SELECT 1 FROM hub_registrations r WHERE r.hub_id=hub_directory.hub_id))
       RETURNING *`,
      [
        registration?.name ?? null,
        registration?.hubPubkey ?? null,
        visible,
        endpoints,
        Number(input.version !== undefined),
        version,
        now,
        now,
        hubId,
        accountId,
        previous.hub_pubkey,
        previous.created_at,
        input.registrationId ?? null,
        input.registrationId ?? null,
        registration?.hubPubkey ?? previous.hub_pubkey,
      ],
    );
    if (!updated) throw new CloudError(404, 'hub_not_found', 'Hub not found');
    return mapHubRow(updated);
  }

  if (!registration || input.registrationId) throw new CloudError(404, 'hub_not_found', 'Hub not found');
  // The last free slot can be taken between two first registrations.
  const inserted = await db.first<HubRow>(
    `INSERT INTO hub_directory (
       hub_id, account_id, name, hub_pubkey, published, endpoints_json, version, online, last_seen_at, created_at, updated_at
     )
     SELECT ?, id, ?, ?, ?, ?, ?, 0, ?, ?, ? FROM users
     WHERE id = ? AND status = 'active'
       AND (SELECT COUNT(*) FROM hub_directory WHERE account_id = ?) < ?
     ON CONFLICT(hub_id) DO NOTHING
     RETURNING *`,
    [
      hubId,
      registration.name,
      registration.hubPubkey,
      visible ?? 0,
      endpoints ?? '[]',
      version,
      now,
      now,
      now,
      accountId,
      accountId,
      MAX_HUBS_PER_ACCOUNT,
    ],
  );
  if (inserted) return mapHubRow(inserted);
  const account = await db.first<{ count: number }>(
    `SELECT (SELECT COUNT(*) FROM hub_directory WHERE account_id = users.id) AS count FROM users WHERE id = ? AND status = 'active'`,
    [accountId],
  );
  if (!account) throw new CloudError(403, 'account_disabled', 'Account is disabled');
  if (account.count >= MAX_HUBS_PER_ACCOUNT) throw new CloudError(429, 'hub_limit_reached', 'Maximum Hubs reached for account');
  throw new CloudError(409, 'hub_changed', 'Hub registration changed');
}

export async function registerHub(
  ctx: CloudServiceContext,
  input: Omit<HubMetadata, 'hubId'> & Registration & { hubId?: string; published?: boolean },
): Promise<HubDirectoryRecord> {
  const hubId = input.hubId ? validateHubId(input.hubId) : randomId('hub');
  const name = sanitizeHubName(input.name);
  const hubPubkey = validatePublicKey(input.hubPubkey, 'hub_pubkey');
  return writeHub(ctx, { ...input, hubId }, input.published, { name, hubPubkey });
}

export function setHubPublished(ctx: CloudServiceContext, input: HubMetadata & { published: boolean }): Promise<HubDirectoryRecord> {
  return writeHub(ctx, input, input.published);
}

/** The legacy heartbeat cannot set online. Presence belongs to HubSignalingDO. */
export function heartbeatHub(ctx: CloudServiceContext, input: HubMetadata & { online?: boolean }): Promise<HubDirectoryRecord> {
  return writeHub(ctx, input);
}

/** A restart can leave the DO and the directory at different generations.
 * Allocate above both and recheck publication and ownership at admission. */
export async function claimHubPresence(db: SqlDatabase, hubId: string, accountId: string, previous: number, now: number) {
  const row = await db.first<{ generation: number }>(
    `UPDATE hub_directory
     SET online = 1, generation = MAX(generation, ?) + 1,
         last_seen_at = MAX(last_seen_at, ?), updated_at = MAX(updated_at, ?)
     WHERE hub_id = ? AND account_id = ? AND published = 1
       AND EXISTS (SELECT 1 FROM users WHERE id = hub_directory.account_id AND status = 'active')
     RETURNING generation`,
    [previous, now, now, hubId, accountId],
  );
  return row?.generation;
}

/**
 * Conditionally marks a Hub offline only while `hub_directory.generation` still
 * matches the disconnected connection's generation. Out-of-order closes after
 * an immediate reconnect match zero rows and leave the newer connection online.
 */
export async function setHubOfflineIfGeneration(db: SqlDatabase, hubId: string, generation: number, now: number): Promise<boolean> {
  const res = await db.run(
    `UPDATE hub_directory
     SET online = 0, updated_at = MAX(updated_at, ?)
     WHERE hub_id = ? AND generation = ? AND online = 1`,
    [now, hubId, generation],
  );
  return res.changes > 0;
}

/**
 * Lists all Hubs owned by the account (including unpublished ones for management).
 */
export async function listOwnedHubs(ctx: CloudServiceContext, accountId: string): Promise<HubDirectoryRecord[]> {
  const rows = await ctx.db.all<HubRow>(
    'SELECT h.*,r.id AS registration_id FROM hub_directory h LEFT JOIN hub_registrations r ON r.hub_id=h.hub_id WHERE h.account_id = ? ORDER BY h.updated_at DESC',
    [accountId],
  );
  return rows.map(mapHubRow);
}

/**
 * Discovery endpoint returning ONLY published (opt-in) Hubs for the account.
 */
export async function listPublishedDirectoryHubs(ctx: CloudServiceContext, accountId: string): Promise<HubDirectoryRecord[]> {
  const rows = await ctx.db.all<HubRow>('SELECT * FROM hub_directory WHERE account_id = ? AND published = 1 ORDER BY last_seen_at DESC', [
    accountId,
  ]);
  return rows.map(mapHubRow);
}
