import { DEFAULT_VAPID_SUBJECT } from '../brand';
import {
  CloudError,
  type CloudConfig,
  type CloudServiceContext,
  type PushRelayPayload,
  type PushSubscriptionRecord,
  type VapidConfig,
} from '../types';
import { base64Decode, base64UrlDecode, base64UrlEncode, concatBytes, randomBytes, randomId, toBuffer, utf8Encode } from './crypto';
import { getDeviceById } from './devices';
import { getHubById } from './directory';
import { assertRateLimit, resolveRateLimits } from './rateLimit';

export const MAX_PUSH_CIPHERTEXT_CHARS = 3800;
export const PUSH_DEDUP_RETENTION_MS = 24 * 60 * 60_000;
export const MAX_PUSH_SUBSCRIPTIONS_PER_DEVICE = 8;

const ALLOWED_PUSH_RELAY_KEYS = new Set(['routingId', 'eventId', 'ciphertext']);

interface PushSubscriptionRow {
  routing_id: string;
  account_id: string;
  device_id: string;
  hub_id: string | null;
  endpoint: string;
  p256dh: string;
  auth: string;
  disabled_at: number | null;
  created_at: number;
  updated_at: number;
}

interface PushSubJoinRow extends PushSubscriptionRow {
  device_revoked_at: number | null;
  account_disabled: number;
}

function mapPushSubscriptionRow(row: PushSubscriptionRow): PushSubscriptionRecord {
  return {
    routingId: row.routing_id,
    accountId: row.account_id,
    deviceId: row.device_id,
    hubId: row.hub_id,
    endpoint: row.endpoint,
    p256dh: row.p256dh,
    auth: row.auth,
    disabledAt: row.disabled_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h === '::1' || h === '[::1]' || h.endsWith('.localhost') || h.endsWith('.local')) {
    return true;
  }
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) {
    return true;
  }
  const m172 = /^172\.(\d+)\./.exec(h);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

export function validatePushEndpoint(raw: string, config: CloudConfig): string {
  if (!raw || raw.length > 2048) {
    throw new CloudError(400, 'invalid_push_endpoint', 'Invalid Web Push endpoint');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CloudError(400, 'invalid_push_endpoint', 'Malformed Web Push endpoint');
  }
  if (parsed.username || parsed.password) {
    throw new CloudError(400, 'invalid_push_endpoint', 'Web Push endpoint must not contain credentials');
  }
  if (!config.allowInsecurePushEndpoints) {
    if (parsed.protocol !== 'https:') {
      throw new CloudError(400, 'invalid_push_endpoint', 'Web Push endpoint must use https');
    }
    if (isPrivateOrLoopbackHost(parsed.hostname)) {
      throw new CloudError(400, 'invalid_push_endpoint', 'Web Push endpoint must not target private or loopback addresses');
    }
  } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new CloudError(400, 'invalid_push_endpoint', 'Web Push endpoint must use http or https');
  }
  return parsed.toString();
}

function validatePushKeys(p256dh: string, auth: string): { p256dh: string; auth: string } {
  try {
    const pubBytes = base64UrlDecode(p256dh.trim());
    const authBytes = base64UrlDecode(auth.trim());
    if (pubBytes.byteLength !== 65 || pubBytes[0] !== 0x04) {
      throw new Error('p256dh must be 65-byte uncompressed P-256 public key');
    }
    if (authBytes.byteLength !== 16) {
      throw new Error('auth must be 16-byte Web Push auth secret');
    }
    return { p256dh: p256dh.trim(), auth: auth.trim() };
  } catch {
    throw new CloudError(400, 'invalid_push_keys', 'Invalid Web Push p256dh or auth key');
  }
}

/**
 * Registers a device's Web Push subscription and returns an opaque routingId.
 * The Hub stores only routingId (never the device's raw Web Push endpoint URL).
 */
