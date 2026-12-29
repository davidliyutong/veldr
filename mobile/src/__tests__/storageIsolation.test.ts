import { MobileOpsClient } from '../ops/index.ts';
import { createFakeLink } from './fakeLink.ts';
import { persistConnectedSession, persistUncertainActions } from '../app/helpers.ts';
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

const sample = {
  accountId: 'account',
  hubId: 'hub',
  deviceId: 'device',
  deviceName: 'Phone',
  hubName: 'Demo',
  hubPubkey: 'key',
  pushPubkey: null,
  pushRoutingId: null,
  directEndpoints: [],
  pairedAt: 1,
  revoked: false,
};

describe('IndexedDB Non-Extractable Keys & (accountId, hubId) State Isolation', () => {
  it('stores only terminal review metadata and merges concurrent connection and action updates', async () => {
    const driver = new MemoryIndexedDbDriver();
    const storage = new MobileNamespaceStore(driver);
    const pairing = await storage.savePairing(sample);
    const action = {
      id: 'op',
      kind: 'terminal' as const,
      targetId: 't',
      summary: 'secret-typed',
      sentAt: Date.now(),
      disconnectedAt: Date.now(),
      payload: { machineId: 'm', terminal: 't', data: 'secret-typed', bytes: 'secret-binary' },
    };
    await Promise.all([persistUncertainActions(storage, pairing, [action], []), persistConnectedSession(storage, pairing, 'rtc', 42)]);
    const session = await storage.getSession('account', 'hub');
    expect(session?.uncertainActions).toHaveLength(1);
    expect(session?.lastTransportKind).toBe('rtc');
    expect(session?.leaseExpiresAt).toBe(42);
    const raw = await driver.getAll('sessions');
    expect(JSON.stringify(raw)).not.toContain('secret');
    expect(session?.uncertainActions[0]?.payload).toEqual({ machineId: 'm', terminal: 't' });
    expect(session?.uncertainActions[0]?.summary).toBe('');
    expect(action.payload.data).toBe('secret-typed');
    await Promise.all([persistConnectedSession(storage, pairing, 'wss', 56), persistUncertainActions(storage, pairing, [], [action])]);
    expect(await storage.getSession('account', 'hub')).toMatchObject({
      leaseExpiresAt: 56,
      lastTransportKind: 'wss',
      uncertainActions: [],
    });
  });

  it('merges changes from two pages without losing new reviews or reviving dismissed ones', async () => {
    const driver = new MemoryIndexedDbDriver();
    const a = new MobileNamespaceStore(driver),
      b = new MobileNamespaceStore(driver);
    const owner = await a.savePairing(sample);
    const review = (id: string) => ({
      id,
      kind: 'chat' as const,
      targetId: 'c',
      summary: id,
      payload: { machineId: 'm', chatId: 'c', text: id },
      sentAt: 10,
      disconnectedAt: Date.now(),
    });
    const old = review('old'),
      first = review('first'),
      second = review('second');
    const ids = async () => (await a.getSession('account', 'hub'))?.uncertainActions.map((item) => item.id).sort();
    await persistUncertainActions(a, owner, [old], []);
    await Promise.all([persistUncertainActions(a, owner, [old, first], [old]), persistUncertainActions(b, owner, [old, second], [old])]);
    expect(await ids()).toEqual(['first', 'old', 'second']);
    await persistUncertainActions(a, owner, [first], [old, first]);
    await persistUncertainActions(b, owner, [old, second, review('late')], [old, second]);
    expect(await ids()).toEqual(['first', 'late', 'second']);
    await persistUncertainActions(b, owner, [], [old, second, review('late')]);
    expect(await ids()).toEqual(['first']);
  });

  it('only one page can reserve a review for resend and an unconfirmed reservation stays visible without input', async () => {
    const driver = new MemoryIndexedDbDriver();
    const a = new MobileNamespaceStore(driver),
      b = new MobileNamespaceStore(driver);
    const pairing = await a.savePairing(sample);
    const item = {
      id: 'one',
      kind: 'terminal' as const,
      targetId: 'tty',
      summary: 'private',
      payload: { machineId: 'm', terminal: 'tty', data: 'private' },
      sentAt: 3,
      disconnectedAt: Date.now(),
    };
    await persistUncertainActions(a, pairing, [item], []);
    const attempts = await Promise.all([a.reserveReview(pairing, item), b.reserveReview(pairing, item)]);
    expect(attempts.filter(Boolean)).toHaveLength(1);
    const held = attempts.find(Boolean)!;
    const rows = async () => (await b.getSession('account', 'hub'))!.uncertainActions;
    const pending = await rows();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ reviewOnly: 'retry', kind: 'terminal', payload: { terminal: 'tty' } });
    expect(pending[0]!.id).not.toBe(item.id);
    expect(JSON.stringify(pending)).not.toContain('private');
    expect(await b.reserveReview(pairing, pending[0]!)).toBeUndefined();
    await held.restore();
    expect((await rows())[0]!.id).toBe(item.id);
    const next = await b.reserveReview(pairing, item);
    expect(next).toBeDefined();
    await held.restore();
    expect((await rows())[0]!.id).not.toBe(item.id);
    await next!.settle();
    expect(await rows()).toEqual([]);
    expect(await a.reserveReview(pairing, item)).toBeUndefined();
  });

  it.each(['acknowledged', 'lost'])('two pages confirming one retry dispatch once and reconcile the %s reply', async (reply) => {
    const driver = new MemoryIndexedDbDriver();
    const a = new MobileNamespaceStore(driver),
      b = new MobileNamespaceStore(driver);
    const owner = await a.savePairing(sample);
    const item = {
      id: 'old',
      kind: 'chat' as const,
      targetId: 'c',
      summary: 'one',
      payload: { machineId: 'm', chatId: 'c', text: 'one' },
      sentAt: 10,
      disconnectedAt: Date.now(),
    };
    await persistUncertainActions(a, owner, [item], []);
    const pages = [a, b].map((store) => {
      const client = new MobileOpsClient({
        initialUncertain: [item],
        reserveReview: (i) => store.reserveReview(owner, i),
        persistReviews: (next, before) => persistUncertainActions(store, owner, next, before),
      });
      const link = createFakeLink();
      client.attachLink(link.link);
      return { client, link };
    });
    const results = await Promise.allSettled(pages.map(({ client }) => client.explicitlyResendUncertainAction(item.id)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const sent = pages.flatMap(({ link }) => link.sent);
    expect(sent).toHaveLength(1);
    const winner = results.find((r) => r.status === 'fulfilled')!;
    const sender = pages.find(({ link }) => link.sent.length)!.client;
    const other = pages.find(({ link }) => !link.sent.length)!.client;
    const read = async () => (await b.getSession('account', 'hub', owner))!.uncertainActions;
    if (reply === 'acknowledged') {
      // Returning to the page while waiting can refresh other actions. The
      // sender alone already knows that this marker belongs to a live retry.
      await persistUncertainActions(b, owner, [{ ...item, id: 'other' }], []);
      await Promise.all([sender.refreshReviews(read), other.refreshReviews(read)]);
      expect(sender.getUncertainActions().map((row) => row.id)).toEqual(['other']);
      expect(other.getUncertainActions()).toContainEqual(expect.objectContaining({ reviewOnly: 'retry' }));
      sent[0]!.resolve();
      await winner.value.promise;
      expect((await read()).map((row) => row.id)).toEqual(['other']);
      expect(sender.getUncertainActions().map((row) => row.id)).toEqual(['other']);
      return;
    }
    sent[0]!.lose('lost');
    await expect(winner.value.promise).rejects.toMatchObject({ code: 'action_outcome_uncertain' });
    const rows = await read();
    expect(rows.map((row) => row.id)).toEqual([winner.value.action.id]);
    expect(rows[0]).toMatchObject({ payload: { text: 'one' } });
  });

  it('same-key re-pairing invalidates the prior lease and strips the previous review payload atomically', async () => {
    const driver = new MemoryIndexedDbDriver();
    const old = new MobileNamespaceStore(driver),
      next = new MobileNamespaceStore(driver);
    const first = await old.savePairing(sample);
    const item = {
      id: 'old',
      kind: 'chat' as const,
      summary: 'private',
      targetId: 'private',
      payload: { text: 'private', chatId: 'private' },
      sentAt: 10,
      disconnectedAt: Date.now(),
    };
    await persistUncertainActions(old, first, [item], []);
    await persistConnectedSession(old, first, 'rtc', 51);
    const current = await next.savePairing(sample);
    expect(await next.reserveReview(current, item)).toBeUndefined();
    expect(await old.getSession('account', 'hub', first)).toBeUndefined();
    const session = await next.getSession('account', 'hub');
    expect(session).toMatchObject({
      lastConnectedAt: null,
      leaseExpiresAt: null,
      uncertainActions: [{ id: 'old', kind: 'chat', sentAt: 10, reviewOnly: 'previous_pairing' }],
    });
    expect(JSON.stringify(session)).not.toContain('private');
    expect(await old.reserveReview(first, item)).toBeUndefined();
  });

  it('does not restore a previous pairing’s selected terminal or accept its delayed navigation write', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const first = await store.savePairing(sample);
    const place = {
      accountId: first.accountId,
      hubId: first.hubId,
      activeTab: 'terminal' as const,
      selectedChatId: null,
      selectedTerminalId: 't',
      selectedTerminalMachineId: 'm',
      updatedAt: 123,
    };
    await store.saveUiState(place, first);
    const next = await store.savePairing(sample);
    await store.saveUiState(place, first);
    expect(await store.getUiState(next.accountId, next.hubId, next)).toBeUndefined();
    await store.saveUiState({ ...place, selectedTerminalId: 'new' }, next);
    expect(await store.getUiState(first.accountId, first.hubId, first)).toBeUndefined();
    expect((await store.getUiState(next.accountId, next.hubId, next))?.selectedTerminalId).toBe('new');
  });

  it.each(['sessions', 'ui_state'] as const)('preserves all pairing data when the %s row belongs to another namespace', async (store) => {
    const driver = new MemoryIndexedDbDriver();
    const db = new MobileNamespaceStore(driver);
    const first = await db.savePairing(sample);
    const place = {
      accountId: first.accountId,
      hubId: first.hubId,
      activeTab: 'home' as const,
      selectedChatId: null,
      selectedTerminalId: null,
      updatedAt: 1,
    };
    await db.saveUiState(place, first);
    await persistConnectedSession(db, first, 'rtc', 42);
    const bad =
      store === 'sessions'
        ? { nsKey: first.nsKey, accountId: 'elsewhere', hubId: 'hub', uncertainActions: [] }
        : { ...place, nsKey: encodeNamespaceKey(first.accountId, 'other') };
    await driver.put(store, first.nsKey, bad);
    const rows = () => Promise.all((['pairings', 'sessions', 'ui_state'] as const).map((name) => driver.get(name, first.nsKey)));
    const before = await rows();
    if (store === 'ui_state') await expect(db.saveUiState(place, first)).rejects.toThrow('Invalid UI state namespace');
    else await expect(db.getSession(first.accountId, first.hubId, first)).rejects.toThrow('Invalid session namespace');
    await expect(db.savePairing({ ...sample, hubName: 'Changed' })).rejects.toThrow();
    expect(await db.purgeHubNamespace(first)).toBeUndefined();
    expect(await rows()).toEqual(before);
  });
  it('expires replay data at seven days, including a stale confirmation or an undo from a live page', async () => {
    const driver = new MemoryIndexedDbDriver();
    const db = new MobileNamespaceStore(driver);
    const owner = await db.savePairing(sample);
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const item = {
        id: 'q',
        kind: 'chat' as const,
        targetId: 'c',
        payload: { machineId: 'm', chatId: 'c', text: 'private text', token: 'private-token' },
        summary: 'private summary',
        sentAt: start,
        disconnectedAt: start,
      };
      await persistUncertainActions(db, owner, [item], []);
      now.mockReturnValue(start + 7 * 86400000 - 1);
      const read = async () => (await db.getSession('account', 'hub', owner))!.uncertainActions;
      expect((await read())[0]!.payload.text).toBe('private text');
      expect(JSON.stringify(await driver.getAll('sessions'))).not.toContain('private-token');
      now.mockReturnValue(start + 7 * 86400000);
      expect(await db.reserveReview(owner, item)).toBeUndefined();
      // The refused confirmation must clean the stored row before any other session read.
      expect(JSON.stringify(await driver.getAll('sessions'))).not.toContain('private');
      expect(await read()).toEqual([
        { id: 'q', kind: 'chat', reviewOnly: 'expired', targetId: '', payload: {}, summary: '', sentAt: start, disconnectedAt: start },
      ]);
      await persistUncertainActions(db, owner, [], [item]);
      await persistUncertainActions(db, owner, [item], []);
      expect((await read())[0]!.reviewOnly).toBe('expired');
      now.mockReturnValue(start);
      expect(await db.reserveReview(owner, item)).toBeUndefined();
    } finally {
      now.mockRestore();
    }
  });

  it('an old removal and late session writers cannot touch a same-key replacement or restore a forgotten pairing', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const first = await store.savePairing(sample);
    const latest = await store.savePairing({ ...sample, hubName: 'new', pushRoutingId: 'route' });
    await persistConnectedSession(store, latest, 'rtc', 42);
    await store.purgeHubNamespace(first);
    expect(await store.getPairing('account', 'hub')).toEqual(latest);
    await persistConnectedSession(store, first, 'wss', 99);
    expect((await store.getSession('account', 'hub'))?.leaseExpiresAt).toBe(42);
    const routed = await store.changePushRoute(latest, 'current');
    expect(await store.purgeHubNamespace(latest)).toEqual(routed);
    await persistConnectedSession(store, latest, 'wss', 100);
    expect(await store.getSession('account', 'hub')).toBeUndefined();
    expect(await store.getPairing('account', 'hub')).toBeUndefined();
  });

  it('preserves a staged push key and rejects UI writes from a forgotten pairing', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const pairing = await store.savePairing({ ...sample, pushPubkey: 'old' });
    const staged = await generateScopedPushKey('staged', sample.accountId, sample.hubId);
    await store.savePushKey(staged);
    await store.purgeHubNamespace(pairing);
    await store.saveUiState(
      { accountId: sample.accountId, hubId: sample.hubId, activeTab: 'home', selectedChatId: null, selectedTerminalId: null, updatedAt: 8 },
      pairing,
    );
    expect(await store.getUiState(sample.accountId, sample.hubId)).toBeUndefined();
    expect((await store.getPushKey(sample.accountId, sample.hubId))?.publicKeyB64Url).toBe(staged.publicKeyB64Url);
  });

  it('never trusts a corrupt account row to supply the deletion key', async () => {
    const driver = new MemoryIndexedDbDriver();
    const store = new MobileNamespaceStore(driver);
    const owner = await store.savePairing(sample);
    const other = await store.savePairing({ ...sample, accountId: 'other' });
    await driver.put('pairings', owner.nsKey, { ...owner, nsKey: other.nsKey });
    await expect(store.purgeAccount(owner.accountId)).rejects.toThrow('Invalid account namespace');
    expect(await store.getPairing(other.accountId, other.hubId)).toEqual(other);
    expect(await driver.get('pairings', owner.nsKey)).toBeDefined();
  });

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

    const pkA = await generateScopedPushKey('pkA', 'acc_A', 'hub_shared');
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
      pushPubkey: pkA.publicKeyB64Url,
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

    await store.initializeSession({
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
          disconnectedAt: Date.now(),
        },
      ],
    });
    await store.initializeSession({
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
    await store.purgeHubNamespace((await store.getPairing('acc_A', 'hub_shared'))!);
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
      async update(): Promise<void> {},
      async replacePairing(record) {
        return record;
      },
      async removeAccount() {},
      async removePairing() {
        return undefined;
      },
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
          objectStore: () => ({ openCursor: () => ({}) }),
          transaction: () => {
            const req: { result: unknown; onsuccess?: () => void } = { result: undefined };
            queueMicrotask(() => req.onsuccess?.());
            return { objectStore: () => ({ get: () => req }) };
          },
        };
        opened.push({ version, db });
        const req: {
          result: typeof db;
          onupgradeneeded?: (event: { oldVersion: number }) => void;
          transaction: typeof db;
          onsuccess?: () => void;
        } = { result: db, transaction: db };
        queueMicrotask(() => {
          req.onupgradeneeded?.({ oldVersion: 1 });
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
    expect(IDB_VERSION).toBe(4);
    expect(fake.opened.map((o) => o.version)).toEqual([4]);
    expect(fake.created).toEqual(['prefs']);
    // Another page or Service Worker opens a newer version: this connection
    // closes, and the next use opens the database again.
    fake.opened[0]!.db.onversionchange!();
    expect(fake.opened[0]!.db.closed).toBe(true);
    await driver.get('prefs', 'language');
    expect(fake.opened).toHaveLength(2);
  });

  // In-memory transactional IDBFactory supporting version upgrades, cursors,
  // VersionError on downgrade, and multi-connection atomic transactions.
  function createTransactionalIdb() {
    const dbs = new Map<string, { version: number; stores: Map<string, Map<string, unknown>> }>();
    const clone = <T>(v: T): T => (v === undefined ? v : structuredClone(v));
    type KeyRange = { only?: string; lower?: string; upper?: string };
    const inRange = (k: string, range?: KeyRange) => {
      if (!range) return true;
      if (range.only !== undefined) return k === range.only;
      if (range.lower !== undefined && k < range.lower) return false;
      if (range.upper !== undefined && k > range.upper) return false;
      return true;
    };
    const IDBKeyRange = {
      only: (v: string): KeyRange => ({ only: v }),
      bound: (lower: string, upper: string): KeyRange => ({ lower, upper }),
    };
    const indexedDB = {
      open(name: string, requestedVersion?: number) {
        const req: {
          result?: unknown;
          error?: { name: string; message: string };
          transaction?: unknown;
          onupgradeneeded?: (event: { oldVersion: number }) => void;
          onsuccess?: () => void;
          onerror?: () => void;
        } = {};
        queueMicrotask(() => {
          let state = dbs.get(name);
          const oldVersion = state?.version ?? 0;
          const targetVersion = requestedVersion ?? (state ? state.version : 1);
          if (state && requestedVersion !== undefined && requestedVersion < state.version) {
            req.error = { name: 'VersionError', message: `requested ${requestedVersion} < ${state.version}` };
            req.onerror?.();
            return;
          }
          if (!state) {
            state = { version: targetVersion, stores: new Map() };
            dbs.set(name, state);
          }
          const cur = state;
          let activeUpgradeOps = 0;
          const makeTx = (storeNames: string | readonly string[], isUpgrade = false) => {
            const names = Array.isArray(storeNames) ? [...storeNames] : [storeNames];
            const snapshots = new Map<string, Map<string, unknown>>();
            for (const s of names) {
              const map = cur.stores.get(s);
              if (map) snapshots.set(s, new Map([...map.entries()].map(([k, v]) => [k, clone(v)])));
            }
            let aborted = false;
            let pending = 0;
            let scheduledComplete = false;
            const inc = () => {
              pending++;
              if (isUpgrade) activeUpgradeOps++;
            };
            const dec = () => {
              pending--;
              if (isUpgrade) activeUpgradeOps--;
            };
            const tx = {
              error: null as Error | null,
              oncomplete: undefined as (() => void) | undefined,
              onabort: undefined as (() => void) | undefined,
              onerror: undefined as (() => void) | undefined,
              abort() {
                if (aborted) return;
                aborted = true;
                for (const [s, snap] of snapshots) cur.stores.set(s, snap);
                queueMicrotask(() => tx.onabort?.());
              },
              objectStore(storeName: string) {
                const map = cur.stores.get(storeName);
                if (!map) throw new Error(`missing store ${storeName}`);
                const finishSoon = () => {
                  if (aborted || pending > 0 || scheduledComplete) return;
                  scheduledComplete = true;
                  queueMicrotask(() => {
                    if (!aborted && pending === 0) tx.oncomplete?.();
                    else scheduledComplete = false;
                  });
                };
                return {
                  get(key: string) {
                    const r: { result?: unknown; onsuccess?: () => void; onerror?: () => void } = {};
                    inc();
                    queueMicrotask(() => {
                      dec();
                      if (aborted) return;
                      r.result = clone(map.get(key));
                      r.onsuccess?.();
                      finishSoon();
                    });
                    return r;
                  },
                  put(value: unknown, key: string) {
                    if (!aborted) map.set(key, clone(value));
                    finishSoon();
                    return {};
                  },
                  delete(key: string) {
                    if (!aborted) map.delete(key);
                    finishSoon();
                    return {};
                  },
                  getAll() {
                    const r: { result?: unknown[]; onsuccess?: () => void } = {};
                    inc();
                    queueMicrotask(() => {
                      dec();
                      if (aborted) return;
                      r.result = [...map.values()].map(clone);
                      r.onsuccess?.();
                      finishSoon();
                    });
                    return r;
                  },
                  clear() {
                    if (!aborted) map.clear();
                    finishSoon();
                    return {};
                  },
                  openCursor(range?: KeyRange) {
                    const r: { result?: unknown; onsuccess?: () => void } = {};
                    const entries = [...map.entries()].filter(([k]) => inRange(k, range));
                    let idx = 0;
                    const step = () => {
                      inc();
                      queueMicrotask(() => {
                        dec();
                        if (aborted) return;
                        if (idx >= entries.length) {
                          r.result = null;
                          r.onsuccess?.();
                          finishSoon();
                          return;
                        }
                        const [k, v] = entries[idx++]!;
                        r.result = {
                          key: k,
                          primaryKey: k,
                          value: clone(v),
                          update(next: unknown) {
                            if (!aborted) map.set(k, clone(next));
                          },
                          delete() {
                            if (!aborted) map.delete(k);
                          },
                          continue() {
                            step();
                          },
                        };
                        r.onsuccess?.();
                        finishSoon();
                      });
                    };
                    step();
                    return r;
                  },
                };
              },
            };
            queueMicrotask(() => {
              if (!aborted && pending === 0 && !scheduledComplete) {
                scheduledComplete = true;
                tx.oncomplete?.();
              }
            });
            return tx;
          };
          const db = {
            version: targetVersion,
            onversionchange: null as (() => void) | null,
            objectStoreNames: { contains: (n: string) => cur.stores.has(n) },
            createObjectStore(n: string) {
              const map = new Map<string, unknown>();
              cur.stores.set(n, map);
              return { put: (v: unknown, k: string) => map.set(k, clone(v)) };
            },
            transaction: (stores: string | readonly string[]) => makeTx(stores),
            close() {},
          };
          req.result = db;
          if (targetVersion > oldVersion) {
            cur.version = targetVersion;
            const upgradeTx = makeTx([...cur.stores.keys()], true);
            req.transaction = {
              objectStore: (s: string) => {
                if (!cur.stores.has(s)) cur.stores.set(s, new Map());
                return makeTx(s, true).objectStore(s);
              },
            };
            req.onupgradeneeded?.({ oldVersion });
            void upgradeTx;
            // Drain cursor microtasks from upgrade deterministically before firing onsuccess.
            let idleTurns = 0;
            const drain = () => {
              if (activeUpgradeOps > 0) {
                idleTurns = 0;
                queueMicrotask(drain);
              } else if (++idleTurns < 2) {
                queueMicrotask(drain);
              } else {
                req.onsuccess?.();
              }
            };
            queueMicrotask(drain);
          } else {
            req.onsuccess?.();
          }
        });
        return req;
      },
    };
    return { indexedDB, IDBKeyRange, dbs };
  }

  it('v2 IndexedDB upgrade retains pairing and pending reviews while removing terminal input and rejecting downgrade', async () => {
    const fake = createTransactionalIdb();
    vi.stubGlobal('indexedDB', fake.indexedDB);
    vi.stubGlobal('IDBKeyRange', fake.IDBKeyRange);
    const key = encodeNamespaceKey('fixture', 'hub');
    const dbName = 'upgrade-test';

    // Seed a v2 database with pairings and a session containing terminal input, approval, and expired chat.
    await new Promise<void>((resolve, reject) => {
      const open = fake.indexedDB.open(dbName, 2);
      open.onupgradeneeded = () => {
        const db = open.result as { createObjectStore(n: string): { put(v: unknown, k: string): void } };
        const owner = { nsKey: key, accountId: 'fixture', hubId: 'hub' };
        db.createObjectStore('pairings').put({ ...owner, hubName: 'Demo', directEndpoints: [], pairedAt: 1 }, key);
        db.createObjectStore('sessions').put(
          {
            ...owner,
            leaseId: 'test-lease',
            uncertainActions: [
              {
                id: 'op',
                kind: 'terminal',
                targetId: 't',
                summary: 'private-preview',
                payload: { machineId: 'm', terminal: 't', data: 'private-input', bytes: 'private-binary' },
                sentAt: Date.now() - 100,
                disconnectedAt: Date.now() - 50,
              },
              {
                id: 'review',
                kind: 'approval',
                targetId: 'q',
                summary: 'Review',
                payload: { machineId: 'm', chatId: 'c', approvalId: 'q' },
                sentAt: Date.now() - 100,
                disconnectedAt: Date.now() - 50,
              },
              {
                id: 'aged',
                kind: 'chat',
                targetId: 'c',
                summary: 'private-old',
                payload: { machineId: 'm', chatId: 'c', text: 'private-old' },
                sentAt: 1,
                disconnectedAt: 2,
              },
            ],
          },
          key,
        );
      };
      open.onsuccess = () => resolve();
      open.onerror = () => reject(open.error);
    });

    const driver = new BrowserIndexedDbDriver(dbName);
    const pair = await driver.get('pairings', key);
    const session = await driver.get('sessions', key);
    driver.close();

    expect(fake.dbs.get(dbName)?.version).toBe(IDB_VERSION);
    const oldWriter = await new Promise<string>((resolve) => {
      const attempt = fake.indexedDB.open(dbName, 3);
      attempt.onerror = () => resolve(attempt.error?.name ?? 'unknown');
      attempt.onsuccess = () => resolve('opened');
    });
    expect(oldWriter).toBe('VersionError');
    expect(pair).toMatchObject({ hubName: 'Demo' });
    expect(session).toMatchObject({
      leaseId: 'test-lease',
      uncertainActions: [
        { id: 'op', summary: '', payload: { machineId: 'm', terminal: 't' } },
        { id: 'review', payload: { approvalId: 'q' } },
        { id: 'aged', reviewOnly: 'expired', summary: '', payload: {}, targetId: '' },
      ],
    });
    expect(JSON.stringify([pair, session])).not.toContain('private-');
  });

  it('two IndexedDB connections merge pairing changes, guard reviews, and reject forged account namespaces', async () => {
    const fake = createTransactionalIdb();
    vi.stubGlobal('indexedDB', fake.indexedDB);
    vi.stubGlobal('IDBKeyRange', fake.IDBKeyRange);
    const open = () => new MobileNamespaceStore(new BrowserIndexedDbDriver('pairing-test'));
    const page = open();
    const worker = open();
    try {
      const record = await page.savePairing({
        accountId: 'test',
        hubId: 'hub',
        hubName: 'First',
        deviceId: 'device',
        deviceName: 'phone',
        hubPubkey: 'key',
        directEndpoints: [],
        pushRoutingId: 'old',
        pushPubkey: 'push',
        pairedAt: 123,
        revoked: false,
      });
      const observed = await worker.getPairing('test', 'hub');
      await Promise.all([page.renamePairing('test', 'hub', { customName: 'Mine' }, record), worker.changePushRoute(observed!, 'new')]);
      const latest = await page.getPairing('test', 'hub');
      await page.savePairing({ ...record, hubName: 'Replacement' });
      const replaced = await worker.changePushRoute(observed!, 'late');
      const current = await page.getPairing('test', 'hub');
      const sentAt = Date.now();
      const action = (id: string) => ({
        id,
        kind: 'chat' as const,
        targetId: 'c',
        summary: id,
        payload: { machineId: 'm', chatId: 'c', text: id },
        sentAt,
        disconnectedAt: sentAt,
      });
      const old = action('old');
      await page.updateSession(current!, { added: [old], removed: [] });
      await Promise.all([
        page.updateSession(current!, { added: [action('first')], removed: ['old'] }),
        worker.updateSession(current!, { added: [action('second')], removed: [] }),
        worker.updateSession(current!, { transport: 'wss', connectedAt: 15, leaseExpiresAt: null }),
      ]);
      const combined = await worker.getSession('test', 'hub');
      const reservations = await Promise.all([
        page.reserveReview(current!, action('first')),
        worker.reserveReview(current!, action('first')),
      ]);
      const pending = await page.getSession('test', 'hub');
      await reservations.find(Boolean)?.settle();
      const remaining = await page.getSession('test', 'hub');
      const renewed = await page.savePairing({ ...current! });
      const retired = await worker.getSession('test', 'hub', renewed);
      const priorRead = await worker.getSession('test', 'hub', current!);
      const lateRetry = await worker.reserveReview(renewed, action('second'));
      const staleRemoval = await worker.purgeHubNamespace(observed!);
      const kept = await worker.getPairing('test', 'hub');
      await page.purgeHubNamespace(renewed);
      await worker.updateSession(current!, { added: [], removed: [] });
      const session = await page.getSession('test', 'hub');
      const removed = await worker.changePushRoute(current!, 'later');
      const other = await page.savePairing({ ...record, accountId: 'another' });
      const bad = await page.savePairing({ ...record, hubId: 'bad' });
      await page.updateSession(bad, { added: [], removed: [] });
      const driver = new BrowserIndexedDbDriver('pairing-test');
      let accountSafe = false;
      try {
        await driver.put('pairings', bad.nsKey, { ...bad, nsKey: other.nsKey });
        try {
          await worker.purgeAccount('test');
        } catch {
          accountSafe = true;
        }
        accountSafe = accountSafe && !!(await page.getSession('test', 'bad')) && !!(await page.getPairing('another', 'hub'));
        await driver.put('pairings', bad.nsKey, bad);
        await worker.purgeAccount('test');
        accountSafe = accountSafe && !(await page.getSession('test', 'bad')) && !!(await page.getPairing('another', 'hub'));
      } finally {
        driver.close();
      }

      expect({
        latest,
        name: current?.hubName,
        accountSafe,
        previousRead: !!priorRead,
        previousReplay: !!lateRetry,
        retired,
        queue: combined?.uncertainActions.map((item) => item.id).sort(),
        connectedAt: combined?.lastConnectedAt,
        retries: reservations.filter(Boolean).length,
        reviewOnly: pending?.uncertainActions.filter((item) => item.reviewOnly).length,
        remaining: remaining?.uncertainActions.map((item) => item.id),
        changed: !!replaced || !!removed || !!staleRemoval || !!session || kept?.hubName !== 'Replacement',
        restored: !!(await page.getPairing('test', 'hub')),
      }).toMatchObject({
        latest: { customName: 'Mine', pushRoutingId: 'new' },
        name: 'Replacement',
        accountSafe: true,
        previousRead: false,
        previousReplay: false,
        retired: { lastConnectedAt: null, uncertainActions: [{ id: 'second', summary: '', payload: {}, reviewOnly: 'previous_pairing' }] },
        queue: ['first', 'second'],
        connectedAt: 15,
        retries: 1,
        reviewOnly: 1,
        remaining: ['second'],
        changed: false,
        restored: false,
      });
    } finally {
      page.close();
      worker.close();
    }
  });
});

