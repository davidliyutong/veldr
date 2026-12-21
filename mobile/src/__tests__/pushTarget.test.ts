// Where a Hub sends the phone's lock-screen notifications: the phone reports
// the routing id of its Web Push subscription (and the push key it paired
// with) to a real Hub over its own session after subscribing, clears it after
// unsubscribing, and the Service Worker renews a subscription the browser
// replaced (`pushsubscriptionchange`); a pairing forgotten on the phone
// (Remove, Sign out) has its Hub told, its Cloud registration ended (or kept
// to be ended later) and the browser's subscription ended once none needs it.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudApiError, MobileCloudClient } from '../auth/cloudClient.ts';
import { HubOpsLink, MobileOpsClient } from '../ops/index.ts';
import {
  PENDING_DAYS,
  PENDING_MAX,
  clearHubTarget,
  forgetAccountPush,
  forgetPairingPush,
  renewPushSubscription,
  reportPushTarget,
  retryPendingUnregistrations,
  subscribeWebPush,
  unsubscribeWebPush,
  type PushSubscriptionApi,
} from '../push/index.ts';
import {
  LOCAL_ACCOUNT_ID,
  MemoryIndexedDbDriver,
  MobileNamespaceStore,
  generateMobileDeviceKeyBundle,
  generateScopedPushKey,
  type HubPairingRecord,
} from '../storage/index.ts';
import { hubRig as makeHubRig, type Cleanups } from './hubRig.ts';

const cleanups: Cleanups = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const pairingOf = (o: Partial<HubPairingRecord> & Pick<HubPairingRecord, 'accountId' | 'hubId'>): Omit<HubPairingRecord, 'nsKey'> => ({
  hubName: 'Lab Hub',
  hubPubkey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  deviceId: 'dev_cloud_1',
  deviceName: 'iPhone',
  directEndpoints: [],
  pushRoutingId: null,
  pushPubkey: null,
  pairedAt: 1000,
  revoked: false,
  ...o,
});

/** A browser subscription with valid-looking keys. */
const browserSub = (endpoint: string) => {
  const p256dh = new Uint8Array(65);
  p256dh[0] = 0x04;
  const auth = new Uint8Array(16).fill(7);
  let unsubscribed = false;
  return {
    endpoint,
    getKey: (name: 'p256dh' | 'auth') => (name === 'p256dh' ? p256dh.buffer : auth.buffer),
    unsubscribe: async () => (unsubscribed = true),
    get unsubscribed() {
      return unsubscribed;
    },
  };
};

/** A Cloud that hands out a routing id per (device, endpoint), as cloud/src/core/push.ts does. */
function fakeCloud() {
  const registered: Array<{ deviceId: string; hubId?: string | null; endpoint: string }> = [];
  const unregistered: string[] = [];
  const ids = new Map<string, string>();
  const api: PushSubscriptionApi = {
    async registerPushSubscription(input) {
      registered.push({ deviceId: input.deviceId, hubId: input.hubId, endpoint: input.endpoint });
      const key = `${input.deviceId} ${input.endpoint}`;
      if (!ids.has(key)) ids.set(key, `rt_${ids.size + 1}`);
      return { routingId: ids.get(key)! };
    },
    async unregisterPushSubscription(routingId) {
      unregistered.push(routingId);
    },
  };
  return { api, registered, unregistered };
}

