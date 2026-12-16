import { z } from 'zod';
import { CloudPairState } from '../../../../packages/hub-contract/src/remote.ts';
import type { Logger } from '#shared/lib/log.ts';
import { keyFingerprint, PairingErrorCode } from '#shared/proto/pairing/request.ts';
import { DEVICE_CLASSES, isDeviceClass, OWNER_USER, type Access, type DeviceClass } from '../../access/index.ts';
import type { Audit } from '../../audit.ts';
import { normalizePushPubkey, normalizeX25519Pubkey, type HubIdentity } from '../../devices/index.ts';
import { validateRegisterInput, MAX_PAIRED_DEVICES } from '../../devices/store.ts';
import { Fail } from '../../fail.ts';
import type { OfferEndpoints } from '../remote-types.ts';
import type { CloudHttpClient } from './http.ts';
import {
  MAX_PENDING_PAIR_CACHE,
  hubPubkeyBase64Url,
  SESSION_ID_RE,
  trustedWssEndpoints,
  type CloudCredentials,
  type CloudPairStatusResult,
  type CloudPairingSessionInfo,
  type CloudQrPayload,
  type ConfirmCloudPairResult,
  type PendingCloudPairMeta,
  type StartCloudPairResult,
} from './types.ts';

export interface CloudPairingDeps {
  readonly identity: HubIdentity;
  readonly access: Access;
  readonly audit: Audit;
  readonly logger: Logger;
  readonly http: CloudHttpClient;
  readonly now: () => number;
  readonly offerEndpoints: () => OfferEndpoints;
  readonly isClosed: () => boolean;
  readonly getDesiredPublish: () => boolean;
  readonly requireSignedIn: () => { url: string; creds: CloudCredentials };
  readonly registerHubOnCloud: (published: boolean, endpoints: OfferEndpoints, signal: AbortSignal) => Promise<void>;
  readonly rememberCloudDeviceMapping: (pubkeyHex: string, cloudDeviceId: string) => void;
  readonly onStateChange: () => void;
}

export class CloudQrPairing {
  private readonly d: CloudPairingDeps;
  private readonly pendingPairs = new Map<string, PendingCloudPairMeta>();
  private readonly confirming = new Map<string, Set<string>>();
  private identity = new AbortController();

  get signal() {
    return this.identity.signal;
  }

  // Signaling may deliver the revoke before the confirmation receipt supplies the device ID.
  onCloudRevoke(deviceId: string): void {
    for (const revoked of this.confirming.values()) revoked.add(deviceId);
  }

  reset() {
    this.identity.abort();
    this.identity = new AbortController();
    this.pendingPairs.clear();
  }

  private attempt() {
    const { url, creds } = this.d.requireSignedIn();
    const { signal } = this.identity;
    const check = () => {
      if (signal.aborted || this.d.isClosed()) throw new Fail('conflict', 409, 'pairing context changed');
    };
    const readSession = async (sid: string) => {
      const { session: raw } = await this.d.http.cloudJson<{ session?: unknown }>(url, `/v1/pairing/sessions/${encodeURIComponent(sid)}`, {
        method: 'GET',
        token: creds.token,
        signal,
      });
      check();
      const session = parsePairingSession(raw);
      if (session.id !== sid || session.hubId !== this.d.identity.hubId)
        throw new Fail('not_found', 404, 'pairing session belongs to another hub');
      return session;
    };
    return { url, creds, signal, check, readSession };
  }

  constructor(deps: CloudPairingDeps) {
    this.d = deps;
  }

