import { setHubPublished } from '../src/core/directory';
import { issueSignalingTicket } from '../src/core/signaling';
import { test, expect } from 'bun:test';
import { base64UrlEncode, randomBytes } from '../src/core/crypto';
import { pruneExpiredRecords } from '../src/db/migrations';
import { createTestHarness, createTestUser, createCloudClient } from './helpers';

test('a registration survives a long shutdown, cannot act as an account or another hub, and can be revoked separately', async () => {
  const h = await createTestHarness();
  try {
    const api = createCloudClient(h.ctx);
    const { token, user } = await createTestUser(h, { username: 'owner' });
    const url = '/v1/hubs/office';
    const details = { name: 'Office', hubPubkey: base64UrlEncode(randomBytes(32)) };
    const register = async () =>
      (await (await api.post(url + '/registration', { token, json: details })).json()) as { registration: string; registrationId: string };
    const { registration, registrationId } = await register();
    expect(registration).toBeTruthy();
    const session = async () => api.post(url + '/session', { token: registration });
    expect((await api.me({ token: registration })).status).toBe(401);
    const first = (await (await session()).json()) as { token: string };
    expect(first.token).toBeTruthy();
    expect((await api.me(first)).status).toBe(401);
    expect((await api.post('/v1/hubs/wrong/publish', { token: first.token, json: { published: true } })).status).toBe(403);
    expect((await api.post('/v1/signal/tickets', { token: first.token, json: { hubId: 'office', role: 'client' } })).status).toBe(403);
    const stored = JSON.stringify(await h.db.all('SELECT * FROM hub_registrations'));
    expect(stored).not.toContain(registration);
    expect(await (await api.get('/v1/hubs', { token })).json()).toMatchObject({ hubs: [{ hubId: 'office', registrationId }] });
    expect((await api.post(url + '/publish', { token: first.token, json: { published: true } })).status).toBe(200);
    expect((await api.post(url + '/pairing-window', { token })).status).toBe(401);
    expect((await api.post(url + '/pairing-window', { token: first.token })).status).toBe(200);
    const created = await api.post('/v1/pairing/sessions', { token, json: { hubId: 'office', directory: true } });
    const { session: request } = (await created.json()) as { session: { id: string } };
    expect((await api.post('/v1/pairing/sessions/' + request.id + '/confirm', { token, json: {} })).status).toBe(403);
    h.clock.advance(400 * 86400000);
    await pruneExpiredRecords(h.db, h.clock.now());
    const publish = (bearer: string) => api.post(url + '/publish', { token: bearer, json: { published: true } });
    expect((await publish(first.token)).status).toBe(401);
    const next = (await (await session()).json()) as { token: string };
    expect((await publish(next.token)).status).toBe(200);
    const { createSession } = await import('../src/core/auth');
    const fresh = await createSession(h.ctx, { userId: user.id, kind: 'web', name: null, mfaPending: false });
    expect((await api.delete(url + '/registration/' + registrationId, { token: fresh.token })).status).toBe(200);
    expect(h.revokedHubNotifications).toContainEqual({ hubId: 'office', reason: 'registration_revoked' });
    expect((await session()).status).toBe(401);
    expect((await publish(next.token)).status).toBe(401);
    // A request admitted under the revoked grant cannot write after a
    // replacement publisher has registered and gone online.
    const current = await api.post(url + '/registration', { token: fresh.token, json: details });
    expect(current.status).toBe(201);
    const identity = { hubId: 'office', accountId: user.id };
    await setHubPublished(h.ctx, { ...identity, published: true });
    await expect(setHubPublished(h.ctx, { ...identity, published: false, registrationId })).rejects.toBeDefined();
    await expect(issueSignalingTicket(h.ctx, { ...identity, role: 'hub', registrationId })).rejects.toMatchObject({
      code: 'registration_revoked',
    });
  } finally {
    h.close();
  }
});
