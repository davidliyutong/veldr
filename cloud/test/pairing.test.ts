import { afterEach, describe, expect, test } from 'bun:test';
import { base64UrlEncode, randomBytes, toBuffer, utf8Encode } from '../src/core/crypto';
import { MAX_ACTIVE_DEVICES_PER_ACCOUNT, registerDevice, revokeDevice } from '../src/core/devices';
import { assertCloudSessionAuthorized, issueSessionLease, renewSessionLease } from '../src/core/leases';
import {
  authenticatePublisher,
  closePairingWindow,
  enrollPublisher,
  issuePublisherSession,
  openPairingWindow,
} from '../src/core/registrations';
import { registerHub } from '../src/core/directory';
import {
  buildPairingPopMessage,
  claimPairingSession,
  confirmPairingSession,
  createPairingSession,
  MAX_PAIRING_TTL_MS,
  revokePairing,
} from '../src/core/pairing';
import { createTestHarness, createTestUser, type TestHarness } from './helpers';

let harness: TestHarness | null = null;

afterEach(() => {
  harness?.close();
  harness = null;
});

async function setupAccountAndHub(h: TestHarness) {
  const auth = await createTestUser(h, { username: 'pairuser', email: 'pair@example.com' });
  const hubPubkey = base64UrlEncode(randomBytes(32));
  const hub = await registerHub(h.ctx, {
    accountId: auth.user.id,
    name: 'Studio Hub',
    hubPubkey,
    published: true,
  });
  return { accountId: auth.user.id, hub };
}

async function makeEd25519Identity() {
  const kp = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as unknown as CryptoKeyPair;
  const pub = base64UrlEncode(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)));
  return {
    pubkey: pub,
    signingPubkey: pub,
    signingAlg: 'Ed25519' as const,
    async sign(msg: string) {
      const sig = await crypto.subtle.sign('Ed25519', kp.privateKey, utf8Encode(msg));
      return base64UrlEncode(new Uint8Array(sig));
    },
  };
}

async function makeEs256Identity() {
  const kp = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const pub = base64UrlEncode(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)));
  const noisePub = base64UrlEncode(randomBytes(32));
  return {
    pubkey: noisePub,
    signingPubkey: pub,
    signingAlg: 'ES256' as const,
    async sign(msg: string) {
      const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, toBuffer(msg));
      return base64UrlEncode(new Uint8Array(sig));
    },
  };
}

