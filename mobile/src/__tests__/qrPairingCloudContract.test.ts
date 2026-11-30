import { describe, expect, it } from 'vitest';
import { verifyPopSignature, utf8Encode as cloudUtf8Encode } from '../../../cloud/src/core/crypto.ts';
import { buildPairingPopMessage as cloudBuildPairingPopMessage } from '../../../cloud/src/core/pairing.ts';
import { base64UrlEncode } from '../../../backend/shared/push/hpke.ts';
import {
  MobileCloudClient,
  QrPairingError,
  buildPairingPopMessage,
  claimQrPairing,
  finalizeConfirmedPairing,
  parseQrPairingPayload,
  waitForPairingConfirmation,
} from '../auth/index.ts';
import { APP_DOMAIN } from '../brand.ts';
import { MemoryIndexedDbDriver, MobileNamespaceStore } from '../storage/index.ts';

describe('QR Pairing Claim + PoP Flow & Cookie Auth against Cloud Contract', () => {
  it('parses QR payload, signs PoP with non-extractable key verifiable by cloud/src/core/crypto.ts, and pins Hub pubkey in IndexedDB', async () => {
    const now = 1_700_000_000_000;
    const hubPubBytes = new Uint8Array(32).fill(0x2a);
    const hubPubkey = base64UrlEncode(hubPubBytes);

    const rawQrJson = JSON.stringify({
      v: 1,
      sessionId: 'pair_sess_01',
      hubId: 'hub_studio',
      hubPubkey,
      credential: 'one-time-qr-secret-credential',
      challenge: 'challenge-nonce-xyz',
      expiresAt: now + 5 * 60_000,
      directEndpoints: [{ kind: 'wss', url: 'wss://studio.example.test/hublink', priority: 0 }],
    });

    // Also verifies URL-encoded QR format works identically.
    const qrUri = `https://${APP_DOMAIN}/pair?data=${base64UrlEncode(new TextEncoder().encode(rawQrJson))}`;
    const parsedFromJson = parseQrPairingPayload(rawQrJson, now);
    const parsedFromUri = parseQrPairingPayload(qrUri, now);
    expect(parsedFromUri).toEqual(parsedFromJson);

    // Expired QR payload MUST be rejected before making any network call.
    expect(() => parseQrPairingPayload(rawQrJson, now + 5 * 60_000 + 1)).toThrow(QrPairingError);

    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    let capturedClaimBody: Record<string, unknown> | null = null;
    const credentialsSeen: Array<RequestCredentials | undefined> = [];

    const cloud = new MobileCloudClient({
      baseUrl: 'https://api.example.test',
      fetchImpl: async (input, init) => {
        credentialsSeen.push(init?.credentials);
        const url = String(input);
        if (url.endsWith('/v1/pairing/sessions/pair_sess_01/claim')) {
          capturedClaimBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response(
            JSON.stringify({
              session: {
                id: 'pair_sess_01',
                hubId: 'hub_studio',
                accountId: 'acc_1',
                hubPubkey,
                challenge: 'challenge-nonce-xyz',
                status: 'claimed',
                claimedDeviceId: null,
                claimedDevicePubkey: capturedClaimBody.devicePubkey,
                claimedPushPubkey: capturedClaimBody.pushPubkey,
                claimedPopVerified: true,
                confirmedDeviceId: null,
                confirmedBy: null,
                confirmedAt: null,
                expiresAt: now + 5 * 60_000,
              },
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/v1/auth/otp/verify')) {
          return new Response(
            JSON.stringify({
              account: { id: 'acc_1', email: 'alice@example.com', emailVerified: true, displayName: 'Alice' },
              session: { id: 'sess_cookie_1', accountId: 'acc_1', deviceId: null, expiresAt: now + 86_400_000 },
              // Even if Cloud returns a CLI token field, mobile PWA MUST NOT persist it to localStorage!
              token: 'should-never-be-stored-in-localStorage',
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
      },
    });

    // Verify cookie auth uses `credentials: 'include'` and never writes tokens to localStorage/sessionStorage.
    localStorage.clear();
    sessionStorage.clear();
    const auth = await cloud.verifyEmailOtp('alice@example.com', '123456');
    expect(auth.account.id).toBe('acc_1');
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);

    // Run Step 2 QR claim + PoP signing.
    const claimed = await claimQrPairing({
      cloud,
      store,
      accountId: 'acc_1',
      qr: parsedFromJson,
      deviceName: 'Alice iPhone 16',
      now: () => now,
    });

    expect(credentialsSeen.every((c) => c === 'include')).toBe(true);
    expect(capturedClaimBody).not.toBeNull();
    expect(capturedClaimBody!.deviceClass).toBe('mobile');
    expect(capturedClaimBody!.pushPubkey).toBe(claimed.pushKey.publicKeyB64Url);
    expect(claimed.deviceKeys.signingPrivateKey.extractable).toBe(false);
    expect(claimed.pushKey.privateKey.extractable).toBe(false);

    // Cross-verify the exact canonical message and PoP signature using REAL `cloud/src/core/pairing.ts`
    // and REAL `cloud/src/core/crypto.ts` `verifyPopSignature`!
    const mobileCanonical = buildPairingPopMessage({
      sessionId: parsedFromJson.sessionId,
      hubId: parsedFromJson.hubId,
      hubPubkey: parsedFromJson.hubPubkey,
      devicePubkey: claimed.deviceKeys.noisePublicKeyB64Url,
      challenge: parsedFromJson.challenge,
    });
    const cloudCanonical = cloudBuildPairingPopMessage({
      sessionId: parsedFromJson.sessionId,
      hubId: parsedFromJson.hubId,
      hubPubkey: parsedFromJson.hubPubkey,
      devicePubkey: claimed.deviceKeys.noisePublicKeyB64Url,
      challenge: parsedFromJson.challenge,
    });
    expect(mobileCanonical).toBe(cloudCanonical);

    const verifiedByCloud = await verifyPopSignature(
      claimed.deviceKeys.signingAlg,
      claimed.deviceKeys.signingPublicKeyB64Url,
      cloudUtf8Encode(cloudCanonical),
      claimed.popSignature,
    );
    expect(verifiedByCloud).toBe(true);

    // Finalizing with a mismatched confirmed Hub pubkey MUST fail!
    await expect(
      finalizeConfirmedPairing({
        store,
        accountId: 'acc_1',
        qr: parsedFromJson,
        confirmedSession: {
          ...claimed.session,
          status: 'confirmed',
          confirmedDeviceId: 'dev_mobile_99',
          hubPubkey: base64UrlEncode(new Uint8Array(32).fill(0xff)),
        },
        deviceName: 'Alice iPhone 16',
        pushPubkey: claimed.pushKey.publicKeyB64Url,
        now,
      }),
    ).rejects.toThrow(QrPairingError);

    // Finalizing with matching Hub pubkey pins it cleanly into isolated (accountId, hubId) namespace.
    const pinned = await finalizeConfirmedPairing({
      store,
      accountId: 'acc_1',
      qr: parsedFromJson,
      confirmedSession: {
        ...claimed.session,
        status: 'confirmed',
        confirmedDeviceId: 'dev_mobile_99',
      },
      deviceName: 'Alice iPhone 16',
      hubName: 'Studio Mac',
      pushPubkey: claimed.pushKey.publicKeyB64Url,
      now,
    });

    expect(pinned.hubPubkey).toBe(hubPubkey);
    expect(pinned.deviceId).toBe('dev_mobile_99');
    expect(pinned.directEndpoints.length).toBe(1);
    const persisted = await store.getPairing('acc_1', 'hub_studio');
    expect(persisted?.hubPubkey).toBe(hubPubkey);
  });

  it('polls GET /v1/pairing/sessions/:id until confirmed and stops cleanly on expired, cancelled, or AbortSignal', async () => {
    const now = 1_700_000_000_000;
    const hubPubkey = base64UrlEncode(new Uint8Array(32).fill(0x33));

    // 1. Polls claimed -> claimed -> confirmed
    let pollCount = 0;
    const cloudConfirm = new MobileCloudClient({
      baseUrl: 'https://api.example.test',
      fetchImpl: async () => {
        pollCount++;
        const status = pollCount >= 3 ? 'confirmed' : 'claimed';
        return new Response(
          JSON.stringify({
            session: {
              id: 'pair_poll_1',
              hubId: 'hub_poll',
              accountId: 'acc_1',
              hubPubkey,
              challenge: 'ch',
              status,
              claimedDeviceId: null,
              claimedDevicePubkey: 'devpub',
              claimedPushPubkey: 'pushpub',
              claimedPopVerified: true,
              confirmedDeviceId: status === 'confirmed' ? 'dev_confirmed_1' : null,
              confirmedBy: status === 'confirmed' ? 'alice@example.com' : null,
              confirmedAt: status === 'confirmed' ? now + 100 : null,
              expiresAt: now + 60_000,
            },
          }),
          { status: 200 },
        );
      },
    });

    const confirmed = await waitForPairingConfirmation({
      cloud: cloudConfirm,
      sessionId: 'pair_poll_1',
      expiresAt: now + 60_000,
      pollIntervalMs: 10,
      now: () => now,
    });
    expect(pollCount).toBe(3);
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.confirmedDeviceId).toBe('dev_confirmed_1');

    // 2. Stops cleanly on cancelled
    const cloudCancelled = new MobileCloudClient({
      baseUrl: 'https://api.example.test',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            session: {
              id: 'pair_poll_2',
              hubId: 'hub_poll',
              accountId: 'acc_1',
              hubPubkey,
              challenge: 'ch',
              status: 'cancelled',
              claimedDeviceId: null,
              claimedDevicePubkey: null,
              claimedPushPubkey: null,
              claimedPopVerified: false,
              confirmedDeviceId: null,
              confirmedBy: null,
              confirmedAt: null,
              expiresAt: now + 60_000,
            },
          }),
          { status: 200 },
        ),
    });
    await expect(
      waitForPairingConfirmation({
        cloud: cloudCancelled,
        sessionId: 'pair_poll_2',
        expiresAt: now + 60_000,
        pollIntervalMs: 10,
        now: () => now,
      }),
    ).rejects.toMatchObject({ code: 'pairing_cancelled' });

    // 3. Stops cleanly on expiry deadline
    await expect(
      waitForPairingConfirmation({
        cloud: cloudConfirm,
        sessionId: 'pair_poll_3',
        expiresAt: now - 1,
        pollIntervalMs: 10,
        now: () => now,
      }),
    ).rejects.toMatchObject({ code: 'pairing_expired' });

    // 4. Stops immediately on AbortSignal
    const ac = new AbortController();
    ac.abort();
    await expect(
      waitForPairingConfirmation({
        cloud: cloudConfirm,
        sessionId: 'pair_poll_4',
        expiresAt: now + 60_000,
        pollIntervalMs: 10,
        now: () => now,
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ code: 'pairing_aborted' });
  });
});
