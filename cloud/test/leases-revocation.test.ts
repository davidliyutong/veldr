import { afterEach, describe, expect, test } from 'bun:test';
import { sendEmailOtp, verifyEmailOtp } from '../src/core/auth';
import { base64UrlEncode, randomBytes } from '../src/core/crypto';
import { registerDevice, revokeDevice } from '../src/core/devices';
import { registerHub, setHubPublished } from '../src/core/directory';
import { issueSessionLease, MAX_LEASE_TTL_MS, renewSessionLease, verifySessionLease } from '../src/core/leases';
import { enqueuePushRelay, registerPushSubscription } from '../src/core/push';
import { issueSignalingTicket, issueTurnCredentialsForAccount, redeemSignalingTicket } from '../src/core/signaling';
import { createTestHarness, type TestHarness } from './helpers';

let harness: TestHarness | null = null;

afterEach(() => {
  harness?.close();
  harness = null;
});

async function setupFixture(h: TestHarness) {
  await sendEmailOtp(h.ctx, { email: 'lease@example.com', callerKey: '198.51.100.50' });
  const auth = await verifyEmailOtp(h.ctx, { email: 'lease@example.com', code: h.emails.at(-1)!.code });
  const hub = await registerHub(h.ctx, {
    accountId: auth.account.id,
    name: 'Cloud Hub',
    hubPubkey: base64UrlEncode(randomBytes(32)),
    published: true,
  });
  const device = await registerDevice(h.ctx, {
    accountId: auth.account.id,
    name: 'iPhone',
    pubkey: base64UrlEncode(randomBytes(32)),
    deviceClass: 'mobile',
  });
  return { accountId: auth.account.id, hub, device };
}

