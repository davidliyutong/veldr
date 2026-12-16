// QR Pairing client implementing PLAN.md §8.3 against `cloud/src/core/pairing.ts`.
//
// Flow:
//   1. Parse & validate Hub's one-time QR payload (5-min expiry, 32-byte Hub X25519 pubkey).
//   2. Ensure account has a non-extractable device key bundle & scoped HPKE push key in IndexedDB.
//   3. Sign canonical Proof-of-Possession message with the non-extractable signing CryptoKey.
//   4. Claim the pairing session via Cloud Worker (`POST /v1/pairing/sessions/:id/claim`).
//   5. Wait for Hub operator confirmation (`GET /v1/pairing/sessions/:id`) and pin the Hub's
//      static public key into the isolated `(accountId, hubId)` IndexedDB namespace.

import { cleanHubName } from '../../../backend/shared/proto/pairing/offer.ts';
import { base64UrlDecode, utf8Decode } from '../../../backend/shared/push/hpke.ts';
import { PAIR_POP_DOMAIN } from '../brand.ts';
import {
  generateMobileDeviceKeyBundle,
  generateScopedPushKey,
  signPairingPopMessage,
  type DirectEndpointRecord,
  type HpkePushKeyRecord,
  type HubPairingRecord,
  type MobileDeviceKeyBundle,
  type MobileNamespaceStore,
} from '../storage/index.ts';
import type { CloudPairingSession, MobileCloudClient } from './cloudClient.ts';

export const MAX_QR_PAIRING_TTL_MS = 5 * 60_000;

/** The stages of the cloud pairing flow the UI shows. */
export const CloudPairingStage = {
  Claiming: 'claiming',
  WaitingConfirm: 'waiting_confirm',
} as const;
export type CloudPairingStage = (typeof CloudPairingStage)[keyof typeof CloudPairingStage];

export interface QrPairingPayload {
  readonly v: 1;
  readonly sessionId: string;
  readonly hubId: string;
  readonly hubPubkey: string;
  readonly credential: string;
  readonly challenge: string;
  readonly expiresAt: number;
  readonly directEndpoints?: readonly DirectEndpointRecord[];
}

export class QrPairingError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'QrPairingError';
    this.code = code;
  }
}

/**
 * Canonical domain-separated Proof-of-Possession message matching
 * `cloud/src/core/pairing.ts` (`buildPairingPopMessage`) byte-for-byte.
 */
export function buildPairingPopMessage(input: {
  readonly sessionId: string;
  readonly hubId: string;
  readonly hubPubkey: string;
  readonly devicePubkey: string;
  readonly challenge: string;
}): string {
  return [PAIR_POP_DOMAIN, input.sessionId, input.hubId, input.hubPubkey, input.devicePubkey, input.challenge].join('\n');
}

function validateDirectEndpoints(raw: unknown): DirectEndpointRecord[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new QrPairingError('invalid_qr', 'directEndpoints must be an array');
  const out: DirectEndpointRecord[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    if (o.kind !== 'wss' && o.kind !== 'rtc' && o.kind !== 'lan') continue;
    const priority = typeof o.priority === 'number' && Number.isFinite(o.priority) ? o.priority : out.length;
    out.push({
      kind: o.kind,
      ...(typeof o.url === 'string' && o.url ? { url: o.url } : {}),
      ...(typeof o.certPin === 'string' && o.certPin ? { certPin: o.certPin } : {}),
      priority,
    });
  }
  return out;
}

/**
 * Parses a QR pairing string (raw JSON, base64url JSON, or pairing URI `#data=...` / `?data=...`)
 * and validates structure, Hub X25519 public key length (32 bytes), and expiry.
 */
