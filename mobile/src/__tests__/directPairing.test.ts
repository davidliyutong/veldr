import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateX25519KeyPair } from '../../../backend/shared/proto/hublink/crypto.ts';
import { PairingErrorCode, keyFingerprint } from '../../../backend/shared/proto/pairing/request.ts';
import { PairingOfferErrorCode } from '../../../backend/shared/proto/pairing/offer.ts';
import { base64UrlEncode } from '../../../backend/shared/push/hpke.ts';
import {
  DirectPairingErrorCode,
  DirectPairingStage,
  PairingInputKind,
  ensureAccountDeviceKeys,
  pairWithOffer,
  readPairingInput,
  trustedWssUrls,
  type DirectPairingProgress,
  type PairWithOfferOptions,
} from '../auth/index.ts';
import { HubOpsLink, MobileOpsClient } from '../ops/index.ts';
import { LOCAL_ACCOUNT_ID, MemoryIndexedDbDriver, MobileNamespaceStore } from '../storage/index.ts';
import { MOBILE_V1_CAPS } from '../transport/index.ts';
import { hubRig, type Cleanups } from './hubRig.ts';
import { nextTurn, until, useFakeClock } from './screens.ts';

const cleanups: Cleanups = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const PIN = `sha256/${'A'.repeat(43)}=`;

function setup() {
  const rig = hubRig(cleanups);
  const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
  type Claim = Extract<DirectPairingProgress, { stage: 'waiting' }>;
  const claims: Claim[] = [];
  const waiting = async (n: number) => {
    await until(() => claims.length >= n);
    return claims[n - 1]!;
  };
  const pair = (o: Partial<PairWithOfferOptions> = {}) =>
    pairWithOffer({
      offer: rig.offer(),
      store,
      deviceName: 'Pixel',
      connect: rig.connectTransport,
      onProgress: (p) => {
        if (p.stage === DirectPairingStage.Waiting) claims.push(p);
      },
      reconnectDelayMs: 1_000,
      ...o,
    });
  return { rig, store, waiting, pair };
}

