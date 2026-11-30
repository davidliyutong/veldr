// Push notification plaintext payload schema, opaque Cloud Worker relay contract,
// and iOS/iPadOS 18.4+ Declarative Web Push generic fallback builder.
//
// Zero Node-only or Bun-only imports: shared between Hub and Mobile Service Worker.

import { DOMAIN, NAME } from '../lib/brand.ts';
import {
  DEFAULT_HPKE_AEAD_ID,
  HpkeError,
  PUSH_HPKE_INFO,
  hpkeOpenBase,
  hpkeSealBase,
  packHpkeEnvelope,
  unpackHpkeEnvelope,
  utf8Decode,
  utf8Encode,
  type HpkeAeadId,
  type HpkeRecipientKey,
} from './hpke.ts';

export type AgentPushKind = 'blocked' | 'done' | 'approval' | 'mention';

const VALID_KINDS: ReadonlySet<string> = new Set<AgentPushKind>(['blocked', 'done', 'approval', 'mention']);

/** Maximum allowed length of a Cloud Push Relay eventId (matches cloud/src/core/push.ts). */
export const MAX_EVENT_ID_LEN = 128;
export const EVENT_ID_PATTERN = /^[A-Za-z0-9_.:-]+$/;

/**
 * Plaintext notification payload encrypted inside HPKE ciphertext.
 * Never sent in plaintext to the Cloud Worker or Push Service — decrypted ONLY
 * locally inside the paired mobile device's Service Worker.
 */
export interface PushNotificationPayload {
  readonly v: 1;
  readonly eventId: string;
  readonly hubId: string;
  readonly hubName?: string;
  readonly machineId: string;
  readonly machineLabel?: string;
  readonly kind: AgentPushKind;
  readonly agent: string;
  readonly displayAgent?: string;
  readonly chatId?: string;
  readonly terminal?: string;
  readonly title: string;
  readonly body: string;
  readonly tag: string;
  readonly timestamp: number;
}

/**
 * Strict opaque payload accepted by Cloud Worker `POST /v1/push/relay`.
 * Matches `cloud/src/types.ts` (`PushRelayPayload`) and `cloud/src/core/push.ts`.
 * Any additional key is rejected by the Cloud Worker with `400 push_opaque_payload_only`.
 */
export interface CloudPushRelayPayload {
  readonly routingId: string;
  readonly eventId: string;
  readonly ciphertext: string;
}

/**
 * Inner JSON envelope delivered by Cloud Worker inside Web Push RFC 8291
 * encryption (see `cloud/src/core/push.ts` `deliverPushJob`).
 */
export interface WebPushWireEnvelope {
  readonly v: 1;
  readonly eventId: string;
  readonly ciphertext: string;
}

/**
 * iOS/iPadOS 18.4+ Declarative Web Push generic fallback structure (`web_push: 8030`).
 *
 * When the Service Worker is suspended or cannot run, iOS renders ONLY the generic
 * non-sensitive `notification` block (no agent name, repo, terminal, or message body).
 * Because `mutable: true`, a running Service Worker intercepts the event, decrypts
 * `data.ciphertext` via HPKE, and displays the rich preview locally.
 */
export interface DeclarativeWebPushFallback {
  readonly web_push: 8030;
  readonly notification: {
    readonly title: string;
    readonly body: string;
    readonly navigate: string;
    readonly tag: string;
    readonly mutable: true;
    readonly app_badge?: number;
  };
  readonly data: WebPushWireEnvelope;
}

export const ALLOWED_CLOUD_RELAY_KEYS: ReadonlySet<string> = new Set(['routingId', 'eventId', 'ciphertext']);

/** Default non-sensitive generic fallback copy for iOS 18.4+ Declarative Web Push. */
export const GENERIC_DECLARATIVE_TITLE = NAME;
export const GENERIC_DECLARATIVE_BODY = 'New agent activity requires your attention.';

function fnv1a32Hex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Normalizes an arbitrary identifier into a Cloud-safe `eventId` matching
 * `/^[A-Za-z0-9_.:-]+$/` with length 1..128. Preserves uniqueness via a
 * deterministic suffix whenever sanitization or truncation occurs.
 */
