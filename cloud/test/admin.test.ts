import { afterEach, describe, expect, test } from 'bun:test';
import { base64UrlEncode, randomBytes } from '../src/core/crypto';
import { registerDevice } from '../src/core/devices';
import { registerHub } from '../src/core/directory';
import { renewSessionLease } from '../src/core/leases';
import { handleWorkerFetch } from '../src/worker';
import { createMockOidcIdp } from '../local/mock-oidc';
import {
  buildCloudRequest,
  createCloudClient,
  createMockWorkerEnv,
  createTestAdmin,
  createTestHarness,
  createTestUser,
  type TestHarness,
} from './helpers';

let harness: TestHarness | null = null;

afterEach(() => {
  harness?.close();
  harness = null;
});

describe('Admin user management, last-admin guard, disabling/deleting cascade & settings', () => {
  test('enforces admin-only access, user CRUD, search/pagination, and last active admin protection', async () => {
    harness = await createTestHarness();
    const api = createCloudClient(harness.ctx);
    const admin = await createTestAdmin(harness, { username: 'boss', email: 'boss@example.com' });
    const regular = await createTestUser(harness, { username: 'member', email: 'member@example.com', role: 'user' });

    // Non-admin gets 403 on admin routes
    const denied = await api.get('/api/admin/users', { token: regular.token });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: 'forbidden' });

    // Admin creates a second user
    const createRes = await api.post('/api/admin/users', {
      token: admin.token,
      json: {
        username: 'carol',
        password: 'carol-password-123',
        email: 'carol@example.com',
        display_name: 'Carol Engineer',
        role: 'user',
      },
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { user: { id: string; username: string; display_name: string } };
    expect(created.user.display_name).toBe('Carol Engineer');

    // Duplicate username rejected
    const dupRes = await api.post('/api/admin/users', {
      token: admin.token,
      json: { username: 'CAROL', password: 'another-password-123' },
    });
    expect(dupRes.status).toBe(409);
    expect(await dupRes.json()).toMatchObject({ error: 'name_taken' });

    // Search & pagination
    const searchRes = await api.get('/api/admin/users?q=Engineer&limit=10&offset=0', { token: admin.token });
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as { users: Array<{ id: string }>; total: number };
    expect(searchBody.total).toBe(1);
    expect(searchBody.users[0]!.id).toBe(created.user.id);

    // Cannot demote or disable the last active admin
    const demoteLast = await api.patch(`/api/admin/users/${admin.user.id}`, { token: admin.token, json: { role: 'user' } });
    expect(demoteLast.status).toBe(409);
    expect(await demoteLast.json()).toMatchObject({ error: 'last_admin' });

    const disableLast = await api.patch(`/api/admin/users/${admin.user.id}`, { token: admin.token, json: { status: 'disabled' } });
    expect(disableLast.status).toBe(409);
    expect(await disableLast.json()).toMatchObject({ error: 'last_admin' });

    // Cannot delete self
    const selfDel = await api.delete(`/api/admin/users/${admin.user.id}`, { token: admin.token });
    expect(selfDel.status).toBe(400);
    expect(await selfDel.json()).toMatchObject({ error: 'cannot_delete_self' });

    // Promote Carol to admin -> now boss can be demoted
    const promote = await api.patch(`/api/admin/users/${created.user.id}`, { token: admin.token, json: { role: 'admin' } });
    expect(promote.status).toBe(200);
    expect(((await promote.json()) as { user: { role: string } }).user.role).toBe('admin');

    // Admin can reset another user's MFA
    await api.enrollTotp({ token: regular.token }, harness.clock);
    const resetMfa = await api.post(`/api/admin/users/${regular.user.id}/reset-mfa`, { token: admin.token });
    expect(resetMfa.status).toBe(204);
    const meAfterReset = (await (await api.me({ token: regular.token })).json()) as { user: { totp_enabled: boolean } };
    expect(meAfterReset.user.totp_enabled).toBe(false);
  });

  test('disabling or deleting a user revokes sessions/devices/leases and kicks active HubSignalingDO sockets immediately', async () => {
    harness = await createTestHarness();
    const { ctx, db, clock } = harness;
    const admin = await createTestAdmin(harness, { username: 'sysadmin', email: 'sysadmin@example.com' });
    const target = await createTestUser(harness, { username: 'bob', email: 'bob@example.com' });
    const doomed = await createTestUser(harness, { username: 'eve', email: 'eve@example.com' });

    const { env, dos } = createMockWorkerEnv({ sqlite: db, now: clock.now });
    const workerFetch = (path: string, opts?: Parameters<typeof buildCloudRequest>[1]) =>
      handleWorkerFetch(buildCloudRequest(path, opts), env, { now: clock.now });

    // Bob registers a published Hub & device, opens BOTH Hub and Client WebSockets via Worker DO!
    const hub = await registerHub(ctx, {
      accountId: target.user.id,
      name: 'Bob Hub',
      hubPubkey: base64UrlEncode(randomBytes(32)),
      published: true,
    });
    const device = await registerDevice(ctx, {
      accountId: target.user.id,
      name: 'Bob Phone',
      pubkey: base64UrlEncode(randomBytes(32)),
      deviceClass: 'mobile',
    });

    const hubTktRes = await workerFetch('/v1/signal/tickets', {
      method: 'POST',
      token: target.token,
      json: { hubId: hub.hubId, role: 'hub' },
    });
    const { ticket: hubTicket } = (await hubTktRes.json()) as { ticket: string };
    await workerFetch(`/v1/signal/${hub.hubId}?ticket=${encodeURIComponent(hubTicket)}`, { headers: { Upgrade: 'websocket' } });

    const cliTktRes = await workerFetch('/v1/signal/tickets', {
      method: 'POST',
      token: target.token,
      json: { hubId: hub.hubId, role: 'client', deviceId: device.id },
    });
    const { ticket: clientTicket, lease } = (await cliTktRes.json()) as {
      ticket: string;
      lease: { lease: { id: string }; leaseToken: string };
    };
    await workerFetch(`/v1/signal/${hub.hubId}?ticket=${encodeURIComponent(clientTicket)}`, { headers: { Upgrade: 'websocket' } });

    expect(dos.get(hub.hubId)?.state.getWebSockets('role:hub')).toHaveLength(1);
    expect(dos.get(hub.hubId)?.state.getWebSockets('role:client')).toHaveLength(1);

    // Admin disables Bob -> kicks BOTH Hub and Client sockets, revokes session & lease!
    const disableRes = await workerFetch(`/api/admin/users/${target.user.id}`, {
      method: 'PATCH',
      token: admin.token,
      json: { status: 'disabled' },
    });
    expect(disableRes.status).toBe(200);
    expect(dos.get(hub.hubId)?.state.getWebSockets()).toHaveLength(0);

    // Bob's session is dead
    expect((await workerFetch('/api/auth/me', { token: target.token })).status).toBe(401);

    // Bob's lease renewal fails immediately
    await expect(renewSessionLease(ctx, { leaseId: lease.lease.id, leaseToken: lease.leaseToken })).rejects.toMatchObject({ status: 403 });

    // Eve registers a Hub and connects, then admin DELETES Eve -> kicks socket and cascades DB rows!
    const eveHub = await registerHub(ctx, {
      accountId: doomed.user.id,
      name: 'Eve Hub',
      hubPubkey: base64UrlEncode(randomBytes(32)),
      published: true,
    });
    const eveTkt = (await (
      await workerFetch('/v1/signal/tickets', {
        method: 'POST',
        token: doomed.token,
        json: { hubId: eveHub.hubId, role: 'hub' },
      })
    ).json()) as { ticket: string };
    await workerFetch(`/v1/signal/${eveHub.hubId}?ticket=${encodeURIComponent(eveTkt.ticket)}`, { headers: { Upgrade: 'websocket' } });
    expect(dos.get(eveHub.hubId)?.state.getWebSockets('role:hub')).toHaveLength(1);

    const delRes = await workerFetch(`/api/admin/users/${doomed.user.id}`, { method: 'DELETE', token: admin.token });
    expect(delRes.status).toBe(204);
    expect(dos.get(eveHub.hubId)?.state.getWebSockets()).toHaveLength(0);
    expect(await db.first('SELECT 1 FROM hub_directory WHERE hub_id = ?', [eveHub.hubId])).toBeNull();
  });

  test('admin settings encrypts OIDC client_secret at rest, exposes redirect_uri, and tests discovery', async () => {
    const idp = await createMockOidcIdp({ alg: 'RS256', now: () => harness!.clock.now() });
    harness = await createTestHarness({
      fetchImpl: idp.createFetch(),
      config: { publicUrl: 'https://cloud.example.test' },
    });
    const { ctx, db } = harness;
    const api = createCloudClient(ctx);
    const admin = await createTestAdmin(harness);

    const getBefore = await api.get('/api/admin/settings', { token: admin.token });
    expect(getBefore.status).toBe(200);
    const before = (await getBefore.json()) as {
      site: { name: string };
      oidc: { enabled: boolean; client_secret_set: boolean; redirect_uri: string };
    };
    expect(before.oidc.enabled).toBe(false);
    expect(before.oidc.client_secret_set).toBe(false);
    expect(before.oidc.redirect_uri).toBe('https://cloud.example.test/api/auth/oidc/callback');

    // Update site name + OIDC settings with a secret
    const putRes = await api.put('/api/admin/settings', {
      token: admin.token,
      json: {
        site: { name: 'Acme Cloud' },
        oidc: {
          enabled: true,
          issuer: idp.issuer,
          client_id: idp.clientId,
          client_secret: 'super-secret-oidc-key',
          button_label: 'Sign in with Acme SSO',
          admin_group: 'cloud-admins',
          auto_register: true,
          allow_email_link: true,
        },
      },
    });
    expect(putRes.status).toBe(200);
    const updated = (await putRes.json()) as {
      site: { name: string };
      oidc: Record<string, unknown>;
    };
    expect(updated.site.name).toBe('Acme Cloud');
    expect(updated.oidc.client_secret_set).toBe(true);
    expect(updated.oidc.client_secret).toBeUndefined();

    // Verify D1 stores encrypted ciphertext (NEVER plaintext secret!)
    const rawRow = await db.first<{ value: string }>("SELECT value FROM settings WHERE key = 'oidc'");
    expect(rawRow!.value).not.toContain('super-secret-oidc-key');
    expect(JSON.parse(rawRow!.value).client_secret).toMatch(/^v1\./);

    // Clearing secret via null clears client_secret_set
    const clearRes = await api.put('/api/admin/settings', {
      token: admin.token,
      json: { oidc: { client_secret: null } },
    });
    expect(clearRes.status).toBe(200);
    expect(((await clearRes.json()) as { oidc: { client_secret_set: boolean } }).oidc.client_secret_set).toBe(false);

    // Test OIDC discovery endpoint (valid & failing)
    const testOk = await api.post('/api/admin/oidc/test', { token: admin.token, json: { issuer: idp.issuer } });
    expect(testOk.status).toBe(200);
    expect(await testOk.json()).toMatchObject({ ok: true, discovery: { issuer: idp.issuer } });

    const testFail = await api.post('/api/admin/oidc/test', {
      token: admin.token,
      json: { issuer: 'https://unreachable.example.invalid' },
    });
    expect(testFail.status).toBe(200);
    expect(await testFail.json()).toMatchObject({ ok: false });
  });
});
