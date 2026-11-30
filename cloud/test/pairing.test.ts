import { afterEach, describe, expect, test } from 'bun:test';
import { sendEmailOtp, verifyEmailOtp } from '../src/core/auth';
import { base64UrlEncode, randomBytes, toBuffer, utf8Encode } from '../src/core/crypto';
import { registerDevice, revokeDevice } from '../src/core/devices';
import { registerHub } from '../src/core/directory';
import {
  buildPairingPopMessage,
  claimPairingSession,
  confirmPairingSession,
  createPairingSession,
  MAX_PAIRING_TTL_MS,
} from '../src/core/pairing';
import { createTestHarness, type TestHarness } from './helpers';

let harness: TestHarness | null = null;

afterEach(() => {
  harness?.close();
  harness = null;
});

async function setupAccountAndHub(h: TestHarness) {
  await sendEmailOtp(h.ctx, { email: 'pair@example.com', callerKey: '198.51.100.30' });
  const auth = await verifyEmailOtp(h.ctx, { email: 'pair@example.com', code: h.emails.at(-1)!.code });
  const hubPubkey = base64UrlEncode(randomBytes(32));
  const hub = await registerHub(h.ctx, {
    accountId: auth.account.id,
    name: 'Studio Hub',
    hubPubkey,
    published: true,
  });
  return { accountId: auth.account.id, hub };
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
