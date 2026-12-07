// Where a Hub sends the phone's lock-screen notifications: the phone reports
// the routing id of its Web Push subscription (and the push key it paired
// with) to a real Hub over its own session after subscribing, clears it after
// unsubscribing, and the Service Worker renews a subscription the browser
// replaced (`pushsubscriptionchange`).
import { afterEach, describe, expect, it } from 'vitest';
import { MobileCloudClient } from '../auth/cloudClient.ts';
import { HubOpsLink, MobileOpsClient } from '../ops/index.ts';
import { renewPushSubscription, reportPushTarget, subscribeWebPush, unsubscribeWebPush, type PushSubscriptionApi } from '../push/index.ts';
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
