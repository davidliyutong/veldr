import { describe, expect, it } from 'vitest';
import {
  MemoryIndexedDbDriver,
  MobileNamespaceStore,
  encodeNamespaceKey,
  generateMobileDeviceKeyBundle,
  generateScopedPushKey,
} from '../storage/index.ts';

describe('IndexedDB Non-Extractable Keys & (accountId, hubId) State Isolation', () => {
  it('generates strictly non-extractable Web Crypto device keys and refuses persisting extractable keys', async () => {
    const bundle = await generateMobileDeviceKeyBundle('acc_alice');

    expect(bundle.noisePrivateKey.extractable).toBe(false);
    expect(bundle.signingPrivateKey.extractable).toBe(false);
    expect(bundle.pushPrivateKey.extractable).toBe(false);
    expect(bundle.noisePublicKeyRaw.byteLength).toBe(32);
    expect(bundle.pushPublicKeyRaw.byteLength).toBe(32);
    expect(bundle.signingPublicKeyRaw.byteLength).toBe(65); // P-256 uncompressed SEC1

    // Exporting any private key MUST fail at the Web Crypto boundary.
    await expect(crypto.subtle.exportKey('pkcs8', bundle.noisePrivateKey)).rejects.toThrow();
    await expect(crypto.subtle.exportKey('pkcs8', bundle.signingPrivateKey)).rejects.toThrow();
    await expect(crypto.subtle.exportKey('pkcs8', bundle.pushPrivateKey)).rejects.toThrow();

    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    await store.saveDeviceKeys(bundle);
    const loaded = await store.getDeviceKeys('acc_alice');
    expect(loaded?.noisePublicKeyB64Url).toBe(bundle.noisePublicKeyB64Url);
    expect(loaded?.noisePrivateKey.extractable).toBe(false);

    // Explicitly refuse saving an extractable key if constructed externally.
    const badKp = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
    await expect(
      store.saveDeviceKeys({
        ...bundle,
        noisePrivateKey: badKp.privateKey,
      }),
    ).rejects.toThrow(/extractable/i);

    await expect(
      store.savePushKey({
        id: 'bad',
        accountId: 'acc_alice',
        hubId: 'hub_1',
        privateKey: badKp.privateKey,
        publicKeyRaw: new Uint8Array(32),
        publicKeyB64Url: 'bad',
        createdAt: Date.now(),
      }),
    ).rejects.toThrow(/extractable/i);
  });

  it('strictly isolates pairings, sessions, UI drafts, and push keys across (accountId, hubId) namespaces', async () => {
    // Length-prefixed namespace keys prevent delimiter-injection collisions.
    expect(encodeNamespaceKey('a|b', 'c')).not.toBe(encodeNamespaceKey('a', 'b|c'));

    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());

    // Account A pairs with hub_shared and hub_work; Account B ALSO pairs with hub_shared.
    await store.savePairing({
      accountId: 'acc_A',
      hubId: 'hub_shared',
      hubName: 'Alice Shared Hub',
      hubPubkey: 'alice-hub-key-11111111111111111111111111111',
      deviceId: 'dev_A1',
      deviceName: 'Alice iPhone',
      directEndpoints: [],
      pushRoutingId: 'rt_A_shared',
      pushPubkey: 'push_A_shared',
      pairedAt: 100,
      revoked: false,
    });
    await store.savePairing({
      accountId: 'acc_A',
      hubId: 'hub_work',
      hubName: 'Alice Work Hub',
      hubPubkey: 'alice-work-key-2222222222222222222222222222',
      deviceId: 'dev_A1',
      deviceName: 'Alice iPhone',
      directEndpoints: [],
      pushRoutingId: 'rt_A_work',
      pushPubkey: 'push_A_work',
      pairedAt: 200,
      revoked: false,
    });
    await store.savePairing({
      accountId: 'acc_B',
      hubId: 'hub_shared',
      hubName: 'Bob Shared Hub',
      hubPubkey: 'bob-hub-key-3333333333333333333333333333333',
      deviceId: 'dev_B1',
      deviceName: 'Bob Pixel',
      directEndpoints: [],
      pushRoutingId: 'rt_B_shared',
      pushPubkey: 'push_B_shared',
      pairedAt: 300,
      revoked: false,
    });

    await store.saveSession({
      accountId: 'acc_A',
      hubId: 'hub_shared',
      leaseId: 'lease_A',
      leaseToken: 'tok_A',
      leaseExpiresAt: 5000,
      lastTransportKind: 'rtc',
      lastConnectedAt: 1000,
      uncertainActions: [
        {
          id: 'u_A',
          kind: 'approval',
          targetId: 'ap_1',
          summary: 'Alice approval',
          payload: {},
          sentAt: 900,
          disconnectedAt: 950,
        },
      ],
    });
    await store.saveSession({
      accountId: 'acc_B',
      hubId: 'hub_shared',
      leaseId: 'lease_B',
      leaseToken: 'tok_B',
      leaseExpiresAt: 9000,
      lastTransportKind: 'wss',
      lastConnectedAt: 2000,
      uncertainActions: [],
    });

    await store.saveUiState({
      accountId: 'acc_A',
      hubId: 'hub_shared',
      activeTab: 'chat',
      selectedChatId: 'chat_alice',
      selectedTerminalId: null,
      chatDrafts: { chat_alice: 'Alice private draft' },
      seenEventIds: ['evt_a1'],
      updatedAt: 1000,
    });
    await store.saveUiState({
      accountId: 'acc_B',
      hubId: 'hub_shared',
      activeTab: 'terminal',
      selectedChatId: null,
      selectedTerminalId: '%bob',
      chatDrafts: { chat_bob: 'Bob private draft' },
      seenEventIds: ['evt_b1'],
      updatedAt: 2000,
    });

    const pkA = await generateScopedPushKey('pkA', 'acc_A', 'hub_shared');
    const pkB = await generateScopedPushKey('pkB', 'acc_B', 'hub_shared');
    await store.savePushKey(pkA);
    await store.savePushKey(pkB);

    // Assert zero cross-account or cross-hub leakage.
    expect((await store.listPairingsForAccount('acc_A')).map((p) => p.hubId)).toEqual(['hub_work', 'hub_shared']);
    expect((await store.listPairingsForAccount('acc_B')).map((p) => p.hubId)).toEqual(['hub_shared']);

    expect((await store.getPairing('acc_A', 'hub_shared'))?.hubPubkey).toContain('alice-hub-key');
    expect((await store.getPairing('acc_B', 'hub_shared'))?.hubPubkey).toContain('bob-hub-key');

    expect((await store.getSession('acc_A', 'hub_shared'))?.leaseId).toBe('lease_A');
    expect((await store.getSession('acc_B', 'hub_shared'))?.leaseId).toBe('lease_B');
    expect((await store.getSession('acc_B', 'hub_shared'))?.uncertainActions).toEqual([]);

    expect((await store.getUiState('acc_A', 'hub_shared'))?.chatDrafts).toEqual({ chat_alice: 'Alice private draft' });
    expect((await store.getUiState('acc_B', 'hub_shared'))?.chatDrafts).toEqual({ chat_bob: 'Bob private draft' });
    expect(await store.getUiState('acc_A', 'hub_work')).toBeUndefined();

    expect((await store.getPushKey('acc_A', 'hub_shared'))?.publicKeyB64Url).toBe(pkA.publicKeyB64Url);
    expect((await store.getPushKey('acc_B', 'hub_shared'))?.publicKeyB64Url).toBe(pkB.publicKeyB64Url);

    // Purging (acc_A, hub_shared) leaves (acc_A, hub_work) and (acc_B, hub_shared) completely intact!
    await store.purgeHubNamespace('acc_A', 'hub_shared');
    expect(await store.getPairing('acc_A', 'hub_shared')).toBeUndefined();
    expect(await store.getSession('acc_A', 'hub_shared')).toBeUndefined();
    expect(await store.getUiState('acc_A', 'hub_shared')).toBeUndefined();
    expect(await store.getPushKey('acc_A', 'hub_shared')).toBeUndefined();

    expect(await store.getPairing('acc_A', 'hub_work')).toBeDefined();
    expect(await store.getPairing('acc_B', 'hub_shared')).toBeDefined();
    expect(await store.getSession('acc_B', 'hub_shared')).toBeDefined();

    // Purging acc_A leaves acc_B completely intact!
    await store.purgeAccount('acc_A');
    expect(await store.listPairingsForAccount('acc_A')).toEqual([]);
    expect((await store.listPairingsForAccount('acc_B')).length).toBe(1);
    expect((await store.getUiState('acc_B', 'hub_shared'))?.selectedTerminalId).toBe('%bob');
  });
});
