// Pairing the phone with a Hub by its one-time code over the Hub's WSS
// endpoint, with no cloud account (../auth/directPairing.ts), against a real
// Hub in process (./hubRig.ts): its hublink server, sessions, pairing codes,
// paired devices and routes; its administrator issues and decides the code
// through the Hub's access store.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateX25519KeyPair } from '../../../backend/shared/proto/hublink/crypto.ts';
import { PairingErrorCode, keyFingerprint } from '../../../backend/shared/proto/hublink/pairing.ts';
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
import { nextTurn, useFakeClock } from './screens.ts';

const cleanups: Cleanups = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const PIN = `sha256/${'A'.repeat(43)}=`;

function setup() {
  const rig = hubRig(cleanups);
  const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
  const progress: DirectPairingProgress[] = [];
  const waiters: Array<{ n: number; resolve: () => void }> = [];
  const waitingCount = () => progress.filter((p) => p.stage === DirectPairingStage.Waiting).length;
  const pair = (o: Partial<PairWithOfferOptions> = {}) =>
    pairWithOffer({
      offer: rig.offer(),
      store,
      deviceName: 'Pixel',
      connect: rig.connectTransport,
      onProgress: (p) => {
        progress.push(p);
        const count = waitingCount();
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (count >= waiters[i]!.n) {
            waiters.splice(i, 1)[0]!.resolve();
          }
        }
      },
      reconnectDelayMs: 1_000,
      ...o,
    });
  const stages = () => progress.map((p) => p.stage);
  /** Until the phone has been told n times that the Hub took its code. */
  const waiting = (n: number): Promise<void> => {
    if (waitingCount() >= n) return Promise.resolve();
    return new Promise<void>((resolve) => {
      waiters.push({ n, resolve });
    });
  };
  return { rig, store, progress, stages, waiting, pair };
}

