// Where a Hub sends this phone's lock-screen notifications
// (docs/features/53-mobile-pwa.md#notifications): the Hub of a Cloud pairing
// posts them, encrypted to the pairing's push key, to the relay of the Cloud,
// which delivers them to the routing id of the phone's Web Push subscription.
// The phone tells each Hub that routing id (and the push key it paired with)
// over its own session, when notifications are switched on or off and on
// each connection while they are on; a pairing made directly with a Hub has
// no notifications.
//
// Loaded by the Service Worker too: no DOM-only imports.

import { base64UrlEncode } from '../../../backend/shared/push/hpke.ts';
import { LOCAL_ACCOUNT_ID, type HubPairingRecord, type MobileNamespaceStore } from '../storage/idb.ts';

/** Carries the push target operations to the connected Hub (MobileOpsClient). */
export interface PushTargetOps {
  invoke(
    op: 'push.setTarget' | 'push.clearTarget',
    params?: Record<string, unknown>,
  ): { readonly promise: Promise<{ readonly ok: boolean; readonly error?: string }> };
}

/** The Hub refused to keep the phone's push target (its code: `push_key_mismatch`, `push_unavailable`, …). */
export class PushTargetError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`push target refused: ${code}`);
    this.name = 'PushTargetError';
    this.code = code;
  }
}

/**
 * Tells the connected Hub of pairing where its notifications reach this phone,
 * or that they reach it no more. False for a direct pairing, which has none.
 * Rejects with PushTargetError when the Hub refuses (a Hub of an earlier
 * release has no such route), or as the operation does when the session ends.
 */
export async function reportPushTarget(ops: PushTargetOps, pairing: HubPairingRecord): Promise<boolean> {
  if (pairing.accountId === LOCAL_ACCOUNT_ID) return false;
  const { promise } =
    pairing.pushRoutingId && pairing.pushPubkey
      ? ops.invoke('push.setTarget', { routingId: pairing.pushRoutingId, pushPubkey: pairing.pushPubkey })
      : ops.invoke('push.clearTarget', {});
  const reply = await promise;
  if (!reply.ok) throw new PushTargetError(reply.error ?? 'failed');
  return true;
}

/** The Cloud's Web Push subscription API (MobileCloudClient). */
export interface PushSubscriptionApi {
  registerPushSubscription(input: {
    readonly deviceId: string;
    readonly hubId?: string | null;
    readonly endpoint: string;
    readonly keys: { readonly p256dh: string; readonly auth: string };
  }): Promise<{ readonly routingId: string }>;
  unregisterPushSubscription(routingId: string): Promise<void>;
}

/** A browser PushSubscription, as far as it is read here. */
export interface PushSubscriptionKeys {
  readonly endpoint: string;
  getKey(name: 'p256dh' | 'auth'): ArrayBuffer | null;
}

/**
 * The browser replaced or ended the phone's Web Push subscription (the
 * Service Worker's `pushsubscriptionchange`): registers its replacement with
 * the Cloud for each Cloud pairing whose notifications were on, and keeps the
 * new routing id, which the phone reports to the Hub when it next connects. A
 * pairing whose subscription cannot be renewed (no replacement: permission
 * withdrawn) loses its routing id: notifications show as off. The old
 * registration is ended with the Cloud in both cases. Returns the pairings
 * renewed.
 */
export async function renewPushSubscription(input: {
  readonly store: MobileNamespaceStore;
  readonly cloud: PushSubscriptionApi | null;
  /** The new subscription, or how to make one when the browser gave none. */
  readonly subscription: () => Promise<PushSubscriptionKeys | null>;
}): Promise<number> {
  const pairings = (await input.store.listAllPairings()).filter((p) => p.accountId !== LOCAL_ACCOUNT_ID && p.pushRoutingId && !p.revoked);
  if (pairings.length === 0) return 0;
  let sub: PushSubscriptionKeys | null = null;
  try {
    sub = input.cloud ? await input.subscription() : null;
  } catch {
    sub = null;
  }
  const p256dh = sub?.getKey('p256dh');
  const auth = sub?.getKey('auth');
  let renewed = 0;
  const retire = new Set<string>();
  for (const pairing of pairings) {
    let routingId: string | null = null;
    if (sub && p256dh && auth && input.cloud) {
      try {
        const registered = await input.cloud.registerPushSubscription({
          deviceId: pairing.deviceId,
          hubId: pairing.hubId,
          endpoint: sub.endpoint,
          keys: { p256dh: base64UrlEncode(new Uint8Array(p256dh)), auth: base64UrlEncode(new Uint8Array(auth)) },
        });
        routingId = registered.routingId;
      } catch {
        routingId = null;
      }
    }
    const saved = await input.store.changePushRoute(pairing, routingId);
    if (saved) {
      if (routingId !== pairing.pushRoutingId) retire.add(pairing.pushRoutingId!);
      if (routingId) renewed++;
    } else if (routingId) retire.add(routingId);
  }
  // Registrations may be shared across hubs. Settle every local write
  // before retiring superseded routes or an unused late registration.
  if (input.cloud) await retireUnusedRoutes(input.store, input.cloud, retire);
  return renewed;
}

export async function retireUnusedRoutes(store: MobileNamespaceStore, cloud: PushSubscriptionApi, ids: ReadonlySet<string>) {
  if (!ids.size) return;
  const used = new Set((await store.listAllPairings()).map((p) => p.pushRoutingId));
  for (const id of ids) if (!used.has(id)) await cloud.unregisterPushSubscription(id).catch(() => {});
}