export async function registerPushSubscription(
  ctx: CloudServiceContext,
  input: {
    accountId: string;
    deviceId: string;
    hubId?: string | null;
    endpoint: string;
    keys: { p256dh: string; auth: string };
  },
): Promise<PushSubscriptionRecord> {
  const now = ctx.now();
  const device = await getDeviceById(ctx.db, input.deviceId);
  if (!device || device.accountId !== input.accountId) {
    throw new CloudError(404, 'device_not_found', 'Device not found');
  }
  if (device.revokedAt !== null) {
    throw new CloudError(403, 'device_revoked', 'Revoked devices cannot register push subscriptions');
  }

  let hubId: string | null = null;
  if (input.hubId) {
    const hub = await getHubById(ctx.db, input.hubId);
    if (!hub || hub.accountId !== input.accountId) {
      throw new CloudError(404, 'hub_not_found', 'Hub not found');
    }
    hubId = hub.hubId;
  }

  const endpoint = validatePushEndpoint(input.endpoint, ctx.config);
  const keys = validatePushKeys(input.keys.p256dh, input.keys.auth);

  const existing = await ctx.db.first<PushSubscriptionRow>('SELECT * FROM push_subscriptions WHERE device_id = ? AND endpoint = ?', [
    device.id,
    endpoint,
  ]);
  if (existing) {
    await ctx.db.run(
      `UPDATE push_subscriptions
       SET hub_id = COALESCE(?, hub_id), p256dh = ?, auth = ?, disabled_at = NULL, updated_at = ?
       WHERE routing_id = ?`,
      [hubId, keys.p256dh, keys.auth, now, existing.routing_id],
    );
    const updated = await ctx.db.first<PushSubscriptionRow>('SELECT * FROM push_subscriptions WHERE routing_id = ?', [existing.routing_id]);
    return mapPushSubscriptionRow(updated!);
  }

  const activeCount = await ctx.db.first<{ cnt: number }>(
    'SELECT COUNT(*) AS cnt FROM push_subscriptions WHERE device_id = ? AND disabled_at IS NULL',
    [device.id],
  );
  if ((activeCount?.cnt ?? 0) >= MAX_PUSH_SUBSCRIPTIONS_PER_DEVICE) {
    throw new CloudError(429, 'push_subscription_limit', 'Maximum active push subscriptions reached for device');
  }

  const routingId = randomId('rt');
  await ctx.db.run(
    `INSERT INTO push_subscriptions (
       routing_id, account_id, device_id, hub_id, endpoint, p256dh, auth, disabled_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    [routingId, input.accountId, device.id, hubId, endpoint, keys.p256dh, keys.auth, now, now],
  );
  const inserted = await ctx.db.first<PushSubscriptionRow>('SELECT * FROM push_subscriptions WHERE routing_id = ?', [routingId]);
  return mapPushSubscriptionRow(inserted!);
}

export async function unregisterPushSubscription(ctx: CloudServiceContext, input: { accountId: string; routingId: string }): Promise<void> {
  const res = await ctx.db.run('UPDATE push_subscriptions SET disabled_at = ?, updated_at = ? WHERE routing_id = ? AND account_id = ?', [
    ctx.now(),
    ctx.now(),
    input.routingId,
    input.accountId,
  ]);
  if (res.changes === 0) {
    throw new CloudError(404, 'push_subscription_not_found', 'Push subscription not found');
  }
}

export async function listPushSubscriptions(
  ctx: CloudServiceContext,
  accountId: string,
  deviceId?: string,
): Promise<PushSubscriptionRecord[]> {
  const rows = deviceId
    ? await ctx.db.all<PushSubscriptionRow>(
        'SELECT * FROM push_subscriptions WHERE account_id = ? AND device_id = ? ORDER BY created_at DESC',
        [accountId, deviceId],
      )
    : await ctx.db.all<PushSubscriptionRow>('SELECT * FROM push_subscriptions WHERE account_id = ? ORDER BY created_at DESC', [accountId]);
  return rows.map(mapPushSubscriptionRow);
}

/**
 * Strictly validates that the Push Relay input contains ONLY { routingId, eventId, ciphertext }.
 * Any additional keys (e.g. title, body, plaintext, preview) are rejected to guarantee
 * zero-knowledge opacity: the cloud never accepts plaintext notification data.
 */
export function parseOpaquePushRelayPayload(raw: unknown): PushRelayPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CloudError(400, 'invalid_push_payload', 'Push relay payload must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_PUSH_RELAY_KEYS.has(key)) {
      throw new CloudError(
        400,
        'push_opaque_payload_only',
        'Push relay only accepts routingId, eventId, and ciphertext (plaintext fields are forbidden)',
      );
    }
  }
  const routingId = typeof obj.routingId === 'string' ? obj.routingId.trim() : '';
  const eventId = typeof obj.eventId === 'string' ? obj.eventId.trim() : '';
  const ciphertext = typeof obj.ciphertext === 'string' ? obj.ciphertext.trim() : '';

  if (!routingId || routingId.length > 128) {
    throw new CloudError(400, 'invalid_routing_id', 'routingId is required (1..128 chars)');
  }
  if (!eventId || eventId.length > 128 || !/^[A-Za-z0-9_.:-]+$/.test(eventId)) {
    throw new CloudError(400, 'invalid_event_id', 'eventId is required (1..128 safe chars)');
  }
  if (!ciphertext || ciphertext.length > MAX_PUSH_CIPHERTEXT_CHARS) {
    throw new CloudError(400, 'invalid_ciphertext', 'ciphertext is required and must fit Web Push payload limit');
  }
  // Verify ciphertext is syntactically valid base64 or base64url opaque bytes.
  try {
    if (ciphertext.includes('-') || ciphertext.includes('_') || !ciphertext.includes('=')) {
      const normalized = ciphertext.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
      base64UrlDecode(normalized);
    } else {
      base64Decode(ciphertext);
    }
  } catch {
    throw new CloudError(400, 'invalid_ciphertext', 'ciphertext must be valid base64 or base64url');
  }

  return { routingId, eventId, ciphertext };
}

/**
 * Accepts an opaque HPKE-encrypted push notification from a Hub, verifies the
 * subscription and live device revocation status, deduplicates by (routingId, eventId),
 * and enqueues it for Web Push (VAPID) delivery.
 */
export async function enqueuePushRelay(
  ctx: CloudServiceContext,
  input: { accountId: string; rawPayload: unknown },
): Promise<{ accepted: true; deduplicated: boolean; routingId: string; eventId: string }> {
  const now = ctx.now();
  const payload = parseOpaquePushRelayPayload(input.rawPayload);

  const limits = resolveRateLimits(ctx.config);
  await assertRateLimit(
    ctx.db,
    `push_relay:${payload.routingId}`,
    limits.pushRelayPerRouting.limit,
    limits.pushRelayPerRouting.windowMs,
    now,
    'push_rate_limited',
  );

  const sub = await ctx.db.first<PushSubJoinRow>(
    `SELECT ps.*, d.revoked_at AS device_revoked_at, a.disabled AS account_disabled
     FROM push_subscriptions ps
     JOIN devices d ON d.id = ps.device_id
     JOIN accounts a ON a.id = ps.account_id
     WHERE ps.routing_id = ?`,
    [payload.routingId],
  );
  if (!sub || sub.account_id !== input.accountId) {
    throw new CloudError(404, 'push_subscription_not_found', 'Push routingId not found');
  }
  if (sub.account_disabled === 1) {
    throw new CloudError(403, 'account_disabled', 'Account is disabled');
  }
  if (sub.device_revoked_at !== null) {
    throw new CloudError(403, 'device_revoked', 'Target device has been revoked');
  }
  if (sub.disabled_at !== null) {
    throw new CloudError(410, 'push_subscription_disabled', 'Push subscription is disabled');
  }

  // Atomic eventId deduplication via PRIMARY KEY (routing_id, event_id).
  const dedupRes = await ctx.db.run(
    `INSERT OR IGNORE INTO push_deliveries (routing_id, event_id, status, attempts, expires_at, created_at, delivered_at)
     VALUES (?, ?, 'queued', 0, ?, ?, NULL)`,
    [payload.routingId, payload.eventId, now + PUSH_DEDUP_RETENTION_MS, now],
  );
  if (dedupRes.changes === 0) {
    return {
      accepted: true,
      deduplicated: true,
      routingId: payload.routingId,
      eventId: payload.eventId,
    };
  }

  await ctx.pushQueue.enqueue(payload);
  return {
    accepted: true,
    deduplicated: false,
    routingId: payload.routingId,
    eventId: payload.eventId,
  };
}

/**
 * Generates an RFC 8292 VAPID Authorization header (`vapid t=<ES256 JWT>, k=<pub>`).
 */
export async function buildVapidAuthHeader(
  vapid: VapidConfig,
  endpoint: string,
  now: number,
  ttlSeconds = 12 * 3600,
): Promise<{ authorization: string; jwt: string }> {
  const audience = new URL(endpoint).origin;
  const header = base64UrlEncode(utf8Encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = base64UrlEncode(
    utf8Encode(
      JSON.stringify({
        aud: audience,
        exp: Math.floor(now / 1000) + ttlSeconds,
        sub: vapid.subject || DEFAULT_VAPID_SUBJECT,
      }),
    ),
  );
  const signingInput = `${header}.${claims}`;
  const privateKey = await crypto.subtle.importKey('jwk', vapid.privateKeyJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sigBuf = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, toBuffer(signingInput));
  const jwt = `${signingInput}.${base64UrlEncode(new Uint8Array(sigBuf))}`;
  return {
    jwt,
    authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
  };
}

/**
 * Encrypts a Web Push payload according to RFC 8291 + RFC 8188 (Content-Encoding: aes128gcm).
 */
export async function encryptWebPushAes128Gcm(
  plaintext: Uint8Array,
  p256dhB64Url: string,
  authB64Url: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const uaPublicBytes = base64UrlDecode(p256dhB64Url);
  const authSecret = base64UrlDecode(authB64Url);
  const salt = randomBytes(16);

  const uaPublicKey = await crypto.subtle.importKey('raw', uaPublicBytes, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const asKeyPair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
  const asPublicBytes = new Uint8Array(await crypto.subtle.exportKey('raw', asKeyPair.publicKey));

  const sharedSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaPublicKey }, asKeyPair.privateKey, 256));

  // RFC 8291 §3.3: IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_public || as_public, L=32)
  const sharedHkdfKey = await crypto.subtle.importKey('raw', sharedSecret, 'HKDF', false, ['deriveBits']);
  const keyInfo = concatBytes(utf8Encode('WebPush: info\0'), uaPublicBytes, asPublicBytes);
  const ikm = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: authSecret, info: keyInfo }, sharedHkdfKey, 256),
  );

  // RFC 8188 §2.2 / §2.3: derive CEK (16 bytes) and Nonce (12 bytes)
  const ikmHkdfKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const cekBytes = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt, info: utf8Encode('Content-Encoding: aes128gcm\0') },
      ikmHkdfKey,
      128,
    ),
  );
  const nonceBytes = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: utf8Encode('Content-Encoding: nonce\0') }, ikmHkdfKey, 96),
  );

  const aesKey = await crypto.subtle.importKey('raw', cekBytes, 'AES-GCM', false, ['encrypt']);
  const paddedRecord = concatBytes(plaintext, new Uint8Array([0x02])); // RFC 8188 final delimiter
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonceBytes }, aesKey, paddedRecord));

  // RFC 8188 header: salt(16) || rs(4) || idlen(1) || keyid(65)
  const header = new Uint8Array(new ArrayBuffer(16 + 4 + 1 + asPublicBytes.byteLength));
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096, false);
  header[20] = asPublicBytes.byteLength;
  header.set(asPublicBytes, 21);

  return concatBytes(header, ciphertext);
}

/**
 * Decrypts an RFC 8291 / RFC 8188 aes128gcm Web Push payload given the recipient's
 * P-256 ECDH private key and auth secret (used for verification and tests).
 */
export async function decryptWebPushAes128Gcm(
  body: Uint8Array,
  uaPrivateKey: CryptoKey,
  uaPublicB64Url: string,
  authB64Url: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (body.byteLength < 21) throw new Error('truncated_aes128gcm_header');
  const salt = toBuffer(body.subarray(0, 16));
  const idLen = body[20]!;
  if (body.byteLength < 21 + idLen + 17) throw new Error('truncated_aes128gcm_body');
  const asPublicBytes = toBuffer(body.subarray(21, 21 + idLen));
  const ciphertext = toBuffer(body.subarray(21 + idLen));

  const uaPublicBytes = base64UrlDecode(uaPublicB64Url);
  const authSecret = base64UrlDecode(authB64Url);

  const asPublicKey = await crypto.subtle.importKey('raw', asPublicBytes, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const sharedSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asPublicKey }, uaPrivateKey, 256));

  const sharedHkdfKey = await crypto.subtle.importKey('raw', sharedSecret, 'HKDF', false, ['deriveBits']);
  const keyInfo = concatBytes(utf8Encode('WebPush: info\0'), uaPublicBytes, asPublicBytes);
  const ikm = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: authSecret, info: keyInfo }, sharedHkdfKey, 256),
  );

  const ikmHkdfKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const cekBytes = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt, info: utf8Encode('Content-Encoding: aes128gcm\0') },
      ikmHkdfKey,
      128,
    ),
  );
  const nonceBytes = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: utf8Encode('Content-Encoding: nonce\0') }, ikmHkdfKey, 96),
  );

  const aesKey = await crypto.subtle.importKey('raw', cekBytes, 'AES-GCM', false, ['decrypt']);
  const decrypted = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonceBytes }, aesKey, ciphertext));

  // Strip trailing 0x00 padding and final 0x02 delimiter per RFC 8188 §2.
  let end = decrypted.length - 1;
  while (end >= 0 && decrypted[end] === 0x00) end--;
  if (end < 0 || decrypted[end] !== 0x02) {
    throw new Error('invalid_aes128gcm_delimiter');
  }
  return toBuffer(decrypted.subarray(0, end));
}

export interface PushDeliveryOutcome {
  status: 'delivered' | 'rejected_revoked' | 'failed';
  retryable: boolean;
  httpStatus?: number;
}

/**
 * Queue consumer worker delivering an opaque HPKE push job to the device's
 * Web Push endpoint using RFC 8291 encryption and RFC 8292 VAPID authentication.
 * Re-checks device revocation right before network delivery.
 */
export async function deliverPushJob(ctx: CloudServiceContext, payload: PushRelayPayload): Promise<PushDeliveryOutcome> {
  const now = ctx.now();
  const sub = await ctx.db.first<PushSubJoinRow>(
    `SELECT ps.*, d.revoked_at AS device_revoked_at, a.disabled AS account_disabled
     FROM push_subscriptions ps
     JOIN devices d ON d.id = ps.device_id
     JOIN accounts a ON a.id = ps.account_id
     WHERE ps.routing_id = ?`,
    [payload.routingId],
  );

  if (!sub || sub.disabled_at !== null || sub.device_revoked_at !== null || sub.account_disabled === 1) {
    await ctx.db.run(
      `UPDATE push_deliveries SET status = 'rejected_revoked', attempts = attempts + 1 WHERE routing_id = ? AND event_id = ?`,
      [payload.routingId, payload.eventId],
    );
    return { status: 'rejected_revoked', retryable: false };
  }

  if (!ctx.config.vapid) {
    await ctx.db.run(`UPDATE push_deliveries SET status = 'failed', attempts = attempts + 1 WHERE routing_id = ? AND event_id = ?`, [
      payload.routingId,
      payload.eventId,
    ]);
    throw new CloudError(500, 'vapid_not_configured', 'VAPID keys are not configured');
  }

  // Opaque inner envelope carries ONLY version, eventId, and Hub's E2E HPKE ciphertext.
  const opaqueEnvelope = utf8Encode(
    JSON.stringify({
      v: 1,
      eventId: payload.eventId,
      ciphertext: payload.ciphertext,
    }),
  );
  const encryptedBody = await encryptWebPushAes128Gcm(opaqueEnvelope, sub.p256dh, sub.auth);
  const vapidAuth = await buildVapidAuthHeader(ctx.config.vapid, sub.endpoint, now);
  const topic = payload.eventId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'evt';

  let res: Response;
  try {
    res = await ctx.fetchImpl(sub.endpoint, {
      method: 'POST',
      headers: {
        Authorization: vapidAuth.authorization,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: '86400',
        Urgency: 'high',
        Topic: topic,
      },
      body: encryptedBody,
    });
  } catch {
    await ctx.db.run(`UPDATE push_deliveries SET status = 'failed', attempts = attempts + 1 WHERE routing_id = ? AND event_id = ?`, [
      payload.routingId,
      payload.eventId,
    ]);
    return { status: 'failed', retryable: true };
  }

  if (res.status >= 200 && res.status < 300) {
    await ctx.db.run(
      `UPDATE push_deliveries
       SET status = 'delivered', attempts = attempts + 1, delivered_at = ?
       WHERE routing_id = ? AND event_id = ?`,
      [now, payload.routingId, payload.eventId],
    );
    return { status: 'delivered', retryable: false, httpStatus: res.status };
  }

  // 404/410 from push service means subscription expired -> disable it permanently.
  if (res.status === 404 || res.status === 410) {
    await ctx.db.batch([
      {
        sql: 'UPDATE push_subscriptions SET disabled_at = ?, updated_at = ? WHERE routing_id = ?',
        params: [now, now, sub.routing_id],
      },
      {
        sql: `UPDATE push_deliveries SET status = 'failed', attempts = attempts + 1 WHERE routing_id = ? AND event_id = ?`,
        params: [payload.routingId, payload.eventId],
      },
    ]);
    return { status: 'failed', retryable: false, httpStatus: res.status };
  }

  await ctx.db.run(`UPDATE push_deliveries SET status = 'failed', attempts = attempts + 1 WHERE routing_id = ? AND event_id = ?`, [
    payload.routingId,
    payload.eventId,
  ]);
  const retryable = res.status === 429 || res.status >= 500;
  return { status: 'failed', retryable, httpStatus: res.status };
}

/**
 * Helper to generate a fresh P-256 VAPID keypair (for local dev and tests).
 */
export async function generateVapidKeyPair(subject = DEFAULT_VAPID_SUBJECT): Promise<VapidConfig> {
  const kp = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const privateKeyJwk = (await crypto.subtle.exportKey('jwk', kp.privateKey)) as JsonWebKey;
  return {
    subject,
    publicKey: base64UrlEncode(rawPub),
    privateKeyJwk,
  };
}
