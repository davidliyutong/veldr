// QR and directory pairing share the Cloud claim and receipt. Directory
// pairing also needs the user's comparison on this device before saving.
import { cleanHubName } from '../../../backend/shared/proto/pairing/offer.ts';
import { buildPairingPopMessage } from '../../../backend/shared/cloud/pairing.ts';
export { buildPairingPopMessage };
import {
  generateMobileDeviceKeyBundle,
  generateScopedPushKey,
  signPairingPopMessage,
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

import {
  type QrPairingPayload,
  QrPairingError,
  confirmReceipt,
  waitForConfirmation,
  type WaitForPairingConfirmationOptions,
} from '../../../backend/shared/cloud/clientPair.ts';
export {
  parseQrPairingPayload,
  QrPairingError,
  type QrPairingPayload,
  type WaitForPairingConfirmationOptions,
} from '../../../backend/shared/cloud/clientPair.ts';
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
  if (previous && previous.hubPubkey !== input.qr.hubPubkey) throw new QrPairingError('hub_pubkey_mismatch', 'Hub key changed');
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
export function waitForPairingConfirmation(opts: WaitForPairingConfirmationOptions) {
  return waitForConfirmation(opts, waitForVisiblePoll);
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
  const deviceId = confirmReceipt({ ...input, deviceClass: 'mobile' });
  return input.store.savePairing(
    {
      accountId: input.accountId,
      hubId: input.qr.hubId,
      hubName: cleanHubName(input.hubName ?? '') ?? '',
      hubPubkey: input.qr.hubPubkey,
      deviceId,
      cloudPairingId: input.qr.sessionId,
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
