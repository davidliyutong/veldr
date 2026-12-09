// Cloud QR pairing lifecycle (`startCloudPair`, `getCloudPair`, `confirmCloudPair`
// with atomic local rollback on Cloud confirm failure) and response parsers.
import type { Logger } from '#shared/lib/log.ts';
import { keyFingerprint, PairingErrorCode } from '#shared/proto/hublink/pairing.ts';
import { isDeviceClass, OWNER_USER, validUserId, type Access, type DeviceClass } from '../../access/index.ts';
import type { Audit } from '../../audit.ts';
import { normalizePushPubkey, normalizeX25519Pubkey, pubkeyHexToBytes, type HubIdentity, type PairedDevices } from '../../devices/index.ts';
import { Fail } from '../../fail.ts';
import type { OfferEndpoints } from '../remote-types.ts';
import type { CloudHttpClient } from './http.ts';
import {
  MAX_PENDING_PAIR_CACHE,
  SESSION_ID_RE,
  isRecord,
  trustedWssEndpoints,
  type CloudCredentials,
  type CloudEndpointCandidate,
  type CloudPairStatusResult,
  type CloudPairingSessionInfo,
  type CloudQrPayload,
  type ConfirmCloudPairResult,
  type PendingCloudPairMeta,
  type StartCloudPairResult,
} from './types.ts';

export interface CloudPairingDeps {
  readonly identity: HubIdentity;
  readonly devices: PairedDevices;
  readonly access: Access;
  readonly audit: Audit;
  readonly logger: Logger;
  readonly http: CloudHttpClient;
  readonly now: () => number;
  readonly offerEndpoints: () => OfferEndpoints;
  readonly isClosed: () => boolean;
  readonly getDesiredPublish: () => boolean;
  readonly requireSignedIn: () => { url: string; creds: CloudCredentials };
  readonly registerHubOnCloud: (published: boolean, endpoints: OfferEndpoints) => Promise<void>;
  readonly rememberCloudDeviceMapping: (pubkeyHex: string, cloudDeviceId: string) => void;
  readonly withSuppressedRevoke: <T>(deviceId: string, fn: () => T) => T;
  readonly onStateChange: () => void;
}

export class CloudQrPairing {
  private readonly d: CloudPairingDeps;
  private readonly pendingPairs = new Map<string, PendingCloudPairMeta>();
  private readonly confirming = new Set<string>();

  constructor(deps: CloudPairingDeps) {
    this.d = deps;
  }