describe('QR pairing: 5-minute TTL, Proof-of-Possession, and single-winner confirmation', () => {
  test('clamps QR pairing TTL to 5 minutes and rejects claims/confirmations after expiry', async () => {
    harness = await createTestHarness();
    const { accountId, hub } = await setupAccountAndHub(harness);

    // Requesting 30 minutes must still clamp strictly to 5 minutes (300_000 ms).
    const created = await createPairingSession(harness.ctx, {
      accountId,
      hubId: hub.hubId,
      ttlMs: 30 * 60_000,
    });
    expect(created.session.expiresAt - created.session.createdAt).toBe(MAX_PAIRING_TTL_MS);
    expect(created.qrPayload.hubPubkey).toBe(hub.hubPubkey);

    // Advance past 5 minutes -> claim rejected with 410 pairing_expired.
    harness.clock.advance(MAX_PAIRING_TTL_MS + 1);
    const id = await makeEd25519Identity();
    const popMsg = buildPairingPopMessage({
      sessionId: created.session.id,
      hubId: hub.hubId,
      hubPubkey: hub.hubPubkey,
      devicePubkey: id.pubkey,
      challenge: created.session.challenge,
    });
    const popSignature = await id.sign(popMsg);

    await expect(
      claimPairingSession(harness.ctx, {
        sessionId: created.session.id,
        accountId,
        credential: created.credential,
        deviceName: 'Late Phone',
        deviceClass: 'mobile',
        devicePubkey: id.pubkey,
        signingPubkey: id.signingPubkey,
        signingAlg: id.signingAlg,
        popSignature,
      }),
    ).rejects.toMatchObject({ status: 410, code: 'pairing_expired' });
  });

  test('verifies Ed25519 and ES256 Proof-of-Possession signatures and rejects invalid credentials or forged PoP', async () => {
    harness = await createTestHarness();
    const { accountId, hub } = await setupAccountAndHub(harness);

    const created = await createPairingSession(harness.ctx, { accountId, hubId: hub.hubId });
    const phone = await makeEs256Identity();
    const attacker = await makeEs256Identity();

    const canonical = buildPairingPopMessage({
      sessionId: created.session.id,
      hubId: hub.hubId,
      hubPubkey: hub.hubPubkey,
      devicePubkey: phone.pubkey,
      challenge: created.session.challenge,
    });

    // Wrong credential rejected
    await expect(
      claimPairingSession(harness.ctx, {
        sessionId: created.session.id,
        accountId,
        credential: 'wrong-credential',
        deviceName: 'iPhone PWA',
        deviceClass: 'mobile',
        devicePubkey: phone.pubkey,
        signingPubkey: phone.signingPubkey,
        signingAlg: phone.signingAlg,
        popSignature: await phone.sign(canonical),
      }),
    ).rejects.toMatchObject({ status: 401, code: 'pairing_invalid_credential' });

    // Forged signature signed by a different private key rejected
    await expect(
      claimPairingSession(harness.ctx, {
        sessionId: created.session.id,
        accountId,
        credential: created.credential,
        deviceName: 'iPhone PWA',
        deviceClass: 'mobile',
        devicePubkey: phone.pubkey,
        signingPubkey: phone.signingPubkey,
        signingAlg: phone.signingAlg,
        popSignature: await attacker.sign(canonical),
      }),
    ).rejects.toMatchObject({ status: 401, code: 'pairing_invalid_pop' });

    // Signature over tampered challenge rejected
    await expect(
      claimPairingSession(harness.ctx, {
        sessionId: created.session.id,
        accountId,
        credential: created.credential,
        deviceName: 'iPhone PWA',
        deviceClass: 'mobile',
        devicePubkey: phone.pubkey,
        signingPubkey: phone.signingPubkey,
        signingAlg: phone.signingAlg,
        popSignature: await phone.sign(canonical + '-tampered'),
      }),
    ).rejects.toMatchObject({ status: 401, code: 'pairing_invalid_pop' });

    // Valid ES256 PoP claim succeeds
    const claimed = await claimPairingSession(harness.ctx, {
      sessionId: created.session.id,
      accountId,
      credential: created.credential,
      deviceName: 'iPhone PWA',
      deviceClass: 'mobile',
      devicePubkey: phone.pubkey,
      signingPubkey: phone.signingPubkey,
      signingAlg: phone.signingAlg,
      popSignature: await phone.sign(canonical),
    });
    expect(claimed.status).toBe('claimed');
    expect(claimed.claimedPopVerified).toBe(true);
    expect(claimed.claimedDevicePubkey).toBe(phone.pubkey);

    const confirmed = await confirmPairingSession(harness.ctx, {
      sessionId: created.session.id,
      accountId,
      confirmedBy: 'desktop-ui',
    });
    expect(confirmed.session.status).toBe('confirmed');
    expect(confirmed.pairing.hubPubkey).toBe(hub.hubPubkey);
    expect(confirmed.pairing.devicePubkey).toBe(phone.pubkey);
    expect(confirmed.pairing.deviceClass).toBe('mobile');
  });

  test('concurrent confirmation race allows EXACTLY ONE winner', async () => {
    harness = await createTestHarness();
    const { accountId, hub } = await setupAccountAndHub(harness);

    const created = await createPairingSession(harness.ctx, { accountId, hubId: hub.hubId });
    const laptop = await makeEd25519Identity();
    const popMsg = buildPairingPopMessage({
      sessionId: created.session.id,
      hubId: hub.hubId,
      hubPubkey: hub.hubPubkey,
      devicePubkey: laptop.pubkey,
      challenge: created.session.challenge,
    });
    await claimPairingSession(harness.ctx, {
      sessionId: created.session.id,
      accountId,
      credential: created.credential,
      deviceName: 'MacBook Pro',
      deviceClass: 'desktop',
      devicePubkey: laptop.pubkey,
      signingPubkey: laptop.signingPubkey,
      signingAlg: laptop.signingAlg,
      popSignature: await laptop.sign(popMsg),
    });

    // Fire 10 concurrent confirmations from different operator surfaces (desktop UI, CLI, etc.).
    const outcomes = await Promise.allSettled(
      Array.from({ length: 10 }, (_, idx) =>
        confirmPairingSession(harness!.ctx, {
          sessionId: created.session.id,
          accountId,
          confirmedBy: `operator-${idx}`,
        }),
      ),
    );

    const winners = outcomes.filter((o) => o.status === 'fulfilled');
    const losers = outcomes.filter((o) => o.status === 'rejected');
    expect(winners.length).toBe(1);
    expect(losers.length).toBe(9);
    for (const loser of losers) {
      if (loser.status === 'rejected') {
        expect(loser.reason).toMatchObject({ status: 409, code: 'pairing_already_confirmed' });
      }
    }
  });

  async function claimNewDevice(
    h: TestHarness,
    accountId: string,
    hub: { hubId: string; hubPubkey: string },
    name: string,
    identity?: Awaited<ReturnType<typeof makeEd25519Identity>>,
    directory = false,
  ) {
    const created = await createPairingSession(h.ctx, { accountId, hubId: hub.hubId, directory });
    const id = identity ?? (await makeEd25519Identity());
    const popSignature = await id.sign(
      buildPairingPopMessage({
        sessionId: created.session.id,
        hubId: hub.hubId,
        hubPubkey: hub.hubPubkey,
        devicePubkey: id.pubkey,
        challenge: created.session.challenge,
      }),
    );
    await claimPairingSession(h.ctx, {
      sessionId: created.session.id,
      accountId,
      credential: created.credential,
      deviceName: name,
      deviceClass: 'mobile',
      devicePubkey: id.pubkey,
      signingPubkey: id.signingPubkey,
      signingAlg: id.signingAlg,
      popSignature,
    });
    return { sessionId: created.session.id, pubkey: id.pubkey };
  }

  test('a directory claim dies with the window, and revocation follows only the accepted pairing generation', async () => {
    const h = (harness = await createTestHarness());
    const { accountId, hub } = await setupAccountAndHub(h);
    const other = await registerHub(h.ctx, { accountId, name: 'Home', hubPubkey: base64UrlEncode(randomBytes(32)), published: true });
    const reg = await enrollPublisher(h.ctx, { ...hub, accountId });
    const auth = await authenticatePublisher(h.ctx, (await issuePublisherSession(h.ctx, hub.hubId, reg.registration)).token);
    const phone = await makeEd25519Identity();
    const open = await openPairingWindow(h.ctx, auth);
    const abandoned = await claimNewDevice(h, accountId, hub, 'Phone', phone, true);
    const confirm = (sessionId: string) =>
      confirmPairingSession(h.ctx, { sessionId, accountId, confirmedBy: 'operator', expectedDevicePubkey: phone.pubkey });
    await closePairingWindow(h.ctx, auth, open.windowId);
    await expect(confirm(abandoned.sessionId)).rejects.toBeDefined();
    await expect(claimNewDevice(h, accountId, hub, 'Phone', phone, true)).rejects.toMatchObject({ code: 'pairing_window_closed' });
    await openPairingWindow(h.ctx, auth);
    const active = await claimNewDevice(h, accountId, hub, 'Phone', phone, true);
    const { device } = await confirm(active.sessionId);
    const second = await claimNewDevice(h, accountId, other, 'Phone', phone);
    expect((await confirm(second.sessionId)).device.id).toBe(device.id);
    const access = (hubId: string) => ({ hubId, accountId, deviceId: device.id, requirePairing: true });
    const current = await issueSessionLease(h.ctx, access(hub.hubId));
    const sibling = await issueSessionLease(h.ctx, access(other.hubId));
    const renew = (bundle: typeof current) => renewSessionLease(h.ctx, { leaseId: bundle.lease.id, leaseToken: bundle.leaseToken });
    const remove = (sessionId: string) => revokePairing(h.ctx, accountId, hub.hubId, device.id, sessionId);
    await expect(remove(abandoned.sessionId)).rejects.toMatchObject({ code: 'pairing_changed' });
    await renew(current);
    await remove(active.sessionId);
    await expect(renew(current)).rejects.toMatchObject({ code: 'lease_revoked' });
    await expect(assertCloudSessionAuthorized(h.ctx, access(hub.hubId))).rejects.toMatchObject({ code: 'pairing_revoked' });
    await renew(sibling);
    const fresh = await claimNewDevice(h, accountId, hub, 'Phone', phone, true);
    await confirm(fresh.sessionId);
    await expect(remove(active.sessionId)).rejects.toMatchObject({ code: 'pairing_changed' });
    await assertCloudSessionAuthorized(h.ctx, access(hub.hubId));
  });

  function pairingState(h: TestHarness, sessionId: string, pubkey: string) {
    const session = h.db.raw
      .query('SELECT status, confirmed_by, confirmed_device_id FROM pairing_sessions WHERE id = ?')
      .get(sessionId) as { status: string; confirmed_by: string | null; confirmed_device_id: string | null };
    const device = h.db.raw.query('SELECT id FROM devices WHERE pubkey = ?').get(pubkey) as { id: string } | null;
    const pairings = h.db.raw.query('SELECT device_id FROM hub_device_pairings WHERE pairing_session_id = ?').all(sessionId) as {
      device_id: string;
    }[];
    return { session, device, pairings };
  }

  test('a confirmation the device quota refuses commits nothing and succeeds when retried with room', async () => {
    harness = await createTestHarness();
    const { accountId, hub } = await setupAccountAndHub(harness);
    const others = [];
    for (let i = 0; i < MAX_ACTIVE_DEVICES_PER_ACCOUNT; i++) {
      others.push(
        await registerDevice(harness.ctx, {
          accountId,
          name: `Device ${i}`,
          pubkey: base64UrlEncode(randomBytes(32)),
          deviceClass: 'desktop',
        }),
      );
    }
    const { sessionId, pubkey } = await claimNewDevice(harness, accountId, hub, 'New Phone');

    await expect(confirmPairingSession(harness.ctx, { sessionId, accountId, confirmedBy: 'desktop-ui' })).rejects.toMatchObject({
      status: 429,
      code: 'device_limit_reached',
    });
    const refused = pairingState(harness, sessionId, pubkey);
    expect(refused.session).toEqual({ status: 'claimed', confirmed_by: null, confirmed_device_id: null });
    expect(refused.device).toBeNull();
    expect(refused.pairings).toEqual([]);

    await revokeDevice(harness.ctx, { accountId, deviceId: others[0]!.id });
    const confirmed = await confirmPairingSession(harness.ctx, { sessionId, accountId, confirmedBy: 'desktop-ui' });
    expect(confirmed.session.status).toBe('confirmed');
    const done = pairingState(harness, sessionId, pubkey);
    expect(done.device?.id).toBe(confirmed.pairing.deviceId);
    expect(done.session).toEqual({ status: 'confirmed', confirmed_by: 'desktop-ui', confirmed_device_id: confirmed.pairing.deviceId });
    expect(done.pairings).toEqual([{ device_id: confirmed.pairing.deviceId }]);
  });

  test('a store failure while confirming rolls the whole confirmation back, and a retry completes it', async () => {
    harness = await createTestHarness();
    const { accountId, hub } = await setupAccountAndHub(harness);
    const { sessionId, pubkey } = await claimNewDevice(harness, accountId, hub, 'Tablet');

    // The pairing index's write fails, after the session's and the device's would have been made.
    harness.db.raw.exec(
      `CREATE TEMP TRIGGER fail_pairing BEFORE INSERT ON hub_device_pairings BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`,
    );
    await expect(confirmPairingSession(harness.ctx, { sessionId, accountId, confirmedBy: 'cli' })).rejects.toThrow('injected failure');
    const failed = pairingState(harness, sessionId, pubkey);
    expect(failed.session).toEqual({ status: 'claimed', confirmed_by: null, confirmed_device_id: null });
    expect(failed.device).toBeNull();
    expect(failed.pairings).toEqual([]);

    harness.db.raw.exec('DROP TRIGGER fail_pairing');
    const confirmed = await confirmPairingSession(harness.ctx, { sessionId, accountId, confirmedBy: 'cli' });
    expect(confirmed.session.status).toBe('confirmed');
    expect(confirmed.session.confirmedDeviceId).toBe(confirmed.pairing.deviceId);
    expect(pairingState(harness, sessionId, pubkey).pairings).toEqual([{ device_id: confirmed.pairing.deviceId }]);

    // Confirmed once: a later confirmation is refused.
    await expect(confirmPairingSession(harness.ctx, { sessionId, accountId, confirmedBy: 'cli' })).rejects.toMatchObject({
      status: 409,
      code: 'pairing_already_confirmed',
    });
  });

  test('a device revoked while its pairing waits for confirmation is refused without confirming', async () => {
    harness = await createTestHarness();
    const { accountId, hub } = await setupAccountAndHub(harness);
    const id = await makeEd25519Identity();
    const dev = await registerDevice(harness.ctx, {
      accountId,
      name: 'Known Laptop',
      pubkey: id.pubkey,
      signingPubkey: id.signingPubkey,
      signingAlg: 'Ed25519',
      deviceClass: 'desktop',
    });
    const created = await createPairingSession(harness.ctx, { accountId, hubId: hub.hubId });
    await claimPairingSession(harness.ctx, {
      sessionId: created.session.id,
      accountId,
      credential: created.credential,
      deviceId: dev.id,
      popSignature: await id.sign(
        buildPairingPopMessage({
          sessionId: created.session.id,
          hubId: hub.hubId,
          hubPubkey: hub.hubPubkey,
          devicePubkey: id.pubkey,
          challenge: created.session.challenge,
        }),
      ),
    });
    await revokeDevice(harness.ctx, { accountId, deviceId: dev.id });

    await expect(
      confirmPairingSession(harness.ctx, { sessionId: created.session.id, accountId, confirmedBy: 'cli' }),
    ).rejects.toMatchObject({
      status: 403,
      code: 'device_revoked',
    });
    expect(pairingState(harness, created.session.id, id.pubkey).session.status).toBe('claimed');
    expect(pairingState(harness, created.session.id, id.pubkey).pairings).toEqual([]);
  });

  test('concurrent claim race allows EXACTLY ONE claiming device and blocks revoked devices', async () => {
    harness = await createTestHarness();
    const { accountId, hub } = await setupAccountAndHub(harness);

    // Revoked device cannot claim a QR code.
    const revokedId = await makeEd25519Identity();
    const regDev = await registerDevice(harness.ctx, {
      accountId,
      name: 'Stolen Phone',
      pubkey: revokedId.pubkey,
      signingPubkey: revokedId.signingPubkey,
      signingAlg: 'Ed25519',
      deviceClass: 'mobile',
    });
    await revokeDevice(harness.ctx, { accountId, deviceId: regDev.id });

    const created = await createPairingSession(harness.ctx, { accountId, hubId: hub.hubId });
    const revokedPop = await revokedId.sign(
      buildPairingPopMessage({
        sessionId: created.session.id,
        hubId: hub.hubId,
        hubPubkey: hub.hubPubkey,
        devicePubkey: revokedId.pubkey,
        challenge: created.session.challenge,
      }),
    );
    await expect(
      claimPairingSession(harness.ctx, {
        sessionId: created.session.id,
        accountId,
        credential: created.credential,
        deviceId: regDev.id,
        popSignature: revokedPop,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'device_revoked' });

    // 8 valid devices race to claim the same one-time QR credential -> exactly 1 succeeds.
    const contenders = await Promise.all(Array.from({ length: 8 }, () => makeEd25519Identity()));
    const claimResults = await Promise.allSettled(
      contenders.map(async (id, idx) => {
        const sig = await id.sign(
          buildPairingPopMessage({
            sessionId: created.session.id,
            hubId: hub.hubId,
            hubPubkey: hub.hubPubkey,
            devicePubkey: id.pubkey,
            challenge: created.session.challenge,
          }),
        );
        return claimPairingSession(harness!.ctx, {
          sessionId: created.session.id,
          accountId,
          credential: created.credential,
          deviceName: `Device ${idx}`,
          deviceClass: 'mobile',
          devicePubkey: id.pubkey,
          signingPubkey: id.signingPubkey,
          signingAlg: id.signingAlg,
          popSignature: sig,
        });
      }),
    );
    expect(claimResults.filter((r) => r.status === 'fulfilled').length).toBe(1);
    expect(claimResults.filter((r) => r.status === 'rejected').length).toBe(7);
  });
});
