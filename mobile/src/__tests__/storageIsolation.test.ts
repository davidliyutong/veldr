import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserIndexedDbDriver,
  IDB_VERSION,
  MemoryIndexedDbDriver,
  MobileNamespaceStore,
  encodeNamespaceKey,
  generateMobileDeviceKeyBundle,
  generateScopedPushKey,
  signPairingPopMessage,
  x25519DeriveWithCryptoKey,
  type MobileIdbDriver,
  type StoreName,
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
      selectedChatMachineId: 'm_alice',
      selectedTerminalId: null,
      updatedAt: 1000,
    });
    await store.saveUiState({
      accountId: 'acc_B',
      hubId: 'hub_shared',
      activeTab: 'terminal',
      selectedChatId: null,
      selectedTerminalId: '%bob',
      selectedTerminalMachineId: 'm_bob',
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

    expect((await store.getUiState('acc_A', 'hub_shared'))?.selectedChatId).toBe('chat_alice');
    expect((await store.getUiState('acc_B', 'hub_shared'))?.selectedChatId).toBeNull();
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

  it('persists only AES-GCM wrapped private keys in IndexedDB (bypassing Safari/WebKit X25519 Bug #312279) and unwraps non-extractable keys identically', async () => {
    const driver = new MemoryIndexedDbDriver();
    const store = new MobileNamespaceStore(driver);

    const bundle = await generateMobileDeviceKeyBundle('acc_safari');
    await store.saveDeviceKeys(bundle);

    const scoped = await generateScopedPushKey('pk_safari', 'acc_safari', 'hub_1');
    await store.savePushKey(scoped);

    // Inspect the raw persisted IndexedDB records: ZERO X25519/ECDSA/Ed25519 CryptoKeys may be stored.
    const rawDevice = await driver.get<Record<string, unknown>>('device_keys', 'acc_safari');
    expect(rawDevice).toBeDefined();
    expect(rawDevice?.version).toBe(1);
    expect((rawDevice?.wrapKey as CryptoKey).algorithm.name).toBe('AES-GCM');
    expect((rawDevice?.wrapKey as CryptoKey).extractable).toBe(false);
    expect(rawDevice?.noisePrivateKey).toBeUndefined();
    expect(rawDevice?.signingPrivateKey).toBeUndefined();
    expect(rawDevice?.pushPrivateKey).toBeUndefined();

    const rawPush = await driver.get<Record<string, unknown>>('push_keys', encodeNamespaceKey('acc_safari', 'hub_1'));
    expect(rawPush).toBeDefined();
    expect(rawPush?.version).toBe(1);
    expect((rawPush?.wrapKey as CryptoKey).algorithm.name).toBe('AES-GCM');
    expect((rawPush?.wrapKey as CryptoKey).extractable).toBe(false);
    expect(rawPush?.privateKey).toBeUndefined();

    // Unwrapped keys must remain non-extractable and produce identical DH & signatures.
    const loaded = (await store.getDeviceKeys('acc_safari'))!;
    expect(loaded).toBeDefined();
    expect(loaded.noisePrivateKey.extractable).toBe(false);
    expect(loaded.signingPrivateKey.extractable).toBe(false);
    expect(loaded.pushPrivateKey.extractable).toBe(false);
    expect(loaded.noisePublicKeyB64Url).toBe(bundle.noisePublicKeyB64Url);

    const peer = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
    const peerPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', peer.publicKey));
    const dhOriginal = await x25519DeriveWithCryptoKey(bundle.noisePrivateKey, peerPubRaw);
    const dhReloaded = await x25519DeriveWithCryptoKey(loaded.noisePrivateKey, peerPubRaw);
    expect(dhReloaded).toEqual(dhOriginal);

    const sig = await signPairingPopMessage(loaded, 'test-pop-message');
    expect(sig.length).toBeGreaterThan(20);

    const loadedScoped = (await store.getPushKey('acc_safari', 'hub_1'))!;
    expect(loadedScoped.privateKey.extractable).toBe(false);
    const pushDhOriginal = await x25519DeriveWithCryptoKey(scoped.privateKey, peerPubRaw);
    const pushDhReloaded = await x25519DeriveWithCryptoKey(loadedScoped.privateKey, peerPubRaw);
    expect(pushDhReloaded).toEqual(pushDhOriginal);

    const allPush = await store.listAllPushKeys();
    expect(allPush).toHaveLength(2);
    expect(allPush.every((k) => k.privateKey.extractable === false)).toBe(true);
  });

  it('fails loudly in saveDeviceKeys if browser IndexedDB read-back returns empty', async () => {
    const brokenDriver: MobileIdbDriver = {
      async get<T>(_store: StoreName, _key: string): Promise<T | undefined> {
        return undefined;
      },
      async put(): Promise<void> {},
      async delete(): Promise<void> {},
      async getAll<T>(): Promise<T[]> {
        return [];
      },
      async clear(): Promise<void> {},
      close(): void {},
    };
    const store = new MobileNamespaceStore(brokenDriver);
    const bundle = await generateMobileDeviceKeyBundle('acc_broken');
    await expect(store.saveDeviceKeys(bundle)).rejects.toThrow(/persistence verification failed/i);
  });
});

describe("the browser's database", () => {
  afterEach(() => vi.unstubAllGlobals());

  // A database of the stores of version 1, opened by a version that adds
  // `prefs` (the language the Service Worker words notifications in).
  function fakeIndexedDb(existing: readonly string[]) {
    const created: string[] = [];
    const opened: Array<{ version: number; db: { onversionchange: (() => void) | null; close: () => void; closed: boolean } }> = [];
    const indexedDB = {
      open(_name: string, version: number) {
        const db = {
          closed: false,
          onversionchange: null as (() => void) | null,
          objectStoreNames: { contains: (n: string) => existing.includes(n) || created.includes(n) },
          createObjectStore: (n: string) => void created.push(n),
          close() {
            db.closed = true;
          },
          transaction: () => {
            const req: { result: unknown; onsuccess?: () => void } = { result: undefined };
            queueMicrotask(() => req.onsuccess?.());
            return { objectStore: () => ({ get: () => req }) };
          },
        };
        opened.push({ version, db });
        const req: { result: typeof db; onupgradeneeded?: () => void; onsuccess?: () => void } = { result: db };
        queueMicrotask(() => {
          req.onupgradeneeded?.();
          req.onsuccess?.();
        });
        return req;
      },
    };
    return { indexedDB, created, opened };
  }

  it('upgrades by adding only the stores it lacks, and steps aside for a newer version', async () => {
    const fake = fakeIndexedDb(['device_keys', 'push_keys', 'pairings', 'sessions', 'ui_state']);
    vi.stubGlobal('indexedDB', fake.indexedDB);
    const driver = new BrowserIndexedDbDriver('t');
    expect(await driver.get('prefs', 'language')).toBeUndefined();
    expect(IDB_VERSION).toBe(2);
    expect(fake.opened.map((o) => o.version)).toEqual([2]);
    expect(fake.created).toEqual(['prefs']);
    // Another page or Service Worker opens a newer version: this connection
    // closes, and the next use opens the database again.
    fake.opened[0]!.db.onversionchange!();
    expect(fake.opened[0]!.db.closed).toBe(true);
    await driver.get('prefs', 'language');
    expect(fake.opened).toHaveLength(2);
  });
});
