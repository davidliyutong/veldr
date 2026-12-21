import { base64UrlDecode, base64UrlEncode, utf8Decode } from '../push/hpke.ts';
import type { CloudEndpointCandidate as DirectEndpointRecord } from '../../../packages/hub-contract/src/remote.ts';
export interface CloudDirectoryHub {
  readonly hubId: string;
  readonly name: string;
  readonly hubPubkey: string;
  readonly published: boolean;
  readonly endpoints: readonly DirectEndpointRecord[];
  readonly version: string | null;
  readonly online: boolean;
  readonly lastSeenAt: number;
}

const identifier = /^[a-zA-Z0-9_-]{1,128}$/;

// Use only display and routing data. A directory row is never a key pin.
export function directoryHubs(hubs: readonly CloudDirectoryHub[]): CloudDirectoryHub[] {
  if (!Array.isArray(hubs) || hubs.length > 64) throw new QrPairingError('cloud_unreachable', 'Invalid Cloud directory');
  const result: CloudDirectoryHub[] = [];
  for (const h of hubs) {
    if (
      !h ||
      h.published !== true ||
      typeof h.online !== 'boolean' ||
      typeof h.hubId !== 'string' ||
      !identifier.test(h.hubId) ||
      h.hubId.length > 64 ||
      typeof h.name !== 'string' ||
      !h.name.trim() ||
      h.name.length > 64 ||
      /[\p{Cc}\p{Cf}]/u.test(h.name) ||
      typeof h.hubPubkey !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(h.hubPubkey) ||
      base64UrlEncode(base64UrlDecode(h.hubPubkey)) !== h.hubPubkey ||
      !Array.isArray(h.endpoints)
    )
      continue;
    if (result.some((row) => row.hubId === h.hubId)) throw new QrPairingError('pairing_changed', 'Duplicate Cloud Hub');
    result.push({
      hubId: h.hubId,
      hubPubkey: h.hubPubkey,
      name: h.name,
      published: true,
      online: h.online,
      endpoints: validateDirectEndpoints(h.endpoints) ?? [],
      version: typeof h.version === 'string' ? h.version : null,
      lastSeenAt: Number.isFinite(h.lastSeenAt) ? h.lastSeenAt : 0,
    });
  }
  return result;
}

export interface CloudPairingSession {
  readonly id: string;
  readonly directoryWindow?: string;
  readonly claimedDeviceClass?: 'mobile' | 'desktop' | null;
  readonly hubId: string;
  readonly accountId: string;
  readonly hubPubkey: string;
  readonly challenge: string;
  readonly status: 'open' | 'claimed' | 'confirmed' | 'expired' | 'cancelled';
  readonly claimedDeviceId: string | null;
  readonly claimedDevicePubkey: string | null;
  readonly claimedPushPubkey: string | null;
  readonly claimedPopVerified: boolean;
  readonly confirmedDeviceId: string | null;
  readonly confirmedBy: string | null;
  readonly confirmedAt: number | null;
  readonly expiresAt: number;
}

export interface QrPairingPayload {
  readonly directoryWindow?: string;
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

function validateDirectEndpoints(raw: unknown): DirectEndpointRecord[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 16) throw new QrPairingError('invalid_qr', 'Invalid direct endpoints');
  const out: DirectEndpointRecord[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    if (o.kind !== 'wss' && o.kind !== 'rtc' && o.kind !== 'lan') continue;
    const priority = typeof o.priority === 'number' && Number.isFinite(o.priority) ? o.priority : out.length;
    out.push({
      kind: o.kind,
      ...(typeof o.url === 'string' && o.url && o.url.length <= 512 ? { url: o.url } : {}),
      ...(typeof o.certPin === 'string' && o.certPin && o.certPin.length <= 128 ? { certPin: o.certPin } : {}),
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

export interface WaitForPairingConfirmationOptions {
  readonly cloud: { getPairingSession: (id: string, signal?: AbortSignal) => Promise<CloudPairingSession> };
  readonly sessionId: string;
  readonly expiresAt: number;
  readonly pollIntervalMs?: number;
  readonly maxPolls?: number;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
}

export async function waitForConfirmation(
  opts: WaitForPairingConfirmationOptions,
  waitForVisiblePoll: (ms: number, signal?: AbortSignal) => Promise<unknown> | undefined,
): Promise<CloudPairingSession> {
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

export function directoryPayload(
  hub: CloudDirectoryHub,
  accountId: string,
  result: { qrPayload: unknown; session: CloudPairingSession },
): QrPairingPayload {
  const qr = parseQrPairingPayload(JSON.stringify(result.qrPayload));
  const sess = result.session;
  if (
    typeof sess?.directoryWindow !== 'string' ||
    !identifier.test(sess.directoryWindow) ||
    sess.id !== qr.sessionId ||
    sess.status !== 'open' ||
    sess.hubId !== qr.hubId ||
    qr.hubId !== hub.hubId ||
    qr.hubPubkey !== hub.hubPubkey ||
    sess.hubPubkey !== hub.hubPubkey ||
    sess.accountId !== accountId ||
    sess.challenge !== qr.challenge ||
    sess.expiresAt !== qr.expiresAt ||
    !identifier.test(qr.sessionId) ||
    !identifier.test(qr.challenge) ||
    qr.expiresAt > Date.now() + 310000
  )
    throw new QrPairingError('pairing_changed', 'Directory pairing changed');
  return { ...qr, directoryWindow: sess.directoryWindow };
}

export function confirmReceipt(input: {
  qr: QrPairingPayload;
  confirmedSession: CloudPairingSession;
  accountId: string;
  devicePublicKey: string;
  pushPubkey: string | null;
  deviceClass: 'desktop' | 'mobile';
}) {
  if (
    input.confirmedSession.status !== 'confirmed' ||
    typeof input.confirmedSession.confirmedDeviceId !== 'string' ||
    !identifier.test(input.confirmedSession.confirmedDeviceId)
  ) {
    throw new QrPairingError('pairing_not_confirmed', `Pairing session is not confirmed (status=${input.confirmedSession.status})`);
  }
  if (input.confirmedSession.hubPubkey !== input.qr.hubPubkey) {
    throw new QrPairingError('hub_pubkey_mismatch', 'Confirmed Hub public key does not match scanned QR public key');
  }

  const receipt = input.confirmedSession;
  if (
    (input.qr.directoryWindow &&
      (receipt.directoryWindow !== input.qr.directoryWindow ||
        receipt.claimedDeviceClass !== input.deviceClass ||
        receipt.expiresAt !== input.qr.expiresAt ||
        Date.now() >= input.qr.expiresAt)) ||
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
  return input.confirmedSession.confirmedDeviceId;
}
