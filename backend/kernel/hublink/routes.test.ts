// HTTP routes for remote publishing and Cloud connectivity (/api/remote and /api/remote/cloud/*):
// audit logging, and 404 when no remote publisher is attached.
import { afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { discard } from '#shared/lib/log.ts';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { keyFingerprint } from '#shared/proto/pairing/request.ts';
import { RemoteKey } from '../config/remote.ts';
import type { Peer } from '../http/env.ts';
import { TEST_HOST as HOST, TEST_ORIGIN as ORIGIN, waitFor } from '../testing.ts';
import { hubPubkeyBase64Url } from './cloud.ts';
import { HubPublisher } from './publisher.ts';
import { testHublink } from './testing.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function makeRig(opts: { builtin?: boolean; withPublisher?: boolean; claimedDeviceClass?: 'mobile' | 'desktop' } = {}) {
  const dir = tempDir('hl-routes-');
  const link = testHublink({ allowedOrigins: [ORIGIN] });
  const { records, audit, access, identity, devices, settings, hub, server: hublink } = link;
  const phoneKp = generateX25519KeyPair();
  const phonePubB64 = Buffer.from(phoneKp.publicKey).toString('base64url');
  let signedIn = false;

  const publisher =
    opts.withPublisher === false
      ? undefined
      : new HubPublisher({
          hublink,
          settings,
          access,
          audit,
          logger: discard,
          identity,
          host: {
            nodeInstance: 'dev',
            selfSignedFile: join(dir, 'hub-wss.json'),
            cloudFile: join(dir, 'hub-cloud.json'),
            headless: !opts.builtin,
            strictFlags: false,
          },
          system: {
            platform: 'linux',
            execPath: '/opt/veldr/veldr',
            env: {},
            interfaces: () => ({}),
            hostname: () => 'hub.test',
            username: () => 'ann',
            socketPath: join(dir, 'client.sock'),
          },
          cloud: {
            fetch: async (input, init) => {
              if (input.endsWith('/registration'))
                return jsonRes({ registration: 'secret', registrationId: 'reg', hubId: identity.hubId, accountId: 'u1' });
              if (input.endsWith('/session')) return jsonRes({ token: 'short', expiresAt: Date.now() + 900000 });
              if (input.endsWith('/registration/reg')) {
                signedIn = false;
                return jsonRes({ ok: true });
              }
              if (input.endsWith('/api/device-code/start')) {
                return jsonRes({
                  device_code: 'dc_routes_1',
                  user_code: 'CODE-1234',
                  verification_url: 'https://cloud.example.com/device',
                  verification_url_complete: 'https://cloud.example.com/device?code=CODE-1234',
                  interval: 0.02,
                  expires_in: 600,
                });
              }
              if (input.endsWith('/api/device-code/poll')) {
                signedIn = true;
                return jsonRes({
                  token: 'tok_routes',
                  user: { id: 'u1', username: 'alice', email: 'alice@example.com', display_name: 'Alice' },
                });
              }
              if (input.endsWith('/api/auth/logout')) {
                return new Response(null, { status: 204 });
              }
              if (input.includes('/v1/hubs/') && init?.method === 'PUT') {
                return jsonRes({ hub: { hubId: identity.hubId, published: false } });
              }
              if (input.endsWith('/v1/pairing/sessions') && init?.method === 'POST') {
                const exp = Date.now() + 300_000;
                return jsonRes(
                  {
                    session: { id: 'pair_r1', hubId: identity.hubId, status: 'open', expiresAt: exp },
                    credential: 'c1',
                    qrPayload: {
                      v: 1,
                      sessionId: 'pair_r1',
                      hubId: identity.hubId,
                      hubPubkey: hubPubkeyBase64Url(identity),
                      credential: 'c1',
                      challenge: 'ch1',
                      expiresAt: exp,
                    },
                  },
                  201,
                );
              }
              if (input.endsWith('/v1/pairing/sessions/pair_r1') && (init?.method ?? 'GET') === 'GET') {
                return jsonRes({
                  session: {
                    id: 'pair_r1',
                    hubId: identity.hubId,
                    status: 'claimed',
                    claimedDeviceId: null,
                    claimedDevicePubkey: phonePubB64,
                    claimedDeviceClass: opts.claimedDeviceClass ?? 'mobile',
                    claimedDeviceName: 'Test Phone',
                    claimedPopVerified: true,
                    confirmedDeviceId: null,
                    expiresAt: Date.now() + 300_000,
                  },
                });
              }
              if (input.endsWith('/v1/pairing/sessions/pair_r1/confirm') && init?.method === 'POST') {
                return jsonRes({
                  session: {
                    id: 'pair_r1',
                    hubId: identity.hubId,
                    status: 'confirmed',
                    claimedDeviceId: null,
                    claimedDevicePubkey: phonePubB64,
                    claimedDeviceClass: opts.claimedDeviceClass ?? 'mobile',
                    claimedDeviceName: 'Test Phone',
                    claimedPopVerified: true,
                    confirmedDeviceId: 'dev_cloud_r1',
                    expiresAt: Date.now() + 300_000,
                  },
                  pairing: { deviceId: 'dev_cloud_r1' },
                });
              }
              return jsonRes({ error: 'not_found' }, 404);
            },
          },
        });

  cleanups.push(link.mount(publisher));

  const call = (method: string, path: string, peer: Peer, body?: unknown) =>
    hub.fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: {
          Host: HOST,
          Origin: ORIGIN,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      }),
      peer,
    );

  return { hub, settings, publisher, devices, records, phoneKp, phonePubB64, call, isSignedIn: () => signedIn };
}