  /** Creates a Cloud QR pairing session (v1 payload) for pairing a Mobile PWA or remote client. */
  async startCloudPair(opts: { deviceClass?: DeviceClass } = {}): Promise<StartCloudPairResult> {
    if (this.d.isClosed()) throw new Fail('unavailable', 503, 'hub is shutting down');
    const { url, creds, signal, check } = this.attempt();
    const deviceClass: DeviceClass = opts.deviceClass ?? 'mobile';
    if (!isDeviceClass(deviceClass)) throw new Fail('invalid', 400, 'invalid device class');

    // Ensure Hub exists in Cloud directory before creating a pairing session.
    const currentEndpoints = this.d.offerEndpoints();
    await this.d.registerHubOnCloud(this.d.getDesiredPublish(), currentEndpoints, signal);

    check();
    const direct = trustedWssEndpoints(currentEndpoints);
    const created = await this.d.http.cloudJson<{
      session?: unknown;
      credential?: unknown;
      qrPayload?: unknown;
    }>(url, '/v1/pairing/sessions', {
      method: 'POST',
      token: creds.token,
      signal,
      body: {
        hubId: this.d.identity.hubId,
        ...(direct.length > 0 ? { directEndpoints: direct } : {}),
      },
    });

    check();
    const qr = parseQrPayload(created.qrPayload);
    if (
      qr.hubId !== this.d.identity.hubId ||
      qr.hubPubkey !== hubPubkeyBase64Url(this.d.identity) ||
      !SESSION_ID_RE.test(qr.sessionId) ||
      qr.expiresAt <= this.d.now()
    )
      throw new Fail('conflict', 409, 'invalid pairing target');
    const qrText = JSON.stringify(qr);

    this.prunePendingPairs();
    if (this.pendingPairs.size >= MAX_PENDING_PAIR_CACHE) {
      const oldest = this.pendingPairs.keys().next().value;
      if (oldest) this.pendingPairs.delete(oldest);
    }
    this.pendingPairs.set(qr.sessionId, {
      sessionId: qr.sessionId,
      deviceClass,
      expiresAt: qr.expiresAt,
    });

    return {
      sessionId: qr.sessionId,
      qrPayload: qr,
      qrText,
      expiresAt: qr.expiresAt,
    };
  }

  /** Fetches the current status of a Cloud QR pairing session and computes the claimed device's key fingerprint. */
  async getCloudPair(sessionId: string): Promise<CloudPairStatusResult> {
    if (this.d.isClosed()) throw new Fail('unavailable', 503, 'hub is shutting down');
    const session = await this.attempt().readSession(validateSessionId(sessionId));
    const info = { sessionId: session.id, expiresAt: session.expiresAt };
    if (session.status !== 'claimed') return { ...info, status: session.status };
    const { claimedDevicePubkey, claimedHex } = verifiedClaim(session);
    return {
      ...info,
      status: 'claimed',
      deviceName: session.claimedDeviceName || undefined,
      fingerprint: keyFingerprint(Buffer.from(claimedHex, 'hex')),
      devicePubkey: claimedDevicePubkey,
      deviceClass: session.claimedDeviceClass ?? 'mobile',
    };
  }

