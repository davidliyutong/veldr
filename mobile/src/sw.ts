/// <reference lib="webworker" />

// Mobile PWA Service Worker:
//   - Receives Web Push events carrying opaque HPKE ciphertexts.
//   - Decrypts locally using non-extractable Web Crypto `CryptoKey`s in IndexedDB.
//   - Falls back cleanly to a generic reminder on any decryption error.
//   - Routes notification taps back to the relevant Hub / Chat / Terminal view
//     without dropping an active WebRTC session when a window is already open.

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