it('reconciles a queue receipt that beats review hydration and removes only the matching durable prompt', async () => {
  const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
  const owner = await store.savePairing(sample);
  const target = { machineId: 'm', chatId: 'chat' };
  const row = (id: string) => ({
    id,
    kind: 'chat' as const,
    targetId: 'chat',
    summary: '',
    payload: { ...target, clientId: id, text: 'same' },
    sentAt: Date.now(),
    disconnectedAt: Date.now(),
  });
  const items = [row('first'), row('second')];
  await persistUncertainActions(store, owner, items, []);
  let write: Promise<ReadonlySet<string>> | undefined;
  const client = new MobileOpsClient({
    persistReviews: (items, previous) => (write = persistUncertainActions(store, owner, items, previous)),
  });
  const finish = client.beginReviewLoad();
  const link = createFakeLink();
  client.attachLink(link.link);
  link.emit({
    v: 1,
    event: 'chat.attached',
    data: { ...target, queued: [{ t: 'queued', message: 'q1', state: 'queued', clientId: 'second' }] },
  });
  expect(finish(items)?.map((r) => r.id)).toEqual(['first']);
  await write;
  const saved = await store.getSession(owner.accountId, owner.hubId, owner);
  expect(saved?.uncertainActions.map((r) => r.id)).toEqual(['first']);
  expect(link.sent).toEqual([]);
});
