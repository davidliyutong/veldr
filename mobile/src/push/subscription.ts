// Permission-gated Web Push subscription manager for iOS/iPadOS 16.4+ Home Screen
// PWAs and Android Chrome (PLAN.md §8.4).

import { base64UrlDecode, base64UrlEncode } from '../../../backend/shared/push/hpke.ts';
import type { CloudPushSubscription, MobileCloudClient } from '../auth/cloudClient.ts';
import { samePairing, type HubPairingRecord, type MobileNamespaceStore } from '../storage/idb.ts';
import { retireUnusedRoutes } from './hubTarget.ts';

export type PushSupportState = 'ready' | 'needs_ios_homescreen' | 'permission_denied' | 'unsupported';

export interface PushEnvironment {
  readonly userAgent: string;
  readonly standalone: boolean;
  readonly hasServiceWorker: boolean;
  readonly hasPushManager: boolean;
  readonly hasNotification: boolean;
  readonly notificationPermission: NotificationPermission | 'unsupported';
}

export function detectPushEnvironment(): PushEnvironment {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const navStandalone = typeof navigator !== 'undefined' && Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
  const mediaStandalone =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(display-mode: standalone)').matches
      : false;
  const hasServiceWorker = typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
  const hasPushManager = typeof window !== 'undefined' && 'PushManager' in window;
  const hasNotification = typeof Notification !== 'undefined';

  return {
    userAgent: ua,
    standalone: navStandalone || mediaStandalone,
    hasServiceWorker,
    hasPushManager,
    hasNotification,
    notificationPermission: hasNotification ? Notification.permission : 'unsupported',
  };
}

/** Evaluates whether Web Push can be subscribed on this device (including iOS/iPadOS 16.4+ PWA check). */
export function evaluatePushSupport(env: PushEnvironment = detectPushEnvironment()): PushSupportState {
  const isIos = /iPad|iPhone|iPod/i.test(env.userAgent);
  if (isIos && !env.standalone) {
    return 'needs_ios_homescreen';
  }
  if (!env.hasServiceWorker || !env.hasPushManager || !env.hasNotification) {
    return 'unsupported';
  }
  if (env.notificationPermission === 'denied') {
    return 'permission_denied';
  }
  return 'ready';
}

/** Converts a base64url VAPID public key into the Uint8Array expected by `PushManager.subscribe`. */
export function vapidKeyToApplicationServerKey(vapidPublicKeyB64Url: string): Uint8Array<ArrayBuffer> {
  const raw = base64UrlDecode(vapidPublicKeyB64Url.trim());
  if (raw.byteLength !== 65 || raw[0] !== 0x04) {
    throw new Error('VAPID public key must be a 65-byte uncompressed P-256 point');
  }
  return raw;
}

export interface BrowserPushSubscriptionLike {
  readonly endpoint: string;
  getKey(name: 'p256dh' | 'auth'): ArrayBuffer | null;
  unsubscribe(): Promise<boolean>;
}

export interface ServiceWorkerRegistrationLike {
  readonly pushManager: {
    getSubscription(): Promise<BrowserPushSubscriptionLike | null>;
    subscribe(options: { userVisibleOnly: true; applicationServerKey: Uint8Array<ArrayBuffer> }): Promise<BrowserPushSubscriptionLike>;
  };
}

export interface SubscribeWebPushInput {
  readonly cloud: MobileCloudClient;
  readonly store: MobileNamespaceStore;
  readonly accountId: string;
  readonly pairing?: HubPairingRecord;
  readonly hubId: string;
  readonly deviceId: string;
  readonly vapidPublicKey: string;
  readonly requestPermission?: () => Promise<NotificationPermission>;
  readonly getRegistration?: () => Promise<ServiceWorkerRegistrationLike>;
}

/**
 * Permission-gated Web Push subscription flow:
 *   1. Requests browser Notification permission (explicit user gesture required).
 *   2. Registers/reuses Service Worker `/sw.js` and subscribes `PushManager` with VAPID key.
 *   3. Uploads `{ deviceId, hubId, endpoint, keys: { p256dh, auth } }` to Cloud Worker.
 *   4. Persists the returned opaque `routingId` in the isolated `(accountId, hubId)` pairing record.
 */
