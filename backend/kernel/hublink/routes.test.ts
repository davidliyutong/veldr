// HTTP routes for remote publishing and Cloud connectivity (/api/remote and /api/remote/cloud/*):
// admin-only gating, mobile device_class_denied gating, optional JSON body validation,
// audit logging, and 404 when no remote publisher is attached.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SLUG } from '#shared/lib/brand.ts';
import { discard } from '#shared/lib/log.ts';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { keyFingerprint } from '#shared/proto/hublink/pairing.ts';
import { describedFeatures, hostRoutes } from '#hosts/common/compose.ts';
import { Access } from '../access/index.ts';
import { auditLog } from '../audit.ts';
import { Keybindings } from '../config/keybindings/index.ts';
import { hubModules } from '../config/registry.ts';
import { RemoteKey } from '../config/remote.ts';
import { Settings } from '../config/settings/index.ts';
import { ephemeralHubIdentity, PairedDevices } from '../devices/index.ts';
import { createHub } from '../hub.ts';
import { Guard } from '../http/guard.ts';
import type { Peer } from '../http/env.ts';
import { Machines } from '../machines/manager.ts';
import { Registry } from '../machines/registry.ts';
import { hubPubkeyBase64Url } from './cloud.ts';
import { HubPublisher } from './publisher.ts';
import { HublinkServer } from './server.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'hl-routes-'));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

