import type { SqlDatabase } from '../db/adapter';
import { CloudError, type CloudServiceContext, type EndpointCandidate, type HubDirectoryRecord } from '../types';
import { randomId } from './crypto';
import { validatePublicKey } from './devices';

export const MAX_HUBS_PER_ACCOUNT = 32;
export const MAX_ENDPOINTS_PER_HUB = 16;

interface HubRow {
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
  if (!endpoints) return [];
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

/**
 * Registers or updates a Hub in the account's directory.
 * Publishing is strictly opt-in (defaults to false unless explicitly enabled).
 */
export async function registerHub(
  ctx: CloudServiceContext,
  input: {
    accountId: string;
    hubId?: string;
    name: string;
    hubPubkey: string;
    published?: boolean;
    endpoints?: EndpointCandidate[];
    version?: string | null;
  },
): Promise<HubDirectoryRecord> {
  const now = ctx.now();
  const hubId = input.hubId ? validateHubId(input.hubId) : randomId('hub');
  const name = sanitizeHubName(input.name);
  const hubPubkey = validatePublicKey(input.hubPubkey, 'hub_pubkey');
  const endpoints = validateEndpoints(input.endpoints);
  const version = input.version ? input.version.trim().slice(0, 64) : null;

  const existing = await ctx.db.first<HubRow>('SELECT * FROM hub_directory WHERE hub_id = ?', [hubId]);
  if (existing) {
    if (existing.account_id !== input.accountId) {
      throw new CloudError(403, 'hub_forbidden', 'Hub belongs to another account');
    }
    const published = input.published !== undefined ? (input.published ? 1 : 0) : existing.published;
    await ctx.db.run(
      `UPDATE hub_directory
       SET name = ?, hub_pubkey = ?, published = ?, endpoints_json = ?,
           version = COALESCE(?, version), last_seen_at = ?, updated_at = ?
       WHERE hub_id = ?`,
      [name, hubPubkey, published, JSON.stringify(endpoints), version, now, now, hubId],
    );
    const updated = await ctx.db.first<HubRow>('SELECT * FROM hub_directory WHERE hub_id = ?', [hubId]);
    return mapHubRow(updated!);
  }

  const countRow = await ctx.db.first<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM hub_directory WHERE account_id = ?', [input.accountId]);
  if ((countRow?.cnt ?? 0) >= MAX_HUBS_PER_ACCOUNT) {
    throw new CloudError(429, 'hub_limit_reached', 'Maximum Hubs reached for account');
  }

  const published = input.published === true ? 1 : 0;
  await ctx.db.run(
    `INSERT INTO hub_directory (
       hub_id, account_id, name, hub_pubkey, published, endpoints_json, version, online, last_seen_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    [hubId, input.accountId, name, hubPubkey, published, JSON.stringify(endpoints), version, now, now, now],
  );
  const inserted = await ctx.db.first<HubRow>('SELECT * FROM hub_directory WHERE hub_id = ?', [hubId]);
  return mapHubRow(inserted!);
}

/**
 * Enables or disables opt-in directory publication for a Hub.
 */
export async function setHubPublished(
  ctx: CloudServiceContext,
  input: {
    accountId: string;
    hubId: string;
    published: boolean;
    endpoints?: EndpointCandidate[];
    version?: string | null;
  },
): Promise<HubDirectoryRecord> {
  const now = ctx.now();
  const existing = await ctx.db.first<HubRow>('SELECT * FROM hub_directory WHERE hub_id = ?', [input.hubId]);
  if (!existing) {
    throw new CloudError(404, 'hub_not_found', 'Hub not found');
  }
  if (existing.account_id !== input.accountId) {
    throw new CloudError(403, 'hub_forbidden', 'Hub belongs to another account');
  }

  const endpointsJson = input.endpoints !== undefined ? JSON.stringify(validateEndpoints(input.endpoints)) : existing.endpoints_json;
  const version = input.version !== undefined ? (input.version ? input.version.trim().slice(0, 64) : null) : existing.version;

  await ctx.db.run(
    `UPDATE hub_directory
     SET published = ?, endpoints_json = ?, version = ?, last_seen_at = ?, updated_at = ?
     WHERE hub_id = ?`,
    [input.published ? 1 : 0, endpointsJson, version, now, now, input.hubId],
  );
  const updated = await ctx.db.first<HubRow>('SELECT * FROM hub_directory WHERE hub_id = ?', [input.hubId]);
  return mapHubRow(updated!);
}

/**
 * Legacy compatibility endpoint: updates Hub metadata (`endpoints`, `version`,
 * `last_seen_at`) without mutating `hub_directory.online`, which is owned
 * exclusively by `HubSignalingDO` via monotonic connection generations.
 */
export async function heartbeatHub(
  ctx: CloudServiceContext,
  input: {
    accountId: string;
    hubId: string;
    online?: boolean;
    endpoints?: EndpointCandidate[];
    version?: string | null;
  },
): Promise<HubDirectoryRecord> {
  const now = ctx.now();
  const existing = await ctx.db.first<HubRow>('SELECT * FROM hub_directory WHERE hub_id = ?', [input.hubId]);
  if (!existing) {
    throw new CloudError(404, 'hub_not_found', 'Hub not found');
  }
  if (existing.account_id !== input.accountId) {
    throw new CloudError(403, 'hub_forbidden', 'Hub belongs to another account');
  }
  const endpointsJson = input.endpoints !== undefined ? JSON.stringify(validateEndpoints(input.endpoints)) : existing.endpoints_json;
  const version = input.version !== undefined ? (input.version ? input.version.trim().slice(0, 64) : null) : existing.version;

  await ctx.db.run(
    `UPDATE hub_directory
     SET endpoints_json = ?, version = ?, last_seen_at = ?, updated_at = ?
     WHERE hub_id = ?`,
    [endpointsJson, version, now, now, input.hubId],
  );
  const updated = await ctx.db.first<HubRow>('SELECT * FROM hub_directory WHERE hub_id = ?', [input.hubId]);
  return mapHubRow(updated!);
}

export async function getHubPresenceGeneration(db: SqlDatabase, hubId: string): Promise<number> {
  const row = await db.first<{ generation: number }>('SELECT generation FROM hub_directory WHERE hub_id = ?', [hubId]);
  return typeof row?.generation === 'number' && Number.isFinite(row.generation) ? row.generation : 0;
}

/**
 * Marks a Hub online for a monotonic HubSignalingDO connection generation.
 * Guards against stale generations (`generation <= ?`) so delayed writes never
 * roll back a newer connection's generation.
 */
export async function setHubOnlineWithGeneration(db: SqlDatabase, hubId: string, generation: number, now: number): Promise<boolean> {
  const res = await db.run(
    `UPDATE hub_directory
     SET online = 1, generation = ?, last_seen_at = ?, updated_at = ?
     WHERE hub_id = ? AND generation <= ?`,
    [generation, now, now, hubId, generation],
  );
  return res.changes > 0;
}

/**
 * Conditionally marks a Hub offline only while `hub_directory.generation` still
 * matches the disconnected connection's generation. Out-of-order closes after
 * an immediate reconnect match zero rows and leave the newer connection online.
 */
export async function setHubOfflineIfGeneration(db: SqlDatabase, hubId: string, generation: number, now: number): Promise<boolean> {
  const res = await db.run(
    `UPDATE hub_directory
     SET online = 0, updated_at = ?
     WHERE hub_id = ? AND generation = ? AND online = 1`,
    [now, hubId, generation],
  );
  return res.changes > 0;
}

/**
 * Lists all Hubs owned by the account (including unpublished ones for management).
 */
export async function listOwnedHubs(ctx: CloudServiceContext, accountId: string): Promise<HubDirectoryRecord[]> {
  const rows = await ctx.db.all<HubRow>('SELECT * FROM hub_directory WHERE account_id = ? ORDER BY updated_at DESC', [accountId]);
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