const desktop: Peer = { desktop: true };
const phone: Peer = { desktop: false, user: 'alice', deviceClass: 'mobile', deviceId: 'd_mob' };

describe('/api/remote and /api/remote/cloud/* routes', () => {
  test('a built-in publisher accepts a single account grant only from the local shell', async () => {
    const r = makeRig({ builtin: true });
    await r.publisher!.start();
    const url = 'https://example.org/cloud';
    r.settings.set(RemoteKey.CloudUrl, '', url);
    await r.publisher!.reconcile();
    const endpoint = '/api/remote/cloud/bind';
    const grant = {
      registration: 'opaque',
      registrationId: 'reg',
      user: { id: 'u1', username: 'alice', displayName: null, email: null },
      url,
      savedAt: Date.now(),
    };
    const shell = (body: unknown, peer = desktop) =>
      r.hub.fetch(
        new Request(ORIGIN + endpoint, {
          method: 'POST',
          headers: { Host: HOST, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
        peer,
      );
    expect((await r.call('POST', '/api/remote/cloud/login', phone)).status).toBe(403);
    expect((await r.call('POST', endpoint, desktop, grant)).status).toBe(403);
    expect((await shell(grant, phone)).status).toBe(403);
    expect((await shell({ ...grant, token: 'client-only' })).status).toBe(400);
    expect((await shell({ ...grant, url: 'https://elsewhere.example' })).status).toBe(409);
    expect((await shell(grant)).status).toBe(200);
    expect((await shell({ ...grant, user: { ...grant.user, id: 'different' } })).status).toBe(409);
    expect((await r.call('POST', '/api/remote/cloud/logout', phone)).status).toBe(403);
    expect(r.publisher!.status().cloud.user?.id).toBe('u1');
  });

  test('executes full login -> QR pair -> poll -> confirm -> logout lifecycle via HTTP', async () => {
    const r = makeRig();
    await r.publisher!.start();
    r.settings.set(RemoteKey.CloudUrl, '', 'https://cloud.example.com');
    await r.publisher!.reconcile();

    // GET /api/remote includes cloud status.
    const st0 = await r.call('GET', '/api/remote', phone);
    expect(st0.status).toBe(200);
    expect(await st0.json()).toMatchObject({
      cloud: { url: 'https://cloud.example.com', signedIn: false, publish: false },
    });

    // POST /api/remote/cloud/login starts device-code flow.
    const loginRes = await r.call('POST', '/api/remote/cloud/login', phone);
    expect(loginRes.status).toBe(200);
    expect(await loginRes.json()).toMatchObject({
      userCode: 'CODE-1234',
      verificationUrl: 'https://cloud.example.com/device',
      verificationUrlComplete: 'https://cloud.example.com/device?code=CODE-1234',
    });

    // Wait for background poll to complete sign-in.
    await waitFor('cloud signed in', () => r.publisher!.status().cloud.signedIn);
    expect(r.publisher!.status().cloud.signedIn).toBe(true);

    // DELETE /api/remote/cloud/login succeeds idempotently.
    const cancelRes = await r.call('DELETE', '/api/remote/cloud/login', phone);
    expect(cancelRes.status).toBe(200);

    // POST /api/remote/cloud/pair works with empty body and rejects malformed JSON.
    const badPair = await r.call('POST', '/api/remote/cloud/pair', phone, '{not-json');
    expect(badPair.status).toBe(400);
    expect(((await badPair.json()) as { error: string }).error).toBe('invalid');

    const pairRes = await r.call('POST', '/api/remote/cloud/pair', phone);
    expect(pairRes.status).toBe(201);
    expect(await pairRes.json()).toMatchObject({
      sessionId: 'pair_r1',
      qrPayload: { v: 1, sessionId: 'pair_r1' },
    });

    // GET /api/remote/cloud/pair/:sid returns device fingerprint.
    const pollRes = await r.call('GET', '/api/remote/cloud/pair/pair_r1', phone);
    expect(pollRes.status).toBe(200);
    expect(await pollRes.json()).toMatchObject({
      sessionId: 'pair_r1',
      status: 'claimed',
      deviceName: 'Test Phone',
      fingerprint: keyFingerprint(r.phoneKp.publicKey),
      devicePubkey: r.phonePubB64,
    });

    // POST /api/remote/cloud/pair/:sid/confirm validates deviceClass and registers local device & returns { device, session }.
    const badClassRes = await r.call('POST', '/api/remote/cloud/pair/pair_r1/confirm', phone, {
      deviceClass: 'admin',
      expectedDevicePubkey: r.phonePubB64,
    });
    expect(badClassRes.status).toBe(400);
    expect(((await badClassRes.json()) as { error: string }).error).toBe('invalid');

    const confirmRes = await r.call('POST', '/api/remote/cloud/pair/pair_r1/confirm', phone, {
      deviceClass: 'mobile',
      expectedDevicePubkey: r.phonePubB64,
    });
    expect(confirmRes.status).toBe(200);
    const confirmBody = (await confirmRes.json()) as {
      device: { id: string; user: string; deviceClass: string };
      session: { status: string };
    };
    expect(confirmBody.device).toMatchObject({ user: 'owner', deviceClass: 'mobile' });
    expect(confirmBody.session.status).toBe('confirmed');
    expect(r.devices.list()).toHaveLength(1);

    // POST /api/remote/cloud/logout signs out cleanly.
    const logoutRes = await r.call('POST', '/api/remote/cloud/logout', phone);
    expect(logoutRes.status).toBe(200);
    expect(r.publisher!.status().cloud.signedIn).toBe(false);

    // All mutating cloud calls were audited.
    const events = r.records().map((x) => x.event);
    expect(events).toContain('remote.cloud_login');
    expect(events).toContain('remote.cloud_login_cancel');
    expect(events).toContain('remote.cloud_pair_start');
    expect(events).toContain('remote.cloud_pair_confirm');
    expect(events).toContain('remote.cloud_logout');
  });

  test('returns 404 when no remote publisher is wired', async () => {
    const r = makeRig({ withPublisher: false });
    expect((await r.call('GET', '/api/remote', desktop)).status).toBe(404);
    expect((await r.call('POST', '/api/remote/cloud/login', desktop)).status).toBe(404);
    expect((await r.call('POST', '/api/remote/cloud/pair', desktop)).status).toBe(404);
  });

  test('rejects Cloud QR confirmation with 409 conflict when claimedDeviceClass escalates from mobile to desktop', async () => {
    const r = makeRig({ claimedDeviceClass: 'desktop' });
    await r.publisher!.start();
    r.settings.set(RemoteKey.CloudUrl, '', 'https://cloud.example.com');
    await r.publisher!.reconcile();

    await r.call('POST', '/api/remote/cloud/login', desktop);
    await waitFor('cloud signed in', () => r.publisher!.status().cloud.signedIn);
    expect(r.publisher!.status().cloud.signedIn).toBe(true);

    const pairRes = await r.call('POST', '/api/remote/cloud/pair', desktop, { deviceClass: 'mobile' });
    expect(pairRes.status).toBe(201);

    const confirmRes = await r.call('POST', '/api/remote/cloud/pair/pair_r1/confirm', desktop, {
      deviceClass: 'mobile',
      expectedDevicePubkey: r.phonePubB64,
    });
    expect(confirmRes.status).toBe(409);
    expect(((await confirmRes.json()) as { error: string }).error).toBe('conflict');
    expect(r.devices.list()).toEqual([]);
  });
});