const features = describedFeatures();
const ORIGIN = `https://${SLUG}.localhost`;
const HOST = `${SLUG}.localhost`;

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function makeRig(opts: { withPublisher?: boolean; claimedDeviceClass?: 'mobile' | 'desktop' } = {}) {
  const dir = tempDir();
  const records: Array<Record<string, unknown>> = [];
  const audit = auditLog((line) => records.push(JSON.parse(line) as Record<string, unknown>));
  const access = new Access([
    { subject: 'admin1', tag: '*', level: 'admin' },
    { subject: 'op1', tag: '*', level: 'operate' },
    { subject: 'viewer1', tag: '*', level: 'view' },
  ]);
  const identity = ephemeralHubIdentity();
  const devices = new PairedDevices();
  const settings = new Settings('', { modules: hubModules(features) });
  const hub = createHub({
    guard: new Guard({ allowedOrigins: [ORIGIN], logger: discard }),
    audit,
    access,
    logger: discard,
    machines: new Machines({ specs: [], registry: Registry.memory(), logger: discard, dial: () => Promise.reject(new Error('offline')) }),
    settings,
    features,
  });
  const hublink = new HublinkServer({ hub, identity, devices, access, audit, settings, logger: discard });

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
          devices,
          host: {
            nodeInstance: 'dev',
            selfSignedFile: join(dir, 'hub-wss.json'),
            cloudFile: join(dir, 'hub-cloud.json'),
            headless: false,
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
                signedIn = false;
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

  const stopRoutes = hostRoutes(hub, {
    settings,
    keybindings: new Keybindings(''),
    identity,
    devices,
    ...(publisher ? { remote: publisher } : {}),
    sshLogin: false,
    web: null,
  });

  cleanups.push(async () => {
    await publisher?.close();
    await hublink.close();
    stopRoutes();
  });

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

const desktopAdmin: Peer = { desktop: true };
const remoteOperate: Peer = { desktop: false, user: 'op1', deviceClass: 'desktop', deviceId: 'd_op' };
const remoteMobileAdmin: Peer = { desktop: false, user: 'admin1', deviceClass: 'mobile', deviceId: 'd_mob' };

describe('/api/remote and /api/remote/cloud/* routes', () => {
  test('enforces admin-only and refuses mobile devices across all cloud routes', async () => {
    const r = makeRig();
    await r.publisher!.start();
    const endpoints: Array<[string, string]> = [
      ['GET', '/api/remote'],
      ['POST', '/api/remote/cloud/login'],
      ['DELETE', '/api/remote/cloud/login'],
      ['POST', '/api/remote/cloud/logout'],
      ['POST', '/api/remote/cloud/pair'],
      ['GET', '/api/remote/cloud/pair/pair_r1'],
      ['POST', '/api/remote/cloud/pair/pair_r1/confirm'],
    ];

    for (const [method, path] of endpoints) {
      const opRes = await r.call(method, path, remoteOperate);
      expect([method, path, opRes.status, ((await opRes.json()) as { error: string }).error]).toEqual([method, path, 403, 'forbidden']);

      const mobRes = await r.call(method, path, remoteMobileAdmin);
      expect([method, path, mobRes.status, ((await mobRes.json()) as { error: string }).error]).toEqual([
        method,
        path,
        403,
        'device_class_denied',
      ]);
    }
  });

  test('executes full login -> QR pair -> poll -> confirm -> logout lifecycle via HTTP', async () => {
    const r = makeRig();
    await r.publisher!.start();
    r.settings.set(RemoteKey.CloudUrl, '', 'https://cloud.example.com');
    await r.publisher!.reconcile();

    // GET /api/remote includes cloud status.
    const st0 = await r.call('GET', '/api/remote', desktopAdmin);
    expect(st0.status).toBe(200);
    expect(await st0.json()).toMatchObject({
      cloud: { url: 'https://cloud.example.com', signedIn: false, publish: false },
    });

    // POST /api/remote/cloud/login starts device-code flow.
    const loginRes = await r.call('POST', '/api/remote/cloud/login', desktopAdmin);
    expect(loginRes.status).toBe(200);
    expect(await loginRes.json()).toMatchObject({
      userCode: 'CODE-1234',
      verificationUrl: 'https://cloud.example.com/device',
      verificationUrlComplete: 'https://cloud.example.com/device?code=CODE-1234',
    });

    // Wait for background poll to complete sign-in.
    for (let i = 0; i < 100 && !r.publisher!.status().cloud.signedIn; i++) {
      await new Promise((res) => setTimeout(res, 15));
    }
    expect(r.publisher!.status().cloud.signedIn).toBe(true);

    // DELETE /api/remote/cloud/login succeeds idempotently.
    const cancelRes = await r.call('DELETE', '/api/remote/cloud/login', desktopAdmin);
    expect(cancelRes.status).toBe(200);

    // POST /api/remote/cloud/pair works with empty body and rejects malformed JSON.
    const badPair = await r.call('POST', '/api/remote/cloud/pair', desktopAdmin, '{not-json');
    expect(badPair.status).toBe(400);
    expect(((await badPair.json()) as { error: string }).error).toBe('invalid');

    const pairRes = await r.call('POST', '/api/remote/cloud/pair', desktopAdmin);
    expect(pairRes.status).toBe(201);
    expect(await pairRes.json()).toMatchObject({
      sessionId: 'pair_r1',
      qrPayload: { v: 1, sessionId: 'pair_r1' },
    });

    // GET /api/remote/cloud/pair/:sid returns device fingerprint.
    const pollRes = await r.call('GET', '/api/remote/cloud/pair/pair_r1', desktopAdmin);
    expect(pollRes.status).toBe(200);
    expect(await pollRes.json()).toMatchObject({
      sessionId: 'pair_r1',
      status: 'claimed',
      deviceName: 'Test Phone',
      fingerprint: keyFingerprint(r.phoneKp.publicKey),
      devicePubkey: r.phonePubB64,
    });

    // POST /api/remote/cloud/pair/:sid/confirm validates deviceClass and registers local device & returns { device, session }.
    const badClassRes = await r.call('POST', '/api/remote/cloud/pair/pair_r1/confirm', desktopAdmin, {
      user: 'owner',
      deviceClass: 'admin',
      expectedDevicePubkey: r.phonePubB64,
    });
    expect(badClassRes.status).toBe(400);
    expect(((await badClassRes.json()) as { error: string }).error).toBe('invalid');

    const confirmRes = await r.call('POST', '/api/remote/cloud/pair/pair_r1/confirm', desktopAdmin, {
      user: 'owner',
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
    const logoutRes = await r.call('POST', '/api/remote/cloud/logout', desktopAdmin);
    expect(logoutRes.status).toBe(200);
    expect(r.publisher!.status().cloud.signedIn).toBe(false);

    // All mutating cloud calls were audited.
    const events = r.records.map((x) => x.event);
    expect(events).toContain('remote.cloud_login');
    expect(events).toContain('remote.cloud_login_cancel');
    expect(events).toContain('remote.cloud_pair_start');
    expect(events).toContain('remote.cloud_pair_confirm');
    expect(events).toContain('remote.cloud_logout');
  });

  test('returns 404 when no remote publisher is wired', async () => {
    const r = makeRig({ withPublisher: false });
    expect((await r.call('GET', '/api/remote', desktopAdmin)).status).toBe(404);
    expect((await r.call('POST', '/api/remote/cloud/login', desktopAdmin)).status).toBe(404);
    expect((await r.call('POST', '/api/remote/cloud/pair', desktopAdmin)).status).toBe(404);
  });

  test('rejects Cloud QR confirmation with 409 conflict when claimedDeviceClass escalates from mobile to desktop', async () => {
    const r = makeRig({ claimedDeviceClass: 'desktop' });
    await r.publisher!.start();
    r.settings.set(RemoteKey.CloudUrl, '', 'https://cloud.example.com');
    await r.publisher!.reconcile();

    await r.call('POST', '/api/remote/cloud/login', desktopAdmin);
    for (let i = 0; i < 100 && !r.publisher!.status().cloud.signedIn; i++) {
      await new Promise((res) => setTimeout(res, 15));
    }
    expect(r.publisher!.status().cloud.signedIn).toBe(true);

    const pairRes = await r.call('POST', '/api/remote/cloud/pair', desktopAdmin, { user: 'owner', deviceClass: 'mobile' });
    expect(pairRes.status).toBe(201);

    const confirmRes = await r.call('POST', '/api/remote/cloud/pair/pair_r1/confirm', desktopAdmin, {
      user: 'owner',
      deviceClass: 'mobile',
      expectedDevicePubkey: r.phonePubB64,
    });
    expect(confirmRes.status).toBe(409);
    expect(((await confirmRes.json()) as { error: string }).error).toBe('conflict');
    expect(r.devices.list()).toEqual([]);
  });
});