describe('pairing the phone with a Hub by code over WSS, without a cloud account', () => {
  it('waits while the Hub decides, then opens a normal session and reaches the inbox', async () => {
    const { rig, store, waiting, pair } = setup();
    const hub = rig.issueCode();
    const pairing = pair();
    const told = await waiting(1);

    // The phone sends the code with its class and name over WSS, and shows
    // the fingerprint of its key, the very one the Hub's screen shows.
    expect(hub.claims).toBe(1);
    expect(hub.view()).toMatchObject({
      state: 'claimed',
      user: 'owner',
      deviceClass: 'mobile',
      claim: { deviceName: 'Pixel', transport: 'wss' },
    });
    const keys = (await store.getDeviceKeys(LOCAL_ACCOUNT_ID))!;
    expect(keys.noisePrivateKey.extractable).toBe(false);
    expect(told).toMatchObject({
      fingerprint: keyFingerprint(keys.noisePublicKeyRaw),
      hubName: 'Lab Hub',
      decideBy: hub.view().claim!.decideBy,
    });
    expect(told.fingerprint).toBe(hub.claimFingerprint);

    const device = await hub.approve();
    expect(device).toMatchObject({ user: 'owner', deviceClass: 'mobile', name: 'Pixel' });
    const record = await pairing;
    expect(record).toMatchObject({
      accountId: LOCAL_ACCOUNT_ID,
      hubId: rig.identity.hubId,
      hubName: 'Lab Hub',
      hubPubkey: rig.offer().key,
      deviceId: device.id,
      deviceName: 'Pixel',
      directEndpoints: [{ kind: 'wss', url: 'wss://hub.example.test/hublink', priority: 0 }],
      pushRoutingId: null,
      revoked: false,
    });
    expect(await store.listPairingsForAccount(LOCAL_ACCOUNT_ID)).toEqual([record]);
    // Two connections: one for the code, one to check the normal session.
    expect(rig.urls).toHaveLength(2);

    // The paired phone's sessions are normal ones, with the mobile operations.
    const session = await rig.connect(keys);
    expect(session.noise.mode).toBe('normal');
    const ops = new MobileOpsClient();
    ops.attachLink(new HubOpsLink(session, { hubId: record.hubId, readyTimeoutMs: 10_000 }));
    expect(await ops.call('inbox.list').promise).toMatchObject({ ok: true });
    expect(MOBILE_V1_CAPS).toContain('pairing.code');
  });

  it.each(['before', 'after'])('handles approval %s the phone reconnects', async (when) => {
    useFakeClock();
    const { rig, waiting, pair } = setup();
    const hub = rig.issueCode();
    const pairing = pair();
    await waiting(1);
    rig.drop();
    await nextTurn();
    if (when === 'before') await hub.approve();
    await vi.advanceTimersByTimeAsync(1_000);
    let deviceId = '';
    if (when === 'after') {
      await waiting(2);
      expect(hub.view().state).toBe('claimed');
      expect(rig.urls).toHaveLength(2);
      deviceId = (await hub.approve()).id;
    }
    await expect(pairing).resolves.toMatchObject({ hubId: rig.identity.hubId, deviceId });
    expect(hub.claims).toBe(when === 'after' ? 2 : 1);
  });

  it('saves a phone the Hub knows already without sending the code', async () => {
    const { rig, store, pair } = setup();
    const keys = await ensureAccountDeviceKeys(store, LOCAL_ACCOUNT_ID);
    rig.devices.register({ pubkey: keys.noisePublicKeyRaw, name: 'Pixel', user: 'owner', deviceClass: 'mobile' });
    const hub = rig.issueCode();
    await expect(pair()).resolves.toMatchObject({ accountId: LOCAL_ACCOUNT_ID, hubId: rig.identity.hubId });
    expect(hub.claims).toBe(0);
    expect(hub.view().state).toBe('waiting');
  });

  it('fails with the Hub code for a wrong code, and saves nothing', async () => {
    const { rig, store, pair } = setup();
    const hub = rig.issueCode();
    await expect(pair({ offer: rig.offer({ code: 'ZZZZZ99999' }) })).rejects.toMatchObject({
      name: 'DirectPairingError',
      code: PairingErrorCode.CodeInvalid,
    });
    expect(await store.listPairingsForAccount(LOCAL_ACCOUNT_ID)).toEqual([]);
    // The issued code is untouched, and the wrong one audited.
    expect(hub.view().state).toBe('waiting');
    expect(rig.audit.find((a) => a.event === 'pairing.code_fail')).toMatchObject({ error: PairingErrorCode.CodeInvalid, transport: 'wss' });
  });

  it.each([
    ['expire', 'expired', PairingErrorCode.CodeExpired],
    ['reject', 'rejected', PairingErrorCode.Rejected],
  ] as const)('does not pair when the hub ends a claim with %s', async (action, state, code) => {
    const { rig, store, waiting, pair } = setup();
    const hub = rig.issueCode();
    const pairing = pair();
    await waiting(1);
    hub[action]();
    await expect(pairing).rejects.toMatchObject({ code });
    expect(hub.view().state).toBe(state);
    expect(await store.listPairingsForAccount(LOCAL_ACCOUNT_ID)).toEqual([]);
  });

  it('fails pairing_code_unsupported on a Hub that offers the pairing mode without taking codes', async () => {
    const { rig, pair } = setup();
    // A Hub of an earlier release: the pairing-only mode, no `pairing.code` capability.
    await expect(pair({ connect: rig.connectOldHub })).rejects.toMatchObject({ code: PairingErrorCode.CodeUnsupported });
    // The phone sent it nothing: no code-less pair request either.
    expect(rig.oldHubStreams).toEqual([]);
  });

  it('fails at once when the Hub refuses the phone or cannot be reached, and on a key the Hub does not prove', async () => {
    // Codes off: the Hub refuses an unknown device at the handshake.
    const off = setup();
    await expect(off.pair()).rejects.toMatchObject({ code: 'device_unknown' });
    expect(off.rig.urls).toHaveLength(1);

    const down = setup();
    let calls = 0;
    const unreachable = down.pair({
      connect: async () => {
        calls++;
        throw new Error('tls_or_network_error');
      },
    });
    await expect(unreachable).rejects.toMatchObject({ code: DirectPairingErrorCode.Unreachable });
    expect(calls).toBe(1);

    // A Hub closes without a word a handshake under another key, as it would
    // one it is too busy for: the phone says the Hub closed it.
    const forged = setup();
    forged.rig.issueCode();
    const otherKey = base64UrlEncode(generateX25519KeyPair().publicKey);
    await expect(forged.pair({ offer: forged.rig.offer({ key: otherKey }) })).rejects.toMatchObject({ code: 'handshake_closed' });
  });

  it('never replaces the key it pinned for a Hub: an offer naming that Hub with another key fails, before connecting and before saving', async () => {
    const { rig, store, waiting, pair } = setup();
    const pinned = rig.offer().key;
    const otherKey = base64UrlEncode(generateX25519KeyPair().publicKey);
    const paired = {
      accountId: LOCAL_ACCOUNT_ID,
      hubId: rig.identity.hubId,
      hubName: 'Lab Hub',
      deviceId: 'dev_1',
      deviceName: 'Pixel',
      directEndpoints: [{ kind: 'wss' as const, url: 'wss://hub.example.test/hublink', priority: 0 }],
      pushRoutingId: null,
      pushPubkey: null,
      pairedAt: 1,
      revoked: false,
    };
    const original = await store.savePairing({ ...paired, hubPubkey: pinned });
    // Someone's QR code with the paired Hub's id, another key and an endpoint of theirs.
    const forged = rig.offer({ key: otherKey, wss: [{ url: 'wss://attacker.example.test/hublink' }] });
    await expect(pair({ offer: forged })).rejects.toMatchObject({ code: DirectPairingErrorCode.HubKeyMismatch });
    expect(rig.urls).toEqual([]);
    expect(await store.getPairing(LOCAL_ACCOUNT_ID, rig.identity.hubId)).toMatchObject({ hubPubkey: pinned, deviceId: 'dev_1' });

    // A pairing saved under another key while this one waited is kept too.
    await store.purgeHubNamespace(original);
    const hub = rig.issueCode();
    const pairing = pair();
    await waiting(1);
    await store.savePairing({ ...paired, hubPubkey: otherKey });
    await hub.approve();
    await expect(pairing).rejects.toMatchObject({ code: DirectPairingErrorCode.HubKeyMismatch });
    expect(await store.getPairing(LOCAL_ACCOUNT_ID, rig.identity.hubId)).toMatchObject({ hubPubkey: otherKey });
  });

  it('needs an endpoint whose certificate the browser trusts: pinned ones fail untrusted_certificate', async () => {
    const { rig, store, pair } = setup();
    rig.issueCode();
    const pinnedOnly = rig.offer({ wss: [{ url: 'wss://192.0.2.7:8443/hublink', pin: PIN }] });
    await expect(pair({ offer: pinnedOnly })).rejects.toMatchObject({ code: DirectPairingErrorCode.UntrustedCertificate });
    expect(rig.urls).toEqual([]);
    expect(await store.getDeviceKeys(LOCAL_ACCOUNT_ID)).toBeUndefined();

    expect(() => trustedWssUrls(rig.offer({ wss: undefined }))).toThrow(
      expect.objectContaining({ code: DirectPairingErrorCode.NoEndpoint }),
    );
    const mixed = rig.offer({
      wss: [{ url: 'wss://192.0.2.7:8443/hublink', pin: PIN }, { url: 'wss://lab.tailnet.ts.net:8443/hublink' }],
    });
    expect(trustedWssUrls(mixed)).toEqual(['wss://lab.tailnet.ts.net:8443/hublink']);
  });

  it('refuses an expired offer and one for another device class before connecting', async () => {
    const { rig, pair } = setup();
    await expect(pair({ offer: rig.offer({ exp: Date.now() - 1 }) })).rejects.toMatchObject({ code: PairingOfferErrorCode.Expired });
    await expect(pair({ offer: rig.offer({ cls: 'desktop' }) })).rejects.toMatchObject({ code: PairingErrorCode.DeviceClassMismatch });
    expect(rig.urls).toEqual([]);
  });

  it('stops on abort while waiting: the request is cancelled and nothing is saved', async () => {
    const { rig, store, waiting, pair } = setup();
    const hub = rig.issueCode();
    const ac = new AbortController();
    const pairing = pair({ signal: ac.signal });
    await waiting(1);
    ac.abort();
    await expect(pairing).rejects.toMatchObject({ code: DirectPairingErrorCode.Aborted });
    // Disconnecting the phone leaves the claim pending.
    await until(() => rig.server.activeSessionCount === 0);
    expect(hub.view().state).toBe('claimed');
    expect(rig.devices.size).toBe(0);
    expect(await store.listPairingsForAccount(LOCAL_ACCOUNT_ID)).toEqual([]);

    const before = new AbortController();
    before.abort();
    await expect(pair({ signal: before.signal })).rejects.toMatchObject({ code: DirectPairingErrorCode.Aborted });
  });
});