export function parseQrPairingPayload(rawInput: string, now = Date.now()): QrPairingPayload {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new QrPairingError('invalid_qr', 'QR payload is empty');
  }

  let jsonText = trimmed;
  if (!trimmed.startsWith('{')) {
    // Support pairing URLs (`https://.../pair?data=<b64url>` or `#<b64url>`) or raw base64url JSON.
    let encoded = trimmed;
    try {
      const u = new URL(trimmed);
      encoded = u.searchParams.get('data') || u.searchParams.get('qr') || u.hash.replace(/^#/, '') || '';
    } catch {
      // Not a URL — treat as base64url encoded JSON.
    }
    if (!encoded) {
      throw new QrPairingError('invalid_qr', 'QR URI missing pairing data');
    }
    try {
      jsonText = utf8Decode(base64UrlDecode(encoded.trim()));
    } catch {
      throw new QrPairingError('invalid_qr', 'Malformed QR pairing encoding');
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new QrPairingError('invalid_qr', 'QR payload is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new QrPairingError('invalid_qr', 'QR payload must be a JSON object');
  }

  const o = parsed as Record<string, unknown>;
  if (o.v !== 1) throw new QrPairingError('unsupported_qr_version', `Unsupported QR version: ${String(o.v)}`);
  const reqStr = (k: string): string => {
    const v = o[k];
    if (typeof v !== 'string' || !v.trim()) throw new QrPairingError('invalid_qr', `QR payload missing ${k}`);
    return v.trim();
  };

  const sessionId = reqStr('sessionId');
  const hubId = reqStr('hubId');
  const hubPubkey = reqStr('hubPubkey');
  const credential = reqStr('credential');
  const challenge = reqStr('challenge');
  const expiresAt = typeof o.expiresAt === 'number' && Number.isFinite(o.expiresAt) ? o.expiresAt : 0;
  if (expiresAt <= 0) {
    throw new QrPairingError('invalid_qr', 'QR payload missing expiresAt');
  }
  if (expiresAt <= now) {
    throw new QrPairingError('pairing_expired', 'QR pairing code has expired');
  }

  let pubBytes: Uint8Array;
  try {
    pubBytes = base64UrlDecode(hubPubkey);
  } catch {
    throw new QrPairingError('invalid_hub_pubkey', 'Hub public key must be valid base64url');
  }
  if (pubBytes.byteLength !== 32) {
    throw new QrPairingError('invalid_hub_pubkey', `Hub X25519 public key must be 32 bytes, got ${pubBytes.byteLength}`);
  }

  const directEndpoints = validateDirectEndpoints(o.directEndpoints);

  return {
    v: 1,
    sessionId,
    hubId,
    hubPubkey,
    credential,
    challenge,
    expiresAt,
    ...(directEndpoints ? { directEndpoints } : {}),
  };
}

export interface ClaimQrPairingInput {
  readonly signal?: AbortSignal;
  readonly cloud: MobileCloudClient;
  readonly store: MobileNamespaceStore;
  readonly accountId: string;
  readonly qr: QrPairingPayload;
  readonly deviceName: string;
  readonly now?: () => number;
}

export interface ClaimedQrPairingResult {
  readonly previous: HubPairingRecord | undefined;
  readonly session: CloudPairingSession;
  readonly deviceKeys: MobileDeviceKeyBundle;
  readonly pushKey: HpkePushKeyRecord;
  readonly popSignature: string;
}

/** Ensures the account has a persisted non-extractable Web Crypto key bundle in IndexedDB. */
export async function ensureAccountDeviceKeys(
  store: MobileNamespaceStore,
  accountId: string,
  now = Date.now(),
  signal?: AbortSignal,
): Promise<MobileDeviceKeyBundle> {
  const existing = await store.getDeviceKeys(accountId);
  if (existing) return existing;
  const fresh = await generateMobileDeviceKeyBundle(accountId, { signingAlg: 'ES256', now });
  await store.saveDeviceKeys(fresh, { signal });
  const saved = await store.getDeviceKeys(accountId);
  if (!saved || saved.accountId !== accountId) throw new Error('device_key_unavailable');
  return saved;
}

/**
 * Step 2 of QR pairing (mobile side):
 *   - Loads/creates non-extractable Web Crypto device keys & scoped HPKE push key.
 *   - Signs the canonical PoP message proving possession of the device private key.
 *   - Claims the pairing session on Cloud, exchanging the device's Noise pubkey and HPKE push pubkey.
 */
export async function claimQrPairing(input: ClaimQrPairingInput): Promise<ClaimedQrPairingResult> {
  const nowFn = input.now ?? (() => Date.now());
  if (input.qr.expiresAt <= nowFn()) {
    throw new QrPairingError('pairing_expired', 'QR pairing code has expired');
  }

  input.signal?.throwIfAborted();
  const previous = await input.store.getPairing(input.accountId, input.qr.hubId);
  const deviceKeys = await ensureAccountDeviceKeys(input.store, input.accountId, nowFn(), input.signal);
  input.signal?.throwIfAborted();
  let pushKey = await input.store.getPushKey(input.accountId, input.qr.hubId);
  if (!pushKey) {
    const created = await generateScopedPushKey(`push_${input.qr.hubId}`, input.accountId, input.qr.hubId, nowFn());
    await input.store.savePushKey(created, { signal: input.signal });
    pushKey = await input.store.getPushKey(input.accountId, input.qr.hubId);
  }
  if (!pushKey || pushKey.accountId !== input.accountId || pushKey.hubId !== input.qr.hubId) throw new Error('push_key_unavailable');

  const canonical = buildPairingPopMessage({
    sessionId: input.qr.sessionId,
    hubId: input.qr.hubId,
    hubPubkey: input.qr.hubPubkey,
    devicePubkey: deviceKeys.noisePublicKeyB64Url,
    challenge: input.qr.challenge,
  });

  const popSignature = await signPairingPopMessage(deviceKeys, canonical);

  input.signal?.throwIfAborted();
  if (input.qr.expiresAt <= nowFn()) throw new QrPairingError('pairing_expired', 'QR pairing code has expired');
  const session = await input.cloud.claimPairingSession(
    input.qr.sessionId,
    {
      credential: input.qr.credential,
      deviceName: input.deviceName.trim() || 'Mobile PWA',
      deviceClass: 'mobile',
      devicePubkey: deviceKeys.noisePublicKeyB64Url,
      signingPubkey: deviceKeys.signingPublicKeyB64Url,
      signingAlg: deviceKeys.signingAlg,
      pushPubkey: pushKey.publicKeyB64Url,
      popSignature,
    },
    input.signal,
  );

  return { session, deviceKeys, pushKey, popSignature, previous };
}

export interface WaitForPairingConfirmationOptions {
  readonly cloud: MobileCloudClient;
  readonly sessionId: string;
  readonly expiresAt: number;
  readonly pollIntervalMs?: number;
  readonly maxPolls?: number;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

// The delay applies only while the app stays visible. Returning to the
// foreground calls for a fresh status immediately.
function waitForVisiblePoll(delay: number, signal?: AbortSignal): Promise<void> | undefined {
  const hidden = isDocumentHidden();
  if (signal?.aborted || (!hidden && delay <= 0)) return;
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wake = () => {
      clearTimeout(timer);
      timer = undefined;
      if (!signal?.aborted && isDocumentHidden()) return;
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', wake);
      signal?.removeEventListener('abort', wake);
      resolve();
    };
    if (!hidden) timer = setTimeout(wake, delay);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', wake);
    signal?.addEventListener('abort', wake, { once: true });
  });
}

/**
 * Step 3 (mobile side): bounded poll of `GET /v1/pairing/sessions/:id` until the
 * Hub operator confirms the claimed device, or until expiry / cancellation / abort.
 * Pauses polling while the document is hidden and wakes immediately on visibilitychange.
 */
export async function waitForPairingConfirmation(opts: WaitForPairingConfirmationOptions): Promise<CloudPairingSession> {
  const nowFn = opts.now ?? (() => Date.now());
  const intervalMs = Math.max(10, opts.pollIntervalMs ?? 1_500);
  const maxPolls = Math.max(1, Math.min(300, opts.maxPolls ?? 200));

  for (let attempt = 0; attempt < maxPolls; attempt++) {
    const delay = attempt === 0 ? 0 : Math.min(intervalMs, opts.expiresAt - nowFn());
    const wait = waitForVisiblePoll(delay, opts.signal);
    if (wait) await wait;
    if (opts.signal?.aborted) throw new QrPairingError('pairing_aborted', 'Pairing confirmation wait was aborted');
    if (nowFn() >= opts.expiresAt) {
      throw new QrPairingError('pairing_expired', 'QR pairing session expired before Hub confirmation');
    }

    const session = await opts.cloud.getPairingSession(opts.sessionId, opts.signal);
    if (opts.signal?.aborted) throw new QrPairingError('pairing_aborted', 'Pairing confirmation wait was aborted');
    if (session.status === 'confirmed') {
      return session;
    }
    if (session.status === 'expired') {
      throw new QrPairingError('pairing_expired', 'QR pairing session has expired');
    }
    if (session.status === 'cancelled') {
      throw new QrPairingError('pairing_cancelled', 'QR pairing session was cancelled');
    }
  }

  throw new QrPairingError('pairing_timeout', 'Timed out waiting for Hub operator confirmation');
}

/**
 * Finalizes a confirmed pairing session by pinning the Hub's static X25519 public key
 * into the isolated `(accountId, hubId)` namespace in IndexedDB.
 *
 * The QR payload names no Hub: its name is the Cloud directory's (hubName)
 * when the Hub is published there, else none ('') until the Hub tells it on
 * the first connection; never the Hub's id. A name the user gave the Hub
 * on this phone stays.
 */
export async function finalizeConfirmedPairing(input: {
  readonly store: MobileNamespaceStore;
  readonly accountId: string;
  readonly qr: QrPairingPayload;
  readonly confirmedSession: CloudPairingSession;
  readonly previous: HubPairingRecord | undefined;
  readonly devicePublicKey: string;
  readonly signal?: AbortSignal;
  readonly deviceName: string;
  /** The Hub's name in the Cloud directory, if it is published there. */
  readonly hubName?: string;
  readonly pushPubkey: string;
  readonly now?: number;
}): Promise<HubPairingRecord> {
  if (input.confirmedSession.status !== 'confirmed' || !input.confirmedSession.confirmedDeviceId) {
    throw new QrPairingError('pairing_not_confirmed', `Pairing session is not confirmed (status=${input.confirmedSession.status})`);
  }
  if (input.confirmedSession.hubPubkey !== input.qr.hubPubkey) {
    throw new QrPairingError('hub_pubkey_mismatch', 'Confirmed Hub public key does not match scanned QR public key');
  }

  const receipt = input.confirmedSession;
  if (
    receipt.id !== input.qr.sessionId ||
    receipt.hubId !== input.qr.hubId ||
    receipt.accountId !== input.accountId ||
    receipt.challenge !== input.qr.challenge ||
    receipt.claimedPopVerified !== true ||
    receipt.claimedDevicePubkey !== input.devicePublicKey ||
    receipt.claimedPushPubkey !== input.pushPubkey ||
    (receipt.claimedDeviceId != null && receipt.claimedDeviceId !== receipt.confirmedDeviceId)
  ) {
    throw new QrPairingError('pairing_changed', 'Pairing confirmation does not match this claim');
  }
  return input.store.savePairing(
    {
      accountId: input.accountId,
      hubId: input.qr.hubId,
      hubName: cleanHubName(input.hubName ?? '') ?? '',
      hubPubkey: input.qr.hubPubkey,
      deviceId: input.confirmedSession.confirmedDeviceId,
      deviceName: input.deviceName.trim() || 'Mobile PWA',
      directEndpoints: input.qr.directEndpoints ?? [],
      pushRoutingId: null,
      pushPubkey: input.pushPubkey,
      pairedAt: input.now ?? Date.now(),
      revoked: false,
    },
    { previous: input.previous, devicePublicKey: input.devicePublicKey, signal: input.signal },
  );
}