  /** Register locally only after verifying the Cloud receipt for this claim. */
  async confirmCloudPair(
    sessionId: string,
    opts: { deviceClass?: DeviceClass; expectedDevicePubkey?: string; confirmedBy?: string } = {},
  ): Promise<ConfirmCloudPairResult> {
    if (this.d.isClosed()) throw new Fail('unavailable', 503, 'hub is shutting down');
    const sid = validateSessionId(sessionId);
    const { url, creds, signal, check, readSession } = this.attempt();

    if (this.confirming.has(sid)) {
      throw new Fail('conflict', 409, `pairing session ${sid} confirmation is already in progress`);
    }
    // The claim's key may only become known after the GET. Watch revocations
    // from now until commit, including a pairing added and removed in between.
    const { devices } = this.d.access;
    const previous = devices.list();
    const revoked = new Set<string>();
    const stop = devices.onRevoke(({ pubkey }) => {
      revoked.add(pubkey);
    });
    const revokedIds = new Set<string>();
    this.confirming.set(sid, revokedIds);
    try {
      const session = await readSession(sid);
      if (session.status === 'confirmed') {
        throw new Fail('conflict', 409, 'cloud pairing session has already been confirmed');
      }
      if (session.status === 'expired' || session.expiresAt <= this.d.now()) {
        throw new Fail(PairingErrorCode.CodeExpired, 410, 'cloud pairing session has expired');
      }
      if (session.status === 'cancelled') {
        throw new Fail('cancelled', 410, 'cloud pairing session was cancelled');
      }
      const { claimedDevicePubkey, claimedHex } = verifiedClaim(session);
      const original = previous.find((d) => d.pubkey === claimedHex);
      const checkTarget = () => {
        const device = devices.findByPubkey(claimedHex);
        if (
          revoked.has(claimedHex) ||
          device?.id !== original?.id ||
          device?.deviceClass !== original?.deviceClass ||
          device?.user !== original?.user ||
          device?.name !== original?.name
        )
          throw new Fail('conflict', 409, 'pairing target changed');
      };
      checkTarget();
      if (opts.expectedDevicePubkey !== undefined) {
        const expectedHex = normalizeX25519Pubkey(opts.expectedDevicePubkey);
        if (!expectedHex || expectedHex !== claimedHex) {
          throw new Fail('conflict', 409, 'claimed device public key does not match expectedDevicePubkey');
        }
      }

      if (opts.deviceClass !== undefined && !isDeviceClass(opts.deviceClass)) {
        throw new Fail('invalid', 400, 'invalid device class');
      }

      const cachedMeta = this.pendingPairs.get(sid);
      const expectedClass: DeviceClass = cachedMeta?.deviceClass ?? opts.deviceClass ?? 'mobile';
      if (session.claimedDeviceClass && session.claimedDeviceClass !== expectedClass) {
        throw new Fail('conflict', 409, 'claimed device class does not match the pairing session');
      }

      if (cachedMeta && cachedMeta.expiresAt <= this.d.now()) throw new Fail('conflict', 409, 'pairing target changed');
      if (this.d.access.readOnly) throw new Fail('database_read_only', 409, 'pairing store is read only');
      if (devices.size >= MAX_PAIRED_DEVICES && !original) throw new Fail('limit_exceeded', 400, 'device limit reached');
      const registration = validateRegisterInput({
        pubkey: claimedHex,
        name: session.claimedDeviceName?.trim() || 'Mobile PWA',
        user: OWNER_USER,
        deviceClass: expectedClass,
      });

      // Do not expose a usable key to an incoming Noise handshake while
      // confirmation is pending. A late failure must never undo a revocation.
      const confirmedRes = await this.d.http.cloudJson<{
        session?: unknown;
        device?: { id?: unknown };
        pairing?: { deviceId?: unknown };
      }>(url, `/v1/pairing/sessions/${encodeURIComponent(sid)}/confirm`, {
        method: 'POST',
        token: creds.token,
        signal,
        body: {
          confirmedBy: opts.confirmedBy?.trim() || creds.user.username || OWNER_USER,
          expectedDevicePubkey: opts.expectedDevicePubkey ?? claimedDevicePubkey,
        },
      });
      check();
      checkTarget();
      const confirmedSession = parsePairingSession(confirmedRes.session);
      if (
        confirmedSession.id !== sid ||
        confirmedSession.hubId !== session.hubId ||
        confirmedSession.status !== 'confirmed' ||
        !confirmedSession.claimedPopVerified ||
        !confirmedSession.claimedDevicePubkey ||
        normalizeX25519Pubkey(confirmedSession.claimedDevicePubkey) !== claimedHex ||
        (confirmedSession.claimedDeviceClass ?? 'mobile') !== expectedClass ||
        (confirmedSession.claimedPushPubkey !== null && confirmedSession.claimedPushPubkey !== session.claimedPushPubkey) ||
        session.expiresAt <= this.d.now()
      )
        throw new Fail('conflict', 409, 'Cloud pairing receipt did not match the approved claim');
      const cloudDeviceId =
        (typeof confirmedRes.pairing?.deviceId === 'string' && confirmedRes.pairing.deviceId) ||
        (typeof confirmedRes.device?.id === 'string' && confirmedRes.device.id) ||
        confirmedSession.confirmedDeviceId ||
        undefined;
      if (
        !cloudDeviceId?.trim() ||
        [confirmedRes.pairing?.deviceId, confirmedRes.device?.id, confirmedSession.confirmedDeviceId].some(
          (id) => id != null && id !== cloudDeviceId,
        )
      )
        throw new Fail('conflict', 409, 'Cloud pairing receipt has inconsistent device identifiers');
      if (revokedIds.has(cloudDeviceId)) throw new Fail('conflict', 409, 'Cloud device was revoked');
      const localDevice = devices.register(registration);
      this.d.rememberCloudDeviceMapping(claimedHex, cloudDeviceId);
      // The phone's push key, kept once the pairing stands (nothing to roll
      // back); the phone reports its routing id over its session later.
      this.savePushKey(localDevice.id, localDevice.deviceClass, session.claimedPushPubkey);

      this.pendingPairs.delete(sid);
      this.d.audit.log(opts.confirmedBy ? { user: opts.confirmedBy } : { user: OWNER_USER }, 'device.pair', {
        subject: localDevice.user,
        device: localDevice.id,
        device_class: localDevice.deviceClass,
        session_id: sid,
        via: 'cloud_qr',
      });
      this.d.access.notify('devices');
      this.d.onStateChange();

      return {
        device: localDevice,
        session: {
          ...confirmedSession,
          status: confirmedSession.status,
          claimedDevicePubkey: confirmedSession.claimedDevicePubkey,
          claimedPopVerified: confirmedSession.claimedPopVerified,
          confirmedDeviceId: cloudDeviceId,
        },
      };
    } finally {
      stop();
      this.confirming.delete(sid);
    }
  }

