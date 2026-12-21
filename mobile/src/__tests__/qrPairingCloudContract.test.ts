import { describe, expect, it, vi } from 'vitest';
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
  type CloudUser,
} from '../auth/index.ts';
import { APP_DOMAIN } from '../brand.ts';
import { LOCAL_ACCOUNT_ID, MemoryIndexedDbDriver, MobileNamespaceStore } from '../storage/index.ts';

const ALICE_USER: CloudUser = {
  id: 'usr_alice_1',
  username: 'alice',
  email: 'alice@example.com',
  display_name: 'Alice',
  role: 'admin',
  status: 'active',
  totp_enabled: true,
  has_password: true,
  oidc_linked: false,
};

describe('QR Pairing Claim + PoP Flow & Password/MFA Cookie Auth against Cloud Contract', () => {
  it('rejects a Cloud account that would share the local direct-pairing key', async () => {
    const cloud = new MobileCloudClient({
      baseUrl: 'https://cloud.example.test',
      fetchImpl: async () => Response.json({ user: { ...ALICE_USER, id: LOCAL_ACCOUNT_ID } }),
    });
    await expect(cloud.getMe()).rejects.toMatchObject({ code: 'cloud_unreachable' });
    await expect(cloud.login('alice', 'fixture')).rejects.toMatchObject({ code: 'cloud_unreachable' });
    await expect(cloud.verifyMfa('000000')).rejects.toMatchObject({ code: 'cloud_unreachable' });
  });

  it('authenticates via /api/auth/{login,mfa,me,logout}, signs PoP verifiable by cloud/src/core/crypto.ts, and pins Hub pubkey', async () => {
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
    let sessionState: 'signed_out' | 'mfa_pending' | 'signed_in' = 'signed_out';

    const cloud = new MobileCloudClient({
      baseUrl: 'https://cloud.example.test',
      fetchImpl: async (input, init) => {
        credentialsSeen.push(init?.credentials);
        const url = String(input);
        const method = init?.method ?? 'GET';

        if (method === 'GET' && url.endsWith('/api/info')) {
          return new Response(
            JSON.stringify({
              name: 'Cloud',
              version: '1.0.0',
              setup_required: false,
              oidc_enabled: true,
              oidc_button_label: 'Sign in with SSO',
              public_url: 'https://cloud.example.test',
              vapid_public_key: 'vapid-pub-key-b64url',
            }),
            { status: 200 },
          );
        }

        if (method === 'POST' && url.endsWith('/api/auth/login')) {
          const body = JSON.parse(String(init?.body)) as { username: string; password: string };
          expect(body).toEqual({ username: 'alice', password: 'correct-horse-battery' });
          sessionState = 'mfa_pending';
          return new Response(
            JSON.stringify({
              user: ALICE_USER,
              mfa_required: true,
              // Even if a response ever included a token field, mobile PWA MUST NOT persist it!
              token: 'should-never-be-stored-in-localStorage',
            }),
            { status: 200 },
          );
        }

        if (method === 'POST' && url.endsWith('/api/auth/mfa')) {
          const body = JSON.parse(String(init?.body)) as { code: string };
          expect(body).toEqual({ code: '654321' });
          sessionState = 'signed_in';
          return new Response(JSON.stringify({ user: ALICE_USER }), { status: 200 });
        }

        if (method === 'GET' && url.endsWith('/api/auth/me')) {
          if (sessionState === 'signed_out') {
            return new Response(JSON.stringify({ error: 'unauthorized', message: 'Not signed in' }), { status: 401 });
          }
          return new Response(JSON.stringify({ user: ALICE_USER, mfa_pending: sessionState === 'mfa_pending' }), { status: 200 });
        }

        if (method === 'POST' && url.endsWith('/api/auth/logout')) {
          sessionState = 'signed_out';
          return new Response(null, { status: 204 });
        }

        if (url.endsWith('/v1/pairing/sessions/pair_sess_01/claim')) {
          capturedClaimBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response(
            JSON.stringify({
              session: {
                id: 'pair_sess_01',
                hubId: 'hub_studio',
                accountId: ALICE_USER.id,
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
        return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
      },
    });

    // Verify GET /api/info returns public metadata + VAPID key.
    const info = await cloud.getInfo();
    expect(info.vapid_public_key).toBe('vapid-pub-key-b64url');
    expect(info.oidc_enabled).toBe(true);

    // Verify cookie auth uses `credentials: 'include'` and never writes tokens to localStorage/sessionStorage.
    localStorage.clear();
    sessionStorage.clear();
    expect(await cloud.getMe()).toBeNull();

    const loginRes = await cloud.login('alice', 'correct-horse-battery');
    expect(loginRes.user.id).toBe(ALICE_USER.id);
    expect(loginRes.mfa_required).toBe(true);
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);

    const pendingMe = await cloud.getMe();
    expect(pendingMe).toEqual({ user: ALICE_USER, mfa_pending: true });

    const mfaRes = await cloud.verifyMfa('654321');
    expect(mfaRes.user.id).toBe(ALICE_USER.id);
    expect(await cloud.getMe()).toEqual({ user: ALICE_USER, mfa_pending: false });
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);

    // Run Step 2 QR claim + PoP signing.
    const claimed = await claimQrPairing({
      cloud,
      store,
      accountId: ALICE_USER.id,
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
        accountId: ALICE_USER.id,
        qr: parsedFromJson,
        confirmedSession: {
          ...claimed.session,
          status: 'confirmed',
          confirmedDeviceId: 'dev_mobile_99',
          hubPubkey: base64UrlEncode(new Uint8Array(32).fill(0xff)),
        },
        deviceName: 'Alice iPhone 16',
        previous: claimed.previous,
        devicePublicKey: claimed.deviceKeys.noisePublicKeyB64Url,
        pushPubkey: claimed.pushKey.publicKeyB64Url,
        now,
      }),
    ).rejects.toThrow(QrPairingError);

    // A second session of this same hub is not the scanned offer.
    await expect(
      finalizeConfirmedPairing({
        store,
        accountId: ALICE_USER.id,
        qr: parsedFromJson,
        previous: claimed.previous,
        confirmedSession: { ...claimed.session, id: 'another', status: 'confirmed', confirmedDeviceId: 'dev_mobile_99' },
        devicePublicKey: claimed.deviceKeys.noisePublicKeyB64Url,
        deviceName: 'Phone',
        pushPubkey: claimed.pushKey.publicKeyB64Url,
      }),
    ).rejects.toMatchObject({ code: 'pairing_changed' });
    expect(await store.getPairing(ALICE_USER.id, 'hub_studio')).toBeUndefined();

    // Finalizing with matching Hub pubkey pins it cleanly into isolated (accountId, hubId) namespace.
    const pinned = await finalizeConfirmedPairing({
      store,
      accountId: ALICE_USER.id,
      qr: parsedFromJson,
      confirmedSession: {
        ...claimed.session,
        status: 'confirmed',
        confirmedDeviceId: 'dev_mobile_99',
      },
      deviceName: 'Alice iPhone 16',
      hubName: 'Studio Mac',
      previous: claimed.previous,
      devicePublicKey: claimed.deviceKeys.noisePublicKeyB64Url,
      pushPubkey: claimed.pushKey.publicKeyB64Url,
      now,
    });

    expect(pinned.hubPubkey).toBe(hubPubkey);
    expect(pinned.deviceId).toBe('dev_mobile_99');
    expect(pinned.directEndpoints.length).toBe(1);
    const persisted = await store.getPairing(ALICE_USER.id, 'hub_studio');
    expect(persisted?.hubPubkey).toBe(hubPubkey);

    // Logout handles 204 No Content cleanly.
    await cloud.logout();
    expect(await cloud.getMe()).toBeNull();
  });

  it('polls GET /v1/pairing/sessions/:id until confirmed and stops cleanly on expired, cancelled, or AbortSignal', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    const hubPubkey = base64UrlEncode(new Uint8Array(32).fill(0x33));

    // 1. Polls claimed -> claimed -> confirmed
    let pollCount = 0;
    const cloudConfirm = new MobileCloudClient({
      baseUrl: 'https://cloud.example.test',
      fetchImpl: async () => {
        pollCount++;
        const status = pollCount >= 3 ? 'confirmed' : 'claimed';
        return new Response(
          JSON.stringify({
            session: {
              id: 'pair_poll_1',
              hubId: 'hub_poll',
              accountId: ALICE_USER.id,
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

    const confirmPromise = waitForPairingConfirmation({
      cloud: cloudConfirm,
      sessionId: 'pair_poll_1',
      expiresAt: now + 60_000,
      pollIntervalMs: 1_000,
      now: () => now,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(pollCount).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pollCount).toBe(2);
    await vi.advanceTimersByTimeAsync(1_000);
    const confirmed = await confirmPromise;
    expect(pollCount).toBe(3);
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.confirmedDeviceId).toBe('dev_confirmed_1');

    // 2. Stops cleanly on cancelled
    const cloudCancelled = new MobileCloudClient({
      baseUrl: 'https://cloud.example.test',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            session: {
              id: 'pair_poll_2',
              hubId: 'hub_poll',
              accountId: ALICE_USER.id,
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
        pollIntervalMs: 1_000,
        now: () => now,
      }),
    ).rejects.toMatchObject({ code: 'pairing_cancelled' });

    // 3. Stops cleanly on expiry deadline
    await expect(
      waitForPairingConfirmation({
        cloud: cloudConfirm,
        sessionId: 'pair_poll_3',
        expiresAt: now - 1,
        pollIntervalMs: 1_000,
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
        pollIntervalMs: 1_000,
        now: () => now,
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ code: 'pairing_aborted' });
  });

  it('pauses Step 3 Cloud pairing polling while document is hidden and wakes immediately on visibilitychange', async () => {
    vi.useFakeTimers();
    const origVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let vis: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => vis });
    try {
      const now = 1_700_000_000_000;
      const hubPubkey = base64UrlEncode(new Uint8Array(32).fill(0x44));
      let polls = 0;
      let status: 'claimed' | 'confirmed' = 'claimed';

      const cloud = new MobileCloudClient({
        baseUrl: 'https://cloud.example.test',
        fetchImpl: async () => {
          polls++;
          return new Response(
            JSON.stringify({
              session: {
                id: 'pair_vis_1',
                hubId: 'hub_vis',
                accountId: ALICE_USER.id,
                hubPubkey,
                challenge: 'ch',
                status,
                claimedDeviceId: null,
                claimedDevicePubkey: 'devpub',
                claimedPushPubkey: 'pushpub',
                claimedPopVerified: true,
                confirmedDeviceId: status === 'confirmed' ? 'dev_vis_1' : null,
                confirmedBy: status === 'confirmed' ? 'alice@example.com' : null,
                confirmedAt: status === 'confirmed' ? now + 500 : null,
                expiresAt: now + 60_000,
              },
            }),
            { status: 200 },
          );
        },
      });

      const promise = waitForPairingConfirmation({
        cloud,
        sessionId: 'pair_vis_1',
        expiresAt: now + 60_000,
        pollIntervalMs: 1500,
        now: () => now,
      });

      // Let first poll run while visible -> enters 1500ms sleep.
      await vi.advanceTimersByTimeAsync(0);
      expect(polls).toBe(1);

      // Hide the PWA mid-sleep: pending timer is cleared and zero polls run even across 20s!
      vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(polls).toBe(1);

      // Operator confirms while PWA is hidden; returning to visible wakes immediately without waiting 1500ms.
      status = 'confirmed';
      vis = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);

      const res = await promise;
      expect(polls).toBe(2);
      expect(res.confirmedDeviceId).toBe('dev_vis_1');
    } finally {
      if (origVis) Object.defineProperty(document, 'visibilityState', origVis);
      else delete (document as { visibilityState?: unknown }).visibilityState;
      vi.useRealTimers();
    }
  });
});
