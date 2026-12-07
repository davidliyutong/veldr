/// <reference lib="webworker" />

// Mobile PWA Service Worker (docs/features/53-mobile-pwa.md#notifications):
//   - Receives Web Push events carrying opaque HPKE ciphertexts.
//   - Decrypts locally using non-extractable Web Crypto `CryptoKey`s in IndexedDB.
//   - Falls back cleanly to a generic reminder on any decryption error.
//   - Renews the Cloud registration of a subscription the browser replaced
//     (`pushsubscriptionchange`); the app reports the new routing id to each
//     Hub when it next connects.
//   - Routes notification taps back to the relevant Hub / Chat / Terminal view
//     without dropping an active WebRTC session when a window is already open.

import { base64UrlDecode } from '../../backend/shared/push/hpke.ts';
import { MobileCloudClient } from './auth/cloudClient.ts';
import { loadMobileRuntimeConfig } from './config.ts';
import { renewPushSubscription } from './push/hubTarget.ts';
import { handleServiceWorkerPush } from './push/swHandler.ts';
import { MobileNamespaceStore } from './storage/idb.ts';

declare const self: ServiceWorkerGlobalScope;

const swStore = new MobileNamespaceStore();

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  const rawText = event.data ? event.data.text() : null;
  event.waitUntil(
    handleServiceWorkerPush(rawText, swStore, async (title, options) => {
      await self.registration.showNotification(title, options);
    }),
  );
});

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      const { cloudUrl } = await loadMobileRuntimeConfig();
      const cloud = cloudUrl === null ? null : new MobileCloudClient({ baseUrl: cloudUrl });
      await renewPushSubscription({
        store: swStore,
        cloud,
        subscription: async () => {
          if (event.newSubscription) return event.newSubscription;
          // Subscribe again with the Cloud's VAPID key, as the app subscribed.
          const vapid = event.oldSubscription?.options.applicationServerKey ?? (await cloud?.getInfo())?.vapid_public_key;
          if (!vapid) return null;
          return self.registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: typeof vapid === 'string' ? base64UrlDecode(vapid) : vapid,
          });
        },
      });
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = (event.notification.data ?? {}) as {
    url?: string;
    hubId?: string;
    machineId?: string;
    chatId?: string;
    terminal?: string;
  };
  const targetUrl = typeof data.url === 'string' && data.url.startsWith('/') ? data.url : '/';

  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windowClients) {
        if ('focus' in client) {
          await client.focus();
          client.postMessage({
            type: 'open_target',
            hubId: data.hubId,
            machineId: data.machineId,
            chatId: data.chatId,
            terminal: data.terminal,
            url: targetUrl,
          });
          return;
        }
      }
      await self.clients.openWindow(targetUrl);
    })(),
  );
});