export function sanitizeEventId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new HpkeError('invalid_ciphertext', 'eventId must be non-empty');
  }
  const replaced = trimmed.replace(/[^A-Za-z0-9_.:-]+/g, '_').replace(/^_+|_+$/g, '');
  const base = replaced || 'evt';
  if (base === trimmed && base.length <= MAX_EVENT_ID_LEN && EVENT_ID_PATTERN.test(base)) {
    return base;
  }
  const suffix = `_${fnv1a32Hex(trimmed)}`;
  const maxPrefix = MAX_EVENT_ID_LEN - suffix.length;
  return `${base.slice(0, maxPrefix)}${suffix}`;
}

/** Validates an untrusted object decoded from HPKE plaintext as a v1 PushNotificationPayload. */
export function validatePushNotificationPayload(raw: unknown): PushNotificationPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.v !== 1) return null;
  if (typeof o.eventId !== 'string' || !o.eventId || o.eventId.length > MAX_EVENT_ID_LEN) return null;
  if (typeof o.hubId !== 'string' || !o.hubId || o.hubId.length > 128) return null;
  if (typeof o.machineId !== 'string' || !o.machineId || o.machineId.length > 128) return null;
  if (typeof o.kind !== 'string' || !VALID_KINDS.has(o.kind)) return null;
  if (typeof o.agent !== 'string' || !o.agent || o.agent.length > 64) return null;
  if (typeof o.title !== 'string' || !o.title || o.title.length > 256) return null;
  if (typeof o.body !== 'string' || o.body.length > 1024) return null;
  if (typeof o.tag !== 'string' || !o.tag || o.tag.length > 160) return null;
  if (typeof o.timestamp !== 'number' || !Number.isFinite(o.timestamp)) return null;

  const optStr = (v: unknown, max: number): string | undefined =>
    typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined;

  return {
    v: 1,
    eventId: o.eventId,
    hubId: o.hubId,
    ...(optStr(o.hubName, 128) ? { hubName: optStr(o.hubName, 128) } : {}),
    machineId: o.machineId,
    ...(optStr(o.machineLabel, 128) ? { machineLabel: optStr(o.machineLabel, 128) } : {}),
    kind: o.kind as AgentPushKind,
    agent: o.agent,
    ...(optStr(o.displayAgent, 64) ? { displayAgent: optStr(o.displayAgent, 64) } : {}),
    ...(optStr(o.chatId, 128) ? { chatId: optStr(o.chatId, 128) } : {}),
    ...(optStr(o.terminal, 128) ? { terminal: optStr(o.terminal, 128) } : {}),
    title: o.title,
    body: o.body,
    tag: o.tag,
    timestamp: o.timestamp,
  };
}

/**
 * Encrypts a `PushNotificationPayload` to a mobile device's pairing-exchanged
 * X25519 push public key using RFC 9180 HPKE Base mode.
 *
 * Binds `eventId` as AEAD associated data (AAD) so ciphertexts cannot be replayed
 * or transplanted across event IDs, and uses domain-separated `PUSH_HPKE_INFO`.
 */
export async function sealPushNotification(input: {
  readonly recipientPublicKey: Uint8Array | string;
  readonly payload: PushNotificationPayload;
  readonly aeadId?: HpkeAeadId;
  readonly ephemeralIkm?: Uint8Array;
}): Promise<string> {
  const valid = validatePushNotificationPayload(input.payload);
  if (!valid) {
    throw new HpkeError('invalid_ciphertext', 'Invalid PushNotificationPayload');
  }
  const aeadId = input.aeadId ?? DEFAULT_HPKE_AEAD_ID;
  const plaintext = utf8Encode(JSON.stringify(valid));
  const aad = utf8Encode(valid.eventId);
  const sealed = await hpkeSealBase({
    recipientPublicKey: input.recipientPublicKey,
    plaintext,
    info: PUSH_HPKE_INFO,
    aad,
    aeadId,
    ephemeralIkm: input.ephemeralIkm,
  });
  return packHpkeEnvelope(sealed.enc, sealed.ciphertext, aeadId);
}

/**
 * Decrypts and validates a packed HPKE push ciphertext using the mobile device's
 * non-extractable X25519 CryptoKey (or raw private key) and verifies `eventId` AAD binding.
 */
