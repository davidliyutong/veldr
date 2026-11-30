import { describe, expect, it } from 'vitest';
import {
  buildDeclarativeWebPushFallback,
  generateHpkeKeyPair,
  sealPushNotification,
  type PushNotificationPayload,
} from '../../../backend/shared/push/index.ts';
import { MobileCloudClient } from '../auth/cloudClient.ts';
import { APP_NAME } from '../brand.ts';
import {
  DEFAULT_GENERIC_NOTIFICATION_BODY,
  evaluatePushSupport,
  handleServiceWorkerPush,
  subscribeWebPush,
  unsubscribeWebPush,
} from '../push/index.ts';
import { MemoryIndexedDbDriver, MobileNamespaceStore, generateScopedPushKey } from '../storage/index.ts';

describe('Mobile Service Worker HPKE Push Handler', () => {
  it('locally decrypts HPKE ciphertext using non-extractable IndexedDB key and displays rich notification preview', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const pushKey = await generateScopedPushKey('push_hub1', 'acc_1', 'hub_1');
    expect(pushKey.privateKey.extractable).toBe(false);
    await store.savePushKey(pushKey);

    const payload: PushNotificationPayload = {
      v: 1,
      eventId: 'chat.hub_1.m1.c7.approval.12',
      hubId: 'hub_1',
      hubName: 'Studio Hub',
      machineId: 'm1',
      machineLabel: 'build-box',
      kind: 'approval',
      agent: 'claude',
      displayAgent: 'Claude Code',
      chatId: 'c7',
      title: 'Claude Code: Run database migration',
      body: 'Approve running `bun run db:migrate`?',
      tag: 'hub_1|chat:m1:c7',
      timestamp: 1_700_000_000_000,
    };

    const ciphertext = await sealPushNotification({
      recipientPublicKey: pushKey.publicKeyB64Url,
      payload,
    });

    // Standard Cloud Worker Web Push envelope (`cloud/src/core/push.ts`)
    const cloudEnvelope = JSON.stringify({
      v: 1,
      eventId: payload.eventId,
      ciphertext,
    });

    const shown: Array<{ title: string; body: string; tag: string; data: Record<string, unknown> }> = [];
    const resolved = await handleServiceWorkerPush(cloudEnvelope, store, (title, opts) => {
      shown.push({ title, body: opts.body, tag: opts.tag, data: opts.data });
    });

    expect(resolved.decrypted).toBe(true);
    expect(resolved.fallback).toBe(false);
    expect(shown.length).toBe(1);
    expect(shown[0]!.title).toBe(payload.title);
    expect(shown[0]!.body).toBe(payload.body);
    expect(shown[0]!.tag).toBe(payload.tag);
    expect(shown[0]!.data.url).toBe('/?hub=hub_1&m=m1&chat=c7');

    // iOS 18.4+ Declarative Web Push envelope (`web_push: 8030`) is also decrypted cleanly!
    const declarative = buildDeclarativeWebPushFallback({
      eventId: payload.eventId,
      ciphertext,
    });
    const declShown: Array<{ title: string; body: string }> = [];
    const declResolved = await handleServiceWorkerPush(JSON.stringify(declarative), store, (title, opts) => {
      declShown.push({ title, body: opts.body });
    });
    expect(declResolved.decrypted).toBe(true);
    expect(declShown[0]!.title).toBe(payload.title);
    expect(declShown[0]!.body).toBe(payload.body);
  });

  it('falls back cleanly to a safe generic notification on wrong key, tamper, or corrupt payload without crashing or leaking ciphertext', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const storedKey = await generateScopedPushKey('push_hub1', 'acc_1', 'hub_1');
    await store.savePushKey(storedKey);

    // Encrypt with a DIFFERENT recipient's public key (wrong key scenario).
    const otherDeviceKey = await generateHpkeKeyPair();
    const secretTitle = 'SENSITIVE_AGENT_SECRET_TITLE';
    const payload: PushNotificationPayload = {
      v: 1,
      eventId: 'chat.hub_1.m1.c9.blocked.3',
      hubId: 'hub_1',
      machineId: 'm1',
      kind: 'blocked',
      agent: 'codex',
      title: secretTitle,
      body: 'Secret approval details',
      tag: 'hub_1|chat:m1:c9',
      timestamp: 1_700_000_000_000,
    };

    const wrongKeyCiphertext = await sealPushNotification({
      recipientPublicKey: otherDeviceKey.publicKeyB64Url,
      payload,
    });

    const envelopes = [
      JSON.stringify({ v: 1, eventId: payload.eventId, ciphertext: wrongKeyCiphertext }),
      JSON.stringify({ v: 1, eventId: 'wrong.event.id', ciphertext: wrongKeyCiphertext }),
      JSON.stringify({ v: 1, eventId: payload.eventId, ciphertext: 'AAAA_corrupt_ciphertext_BBBB' }),
      'not-even-json{{{',
      null,
    ];

    for (const raw of envelopes) {
      const shown: Array<{ title: string; body: string; data: Record<string, unknown> }> = [];
      const res = await handleServiceWorkerPush(raw, store, (title, opts) => {
        shown.push({ title, body: opts.body, data: opts.data });
      });

      expect(res.decrypted).toBe(false);
      expect(res.fallback).toBe(true);
      expect(shown.length).toBe(1);
      expect(shown[0]!.title).toBe(APP_NAME);
      expect(shown[0]!.body).toBe(DEFAULT_GENERIC_NOTIFICATION_BODY);
      expect(shown[0]!.data.fallback).toBe(true);
      // Zero leakage of raw ciphertext or plaintext secrets!
      expect(shown[0]!.body).not.toContain(wrongKeyCiphertext);
      expect(shown[0]!.body).not.toContain(secretTitle);
      expect(shown[0]!.title).not.toContain(wrongKeyCiphertext);
    }
  });

  it('enforces iOS 16.4+ standalone PWA gating and registers/unregisters Web Push subscriptions with Cloud', async () => {
    // Non-standalone Safari on iOS requires "Add to Home Screen"
    expect(
      evaluatePushSupport({
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15',
        standalone: false,
        hasServiceWorker: true,
        hasPushManager: false,
        hasNotification: false,
        notificationPermission: 'unsupported',
      }),
    ).toBe('needs_ios_homescreen');

    // Standalone Home Screen PWA on iOS 16.4+ is ready
    expect(
      evaluatePushSupport({
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15',
        standalone: true,
        hasServiceWorker: true,
        hasPushManager: true,
        hasNotification: true,
        notificationPermission: 'default',
      }),
    ).toBe('ready');

    // Android Chrome directly in browser tab is ready
    expect(
      evaluatePushSupport({
        userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/124.0.0.0 Mobile Safari/537.36',
        standalone: false,
        hasServiceWorker: true,
        hasPushManager: true,
        hasNotification: true,
        notificationPermission: 'granted',
      }),
    ).toBe('ready');

    // Generate a valid 65-byte uncompressed P-256 VAPID public key for test
    const vapidKp = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const vapidRaw = new Uint8Array(await crypto.subtle.exportKey('raw', vapidKp.publicKey));
    const vapidB64Url = btoa(String.fromCharCode(...vapidRaw))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');

    const p256dh = new Uint8Array(65);
    p256dh[0] = 0x04;
    const auth = new Uint8Array(16).fill(7);

    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    await store.savePairing({
      accountId: 'acc_1',
      hubId: 'hub_1',
      hubName: 'Home Hub',
      hubPubkey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      deviceId: 'dev_1',
      deviceName: 'iPhone',
      directEndpoints: [],
      pushRoutingId: null,
      pushPubkey: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      pairedAt: 1000,
      revoked: false,
    });

    const requests: Array<{ method: string; url: string; credentials?: RequestCredentials; body?: unknown }> = [];
    const cloud = new MobileCloudClient({
      baseUrl: 'https://api.example.test',
      fetchImpl: async (input, init) => {
        requests.push({
          method: init?.method ?? 'GET',
          url: String(input),
          credentials: init?.credentials,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        if (init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              subscription: {
                routingId: 'rt_mobile_1',
                accountId: 'acc_1',
                deviceId: 'dev_1',
                hubId: 'hub_1',
                endpoint: 'https://web.push.apple.com/sub1',
                disabledAt: null,
              },
            }),
            { status: 201 },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    // Denied permission MUST block subscription
    await expect(
      subscribeWebPush({
        cloud,
        store,
        accountId: 'acc_1',
        hubId: 'hub_1',
        deviceId: 'dev_1',
        vapidPublicKey: vapidB64Url,
        requestPermission: async () => 'denied',
      }),
    ).rejects.toThrow('push_permission_denied');

    let unsubscribedLocal = false;
    const mockSub = {
      endpoint: 'https://web.push.apple.com/sub1',
      getKey(name: 'p256dh' | 'auth') {
        return name === 'p256dh' ? p256dh.buffer : auth.buffer;
      },
      async unsubscribe() {
        unsubscribedLocal = true;
        return true;
      },
    };

    const registered = await subscribeWebPush({
      cloud,
      store,
      accountId: 'acc_1',
      hubId: 'hub_1',
      deviceId: 'dev_1',
      vapidPublicKey: vapidB64Url,
      requestPermission: async () => 'granted',
      getRegistration: async () => ({
        pushManager: {
          async getSubscription() {
            return null;
          },
          async subscribe() {
            return mockSub;
          },
        },
      }),
    });

    expect(registered.routingId).toBe('rt_mobile_1');
    expect(requests[0]!.credentials).toBe('include');
    const saved = await store.getPairing('acc_1', 'hub_1');
    expect(saved?.pushRoutingId).toBe('rt_mobile_1');

    await unsubscribeWebPush({
      cloud,
      store,
      accountId: 'acc_1',
      hubId: 'hub_1',
      routingId: 'rt_mobile_1',
      getRegistration: async () => ({
        pushManager: {
          async getSubscription() {
            return mockSub;
          },
          async subscribe() {
            return mockSub;
          },
        },
      }),
    });
    expect(unsubscribedLocal).toBe(true);
    expect((await store.getPairing('acc_1', 'hub_1'))?.pushRoutingId).toBeNull();
  });
});