describe('the push target a Hub keeps of the phone', () => {
  it('is reported after subscribing and cleared after unsubscribing, over the phone’s own session only', async () => {
    const rig = makeHubRig(cleanups);
    const keys = await generateMobileDeviceKeyBundle('acc_1');
    const pushKey = await generateScopedPushKey('push_1', 'acc_1', rig.identity.hubId);
    // The Hub kept the push key the phone's Cloud pairing carried.
    const device = rig.devices.register({ pubkey: keys.noisePublicKeyRaw, name: 'Phone', user: 'owner', deviceClass: 'mobile' });
    rig.devices.setPushKey(device.id, pushKey.publicKeyB64Url);
    // Another phone of the Hub, whose record the first must not touch.
    const other = rig.devices.register({
      pubkey: (await generateMobileDeviceKeyBundle('acc_2')).noisePublicKeyRaw,
      name: 'Other',
      deviceClass: 'mobile',
    });
    rig.devices.setPushKey(other.id, (await generateScopedPushKey('push_2', 'acc_2', rig.identity.hubId)).publicKeyB64Url);
    rig.devices.setPushRoute(other.id, 'rt_other');

    const session = await rig.connect(keys);
    const ops = new MobileOpsClient();
    ops.attachLink(new HubOpsLink(session, { hubId: rig.identity.hubId }));

    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    await store.savePairing(pairingOf({ accountId: 'acc_1', hubId: rig.identity.hubId, pushPubkey: pushKey.publicKeyB64Url }));
    const requests: Array<{ method: string; url: string }> = [];
    const cloud = new MobileCloudClient({
      baseUrl: 'https://api.example.test',
      fetchImpl: async (input, init) => {
        requests.push({ method: init?.method ?? 'GET', url: String(input) });
        if (init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              subscription: {
                routingId: 'rt_phone',
                accountId: 'acc_1',
                deviceId: 'dev_cloud_1',
                hubId: rig.identity.hubId,
                endpoint: 'https://push.example/1',
                disabledAt: null,
              },
            }),
            {
              status: 201,
            },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    const sub = browserSub('https://push.example/1');
    const registration = async () => ({ pushManager: { getSubscription: async () => sub, subscribe: async () => sub } });

    await subscribeWebPush({
      cloud,
      store,
      accountId: 'acc_1',
      hubId: rig.identity.hubId,
      deviceId: 'dev_cloud_1',
      vapidPublicKey: 'BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      requestPermission: async () => 'granted',
      getRegistration: registration,
    });
    expect(await reportPushTarget(ops, (await store.getPairing('acc_1', rig.identity.hubId))!)).toBe(true);
    expect(rig.devices.pushOf(device.id)).toMatchObject({ routingId: 'rt_phone', enabled: true });
    expect(
      rig.devices
        .pushTargets()
        .map((t) => t.routingId)
        .sort(),
    ).toEqual(['rt_other', 'rt_phone']);

    await unsubscribeWebPush({
      cloud,
      store,
      accountId: 'acc_1',
      hubId: rig.identity.hubId,
      routingId: 'rt_phone',
      getRegistration: registration,
    });
    expect(sub.unsubscribed).toBe(true);
    await reportPushTarget(ops, (await store.getPairing('acc_1', rig.identity.hubId))!);
    expect(rig.devices.pushOf(device.id)).toMatchObject({ routingId: null, enabled: false });
    expect(rig.devices.pushOf(other.id)).toMatchObject({ routingId: 'rt_other', enabled: true });
    expect(requests.map((r) => r.method)).toEqual(['POST', 'DELETE']);

    // A key other than the one it paired with is refused by the Hub.
    const wrong = {
      ...(await store.getPairing('acc_1', rig.identity.hubId))!,
      pushRoutingId: 'rt_x',
      pushPubkey: (await generateScopedPushKey('p', 'a', 'h')).publicKeyB64Url,
    };
    await expect(reportPushTarget(ops, wrong)).rejects.toMatchObject({ code: 'push_key_mismatch' });

    // A pairing made directly with a Hub has no notifications: nothing is sent.
    const invoked: string[] = [];
    const spy = { invoke: (op: 'push.setTarget' | 'push.clearTarget') => (invoked.push(op), { promise: Promise.resolve({ ok: true }) }) };
    expect(await reportPushTarget(spy, { ...wrong, accountId: LOCAL_ACCOUNT_ID, nsKey: '' })).toBe(false);
    expect(invoked).toEqual([]);
  });

  it.each(['rename', 'remove', 'replace', 'signout'] as const)(
    'merges a delayed renewal with %s without reviving an old pairing',
    async (change) => {
      const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
      const cloud = fakeCloud();
      const original = await store.savePairing(pairingOf({ accountId: 'acc_1', hubId: 'hub_a', pushRoutingId: 'old' }));
      const count = await renewPushSubscription({
        store,
        cloud: cloud.api,
        subscription: async () => {
          if (change === 'rename') await store.renamePairing('acc_1', 'hub_a', { customName: 'New name' });
          if (change === 'remove') await store.purgeHubNamespace(original);
          if (change === 'replace') await store.savePairing({ ...original, hubName: 'Paired again' });
          if (change === 'signout') await forgetAccountPush({ store, cloud: cloud.api, accountId: 'acc_1' });
          return browserSub('https://push.example/new');
        },
      });
      const saved = await store.getPairing('acc_1', 'hub_a');
      if (change === 'rename') expect(saved).toMatchObject({ customName: 'New name', pushRoutingId: 'rt_1' });
      if (change === 'remove') expect(saved).toBeUndefined();
      if (change === 'replace') {
        expect(saved).toMatchObject({ hubName: 'Paired again', pushRoutingId: 'old' });
        expect(cloud.unregistered).not.toContain('old');
      }
      if (change === 'signout') expect(saved?.pushRoutingId).toBeNull();
      expect(count).toBe(change === 'rename' ? 1 : 0);
      if (change !== 'rename' && cloud.registered.length) expect(cloud.unregistered).toContain('rt_1');
    },
  );

  it('does not enable notifications after sign-out while waiting for a first registration', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const initial = await store.savePairing(pairingOf({ accountId: 'a', hubId: 'h' }));
    const sub = browserSub('https://push.example/new');
    const requests: string[] = [];
    const cloud = new MobileCloudClient({
      baseUrl: 'https://api.example.test',
      fetchImpl: async (_input, init) => {
        requests.push(init?.method ?? 'GET');
        if (init?.method === 'POST') {
          await forgetAccountPush({ store, cloud: null, accountId: 'a' });
          return Response.json({
            subscription: {
              routingId: 'late',
              accountId: 'a',
              deviceId: initial.deviceId,
              hubId: 'h',
              endpoint: sub.endpoint,
              disabledAt: null,
            },
          });
        }
        return Response.json({ ok: true });
      },
    });
    await expect(
      subscribeWebPush({
        cloud,
        store,
        accountId: 'a',
        hubId: 'h',
        deviceId: initial.deviceId,
        vapidPublicKey: 'unused',
        requestPermission: async () => 'granted',
        getRegistration: async () => ({ pushManager: { getSubscription: async () => sub, subscribe: async () => sub } }),
      }),
    ).rejects.toThrow('push_pairing_changed');
    expect(requests).toEqual(['POST', 'DELETE']);
    expect((await store.getPairing('a', 'h'))?.pushRoutingId).toBeNull();
  });

  it('keeps a new routing generation even if the routing id is reused and an old result arrives', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const initial = await store.savePairing(pairingOf({ accountId: 'a', hubId: 'h', pushRoutingId: 'old' }));
    const first = await store.changePushRoute(initial, null);
    const latest = await store.changePushRoute(first!, 'old');
    expect(await store.changePushRoute(initial, 'stale')).toBeUndefined();
    expect(await store.getPairing('a', 'h')).toEqual(latest);
    await store.savePairing({ ...latest!, hubName: 'Another pairing' });
    expect(await store.renamePairing('a', 'h', { customName: 'stale' }, latest)).toBeUndefined();
  });

  it('keeps independent name changes made by two readers', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    await store.savePairing(pairingOf({ accountId: 'a', hubId: 'h' }));
    await Promise.all([store.renamePairing('a', 'h', { customName: 'Mine' }), store.renamePairing('a', 'h', { hubName: 'Current' })]);
    expect(await store.getPairing('a', 'h')).toMatchObject({ customName: 'Mine', hubName: 'Current' });
  });

  it('keeps removals queued while a previous retry is waiting for the Cloud', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const gone = pairingOf({ accountId: 'a', hubId: 'h', pushRoutingId: 'first' }) as HubPairingRecord;
    const defer = (id: string) => forgetPairingPush({ store, cloud: null, pairing: { ...gone, pushRoutingId: id }, hubTold: false });
    await defer('first');
    const cloud = fakeCloud();
    cloud.api.unregisterPushSubscription = async () => {
      await Promise.all([defer('second'), defer('third')]);
    };
    await retryPendingUnregistrations({ store, cloud: cloud.api, accountId: 'a' });
    expect((await store.getPendingPushUnregistrations()).map((row) => row.routingId).sort()).toEqual(['second', 'third']);
  });

  it('is renewed with the Cloud when the browser replaces the subscription, and dropped when it cannot', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    await store.savePairing(
      pairingOf({ accountId: 'acc_1', hubId: 'hub_a', deviceId: 'dev_a', pushRoutingId: 'rt_old_a', pushPubkey: 'k' }),
    );
    await store.savePairing(
      pairingOf({ accountId: 'acc_1', hubId: 'hub_b', deviceId: 'dev_b', pushRoutingId: 'rt_old_b', pushPubkey: 'k' }),
    );
    // Notifications off, and a direct pairing: left as they are.
    await store.savePairing(pairingOf({ accountId: 'acc_1', hubId: 'hub_c', deviceId: 'dev_c' }));
    await store.savePairing(pairingOf({ accountId: LOCAL_ACCOUNT_ID, hubId: 'hub_d', deviceId: 'dev_d', pushRoutingId: 'rt_direct' }));

    const cloud = fakeCloud();
    expect(await renewPushSubscription({ store, cloud: cloud.api, subscription: async () => browserSub('https://push.example/new') })).toBe(
      2,
    );
    expect(cloud.registered).toEqual([
      { deviceId: 'dev_a', hubId: 'hub_a', endpoint: 'https://push.example/new' },
      { deviceId: 'dev_b', hubId: 'hub_b', endpoint: 'https://push.example/new' },
    ]);
    expect(cloud.unregistered.sort()).toEqual(['rt_old_a', 'rt_old_b']);
    expect((await store.getPairing('acc_1', 'hub_a'))?.pushRoutingId).toBe('rt_1');
    expect((await store.getPairing('acc_1', 'hub_b'))?.pushRoutingId).toBe('rt_2');
    expect((await store.getPairing('acc_1', 'hub_c'))?.pushRoutingId).toBeNull();
    expect((await store.getPairing(LOCAL_ACCOUNT_ID, 'hub_d'))?.pushRoutingId).toBe('rt_direct');

    // No replacement (the permission was withdrawn): notifications are off, and the Cloud ends the old
    // registrations (a Hub that still posts to one is refused and disables it).
    expect(await renewPushSubscription({ store, cloud: cloud.api, subscription: async () => null })).toBe(0);
    expect((await store.getPairing('acc_1', 'hub_a'))?.pushRoutingId).toBeNull();
    expect((await store.getPairing('acc_1', 'hub_b'))?.pushRoutingId).toBeNull();
    expect(cloud.unregistered.sort()).toEqual(['rt_1', 'rt_2', 'rt_old_a', 'rt_old_b']);
  });
});