describe('what a scanned or pasted pairing text holds', () => {
  it('reads a pairing offer link as a direct pairing and a version 1 payload as a cloud one', () => {
    const rig = hubRig(cleanups);
    const now = Date.now();
    const input = readPairingInput(rig.offerLink(), now);
    expect(input.kind).toBe(PairingInputKind.Offer);
    expect(input.kind === PairingInputKind.Offer && input.offer.hub).toBe(rig.identity.hubId);

    const v1 = JSON.stringify({
      v: 1,
      sessionId: 'pair_1',
      hubId: 'hub_1',
      hubPubkey: base64UrlEncode(new Uint8Array(32).fill(7)),
      credential: 'cred',
      challenge: 'chal',
      expiresAt: now + 60_000,
    });
    expect(readPairingInput(v1, now)).toMatchObject({ kind: PairingInputKind.Cloud, qr: { sessionId: 'pair_1' } });
    // An expired version 1 payload keeps the cloud flow's code.
    expect(() => readPairingInput(v1, now + 120_000)).toThrow(expect.objectContaining({ code: 'pairing_expired' }));

    expect(() => readPairingInput('hello there', now)).toThrow(expect.objectContaining({ code: PairingOfferErrorCode.Invalid }));
    expect(() => readPairingInput(rig.offerLink(rig.offer({ exp: now + 1000 })), now + 2000)).toThrow(
      expect.objectContaining({ code: PairingOfferErrorCode.Expired }),
    );
  });
});
