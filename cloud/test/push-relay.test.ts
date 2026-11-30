import { afterEach, describe, expect, test } from 'bun:test';
import { sendEmailOtp, verifyEmailOtp } from '../src/core/auth';
import { base64UrlDecode, base64UrlEncode, randomBytes, toBuffer, utf8Decode } from '../src/core/crypto';
import { registerDevice, revokeDevice } from '../src/core/devices';
import { registerHub } from '../src/core/directory';
import {
  decryptWebPushAes128Gcm,
  deliverPushJob,
  enqueuePushRelay,
  generateVapidKeyPair,
  registerPushSubscription,
} from '../src/core/push';
import { handleWorkerPushQueue } from '../src/worker';
import type { FetchLike, PushRelayPayload } from '../src/types';
import { createMockWorkerEnv, createTestHarness, type TestHarness } from './helpers';

let harness: TestHarness | null = null;

afterEach(() => {
  harness?.close();
  harness = null;
});

async function makePushSubscriberKeys() {
  const kp = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
  const p256dh = base64UrlEncode(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)));
  const auth = base64UrlEncode(randomBytes(16));
  return { privateKey: kp.privateKey, p256dh, auth };
}

describe('Zero-knowledge Push Relay (opaque HPKE ciphertext, eventId dedup, RFC 8291 + VAPID)', () => {
  test('enforces opaque {routingId, eventId, ciphertext} only, deduplicates eventId, and delivers RFC 8291 + VAPID', async () => {
    const delivered: Array<{ url: string; headers: Headers; body: Uint8Array }> = [];
    const mockPushFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers();
      if (init?.headers && typeof init.headers === 'object' && !Array.isArray(init.headers)) {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          headers.set(k, v);
        }
      }
      const body = init?.body instanceof Uint8Array ? new Uint8Array(init.body) : new Uint8Array(0);
      delivered.push({ url, headers, body });
      return new Response(null, { status: 201 });
    };

    const vapid = await generateVapidKeyPair('mailto:push@example.invalid');
    harness = await createTestHarness({ fetchImpl: mockPushFetch, config: { vapid } });

    await sendEmailOtp(harness.ctx, { email: 'push@example.com', callerKey: '198.51.100.60' });
    const auth = await verifyEmailOtp(harness.ctx, { email: 'push@example.com', code: harness.emails[0]!.code });
    const hub = await registerHub(harness.ctx, {
      accountId: auth.account.id,
      name: 'Push Hub',
      hubPubkey: base64UrlEncode(randomBytes(32)),
      published: true,
    });
    const device = await registerDevice(harness.ctx, {
      accountId: auth.account.id,
      name: 'Android PWA',
      pubkey: base64UrlEncode(randomBytes(32)),
      deviceClass: 'mobile',
    });

    const subKeys = await makePushSubscriberKeys();

    // Rejects loopback/SSRF push endpoint when allowInsecurePushEndpoints is false.
    await expect(
      registerPushSubscription(harness.ctx, {
        accountId: auth.account.id,
        deviceId: device.id,
        hubId: hub.hubId,
        endpoint: 'https://127.0.0.1:8443/push',
        keys: { p256dh: subKeys.p256dh, auth: subKeys.auth },
      }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_push_endpoint' });

    const sub = await registerPushSubscription(harness.ctx, {
      accountId: auth.account.id,
      deviceId: device.id,
      hubId: hub.hubId,
      endpoint: 'https://webpush.example.invalid/wpush/v2/sub-abc',
      keys: { p256dh: subKeys.p256dh, auth: subKeys.auth },
    });

    const hpkeCiphertext = base64UrlEncode(randomBytes(64));

    // Rejects any plaintext field (title/body/preview/message) at ingestion boundary!
    await expect(
      enqueuePushRelay(harness.ctx, {
        accountId: auth.account.id,
        rawPayload: {
          routingId: sub.routingId,
          eventId: 'evt-leak-attempt',
          ciphertext: hpkeCiphertext,
          title: 'Secret Agent Approval',
        },
      }),
    ).rejects.toMatchObject({ status: 400, code: 'push_opaque_payload_only' });

    // Valid opaque relay enqueues job
    const first = await enqueuePushRelay(harness.ctx, {
      accountId: auth.account.id,
      rawPayload: {
        routingId: sub.routingId,
        eventId: 'evt-100',
        ciphertext: hpkeCiphertext,
      },
    });
    expect(first).toEqual({
      accepted: true,
      deduplicated: false,
      routingId: sub.routingId,
      eventId: 'evt-100',
    });
    expect(harness.queuedPushes).toHaveLength(1);

    // Duplicate eventId is deduplicated cleanly and NOT re-enqueued!
    const dup = await enqueuePushRelay(harness.ctx, {
      accountId: auth.account.id,
      rawPayload: {
        routingId: sub.routingId,
        eventId: 'evt-100',
        ciphertext: hpkeCiphertext,
      },
    });
    expect(dup).toEqual({
      accepted: true,
      deduplicated: true,
      routingId: sub.routingId,
      eventId: 'evt-100',
    });
    expect(harness.queuedPushes).toHaveLength(1);

    // Deliver queued push job
    const outcome = await deliverPushJob(harness.ctx, harness.queuedPushes[0]!);
    expect(outcome).toEqual({ status: 'delivered', retryable: false, httpStatus: 201 });
    expect(delivered).toHaveLength(1);

    const req = delivered[0]!;
    expect(req.url).toBe('https://webpush.example.invalid/wpush/v2/sub-abc');
    expect(req.headers.get('content-encoding')).toBe('aes128gcm');

    // Verify RFC 8292 VAPID ES256 JWT signature cryptographically!
    const authz = req.headers.get('authorization') ?? '';
    const m = /^vapid t=([^,]+), k=(.+)$/.exec(authz);
    expect(m).not.toBeNull();
    const jwt = m![1]!;
    const advertisedPub = m![2]!;
    expect(advertisedPub).toBe(vapid.publicKey);

    const [hB64, pB64, sB64] = jwt.split('.') as [string, string, string];
    const jwtClaims = JSON.parse(utf8Decode(base64UrlDecode(pB64))) as { aud: string; sub: string; exp: number };
    expect(jwtClaims.aud).toBe('https://webpush.example.invalid');
    expect(jwtClaims.sub).toBe('mailto:push@example.invalid');

    const vapidPubKey = await crypto.subtle.importKey(
      'raw',
      base64UrlDecode(vapid.publicKey),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const jwtValid = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      vapidPubKey,
      base64UrlDecode(sB64),
      toBuffer(`${hB64}.${pB64}`),
    );
    expect(jwtValid).toBe(true);

    // Decrypt RFC 8291 aes128gcm body using the subscriber's P-256 private key + auth secret!
    const decrypted = await decryptWebPushAes128Gcm(req.body, subKeys.privateKey, subKeys.p256dh, subKeys.auth);
    const innerEnvelope = JSON.parse(utf8Decode(decrypted)) as Record<string, unknown>;
    expect(innerEnvelope).toEqual({
      v: 1,
      eventId: 'evt-100',
      ciphertext: hpkeCiphertext,
    });
  });

  test('drops queued push job without network delivery if device is revoked before queue runs, and handles 410/503 in Worker queue', async () => {
    let nextStatus = 201;
    let fetchCount = 0;
    const mockFetch: FetchLike = async () => {
      fetchCount++;
      return new Response(null, { status: nextStatus });
    };

    const vapid = await generateVapidKeyPair('mailto:push@example.invalid');
    harness = await createTestHarness({ fetchImpl: mockFetch, config: { vapid } });

    await sendEmailOtp(harness.ctx, { email: 'qpush@example.com', callerKey: '198.51.100.61' });
    const auth = await verifyEmailOtp(harness.ctx, { email: 'qpush@example.com', code: harness.emails[0]!.code });
    const devA = await registerDevice(harness.ctx, {
      accountId: auth.account.id,
      name: 'Phone A',
      pubkey: base64UrlEncode(randomBytes(32)),
      deviceClass: 'mobile',
    });
    const devB = await registerDevice(harness.ctx, {
      accountId: auth.account.id,
      name: 'Phone B',
      pubkey: base64UrlEncode(randomBytes(32)),
      deviceClass: 'mobile',
    });
    const keysA = await makePushSubscriberKeys();
    const keysB = await makePushSubscriberKeys();
    const subA = await registerPushSubscription(harness.ctx, {
      accountId: auth.account.id,
      deviceId: devA.id,
      endpoint: 'https://push.example.invalid/send/a',
      keys: { p256dh: keysA.p256dh, auth: keysA.auth },
    });
    const subB = await registerPushSubscription(harness.ctx, {
      accountId: auth.account.id,
      deviceId: devB.id,
      endpoint: 'https://push.example.invalid/send/b',
      keys: { p256dh: keysB.p256dh, auth: keysB.auth },
    });

    // Enqueue for devA, then revoke devA BEFORE delivery!
    await enqueuePushRelay(harness.ctx, {
      accountId: auth.account.id,
      rawPayload: { routingId: subA.routingId, eventId: 'evt-rev-in-flight', ciphertext: base64UrlEncode(randomBytes(24)) },
    });
    await revokeDevice(harness.ctx, { accountId: auth.account.id, deviceId: devA.id });

    const revokedOutcome = await deliverPushJob(harness.ctx, harness.queuedPushes[0]!);
    expect(revokedOutcome).toEqual({ status: 'rejected_revoked', retryable: false });
    expect(fetchCount).toBe(0);

    // Worker Queue consumer: 503 triggers retry(), 410 disables subscription and acks!
    await enqueuePushRelay(harness.ctx, {
      accountId: auth.account.id,
      rawPayload: { routingId: subB.routingId, eventId: 'evt-b-1', ciphertext: base64UrlEncode(randomBytes(24)) },
    });
    const { env } = createMockWorkerEnv({ sqlite: harness.db, now: harness.clock.now, vapid });

    const events: string[] = [];
    const makeBatch = (payload: PushRelayPayload) =>
      ({
        messages: [
          {
            body: payload,
            ack: () => events.push('ack'),
            retry: () => events.push('retry'),
          },
        ],
      }) as unknown as MessageBatch<PushRelayPayload>;

    nextStatus = 503;
    await handleWorkerPushQueue(makeBatch(harness.queuedPushes[1]!), env, {
      now: harness.clock.now,
      fetchImpl: mockFetch,
    });
    expect(events).toEqual(['retry']);

    nextStatus = 410;
    await handleWorkerPushQueue(makeBatch(harness.queuedPushes[1]!), env, {
      now: harness.clock.now,
      fetchImpl: mockFetch,
    });
    expect(events).toEqual(['retry', 'ack']);

    // Subscription B should now be disabled after 410 Gone
    const subRow = await harness.db.first<{ disabled_at: number | null }>(
      'SELECT disabled_at FROM push_subscriptions WHERE routing_id = ?',
      [subB.routingId],
    );
    expect(subRow?.disabled_at).not.toBeNull();
  });
});