export async function subscribeWebPush(input: SubscribeWebPushInput): Promise<CloudPushSubscription> {
  const askPerm =
    input.requestPermission ??
    (async () => {
      if (typeof Notification === 'undefined') return 'denied' as NotificationPermission;
      if (Notification.permission === 'granted') return 'granted' as NotificationPermission;
      return Notification.requestPermission();
    });

  // Request permission within the user gesture and capture the pairing
  // before waiting for the user or the network.
  const [perm, initial] = await Promise.all([askPerm(), input.store.getPairing(input.accountId, input.hubId)]);
  if (perm !== 'granted') {
    throw new Error(`push_permission_${perm}`);
  }

  if (!initial || initial.revoked || initial.deviceId !== input.deviceId || (input.pairing && !samePairing(input.pairing, initial)))
    throw new Error('push_pairing_changed');
  const getReg =
    input.getRegistration ??
    (async () => {
      if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
        throw new Error('service_worker_unavailable');
      }
      const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      return reg as unknown as ServiceWorkerRegistrationLike;
    });

  const reg = await getReg();
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: vapidKeyToApplicationServerKey(input.vapidPublicKey),
    });
  }

  const p256dhBuf = sub.getKey('p256dh');
  const authBuf = sub.getKey('auth');
  if (!p256dhBuf || !authBuf) {
    throw new Error('push_subscription_missing_keys');
  }

  const p256dh = base64UrlEncode(new Uint8Array(p256dhBuf));
  const auth = base64UrlEncode(new Uint8Array(authBuf));

  const registered = await input.cloud.registerPushSubscription({
    deviceId: input.deviceId,
    hubId: input.hubId,
    endpoint: sub.endpoint,
    keys: { p256dh, auth },
  });

  if (!(await input.store.changePushRoute(initial, registered.routingId))) {
    await retireUnusedRoutes(input.store, input.cloud, new Set([registered.routingId]));
    throw new Error('push_pairing_changed');
  }

  return registered;
}

/** The page's Service Worker registration; null where there is none. */
async function pageRegistration(): Promise<ServiceWorkerRegistrationLike | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  const reg = await navigator.serviceWorker.getRegistration('/');
  return (reg as unknown as ServiceWorkerRegistrationLike | undefined) ?? null;
}

/** Ends the browser's Web Push subscription, once no pairing needs it
 * (push/forget.ts): the push service then refuses what is sent to it. */
export async function releaseBrowserSubscription(
  getRegistration: () => Promise<ServiceWorkerRegistrationLike | null> = pageRegistration,
): Promise<void> {
  const reg = await getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  if (sub) await sub.unsubscribe();
}

/** Ends the browser's Web Push subscription and makes a new one, of another
 * endpoint (push/forget.ts); null where there is no Service Worker. */
export async function rotateBrowserSubscription(
  vapidPublicKey: string,
  getRegistration: () => Promise<ServiceWorkerRegistrationLike | null> = pageRegistration,
): Promise<BrowserPushSubscriptionLike | null> {
  const reg = await getRegistration();
  if (!reg) return null;
  const old = await reg.pushManager.getSubscription();
  if (old) await old.unsubscribe();
  return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: vapidKeyToApplicationServerKey(vapidPublicKey) });
}

/** Disables a registered Web Push subscription both locally and on Cloud. */
export async function unsubscribeWebPush(input: {
  readonly cloud: MobileCloudClient;
  readonly store: MobileNamespaceStore;
  readonly accountId: string;
  readonly pairing?: HubPairingRecord;
  readonly hubId: string;
  readonly routingId: string;
  readonly getRegistration?: () => Promise<ServiceWorkerRegistrationLike>;
}): Promise<void> {
  const initial = await input.store.getPairing(input.accountId, input.hubId);
  if (!initial || initial.pushRoutingId !== input.routingId || (input.pairing && !samePairing(input.pairing, initial))) return;
  await input.cloud.unregisterPushSubscription(input.routingId);
  if (!(await input.store.changePushRoute(initial, null))) return;
  if (input.getRegistration && !(await input.store.listAllPairings()).some((p) => p.pushRoutingId)) {
    const reg = await input.getRegistration();
    const sub = await reg.pushManager.getSubscription();
    if (sub) await sub.unsubscribe();
  }
}