describe('pairing the phone with a Hub by code over WSS, without a cloud account', () => {
  it('waits while the Hub decides, then opens a normal session and reaches the inbox', async () => {
    const { rig, store, progress, stages, waiting, pair } = setup();
    const hub = rig.issueCode();
    const pairing = pair();
    await waiting(1);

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
    const told = progress.find((p) => p.stage === DirectPairingStage.Waiting);
    expect(told).toMatchObject({ fingerprint: keyFingerprint(keys.noisePublicKeyRaw), hubName: 'Lab Hub' });
    expect(told && 'fingerprint' in told && told.fingerprint).toBe(hub.claimFingerprint);
    expect(told && 'decideBy' in told && told.decideBy).toBe(hub.view().claim!.decideBy);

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
    expect(stages()).toEqual([DirectPairingStage.Connecting, DirectPairingStage.Waiting, DirectPairingStage.Approved]);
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

  it('opens the connection again when it is lost while waiting, and resumes the wait', async () => {
    useFakeClock();
    const { rig, stages, waiting, pair } = setup();
    const hub = rig.issueCode();
    const pairing = pair();
    await waiting(1);

    rig.drop();
    await nextTurn();
    await vi.advanceTimersByTimeAsync(1_000);
    await waiting(2);
    // The same key presenting the code again resumes its claim.
    expect(hub.claims).toBe(2);
    expect(hub.view().state).toBe('claimed');
    expect(rig.urls).toHaveLength(2);

    const device = await hub.approve();
    await expect(pairing).resolves.toMatchObject({ hubId: rig.identity.hubId, deviceId: device.id });
    expect(stages()).toEqual([
      DirectPairingStage.Connecting,
      DirectPairingStage.Waiting,
      DirectPairingStage.Waiting,
      DirectPairingStage.Approved,
    ]);
  });

  it('finds itself paired when the Hub approved while its connection was lost', async () => {
    useFakeClock();
    const { rig, waiting, pair } = setup();
    const hub = rig.issueCode();
    const pairing = pair();
    await waiting(1);
    rig.drop();
    await nextTurn();
    await hub.approve();
    await vi.advanceTimersByTimeAsync(1_000);
    // The next handshake is a normal session: the code is not sent again.
    await expect(pairing).resolves.toMatchObject({ hubId: rig.identity.hubId, deviceId: '' });
    expect(hub.claims).toBe(1);
  });

  it('saves a phone the Hub knows already without sending the code', async () => {
    const { rig, store, stages, pair } = setup();
    const keys = await ensureAccountDeviceKeys(store, LOCAL_ACCOUNT_ID);
    rig.devices.register({ pubkey: keys.noisePublicKeyRaw, name: 'Pixel', user: 'owner', deviceClass: 'mobile' });
    const hub = rig.issueCode();
    await expect(pair()).resolves.toMatchObject({ accountId: LOCAL_ACCOUNT_ID, hubId: rig.identity.hubId });
    expect(hub.claims).toBe(0);
    expect(hub.view().state).toBe('waiting');
    expect(stages()).toEqual([DirectPairingStage.Connecting, DirectPairingStage.Approved]);
  });

  it('fails with the Hub code for a wrong code, and saves nothing', async () => {
    const { rig, store, progress, pair } = setup();
    const hub = rig.issueCode();
    await expect(pair({ offer: rig.offer({ code: 'ZZZZZ99999' }) })).rejects.toMatchObject({
      name: 'DirectPairingError',
      code: PairingErrorCode.CodeInvalid,
    });
    expect(progress.at(-1)).toEqual({ stage: DirectPairingStage.Error, code: PairingErrorCode.CodeInvalid });
    expect(await store.listPairingsForAccount(LOCAL_ACCOUNT_ID)).toEqual([]);
    // The issued code is untouched, and the wrong one audited.
    expect(hub.view().state).toBe('waiting');
    expect(rig.audit.find((a) => a.event === 'pairing.code_fail')).toMatchObject({ error: PairingErrorCode.CodeInvalid, transport: 'wss' });
  });

  it('ends expired when the code expires while waiting, and rejected when the administrator rejects it', async () => {
    const expired = setup();
    const hub = expired.rig.issueCode();
    let pairing = expired.pair();
    await expired.waiting(1);
    hub.expire();
    await expect(pairing).rejects.toMatchObject({ code: PairingErrorCode.CodeExpired });
    expect(expired.progress.at(-1)).toEqual({ stage: DirectPairingStage.Expired, code: PairingErrorCode.CodeExpired });
    expect(hub.view().state).toBe('expired');

    const rejected = setup();
    const hub2 = rejected.rig.issueCode();
    pairing = rejected.pair();
    await rejected.waiting(1);
    hub2.reject();
    await expect(pairing).rejects.toMatchObject({ code: PairingErrorCode.Rejected });
    expect(hub2.view().state).toBe('rejected');
    expect(rejected.progress.at(-1)).toEqual({ stage: DirectPairingStage.Rejected, code: PairingErrorCode.Rejected });
    expect(await rejected.store.listPairingsForAccount(LOCAL_ACCOUNT_ID)).toEqual([]);
  });

  it('fails pairing_code_unsupported on a Hub that offers the pairing mode without taking codes', async () => {
    const { rig, stages, pair } = setup();
    // A Hub of an earlier release: the pairing-only mode, no `pairing.code` capability.
    await expect(pair({ connect: rig.connectOldHub })).rejects.toMatchObject({ code: PairingErrorCode.CodeUnsupported });
    expect(stages()).toEqual([DirectPairingStage.Connecting, DirectPairingStage.Error]);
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
    const { rig, store, progress, waiting, pair } = setup();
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
    await store.savePairing({ ...paired, hubPubkey: pinned });
    // Someone's QR code with the paired Hub's id, another key and an endpoint of theirs.
    const forged = rig.offer({ key: otherKey, wss: [{ url: 'wss://attacker.example.test/hublink' }] });
    await expect(pair({ offer: forged })).rejects.toMatchObject({ code: DirectPairingErrorCode.HubKeyMismatch });
    expect(progress.at(-1)).toEqual({ stage: DirectPairingStage.Error, code: DirectPairingErrorCode.HubKeyMismatch });
    expect(rig.urls).toEqual([]);
    expect(await store.getPairing(LOCAL_ACCOUNT_ID, rig.identity.hubId)).toMatchObject({ hubPubkey: pinned, deviceId: 'dev_1' });

    // A pairing saved under another key while this one waited is kept too.
    await store.purgeHubNamespace(LOCAL_ACCOUNT_ID, rig.identity.hubId);
    const hub = rig.issueCode();
    const pairing = pair();
    await waiting(1);
    await store.savePairing({ ...paired, hubPubkey: otherKey });
    await hub.approve();
    await expect(pairing).rejects.toMatchObject({ code: DirectPairingErrorCode.HubKeyMismatch });
    expect(await store.getPairing(LOCAL_ACCOUNT_ID, rig.identity.hubId)).toMatchObject({ hubPubkey: otherKey });
  });

  it('needs an endpoint whose certificate the browser trusts: pinned ones fail untrusted_certificate', async () => {
    const { rig, store, progress, pair } = setup();
    rig.issueCode();
    const pinnedOnly = rig.offer({ wss: [{ url: 'wss://192.0.2.7:8443/hublink', pin: PIN }] });
    await expect(pair({ offer: pinnedOnly })).rejects.toMatchObject({ code: DirectPairingErrorCode.UntrustedCertificate });
    expect(progress).toEqual([{ stage: DirectPairingStage.Error, code: DirectPairingErrorCode.UntrustedCertificate }]);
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
    const { rig, store, stages, waiting, pair } = setup();
    const hub = rig.issueCode();
    const ac = new AbortController();
    const pairing = pair({ signal: ac.signal });
    await waiting(1);
    ac.abort();
    await expect(pairing).rejects.toMatchObject({ code: DirectPairingErrorCode.Aborted });
    // The phone ends its pairing session; the claim stays for the administrator, who pairs nothing yet.
    const deadline = performance.now() + 5_000;
    while (rig.server.activeSessionCount !== 0) {
      if (performance.now() > deadline) throw new Error('timed out waiting for activeSessionCount === 0');
      await nextTurn();
    }
    expect(rig.server.activeSessionCount).toBe(0);
    expect(hub.view().state).toBe('claimed');
    expect(rig.devices.size).toBe(0);
    expect(stages()).toEqual([DirectPairingStage.Connecting, DirectPairingStage.Waiting]);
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