describe('Short-lived 5-minute discovery leases & instant cloud revocation', () => {
  test('clamps lease TTL to 5 minutes, renews cleanly before expiry, and rejects expired leases', async () => {
    harness = await createTestHarness();
    const { accountId, hub, device } = await setupFixture(harness);

    // Requesting 1 hour must clamp strictly to 5 minutes (300_000 ms).
    const issued = await issueSessionLease(harness.ctx, {
      accountId,
      hubId: hub.hubId,
      deviceId: device.id,
      ttlMs: 60 * 60_000,
    });
    expect(issued.ttlMs).toBe(MAX_LEASE_TTL_MS);
    expect(issued.lease.expiresAt - issued.lease.createdAt).toBe(MAX_LEASE_TTL_MS);

    // Wrong lease token rejected.
    await expect(renewSessionLease(harness.ctx, { leaseId: issued.lease.id, leaseToken: 'wrong-token' })).rejects.toMatchObject({
      status: 401,
      code: 'invalid_lease_token',
    });

    // Advance 4 minutes -> renew extends to now + 5 minutes.
    harness.clock.advance(4 * 60_000);
    const renewed = await renewSessionLease(harness.ctx, {
      leaseId: issued.lease.id,
      leaseToken: issued.leaseToken,
      ttlMs: 99 * 60_000, // still clamped to 5 min
    });
    expect(renewed.ttlMs).toBe(MAX_LEASE_TTL_MS);
    expect(renewed.lease.renewedCount).toBe(1);
    expect(renewed.lease.expiresAt).toBe(harness.clock.now() + MAX_LEASE_TTL_MS);

    // Verify succeeds while active.
    const verified = await verifySessionLease(harness.ctx, {
      leaseId: issued.lease.id,
      leaseToken: issued.leaseToken,
    });
    expect(verified.id).toBe(issued.lease.id);

    // Advance past 5-minute expiry -> renewal and verification fail with 410 lease_expired.
    harness.clock.advance(MAX_LEASE_TTL_MS + 1);
    await expect(renewSessionLease(harness.ctx, { leaseId: issued.lease.id, leaseToken: issued.leaseToken })).rejects.toMatchObject({
      status: 410,
      code: 'lease_expired',
    });
    await expect(verifySessionLease(harness.ctx, { leaseId: issued.lease.id, leaseToken: issued.leaseToken })).rejects.toMatchObject({
      status: 410,
      code: 'lease_expired',
    });
  });

  test('cloud device revocation IMMEDIATELY rejects lease renewal, ticket issuance, ticket redemption, TURN, and push', async () => {
    harness = await createTestHarness();
    const { accountId, hub, device } = await setupFixture(harness);

    // Issue an active lease, an unused signaling ticket, and a push subscription before revocation.
    const leaseBundle = await issueSessionLease(harness.ctx, {
      accountId,
      hubId: hub.hubId,
      deviceId: device.id,
    });
    const unusedTicket = await issueSignalingTicket(harness.ctx, {
      accountId,
      hubId: hub.hubId,
      role: 'client',
      deviceId: device.id,
    });
    const pushKp = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
    const sub = await registerPushSubscription(harness.ctx, {
      accountId,
      deviceId: device.id,
      hubId: hub.hubId,
      endpoint: 'https://push.example.invalid/send/rev-1',
      keys: {
        p256dh: base64UrlEncode(new Uint8Array(await crypto.subtle.exportKey('raw', pushKp.publicKey))),
        auth: base64UrlEncode(randomBytes(16)),
      },
    });

    // Cloud revoke device!
    const revokeResult = await revokeDevice(harness.ctx, { accountId, deviceId: device.id });
    expect(revokeResult.device.revokedAt).not.toBeNull();
    expect(harness.revokedNotifications).toEqual([{ deviceId: device.id, hubIds: [hub.hubId] }]);

    // 1. Lease renewal fails immediately
    await expect(
      renewSessionLease(harness.ctx, { leaseId: leaseBundle.lease.id, leaseToken: leaseBundle.leaseToken }),
    ).rejects.toMatchObject({ status: 403, code: 'device_revoked' });

    // 2. Lease verification fails immediately
    await expect(
      verifySessionLease(harness.ctx, { leaseId: leaseBundle.lease.id, leaseToken: leaseBundle.leaseToken }),
    ).rejects.toMatchObject({ status: 403, code: 'device_revoked' });

    // 3. New signaling ticket fails immediately
    await expect(
      issueSignalingTicket(harness.ctx, { accountId, hubId: hub.hubId, role: 'client', deviceId: device.id }),
    ).rejects.toMatchObject({ status: 403, code: 'device_revoked' });

    // 4. Previously issued unused ticket cannot be redeemed (reports device_revoked)
    await expect(redeemSignalingTicket(harness.ctx, { hubId: hub.hubId, ticket: unusedTicket.ticket })).rejects.toMatchObject({
      status: 403,
      code: 'device_revoked',
    });

    // 5. TURN credentials rejected immediately
    await expect(issueTurnCredentialsForAccount(harness.ctx, { accountId, hubId: hub.hubId, deviceId: device.id })).rejects.toMatchObject({
      status: 403,
      code: 'device_revoked',
    });

    // 6. Push relay rejected immediately
    await expect(
      enqueuePushRelay(harness.ctx, {
        accountId,
        rawPayload: {
          routingId: sub.routingId,
          eventId: 'evt-after-revoke',
          ciphertext: base64UrlEncode(randomBytes(32)),
        },
      }),
    ).rejects.toMatchObject({ status: 403, code: 'device_revoked' });
  });

  test('unpublishing a Hub immediately blocks cloud discovery lease renewal', async () => {
    harness = await createTestHarness();
    const { accountId, hub, device } = await setupFixture(harness);

    const leaseBundle = await issueSessionLease(harness.ctx, {
      accountId,
      hubId: hub.hubId,
      deviceId: device.id,
    });

    await setHubPublished(harness.ctx, { accountId, hubId: hub.hubId, published: false });
    await expect(
      renewSessionLease(harness.ctx, { leaseId: leaseBundle.lease.id, leaseToken: leaseBundle.leaseToken }),
    ).rejects.toMatchObject({ status: 403, code: 'hub_unpublished' });
  });
});