  /** Creates a Cloud QR pairing session (v1 payload) for pairing a Mobile PWA or remote client. */
  async startCloudPair(opts: { user?: string; deviceClass?: DeviceClass } = {}): Promise<StartCloudPairResult> {
    if (this.d.isClosed()) throw new Fail('unavailable', 503, 'hub is shutting down');
    const { url, creds } = this.d.requireSignedIn();
    const user = (opts.user ?? OWNER_USER).trim();
    if (!validUserId(user)) throw new Fail('invalid', 400, 'invalid user id');
    const deviceClass: DeviceClass = opts.deviceClass ?? 'mobile';
    if (!isDeviceClass(deviceClass)) throw new Fail('invalid', 400, 'invalid device class');

    // Verify target user exists (or is 'owner') and is not disabled.
    const existingUser = this.d.access.getUser(user);
    if (existingUser?.disabled) throw new Fail('user_disabled', 400, `user ${user} is disabled`);
    if (!existingUser && user !== OWNER_USER) throw new Fail('unknown_user', 404, `unknown user ${user}`);

    // Ensure Hub exists in Cloud directory before creating a pairing session.
    const currentEndpoints = this.d.offerEndpoints();
    await this.d.registerHubOnCloud(this.d.getDesiredPublish(), currentEndpoints);

    const direct = trustedWssEndpoints(currentEndpoints);
    const created = await this.d.http.cloudJson<{
      session?: unknown;
      credential?: unknown;
      qrPayload?: unknown;
    }>(url, '/v1/pairing/sessions', {
      method: 'POST',
      token: creds.token,
      body: {
        hubId: this.d.identity.hubId,
        ...(direct.length > 0 ? { directEndpoints: direct } : {}),
      },
    });

    const qr = parseQrPayload(created.qrPayload);
    const qrText = JSON.stringify(qr);

    this.prunePendingPairs();
    if (this.pendingPairs.size >= MAX_PENDING_PAIR_CACHE) {
      const oldest = this.pendingPairs.keys().next().value;
      if (oldest) this.pendingPairs.delete(oldest);
    }
    this.pendingPairs.set(qr.sessionId, {
      sessionId: qr.sessionId,
      user,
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
    const sid = validateSessionId(sessionId);
    const { url, creds } = this.d.requireSignedIn();

    const res = await this.d.http.cloudJson<{ session?: unknown }>(url, `/v1/pairing/sessions/${encodeURIComponent(sid)}`, {
      method: 'GET',
      token: creds.token,
    });
    const session = parsePairingSession(res.session);
    if (session.hubId !== this.d.identity.hubId) {
      throw new Fail('not_found', 404, 'pairing session belongs to another hub');
    }

    let fingerprint: string | undefined;
    if (session.claimedDevicePubkey) {
      const hex = normalizeX25519Pubkey(session.claimedDevicePubkey);
      if (hex) fingerprint = keyFingerprint(pubkeyHexToBytes(hex));
    }

    return {
      sessionId: session.id,
      status: session.status,
      ...(session.claimedDeviceName ? { deviceName: session.claimedDeviceName } : {}),
      ...(fingerprint ? { fingerprint } : {}),
      ...(session.claimedDevicePubkey ? { devicePubkey: session.claimedDevicePubkey } : {}),
      ...(session.claimedDeviceClass ? { deviceClass: session.claimedDeviceClass } : {}),
      expiresAt: session.expiresAt,
    };
  }

  /** Confirms a claimed Cloud QR pairing session: registers the device locally in PairedDevices
   * (creating `owner` if needed, audited `via: 'cloud_qr'`), then confirms on Cloud, rolling back
   * local registration cleanly if Cloud confirmation fails. */
  async confirmCloudPair(
    sessionId: string,
    opts: { user?: string; deviceClass?: DeviceClass; expectedDevicePubkey?: string; confirmedBy?: string } = {},
  ): Promise<ConfirmCloudPairResult> {
    if (this.d.isClosed()) throw new Fail('unavailable', 503, 'hub is shutting down');
    const sid = validateSessionId(sessionId);
    const { url, creds } = this.d.requireSignedIn();

    if (this.confirming.has(sid)) {
      throw new Fail('conflict', 409, `pairing session ${sid} confirmation is already in progress`);
    }
    this.confirming.add(sid);
    try {
      const current = await this.d.http.cloudJson<{ session?: unknown }>(url, `/v1/pairing/sessions/${encodeURIComponent(sid)}`, {
        method: 'GET',
        token: creds.token,
      });
      const session = parsePairingSession(current.session);
      if (session.hubId !== this.d.identity.hubId) {
        throw new Fail('not_found', 404, 'pairing session belongs to another hub');
      }
      if (session.status === 'confirmed') {
        throw new Fail('conflict', 409, 'cloud pairing session has already been confirmed');
      }
      if (session.status === 'expired' || session.expiresAt <= this.d.now()) {
        throw new Fail(PairingErrorCode.CodeExpired, 410, 'cloud pairing session has expired');
      }
      if (session.status === 'cancelled') {
        throw new Fail('cancelled', 410, 'cloud pairing session was cancelled');
      }
      if (session.status !== 'claimed' || !session.claimedDevicePubkey || !session.claimedPopVerified) {
        throw new Fail(PairingErrorCode.CodeNotClaimed, 409, 'cloud pairing session has not been claimed');
      }

      const claimedHex = normalizeX25519Pubkey(session.claimedDevicePubkey);
      if (!claimedHex) {
        throw new Fail('invalid', 400, 'claimed device public key is not a valid 32-byte X25519 key');
      }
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

      const userId = (opts.user ?? cachedMeta?.user ?? OWNER_USER).trim();
      if (!validUserId(userId)) throw new Fail('invalid', 400, 'invalid user id');
      this.d.access.ensurePairingUser(userId);

      const deviceName = session.claimedDeviceName?.trim() || 'Mobile PWA';

      // Snapshot any existing local device record so rollback restores it cleanly on failure.
      const existedBefore = this.d.devices.findByPubkey(claimedHex);
      const localDevice = this.d.devices.register({
        pubkey: claimedHex,
        name: deviceName,
        user: userId,
        deviceClass: expectedClass,
      });

      let confirmedRes: {
        session?: unknown;
        device?: { id?: unknown };
        pairing?: { deviceId?: unknown };
      };
      try {
        confirmedRes = await this.d.http.cloudJson(url, `/v1/pairing/sessions/${encodeURIComponent(sid)}/confirm`, {
          method: 'POST',
          token: creds.token,
          body: {
            confirmedBy: opts.confirmedBy?.trim() || creds.user.username || 'admin',
            expectedDevicePubkey: opts.expectedDevicePubkey ?? session.claimedDevicePubkey,
          },
        });
      } catch (err) {
        // Roll back local registration so Hub and Cloud never diverge.
        try {
          if (existedBefore) {
            this.d.devices.register({
              pubkey: existedBefore.pubkey,
              name: existedBefore.name,
              user: existedBefore.user,
              deviceClass: existedBefore.deviceClass,
            });
          } else {
            this.d.withSuppressedRevoke(localDevice.id, () => {
              this.d.devices.revoke(localDevice.id);
            });
          }
        } catch (rollbackErr) {
          this.d.logger(`cloud pair rollback failed: ${(rollbackErr as Error).message}`);
        }
        throw err;
      }

      const confirmedSession = parsePairingSession(confirmedRes.session);
      const cloudDeviceId =
        (typeof confirmedRes.pairing?.deviceId === 'string' && confirmedRes.pairing.deviceId) ||
        (typeof confirmedRes.device?.id === 'string' && confirmedRes.device.id) ||
        confirmedSession.confirmedDeviceId ||
        undefined;
      if (cloudDeviceId) {
        this.d.rememberCloudDeviceMapping(claimedHex, cloudDeviceId);
      }
      // The phone's push key, kept once the pairing stands (nothing to roll
      // back); the phone reports its routing id over its session later.
      this.savePushKey(localDevice.id, localDevice.deviceClass, session.claimedPushPubkey);

      this.pendingPairs.delete(sid);
      this.d.audit.log(opts.confirmedBy ? { user: opts.confirmedBy } : { user: userId }, 'device.pair', {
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
        session: confirmedSession,
      };
    } finally {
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
      this.d.devices.setPushKey(deviceId, claimed);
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

function validateSessionId(sid: string): string {
  const trimmed = sid.trim();
  if (!SESSION_ID_RE.test(trimmed)) {
    throw new Fail('invalid', 400, 'invalid pairing session id');
  }
  return trimmed;
}

function parseQrPayload(raw: unknown): CloudQrPayload {
  if (!isRecord(raw) || raw.v !== 1) {
    throw new Fail('upstream_error', 502, 'cloud server returned an invalid QR pairing payload');
  }
  const reqStr = (k: string): string => {
    const v = raw[k];
    if (typeof v !== 'string' || !v.trim()) throw new Fail('upstream_error', 502, `cloud QR payload missing ${k}`);
    return v.trim();
  };
  const expiresAt = typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt) ? raw.expiresAt : 0;
  if (expiresAt <= 0) throw new Fail('upstream_error', 502, 'cloud QR payload missing expiresAt');

  const directEndpoints: CloudEndpointCandidate[] | undefined = Array.isArray(raw.directEndpoints)
    ? raw.directEndpoints
        .filter((ep): ep is Record<string, unknown> => isRecord(ep) && (ep.kind === 'wss' || ep.kind === 'rtc' || ep.kind === 'lan'))
        .map((ep, idx) => ({
          kind: ep.kind as 'wss' | 'rtc' | 'lan',
          ...(typeof ep.url === 'string' && ep.url ? { url: ep.url } : {}),
          ...(typeof ep.certPin === 'string' && ep.certPin ? { certPin: ep.certPin } : {}),
          priority: typeof ep.priority === 'number' && Number.isFinite(ep.priority) ? ep.priority : idx,
        }))
    : undefined;

  return {
    v: 1,
    sessionId: reqStr('sessionId'),
    hubId: reqStr('hubId'),
    hubPubkey: reqStr('hubPubkey'),
    credential: reqStr('credential'),
    challenge: reqStr('challenge'),
    expiresAt,
    ...(directEndpoints && directEndpoints.length > 0 ? { directEndpoints } : {}),
  };
}

function parsePairingSession(raw: unknown): CloudPairingSessionInfo {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.hubId !== 'string' || typeof raw.status !== 'string') {
    throw new Fail('upstream_error', 502, 'cloud server returned an invalid pairing session');
  }
  const status = raw.status;
  if (status !== 'open' && status !== 'claimed' && status !== 'confirmed' && status !== 'expired' && status !== 'cancelled') {
    throw new Fail('upstream_error', 502, `cloud server returned unexpected pairing status ${status}`);
  }
  return {
    id: raw.id,
    hubId: raw.hubId,
    status,
    claimedDeviceId: typeof raw.claimedDeviceId === 'string' ? raw.claimedDeviceId : null,
    claimedDevicePubkey: typeof raw.claimedDevicePubkey === 'string' ? raw.claimedDevicePubkey : null,
    claimedDeviceClass: raw.claimedDeviceClass === 'desktop' || raw.claimedDeviceClass === 'mobile' ? raw.claimedDeviceClass : null,
    claimedDeviceName: typeof raw.claimedDeviceName === 'string' ? raw.claimedDeviceName : null,
    claimedPushPubkey: typeof raw.claimedPushPubkey === 'string' ? raw.claimedPushPubkey : null,
    claimedPopVerified: raw.claimedPopVerified === true,
    confirmedDeviceId: typeof raw.confirmedDeviceId === 'string' ? raw.confirmedDeviceId : null,
    expiresAt: typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt) ? raw.expiresAt : 0,
  };
}