  /** Keeps a mobile device's claimed push key when it is a valid X25519 key;
   * a device without one gets no lock-screen notifications. */
  private savePushKey(deviceId: string, deviceClass: DeviceClass, claimed: string | null): void {
    if (deviceClass !== 'mobile' || !claimed) return;
    if (!normalizePushPubkey(claimed)) {
      this.d.logger(`cloud pair: device ${deviceId}: its push key is not a 32-byte X25519 key; it gets no notifications`);
      return;
    }
    try {
      this.d.access.devices.setPushKey(deviceId, claimed);
    } catch (e) {
      this.d.logger(`cloud pair: device ${deviceId}: push key not saved: ${(e as Error).message}`);
    }
  }

  private prunePendingPairs(): void {
    const now = this.d.now();
    for (const [sid, meta] of this.pendingPairs) {
      if (meta.expiresAt <= now) this.pendingPairs.delete(sid);
    }
  }
}

function verifiedClaim(session: CloudPairingSessionInfo) {
  const { claimedDevicePubkey, claimedPopVerified } = session;
  if (session.status !== 'claimed' || !claimedDevicePubkey || !claimedPopVerified)
    throw new Fail(PairingErrorCode.CodeNotClaimed, 409, 'cloud pairing session has not been claimed');
  const claimedHex = normalizeX25519Pubkey(claimedDevicePubkey);
  if (!claimedHex) throw new Fail('invalid', 400, 'claimed device public key is invalid');
  return { claimedDevicePubkey, claimedHex };
}

function validateSessionId(sid: string): string {
  const trimmed = sid.trim();
  if (!SESSION_ID_RE.test(trimmed)) {
    throw new Fail('invalid', 400, 'invalid pairing session id');
  }
  return trimmed;
}

const required = z.string().trim().min(1);
const endpoint = z.object({
  kind: z.enum(['wss', 'rtc', 'lan']),
  url: z.string().min(1).optional().catch(undefined),
  certPin: z.string().min(1).optional().catch(undefined),
  priority: z.number().optional().catch(undefined),
});
const qrPayload = z.object({
  v: z.literal(1),
  sessionId: required,
  hubId: required,
  hubPubkey: required,
  credential: required,
  challenge: required,
  expiresAt: z.number().positive(),
  directEndpoints: z.array(endpoint.nullable().catch(null)).optional().catch(undefined),
});

function parseQrPayload(raw: unknown): CloudQrPayload {
  const result = qrPayload.safeParse(raw);
  if (!result.success) throw new Fail('upstream_error', 502, 'cloud server returned an invalid QR pairing payload');
  const { directEndpoints, ...qr } = result.data;
  const endpoints = directEndpoints?.filter((ep) => ep !== null).map((ep, i) => ({ ...ep, priority: ep.priority ?? i }));
  return endpoints?.length ? { ...qr, directEndpoints: endpoints } : qr;
}

const nullableText = z.string().nullable().default(null);
const pairingSession = z.object({
  id: required,
  hubId: required,
  status: z.enum(CloudPairState),
  claimedDeviceId: nullableText,
  claimedDevicePubkey: nullableText,
  claimedDeviceClass: z.enum(DEVICE_CLASSES).nullable().default(null),
  claimedDeviceName: nullableText,
  claimedPushPubkey: nullableText,
  claimedPopVerified: z.boolean().default(false),
  confirmedDeviceId: nullableText,
  expiresAt: z.number().positive(),
});

function parsePairingSession(raw: unknown): CloudPairingSessionInfo {
  const result = pairingSession.safeParse(raw);
  if (!result.success) throw new Fail('upstream_error', 502, 'cloud server returned an invalid pairing session');
  return result.data;
}