describe('a pairing forgotten on the phone (Remove, Sign out)', () => {
  const day = 86_400_000;

  /** A fake Cloud whose unregistering fails (unreachable) or answers 404 (gone already) on demand. */
  function flakyCloud() {
    const base = fakeCloud();
    let mode: 'ok' | 'offline' | 'gone' = 'ok';
    const api: PushSubscriptionApi = {
      registerPushSubscription: base.api.registerPushSubscription,
      async unregisterPushSubscription(routingId) {
        if (mode === 'offline') throw new TypeError('Failed to fetch');
        if (mode === 'gone') throw new CloudApiError(404, 'push_subscription_not_found');
        await base.api.unregisterPushSubscription(routingId);
      },
    };
    return { ...base, api, set: (m: typeof mode) => (mode = m) };
  }

  it('tells the connected Hub, ends the Cloud registration, and ends the browser subscription once none needs it', async () => {
    const rig = makeHubRig(cleanups);
    const keys = await generateMobileDeviceKeyBundle('acc_1');
    const pushKey = await generateScopedPushKey('push_1', 'acc_1', rig.identity.hubId);
    const device = rig.devices.register({ pubkey: keys.noisePublicKeyRaw, name: 'Phone', user: 'owner', deviceClass: 'mobile' });
    rig.devices.setPushKey(device.id, pushKey.publicKeyB64Url);
    const ops = new MobileOpsClient();
    ops.attachLink(new HubOpsLink(await rig.connect(keys), { hubId: rig.identity.hubId }));

    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const pairing = await store.savePairing(
      pairingOf({ accountId: 'acc_1', hubId: rig.identity.hubId, pushRoutingId: 'rt_phone', pushPubkey: pushKey.publicKeyB64Url }),
    );
    await reportPushTarget(ops, pairing);
    expect(rig.devices.pushOf(device.id)).toMatchObject({ routingId: 'rt_phone', enabled: true });
    // A direct pairing has no routing id: it keeps no subscription alive.
    await store.savePairing(pairingOf({ accountId: LOCAL_ACCOUNT_ID, hubId: 'hub_direct', pushRoutingId: 'rt_direct' }));

    expect(await clearHubTarget(ops)).toBe(true);
    expect(rig.devices.pushOf(device.id)).toMatchObject({ routingId: null, enabled: false });

    await store.purgeHubNamespace(pairing);
    const cloud = fakeCloud();
    let released = 0;
    const outcome = await forgetPairingPush({ store, cloud: cloud.api, pairing, hubTold: true, release: async () => void released++ });
    expect(outcome).toBe('unregistered');
    expect(cloud.unregistered).toEqual(['rt_phone']);
    expect(released).toBe(1);
    expect(await store.getPendingPushUnregistrations()).toEqual([]);
  });

  it('gives up on a Hub that does not answer in time', async () => {
    vi.useFakeTimers();
    const silent = { invoke: () => ({ promise: new Promise<{ ok: boolean }>(() => {}) }) };
    const pending = clearHubTarget(silent, 20);
    await vi.advanceTimersByTimeAsync(20);
    expect(await pending).toBe(false);
    expect(await clearHubTarget({ invoke: () => ({ promise: Promise.resolve({ ok: false, error: 'x' }) }) })).toBe(false);
    expect(await clearHubTarget(null)).toBe(false);
  });

  it('keeps a registration the Cloud could not end, ends it at the next sign-in, and bounds what it keeps', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    // Another account's pairing still has notifications on: the browser subscription stays.
    await store.savePairing(pairingOf({ accountId: 'acc_2', hubId: 'hub_b', deviceId: 'dev_2', pushRoutingId: 'rt_b' }));
    const gone = pairingOf({ accountId: 'acc_1', hubId: 'hub_a', pushRoutingId: 'rt_a' }) as HubPairingRecord;
    const cloud = flakyCloud();
    cloud.set('offline');
    let released = 0;
    const release = async () => void released++;
    expect(await forgetPairingPush({ store, cloud: cloud.api, pairing: gone, hubTold: false, release, now: () => 10 * day })).toBe(
      'pending',
    );
    // Signed out: nothing can be asked, kept too.
    const gone2 = { ...gone, hubId: 'hub_c', pushRoutingId: 'rt_c' };
    expect(await forgetPairingPush({ store, cloud: null, pairing: gone2, hubTold: false, release, now: () => 11 * day })).toBe('pending');
    expect(released).toBe(0);
    expect((await store.getPendingPushUnregistrations()).map((e) => e.routingId)).toEqual(['rt_a', 'rt_c']);

    // Still unreachable: kept. Another account's are not this account's to end.
    expect(await retryPendingUnregistrations({ store, cloud: cloud.api, accountId: 'acc_1', now: () => 12 * day })).toBe(2);
    expect(await retryPendingUnregistrations({ store, cloud: cloud.api, accountId: 'acc_2', now: () => 12 * day })).toBe(2);
    // The user switched notifications on again meanwhile (the same routing id): no longer to be ended.
    await store.savePairing(pairingOf({ accountId: 'acc_1', hubId: 'hub_e', pushRoutingId: 'rt_c' }));
    cloud.set('ok');
    expect(await retryPendingUnregistrations({ store, cloud: cloud.api, accountId: 'acc_1', now: () => 12 * day })).toBe(0);
    expect(cloud.unregistered).toEqual(['rt_a']);
    expect(await store.getPendingPushUnregistrations()).toEqual([]);

    // A registration the Cloud no longer has counts as ended.
    cloud.set('gone');
    expect(await forgetPairingPush({ store, cloud: cloud.api, pairing: gone, hubTold: false, now: () => 13 * day })).toBe('unregistered');

    // At most PENDING_MAX are kept, each at most PENDING_DAYS.
    cloud.set('offline');
    for (let i = 0; i < PENDING_MAX + 4; i++) {
      await forgetPairingPush({
        store,
        cloud: cloud.api,
        pairing: { ...gone, pushRoutingId: `rt_${i}` },
        hubTold: false,
        now: () => 20 * day,
      });
    }
    const kept = await store.getPendingPushUnregistrations();
    expect(kept).toHaveLength(PENDING_MAX);
    expect(kept[0]!.routingId).toBe('rt_4');
    cloud.set('ok');
    expect(await retryPendingUnregistrations({ store, cloud: cloud.api, accountId: 'acc_1', now: () => (20 + PENDING_DAYS) * day })).toBe(
      0,
    );
    expect(cloud.unregistered).toEqual(['rt_a']);
  });

  it('leaves a routing id the account’s other Hubs share once its Hub was told, else takes it from them', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    // Every pairing of one account is one Cloud device: its Hubs share the routing id.
    await store.savePairing(pairingOf({ accountId: 'acc_1', hubId: 'hub_b', pushRoutingId: 'rt_shared', pushPubkey: 'k' }));
    const gone = pairingOf({ accountId: 'acc_1', hubId: 'hub_a', pushRoutingId: 'rt_shared' }) as HubPairingRecord;
    const cloud = fakeCloud();
    let rotated = 0;
    const rotate = async () => (rotated++, browserSub('https://push.example/rotated'));
    let released = 0;
    const release = async () => void released++;

    // The Hub cleared its target: the Cloud keeps the registration for the other Hub.
    expect(await forgetPairingPush({ store, cloud: cloud.api, pairing: gone, hubTold: true, rotate, release })).toBe('kept');
    expect(cloud.unregistered).toEqual([]);
    expect(rotated + released).toBe(0);

    // Not told: a new subscription for the others, the old registration ended, so the Hub is refused.
    expect(await forgetPairingPush({ store, cloud: cloud.api, pairing: gone, hubTold: false, rotate, release })).toBe('rotated');
    expect(rotated).toBe(1);
    expect(cloud.registered).toEqual([{ deviceId: 'dev_cloud_1', hubId: 'hub_b', endpoint: 'https://push.example/rotated' }]);
    expect(cloud.unregistered).toEqual(['rt_shared']);
    expect((await store.getPairing('acc_1', 'hub_b'))?.pushRoutingId).toBe('rt_1');
    expect(released).toBe(0);
  });

  it('signing out ends the account’s notifications and keeps the other accounts’', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    await store.savePairing(pairingOf({ accountId: 'acc_1', hubId: 'hub_a', pushRoutingId: 'rt_1' }));
    await store.savePairing(pairingOf({ accountId: 'acc_1', hubId: 'hub_b', pushRoutingId: 'rt_1' }));
    await store.savePairing(pairingOf({ accountId: 'acc_1', hubId: 'hub_c' }));
    const cloud = fakeCloud();
    let released = 0;
    const release = async () => void released++;
    expect(await forgetAccountPush({ store, cloud: cloud.api, accountId: 'acc_1', release })).toBe(0);
    expect(cloud.unregistered).toEqual(['rt_1']);
    expect((await store.listPairingsForAccount('acc_1')).map((p) => p.pushRoutingId)).toEqual([null, null, null]);
    expect(released).toBe(1);

    // Another account keeps its own: the browser subscription stays; an unreachable Cloud is retried later.
    await store.savePairing(pairingOf({ accountId: 'acc_1', hubId: 'hub_a', pushRoutingId: 'rt_2' }));
    await store.savePairing(pairingOf({ accountId: 'acc_2', hubId: 'hub_x', deviceId: 'dev_2', pushRoutingId: 'rt_x' }));
    const flaky = flakyCloud();
    flaky.set('offline');
    expect(await forgetAccountPush({ store, cloud: flaky.api, accountId: 'acc_1', release })).toBe(1);
    expect((await store.getPendingPushUnregistrations()).map((e) => e.routingId)).toEqual(['rt_2']);
    expect((await store.getPairing('acc_2', 'hub_x'))?.pushRoutingId).toBe('rt_x');
    expect(released).toBe(1);
  });
});