export async function openPushNotification(input: {
  readonly recipient: HpkeRecipientKey;
  readonly eventId: string;
  readonly ciphertext: string;
}): Promise<PushNotificationPayload> {
  const unpacked = unpackHpkeEnvelope(input.ciphertext);
  const plaintext = await hpkeOpenBase({
    recipient: input.recipient,
    enc: unpacked.enc,
    ciphertext: unpacked.ciphertext,
    info: PUSH_HPKE_INFO,
    aad: utf8Encode(input.eventId),
    aeadId: unpacked.aeadId,
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decode(plaintext));
  } catch {
    throw new HpkeError('invalid_ciphertext', 'Decrypted HPKE push payload is not valid JSON');
  }
  const valid = validatePushNotificationPayload(parsed);
  if (!valid) {
    throw new HpkeError('invalid_ciphertext', 'Decrypted HPKE push payload failed schema validation');
  }
  if (valid.eventId !== input.eventId) {
    throw new HpkeError('decrypt_failed', 'Decrypted eventId does not match outer envelope eventId');
  }
  return valid;
}

/**
 * Builds the strict zero-knowledge Cloud Worker relay payload (`POST /v1/push/relay`).
 * Contains ONLY `{ routingId, eventId, ciphertext }`.
 */
export function buildCloudPushRelayPayload(input: {
  readonly routingId: string;
  readonly eventId: string;
  readonly ciphertext: string;
}): CloudPushRelayPayload {
  const payload: CloudPushRelayPayload = {
    routingId: input.routingId.trim(),
    eventId: sanitizeEventId(input.eventId),
    ciphertext: input.ciphertext.trim(),
  };
  assertOpaqueCloudRelayPayload(payload);
  return payload;
}

/**
 * Runtime guardrail ensuring a Cloud Worker push relay body contains ONLY
 * `{ routingId, eventId, ciphertext }` and zero plaintext fields.
 */
export function assertOpaqueCloudRelayPayload(payload: unknown): asserts payload is CloudPushRelayPayload {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new HpkeError('invalid_ciphertext', 'Cloud relay payload must be an object');
  }
  const obj = payload as Record<string, unknown>;
  const keys = Object.keys(obj);
  for (const key of keys) {
    if (!ALLOWED_CLOUD_RELAY_KEYS.has(key)) {
      throw new HpkeError('invalid_ciphertext', `Forbidden plaintext/extra key in Cloud relay payload: ${key}`);
    }
  }
  if (typeof obj.routingId !== 'string' || !obj.routingId.trim() || obj.routingId.length > 128) {
    throw new HpkeError('invalid_ciphertext', 'Cloud relay payload missing valid routingId');
  }
  if (typeof obj.eventId !== 'string' || !obj.eventId || obj.eventId.length > MAX_EVENT_ID_LEN || !EVENT_ID_PATTERN.test(obj.eventId)) {
    throw new HpkeError('invalid_ciphertext', 'Cloud relay payload missing valid eventId');
  }
  if (typeof obj.ciphertext !== 'string' || !obj.ciphertext.trim()) {
    throw new HpkeError('invalid_ciphertext', 'Cloud relay payload missing ciphertext');
  }
}

/**
 * Builds iOS/iPadOS 18.4+ Declarative Web Push generic fallback metadata.
 * Deliberately excludes all user/agent plaintext so even if the Service Worker
 * does not run, iOS displays a privacy-preserving generic reminder.
 */
export function buildDeclarativeWebPushFallback(input: {
  readonly eventId: string;
  readonly ciphertext: string;
  readonly navigateUrl?: string;
  readonly genericTitle?: string;
  readonly genericBody?: string;
  readonly appBadge?: number;
}): DeclarativeWebPushFallback {
  const eventId = sanitizeEventId(input.eventId);
  const navigate = input.navigateUrl || `https://${DOMAIN}/`;
  const tag = `generic-${fnv1a32Hex(eventId)}`;
  return {
    web_push: 8030,
    notification: {
      title: input.genericTitle || GENERIC_DECLARATIVE_TITLE,
      body: input.genericBody || GENERIC_DECLARATIVE_BODY,
      navigate,
      tag,
      mutable: true,
      ...(typeof input.appBadge === 'number' && Number.isInteger(input.appBadge) && input.appBadge >= 0
        ? { app_badge: input.appBadge }
        : {}),
    },
    data: {
      v: 1,
      eventId,
      ciphertext: input.ciphertext,
    },
  };
}
