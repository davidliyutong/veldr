import { afterEach, describe, expect, test } from 'bun:test';
import type { CloudConfig } from '../src/types';
import { base64UrlEncode, randomBytes, hmacBase64, timingSafeEqualString } from '../src/core/crypto';
import { registerDevice, revokeDevice } from '../src/core/devices';
import {
  heartbeatHub,
  getHubById,
  listOwnedHubs,
  listPublishedDirectoryHubs,
  MAX_HUBS_PER_ACCOUNT,
  registerHub,
  setHubOfflineIfGeneration,
  setHubPublished,
} from '../src/core/directory';
import { applyLocalMigrations, loadInitialMigrationSql, pruneExpiredRecords } from '../src/db/migrations';
import { BunSqliteAdapter } from '../src/db/sqlite';
import {
  DEFAULT_CLOUDFLARE_STUN_URL,
  generateCloudflareTurnCredentials,
  generateTurnCredentials,
  issueSignalingTicket,
  issueTurnCredentialsForAccount,
  MAX_TURN_TTL_SECONDS,
  redeemSignalingTicket,
} from '../src/core/signaling';
import {
  DEFAULT_PRESENCE_CHECK_INTERVAL_MS,
  DO_HEADER_ACCOUNT_ID,
  DO_HEADER_DEVICE_CLASS,
  DO_HEADER_DEVICE_ID,
  DO_HEADER_HUB_ID,
  DO_HEADER_LEASE_ID,
  DO_HEADER_PEER_ID,
  DO_HEADER_ROLE,
  HubSignalingDO,
} from '../src/do/hubSignaling';
import { buildWorkerConfig, createWorkerFetch, handleWorkerFetch, type WorkerEnv } from '../src/worker';
import {
  createD1Shim,
  createMockSignalingDOHarness,
  createMockWorkerEnv,
  createTestHarness,
  createTestUser,
  type TestHarness,
} from './helpers';
import { withExpectedConsole } from './console-guard';

let harness: TestHarness | null = null;

afterEach(() => {
  harness?.close();
  harness = null;
});

async function setupUserHubDevice(h: TestHarness) {
  const auth = await createTestUser(h, { username: 'signaluser', email: 'signal@example.com' });
  const hub = await registerHub(h.ctx, {
    accountId: auth.user.id,
    name: 'GPU Server Hub',
    hubPubkey: base64UrlEncode(randomBytes(32)),
    endpoints: [
      { kind: 'rtc', priority: 20 },
      { kind: 'wss', url: 'wss://hub.example.invalid:8443/hublink', certPin: 'sha256:abc123', priority: 10 },
    ],
  });
  const device = await registerDevice(h.ctx, {
    accountId: auth.user.id,
    name: 'Laptop',
    pubkey: base64UrlEncode(randomBytes(32)),
    deviceClass: 'desktop',
  });
  return { auth: { account: auth.user, token: auth.token }, hub, device };
}

async function verifyTurnCredentials(config: CloudConfig, input: { username: string; credential: string; now: number }): Promise<boolean> {
  if (!config.turnSharedSecret) return false;
  const colonIdx = input.username.indexOf(':');
  if (colonIdx <= 0) return false;
  const expSec = Number(input.username.slice(0, colonIdx));
  if (!Number.isFinite(expSec) || expSec <= Math.floor(input.now / 1000)) return false;
  const alg = config.turnHmacAlgorithm ?? 'SHA-1';
  const expected = await hmacBase64(config.turnSharedSecret, input.username, alg);
  return timingSafeEqualString(expected, input.credential);
}

function hubHeaders(hub: { hubId: string; accountId: string }, peer = 'hub:' + hub.hubId) {
  return {
    [DO_HEADER_HUB_ID]: hub.hubId,
    [DO_HEADER_ACCOUNT_ID]: hub.accountId,
    [DO_HEADER_ROLE]: 'hub',
    [DO_HEADER_PEER_ID]: peer,
  };
}

describe('Hub directory, signaling tickets, TURN credentials, and HubSignalingDO', () => {
  test('Hub directory enforces opt-in publishing and sorts candidate endpoints by priority', async () => {
    harness = await createTestHarness();
    const { auth, hub } = await setupUserHubDevice(harness);

    // Unpublished by default: hidden from discovery directory.
    expect(hub.published).toBe(false);
    expect(hub.endpoints.map((e) => e.kind)).toEqual(['wss', 'rtc']);
    expect(await listPublishedDirectoryHubs(harness.ctx, auth.account.id)).toHaveLength(0);

    // Opt-in publish exposes Hub in directory.
    const published = await setHubPublished(harness.ctx, {
      accountId: auth.account.id,
      hubId: hub.hubId,
      published: true,
    });
    expect(published.published).toBe(true);
    const visible = await listPublishedDirectoryHubs(harness.ctx, auth.account.id);
    expect(visible).toHaveLength(1);
    expect(visible[0]!.hubId).toBe(hub.hubId);

    // Unpublish hides Hub again.
    await setHubPublished(harness.ctx, { accountId: auth.account.id, hubId: hub.hubId, published: false });
    expect(await listPublishedDirectoryHubs(harness.ctx, auth.account.id)).toHaveLength(0);
  });

  test('one-time signaling tickets redeem atomically once, enforce rate limits, and issue verifiable TURN credentials', async () => {
    harness = await createTestHarness({
      config: {
        ticketTtlMs: 30_000,
        rateLimits: {
          ticketIssuePerDevice: { limit: 3, windowMs: 60_000 },
          ticketIssuePerAccount: { limit: 10, windowMs: 60_000 },
        },
      },
    });
    const { auth, hub, device } = await setupUserHubDevice(harness);
    await setHubPublished(harness.ctx, { accountId: auth.account.id, hubId: hub.hubId, published: true });

    const issued = await issueSignalingTicket(harness.ctx, {
      accountId: auth.account.id,
      hubId: hub.hubId,
      role: 'client',
      deviceId: device.id,
    });
    expect(issued.lease).toBeDefined();
    expect(issued.turn.urls.length).toBeGreaterThan(0);

    // TURN credentials verify before expiry and fail after expiry.
    expect(
      await verifyTurnCredentials(harness.ctx.config, {
        username: issued.turn.username,
        credential: issued.turn.credential,
        now: harness.clock.now(),
      }),
    ).toBe(true);

    // Concurrent ticket redemption allows EXACTLY ONE winner (single-use).
    const redemptions = await Promise.allSettled(
      Array.from({ length: 5 }, () => redeemSignalingTicket(harness!.ctx, { hubId: hub.hubId, ticket: issued.ticket })),
    );
    expect(redemptions.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(redemptions.filter((r) => r.status === 'rejected')).toHaveLength(4);

    // Ticket TTL expiry check
    const expiring = await issueSignalingTicket(harness.ctx, {
      accountId: auth.account.id,
      hubId: hub.hubId,
      role: 'client',
      deviceId: device.id,
    });
    const third = await issueSignalingTicket(harness.ctx, {
      accountId: auth.account.id,
      hubId: hub.hubId,
      role: 'client',
      deviceId: device.id,
    });
    expect(third.ticket).toBeTruthy();

    // 4th ticket hits per-device ticket issuance rate limit (limit=3).
    await expect(
      issueSignalingTicket(harness.ctx, {
        accountId: auth.account.id,
        hubId: hub.hubId,
        role: 'client',
        deviceId: device.id,
      }),
    ).rejects.toMatchObject({ status: 429, code: 'ticket_rate_limited' });

    // Advance past ticket TTL (30s) -> redemption rejected with 410 ticket_expired.
    harness.clock.advance(31_000);
    await expect(redeemSignalingTicket(harness.ctx, { hubId: hub.hubId, ticket: expiring.ticket })).rejects.toMatchObject({
      status: 410,
      code: 'ticket_expired',
    });

    // TURN TTL cap check & SHA-256 support
    const turnCap = await generateTurnCredentials(
      { ...harness.ctx.config, turnHmacAlgorithm: 'SHA-256' },
      { subject: 'hub:dev', now: harness.clock.now(), ttlSeconds: 99999 },
    );
    expect(turnCap.ttlSeconds).toBe(MAX_TURN_TTL_SECONDS);
    expect(
      await verifyTurnCredentials(
        { ...harness.ctx.config, turnHmacAlgorithm: 'SHA-256' },
        { username: turnCap.username, credential: turnCap.credential, now: harness.clock.now() },
      ),
    ).toBe(true);
    expect(
      await verifyTurnCredentials(
        { ...harness.ctx.config, turnHmacAlgorithm: 'SHA-256' },
        {
          username: turnCap.username,
          credential: turnCap.credential,
          now: harness.clock.now() + (MAX_TURN_TTL_SECONDS + 10) * 1000,
        },
      ),
    ).toBe(false);
  });

  test('HubSignalingDO maintains presence across simulated hibernation, relays SDP+ICE, and kicks revoked devices', async () => {
    harness = await createTestHarness();
    const { user } = await createTestUser(harness);
    const hub = await registerHub(harness.ctx, {
      accountId: user.id,
      hubId: 'hub_alpha',
      name: 'Alpha',
      hubPubkey: base64UrlEncode(randomBytes(32)),
      published: true,
    });
    let now = 1_760_000_000_000;
    const doHarness = createMockSignalingDOHarness(() => now, createD1Shim(harness.db));

    // 1. Hub connects
    const hubConn = await doHarness.connect(hubHeaders(hub));
    expect(hubConn.response.status).toBe(101);
    expect(hubConn.client.popJson()).toMatchObject({ type: 'welcome', role: 'hub', hubOnline: true });

    // 2. Client connects -> receives welcome(hubOnline=true) and Hub receives peer_joined
    const clientConn = await doHarness.connect({
      [DO_HEADER_HUB_ID]: 'hub_alpha',
      [DO_HEADER_ROLE]: 'client',
      [DO_HEADER_PEER_ID]: 'peer_1',
      [DO_HEADER_DEVICE_ID]: 'dev_mobile_1',
      [DO_HEADER_DEVICE_CLASS]: 'mobile',
      [DO_HEADER_LEASE_ID]: 'lease_1',
    });
    expect(clientConn.response.status).toBe(101);
    expect(clientConn.client.popJson()).toMatchObject({
      type: 'welcome',
      role: 'client',
      peerId: 'peer_1',
      deviceId: 'dev_mobile_1',
      hubOnline: true,
    });
    expect(hubConn.client.popJson()).toMatchObject({
      type: 'peer_joined',
      peerId: 'peer_1',
      deviceId: 'dev_mobile_1',
      deviceClass: 'mobile',
    });

    // 3. Simulate Durable Object hibernation (brand new instance with empty JS memory!)
    const wokenDO = doHarness.simulateHibernation();
    now += 15_000;

    // Client sends SDP offer (even attempting to spoof fromDeviceId -> server stamps authoritative metadata)
    await wokenDO.webSocketMessage(
      clientConn.server as unknown as WebSocket,
      JSON.stringify({
        type: 'offer',
        sessionId: 'sess-1',
        sdp: 'v=0\r\no=client 1 2 IN IP4 127.0.0.1\r\n',
        fromDeviceId: 'spoofed',
      }),
    );
    const offerAtHub = hubConn.client.popJson();
    expect(offerAtHub).toMatchObject({
      type: 'offer',
      sessionId: 'sess-1',
      sdp: 'v=0\r\no=client 1 2 IN IP4 127.0.0.1\r\n',
      fromPeerId: 'peer_1',
      fromDeviceId: 'dev_mobile_1',
      fromRole: 'client',
    });

    // Hub replies with SDP answer + ICE candidate targeted at peer_1
    await wokenDO.webSocketMessage(
      hubConn.server as unknown as WebSocket,
      JSON.stringify({
        type: 'answer',
        sessionId: 'sess-1',
        targetPeerId: 'peer_1',
        sdp: 'v=0\r\no=hub 3 4 IN IP4 127.0.0.1\r\n',
      }),
    );
    expect(clientConn.client.popJson()).toMatchObject({
      type: 'answer',
      sessionId: 'sess-1',
      sdp: 'v=0\r\no=hub 3 4 IN IP4 127.0.0.1\r\n',
      fromRole: 'hub',
    });

    await wokenDO.webSocketMessage(
      hubConn.server as unknown as WebSocket,
      JSON.stringify({
        type: 'ice',
        sessionId: 'sess-1',
        targetPeerId: 'peer_1',
        candidate: 'candidate:1 1 UDP 2122252543 192.0.2.10 49152 typ host',
        sdpMid: '0',
        sdpMLineIndex: 0,
      }),
    );
    expect(clientConn.client.popJson()).toMatchObject({
      type: 'ice',
      sessionId: 'sess-1',
      candidate: 'candidate:1 1 UDP 2122252543 192.0.2.10 49152 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    });

    // 4. Status endpoint reflects live sockets after hibernation
    const statusRes = await wokenDO.fetch(new Request('https://hub-signaling.internal/status'));
    expect(await statusRes.json()).toMatchObject({ hubOnline: true, clientCount: 1 });

    // 5. Revoking device kicks its WebSocket immediately with code 4003 & notifies Hub
    const revokeRes = await wokenDO.fetch(
      new Request('https://hub-signaling.internal/revoke-device', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: 'dev_mobile_1' }),
      }),
    );
    expect(await revokeRes.json()).toMatchObject({ ok: true, revokedSockets: 1 });
    expect(clientConn.client.popJson()).toMatchObject({ type: 'revoked', reason: 'device_revoked' });
    expect(clientConn.client.closed).toBe(true);
    expect(clientConn.client.closeCode).toBe(4003);
    expect(hubConn.client.popJson()).toMatchObject({
      type: 'peer_left',
      peerId: 'peer_1',
      deviceId: 'dev_mobile_1',
      reason: 'device_revoked',
    });
    expect(hubConn.client.popJson()).toMatchObject({
      type: 'revoked',
      deviceId: 'dev_mobile_1',
      reason: 'device_revoked',
    });

    // 5b. Even when a device has no active signaling WS (e.g. P2P WebRTC stayed open), Hub still receives `revoked`
    const revokeNoWs = await wokenDO.fetch(
      new Request('https://hub-signaling.internal/revoke-device', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: 'dev_mobile_p2p_only' }),
      }),
    );
    expect(await revokeNoWs.json()).toMatchObject({ ok: true, revokedSockets: 0 });
    expect(hubConn.client.popJson()).toMatchObject({
      type: 'revoked',
      deviceId: 'dev_mobile_p2p_only',
      reason: 'device_revoked',
    });

    // 6. Hub disconnect announces presence=false to remaining clients
    const client2 = await doHarness.connect({
      [DO_HEADER_HUB_ID]: 'hub_alpha',
      [DO_HEADER_ROLE]: 'client',
      [DO_HEADER_PEER_ID]: 'peer_2',
      [DO_HEADER_DEVICE_ID]: 'dev_desktop_2',
      [DO_HEADER_DEVICE_CLASS]: 'desktop',
    });
    client2.client.drainJson();
    hubConn.server.close(1000, 'shutdown');
    await wokenDO.webSocketClose(hubConn.server as unknown as WebSocket, 1000, 'shutdown', true);
    expect(client2.client.popJson()).toMatchObject({ type: 'presence', hubId: 'hub_alpha', online: false });
  });

  test('HubSignalingDO owns D1 hub_directory.online across connect, hibernated close, error close, and Worker upgrade', async () => {
    // Compile-time check: Cloudflare DurableObjectState + WorkerEnv satisfy HubSignalingDO constructor.
    const checkWorkerCtor: (state: DurableObjectState, env: WorkerEnv) => HubSignalingDO = (s, e) => new HubSignalingDO(s, e);
    expect(typeof checkWorkerCtor).toBe('function');

    harness = await createTestHarness();
    const { auth, hub } = await setupUserHubDevice(harness);
    await setHubPublished(harness.ctx, { accountId: auth.account.id, hubId: hub.hubId, published: true });

    const { env, dos } = createMockWorkerEnv({ sqlite: harness.db, now: harness.clock.now });
    const overrides = { now: harness.clock.now };

    // Starts offline at generation 0.
    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(false);
    expect(await harness.db.first<{ generation: number }>('SELECT generation FROM hub_directory WHERE hub_id = ?', [hub.hubId])).toEqual({
      generation: 0,
    });

    // Worker upgrades a Hub signaling WebSocket -> HubSignalingDO writes online = 1, generation = 1, and arms alarm.
    const tkt1Res = await handleWorkerFetch(
      new Request('https://api.example.test/v1/signal/tickets', {
        method: 'POST',
        headers: { Authorization: `Bearer ${auth.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hubId: hub.hubId, role: 'hub' }),
      }),
      env,
      overrides,
    );
    expect(tkt1Res.status).toBe(201);
    const { ticket: hubTicket1 } = (await tkt1Res.json()) as { ticket: string };

    const ws1Res = await handleWorkerFetch(
      new Request(`https://api.example.test/v1/signal/${hub.hubId}?ticket=${encodeURIComponent(hubTicket1)}`, {
        method: 'GET',
        headers: { Upgrade: 'websocket', [DO_HEADER_ACCOUNT_ID]: 'untrusted', [DO_HEADER_HUB_ID]: 'unknown' },
      }),
      env,
      overrides,
    );
    expect(ws1Res.status).toBe(101);
    const hubDO = dos.get(hub.hubId)!;
    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(true);
    expect(await harness.db.first<{ generation: number }>('SELECT generation FROM hub_directory WHERE hub_id = ?', [hub.hubId])).toEqual({
      generation: 1,
    });
    expect(await hubDO.state.storage.getAlarm()).toBe(harness.clock.now() + DEFAULT_PRESENCE_CHECK_INTERVAL_MS);

    // Simulate hibernation, then hub disconnects cleanly -> D1 online transitions back to 0 and alarm is cleared.
    const hubWs1 = hubDO.state.getWebSockets('role:hub')[0]!;
    const wokenDO = hubDO.simulateHibernation();
    harness.clock.advance(10_000);
    hubWs1.close(1000, 'hub_shutdown');
    await wokenDO.webSocketClose(hubWs1, 1000, 'hub_shutdown', true);

    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(false);
    expect(await harness.db.first<{ generation: number }>('SELECT generation FROM hub_directory WHERE hub_id = ?', [hub.hubId])).toEqual({
      generation: 1,
    });
    expect(await hubDO.state.storage.getAlarm()).toBeNull();

    // A write may have reached D1 before a previous DO persisted its
    // generation. Both stores must advance above that value.
    await harness.db.run('UPDATE hub_directory SET generation = 7 WHERE hub_id = ?', [hub.hubId]);
    harness.clock.advance(5_000);
    const conn2 = await hubDO.connect(hubHeaders(hub));
    expect(conn2.response.status).toBe(101);
    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(true);
    expect(await harness.db.first<{ generation: number }>('SELECT generation FROM hub_directory WHERE hub_id = ?', [hub.hubId])).toEqual({
      generation: 8,
    });

    const wokenDO2 = hubDO.simulateHibernation();
    harness.clock.advance(15_000);
    conn2.server.close(1006, 'abnormal');
    await wokenDO2.webSocketError(conn2.server as unknown as WebSocket, new Error('socket_reset'));
    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(false);
    expect(await hubDO.state.storage.getAlarm()).toBeNull();
  });

  test('a stale upgrade cannot take a socket or publish presence after a directory change', async () => {
    harness = await createTestHarness();
    const { hub } = await setupUserHubDevice(harness);
    const { ctx, db, clock } = harness;
    const { state, doInstance } = createMockSignalingDOHarness(clock.now, createD1Shim(db));
    const attempt = async (accountId = hub.accountId) => {
      const response = await doInstance.fetch(
        new Request('https://hub-signaling.internal/connect', {
          headers: { Upgrade: 'websocket', ...hubHeaders({ ...hub, accountId }) },
        }),
      );
      expect(response.status).toBe(403);
      expect(state.getWebSockets()).toHaveLength(0);
      expect(await state.storage.getAlarm()).toBeNull();
      expect((await getHubById(db, hub.hubId))?.online).toBe(false);
    };
    await attempt();
    await setHubPublished(ctx, { accountId: hub.accountId, hubId: hub.hubId, published: true });
    await attempt('former-owner');
    await db.run("UPDATE users SET status = 'disabled' WHERE id = ?", [hub.accountId]);
    await attempt();
  });

  test('HubSignalingDO immediate reconnect stays online = 1 when old close arrives after new open', async () => {
    harness = await createTestHarness();
    const { auth, hub } = await setupUserHubDevice(harness);
    await setHubPublished(harness.ctx, { accountId: auth.account.id, hubId: hub.hubId, published: true });

    const doHarness = createMockSignalingDOHarness(harness.clock.now, createD1Shim(harness.db));

    // Client connects to observe presence events.
    const clientConn = await doHarness.connect({
      [DO_HEADER_HUB_ID]: hub.hubId,
      [DO_HEADER_ROLE]: 'client',
      [DO_HEADER_PEER_ID]: 'peer_watch',
      [DO_HEADER_DEVICE_ID]: 'dev_watch',
      [DO_HEADER_DEVICE_CLASS]: 'mobile',
    });
    clientConn.client.drainJson();

    // 1. Hub connects (generation 1).
    const conn1 = await doHarness.connect(hubHeaders(hub));
    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(true);
    expect(clientConn.client.popJson()).toMatchObject({ type: 'presence', hubId: hub.hubId, online: true });

    // 2. Hub reconnects immediately while conn1 is superseded (generation 2).
    harness.clock.advance(1_000);
    const conn2 = await doHarness.connect(hubHeaders(hub));
    expect(conn1.server.closed).toBe(true);
    expect(conn1.server.closeCode).toBe(4001);
    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(true);
    expect(await harness.db.first<{ generation: number }>('SELECT generation FROM hub_directory WHERE hub_id = ?', [hub.hubId])).toEqual({
      generation: 2,
    });
    clientConn.client.drainJson();

    // Delayed close + error from conn1 arrive AFTER conn2 opened (even across hibernation).
    const woken1 = doHarness.simulateHibernation();
    await woken1.webSocketClose(conn1.server as unknown as WebSocket, 1006, 'stale_close', false);
    await woken1.webSocketError(conn1.server as unknown as WebSocket, new Error('stale_error'));
    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(true);
    expect(await doHarness.state.storage.getAlarm()).not.toBeNull();
    expect(clientConn.client.drainJson()).toHaveLength(0);

    // 3. conn2 drops silently BEFORE conn3 opens, then conn2's close arrives AFTER conn3 opened (generation 3).
    doHarness.dropSocketSilently(conn2.server);
    harness.clock.advance(1_000);
    const conn3 = await doHarness.connect(hubHeaders(hub));
    clientConn.client.drainJson();
    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(true);
    expect(await harness.db.first<{ generation: number }>('SELECT generation FROM hub_directory WHERE hub_id = ?', [hub.hubId])).toEqual({
      generation: 3,
    });

    const woken2 = doHarness.simulateHibernation();
    await woken2.webSocketClose(conn2.server as unknown as WebSocket, 1006, 'delayed_drop', false);
    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(true);
    expect(clientConn.client.drainJson()).toHaveLength(0);

    // 4. Even at the SQL level, a stale-generation offline write cannot clobber generation 3.
    const staleWriteApplied = await setHubOfflineIfGeneration(harness.db, hub.hubId, 2, harness.clock.now());
    expect(staleWriteApplied).toBe(false);
    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(true);

    // 5. Closing the current active connection (generation 3) cleanly marks offline.
    conn3.server.close(1000, 'clean_exit');
    await woken2.webSocketClose(conn3.server as unknown as WebSocket, 1000, 'clean_exit', true);
    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(false);
    expect(clientConn.client.popJson()).toMatchObject({ type: 'presence', hubId: hub.hubId, online: false });
  });

  test('HubSignalingDO alarm fallback reconciles lost close events without timing out healthy >1h connections', async () => {
    harness = await createTestHarness();
    const { auth, hub } = await setupUserHubDevice(harness);
    await setHubPublished(harness.ctx, { accountId: auth.account.id, hubId: hub.hubId, published: true });

    const doHarness = createMockSignalingDOHarness(harness.clock.now, createD1Shim(harness.db));
    const connectedAt = harness.clock.now();

    const hubConn = await doHarness.connect(hubHeaders(hub));
    const clientConn = await doHarness.connect({
      [DO_HEADER_HUB_ID]: hub.hubId,
      [DO_HEADER_ROLE]: 'client',
      [DO_HEADER_PEER_ID]: 'peer_long',
      [DO_HEADER_DEVICE_ID]: 'dev_long',
      [DO_HEADER_DEVICE_CLASS]: 'mobile',
    });
    clientConn.client.drainJson();

    // 1. Healthy >1h connection (75 minutes = 15 x 5-min alarms, zero heartbeats, retention cron running):
    //    must stay online = 1 and keep rescheduling the periodic alarm.
    for (let i = 0; i < 15; i++) {
      harness.clock.advance(DEFAULT_PRESENCE_CHECK_INTERVAL_MS);
      doHarness.simulateHibernation();
      expect(await doHarness.fireAlarmIfDue()).toBe(true);
      await pruneExpiredRecords(harness.db, harness.clock.now());
    }

    const after75Min = await getHubById(harness.db, hub.hubId);
    expect(after75Min?.online).toBe(true);
    expect(after75Min?.lastSeenAt).toBe(connectedAt);
    expect(await doHarness.state.storage.getAlarm()).toBe(harness.clock.now() + DEFAULT_PRESENCE_CHECK_INTERVAL_MS);
    expect(clientConn.client.drainJson()).toHaveLength(0);
    const statusRes = await doHarness.doInstance.fetch(new Request('https://hub-signaling.internal/status'));
    expect(await statusRes.json()).toMatchObject({ hubOnline: true, clientCount: 1 });

    // 2. Lost close event: hub socket disappears silently without webSocketClose/webSocketError,
    //    followed by DO eviction/hibernation. The next 5-min alarm detects no hub sockets and sets online = 0.
    doHarness.dropSocketSilently(hubConn.server);
    doHarness.simulateHibernation();
    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(true);

    harness.clock.advance(DEFAULT_PRESENCE_CHECK_INTERVAL_MS);
    expect(await doHarness.fireAlarmIfDue()).toBe(true);

    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(false);
    expect(await doHarness.state.storage.getAlarm()).toBeNull();
    expect(clientConn.client.popJson()).toMatchObject({ type: 'presence', hubId: hub.hubId, online: false });
  });

  test('HubSignalingDO.disconnectAll serializes socket closure with in-flight /connect and handles pre-upgrade gen-0 sockets', async () => {
    harness = await createTestHarness();
    const { auth, hub } = await setupUserHubDevice(harness);
    await setHubPublished(harness.ctx, { accountId: auth.account.id, hubId: hub.hubId, published: true });

    const doHarness = createMockSignalingDOHarness(harness.clock.now, createD1Shim(harness.db));

    // 1. Race test: pause an in-flight hub /connect inside runSerializedPresence before socket acceptance,
    //    then invoke disconnectAll concurrently. disconnectAll must wait until /connect finishes, then close
    //    the newly accepted hub socket, mark D1 offline, and clear the alarm.
    let reachedConnectStorageGet!: () => void;
    const connectPaused = new Promise<void>((resolve) => {
      reachedConnectStorageGet = resolve;
    });
    let releaseConnect!: () => void;
    const connectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });

    const origGet = doHarness.state.storage.get.bind(doHarness.state.storage);
    let pauseFirst = true;
    doHarness.state.storage.get = async <T = unknown>(key: string): Promise<T | undefined> => {
      if (pauseFirst) {
        pauseFirst = false;
        reachedConnectStorageGet();
        await connectGate;
      }
      return origGet<T>(key);
    };

    const connectPromise = doHarness.connect(hubHeaders(hub));
    await connectPaused;

    const disconnectPromise = doHarness.doInstance.disconnectAll('account_disabled');
    // Release /connect after disconnectAll has already queued behind runSerializedPresence.
    releaseConnect();

    const [conn, revokedCount] = await Promise.all([connectPromise, disconnectPromise]);
    expect(conn.response.status).toBe(101);
    expect(revokedCount).toBe(1);
    expect(conn.server.closed).toBe(true);
    expect(conn.server.closeCode).toBe(4003);
    expect(conn.client.drainJson()).toContainEqual({ type: 'revoked', reason: 'account_disabled' });
    expect(doHarness.state.getWebSockets()).toHaveLength(0);
    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(false);
    expect(await doHarness.state.storage.getAlarm()).toBeNull();

    // 2. Pre-upgrade gen-0 fallback: hub socket accepted without STORAGE_KEY_PRESENCE or attachment.generation.
    const preUpgradeHarness = createMockSignalingDOHarness(harness.clock.now, createD1Shim(harness.db));
    await harness.db.run('UPDATE hub_directory SET online = 1, generation = 0 WHERE hub_id = ?', [hub.hubId]);
    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(true);

    const [legacyClient, legacyServer] = preUpgradeHarness.createPair();
    preUpgradeHarness.state.acceptWebSocket(legacyServer as unknown as WebSocket, ['role:hub', `peer:hub:${hub.hubId}`]);
    legacyServer.serializeAttachment({
      hubId: hub.hubId,
      role: 'hub',
      peerId: `hub:${hub.hubId}`,
      deviceId: null,
      deviceClass: null,
      leaseId: null,
      connectedAt: harness.clock.now(),
    });

    const preUpgradeRevoked = await preUpgradeHarness.doInstance.disconnectAll('hub_revoked');
    expect(preUpgradeRevoked).toBe(1);
    expect(legacyServer.closed).toBe(true);
    expect(legacyServer.closeCode).toBe(4003);
    expect(legacyClient.popJson()).toEqual({ type: 'revoked', reason: 'hub_revoked' });
    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(false);
    expect(await preUpgradeHarness.state.storage.getAlarm()).toBeNull();
  });

  test('applyLocalMigrations upgrades existing 0001_init databases and is idempotent across restarts', async () => {
    const db = new BunSqliteAdapter(':memory:');
    try {
      // Simulate a pre-existing local DB created before _local_migrations / 0002 existed.
      await db.exec(loadInitialMigrationSql());
      const colsBefore = await db.all<{ name: string }>('PRAGMA table_info(hub_directory)');
      expect(colsBefore.some((c) => c.name === 'generation')).toBe(false);

      await applyLocalMigrations(db);
      const colsAfter = await db.all<{ name: string }>('PRAGMA table_info(hub_directory)');
      expect(colsAfter.some((c) => c.name === 'generation')).toBe(true);

      // Re-applying on subsequent startups must succeed without duplicate-column errors.
      await applyLocalMigrations(db);
    } finally {
      db.close();
    }
  });

  test('Worker fetch entrypoint wires D1, HUB_SIGNALING DO upgrade, and device revocation kick', async () => {
    harness = await createTestHarness();
    const { auth, hub, device } = await setupUserHubDevice(harness);
    await setHubPublished(harness.ctx, { accountId: auth.account.id, hubId: hub.hubId, published: true });

    const { env, dos } = createMockWorkerEnv({ sqlite: harness.db, now: harness.clock.now });
    const overrides = { now: harness.clock.now };

    // Issue client ticket via Worker fetch
    const ticketRes = await handleWorkerFetch(
      new Request('https://api.example.test/v1/signal/tickets', {
        method: 'POST',
        headers: { Authorization: `Bearer ${auth.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hubId: hub.hubId, role: 'client', deviceId: device.id }),
      }),
      env,
      overrides,
    );
    expect(ticketRes.status).toBe(201);
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    // Upgrade WebSocket via Worker -> routed to HUB_SIGNALING DO
    const wsRes = await handleWorkerFetch(
      new Request(`https://api.example.test/v1/signal/${hub.hubId}?ticket=${encodeURIComponent(ticket)}`, {
        method: 'GET',
        headers: { Upgrade: 'websocket' },
      }),
      env,
      overrides,
    );
    expect(wsRes.status).toBe(101);
    expect(dos.get(hub.hubId)?.state.getWebSockets('role:client')).toHaveLength(1);

    // Revoking device via Worker immediately kicks socket inside HUB_SIGNALING DO
    const revokeRes = await handleWorkerFetch(
      new Request(`https://api.example.test/v1/devices/${device.id}/revoke`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${auth.token}` },
      }),
      env,
      overrides,
    );
    expect(revokeRes.status).toBe(200);
    expect(dos.get(hub.hubId)?.state.getWebSockets('role:client')).toHaveLength(0);

    // Confirm revoked device cannot re-revoke / issue ticket via helper either
    await expect(
      issueSignalingTicket(harness.ctx, {
        accountId: auth.account.id,
        hubId: hub.hubId,
        role: 'client',
        deviceId: device.id,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'device_revoked' });

    // Confirm already-revoked device revocation is idempotent
    const second = await revokeDevice(harness.ctx, { accountId: auth.account.id, deviceId: device.id });
    expect(second.device.revokedAt).not.toBeNull();
  });

  test('resolves Cloudflare Realtime TURN credentials, falls back to STUN on provider error, and defaults Worker STUN', async () => {
    let fetchCalls = 0;
    let shouldFail = false;
    harness = await createTestHarness({
      config: {
        turnSharedSecret: undefined,
        turnUrls: [],
        stunUrls: [DEFAULT_CLOUDFLARE_STUN_URL],
        cfTurnKeyId: 'cf_turn_key_123',
        cfTurnApiToken: 'cf-turn-secret-token',
      },
      fetchImpl: async (input, init) => {
        fetchCalls++;
        expect(String(input)).toBe('https://rtc.live.cloudflare.com/v1/turn/keys/cf_turn_key_123/credentials/generate-ice-servers');
        expect(init?.method).toBe('POST');
        expect(init?.redirect).toBe('error');
        const headers = new Headers(init?.headers as Record<string, string> | undefined);
        expect(headers.get('authorization')).toBe('Bearer cf-turn-secret-token');
        if (shouldFail) {
          return new Response(JSON.stringify({ error: 'upstream_down' }), { status: 503 });
        }
        return new Response(
          JSON.stringify({
            iceServers: [
              { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:53'] },
              {
                urls: [
                  'turn:turn.cloudflare.com:3478?transport=udp',
                  'turn:turn.cloudflare.com:53?transport=udp',
                  'turns:turn.cloudflare.com:5349?transport=tcp',
                ],
                username: 'cf_user_1',
                credential: 'cf_cred_1',
              },
            ],
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    const { auth, hub, device } = await setupUserHubDevice(harness);
    await setHubPublished(harness.ctx, { accountId: auth.account.id, hubId: hub.hubId, published: true });

    const cfTurn = await generateCloudflareTurnCredentials(harness.ctx, { now: harness.clock.now(), ttlSeconds: 99999 });
    expect(cfTurn.ttlSeconds).toBe(MAX_TURN_TTL_SECONDS);
    expect(cfTurn.username).toBe('cf_user_1');
    expect(cfTurn.credential).toBe('cf_cred_1');
    expect(cfTurn.urls).toEqual([
      'stun:stun.cloudflare.com:3478',
      'turn:turn.cloudflare.com:3478?transport=udp',
      'turns:turn.cloudflare.com:5349?transport=tcp',
    ]);

    // Ticket issuance uses Cloudflare Realtime TURN when configured
    const issued = await issueSignalingTicket(harness.ctx, {
      accountId: auth.account.id,
      hubId: hub.hubId,
      role: 'client',
      deviceId: device.id,
    });
    expect(issued.turn.username).toBe('cf_user_1');
    expect(issued.turn.urls).toContain('turns:turn.cloudflare.com:5349?transport=tcp');
    expect(fetchCalls).toBe(2);

    // If Cloudflare Realtime TURN API temporarily fails, fall back cleanly to configured STUN
    shouldFail = true;
    const { result: fallbackTurn } = await withExpectedConsole(
      { error: [/Cloudflare Realtime TURN credential fetch failed; falling back: cf_turn_http_503_upstream_down/] },
      () =>
        issueTurnCredentialsForAccount(harness!.ctx, {
          accountId: auth.account.id,
          hubId: hub.hubId,
          deviceId: device.id,
        }),
    );
    expect(fallbackTurn.urls).toEqual([DEFAULT_CLOUDFLARE_STUN_URL]);
    expect(fallbackTurn.username).toBe('');
    expect(fallbackTurn.credential).toBe('');
    expect(fallbackTurn.fallbackReason).toBe('cf_turn_http_503_upstream_down(k15/t20)');

    // createWorkerFetch translates redirect: 'error' -> 'manual' for Workers compatibility and rejects 3xx responses.
    const seenRedirects: Array<string | undefined> = [];
    const safeFetch = createWorkerFetch(async (_input, init) => {
      seenRedirects.push(init?.redirect);
      return new Response(null, { status: seenRedirects.length === 1 ? 200 : 302, headers: { Location: 'https://evil.test' } });
    });
    const okRes = await safeFetch('https://rtc.live.cloudflare.com/test', { method: 'POST', redirect: 'error' });
    expect(okRes.status).toBe(200);
    await expect(safeFetch('https://rtc.live.cloudflare.com/test', { method: 'POST', redirect: 'error' })).rejects.toThrow(/redirect/i);
    expect(seenRedirects).toEqual(['manual', 'manual']);

    // Worker config defaults STUN_URLS to Cloudflare STUN and supports STUN_URLS=none
    const { env } = createMockWorkerEnv({ sqlite: harness.db, now: harness.clock.now });
    expect(buildWorkerConfig(env).stunUrls).toEqual([DEFAULT_CLOUDFLARE_STUN_URL]);
    expect(buildWorkerConfig({ ...env, STUN_URLS: 'none' }).stunUrls).toEqual([]);
    expect(buildWorkerConfig({ ...env, STUN_URLS: 'stun:stun1.example.test:3478, stun:stun2.example.test:3478' }).stunUrls).toEqual([
      'stun:stun1.example.test:3478',
      'stun:stun2.example.test:3478',
    ]);
  });

  test('lingering superseded hub socket never causes ghost online across close, hibernation, or alarm; legacy /heartbeat never bypasses DO online state', async () => {
    harness = await createTestHarness();
    const { auth, hub } = await setupUserHubDevice(harness);
    await setHubPublished(harness.ctx, { accountId: auth.account.id, hubId: hub.hubId, published: true });

    const doHarness = createMockSignalingDOHarness(harness.clock.now, createD1Shim(harness.db), {
      presenceCheckIntervalMs: 60_000,
    });

    // 1. Connect hub ws1 (generation 1), then prevent its close() from immediately
    // removing it from getWebSockets('role:hub') — simulating a real CLOSING socket
    // waiting on a dead peer's close handshake when superseded.
    const ws1 = await doHarness.connect(hubHeaders(hub, 'hub_peer_1'));
    const lingeringServer1 = ws1.server;
    const origClose1 = lingeringServer1.close.bind(lingeringServer1);
    lingeringServer1.close = (code?: number, reason?: string) => {
      // Simulate CLOSING state: close frame sent to peer, but socket stays registered in DO getWebSockets().
      lingeringServer1.closeCode = code ?? null;
      lingeringServer1.closeReason = reason ?? null;
      (lingeringServer1 as unknown as { readyState?: number }).readyState = 2;
    };

    const client = await doHarness.connect({
      [DO_HEADER_HUB_ID]: hub.hubId,
      [DO_HEADER_ROLE]: 'client',
      [DO_HEADER_PEER_ID]: 'client_peer_1',
      [DO_HEADER_DEVICE_ID]: 'dev_c1',
      [DO_HEADER_DEVICE_CLASS]: 'mobile',
    });
    client.client.drainJson();

    // 2. Connect hub ws2 (generation 2): supersedes ws1 (ws1 lingers in getWebSockets('role:hub')).
    const ws2 = await doHarness.connect(hubHeaders(hub, 'hub_peer_2'));
    expect(lingeringServer1.closeCode).toBe(4001);
    expect(doHarness.state.getWebSockets('role:hub')).toHaveLength(2);
    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(true);
    client.client.drainJson();

    // Simulate DO hibernation so in-memory closedSockets is wiped!
    const woken = doHarness.simulateHibernation();

    // Queued frames from the superseded connection must not reach a client.
    const answer = JSON.stringify({
      type: 'answer',
      targetPeerId: 'client_peer_1',
      sessionId: 'sess-1',
      sdp: 'v=0\r\no=hub 3 4 IN IP4 127.0.0.1\r\n',
    });
    await woken.webSocketMessage(lingeringServer1 as unknown as WebSocket, answer);
    expect(client.client.drainJson()).toHaveLength(0);
    // Even if the transport still reports OPEN, its generation is stale.
    (lingeringServer1 as unknown as { readyState: number }).readyState = 1;
    await woken.webSocketMessage(lingeringServer1 as unknown as WebSocket, answer);
    expect(client.client.drainJson()).toHaveLength(0);
    await woken.webSocketMessage(ws2.server as unknown as WebSocket, answer);
    expect(client.client.popJson()).toMatchObject({ type: 'answer', fromPeerId: 'hub_peer_2' });

    // 3. Close ws2 while ws1 (generation 1) STILL lingers in getWebSockets('role:hub'):
    // Hub MUST transition offline immediately (generation 1 < stored generation 2).
    ws2.server.close(1000, 'shutdown');
    await woken.webSocketClose(ws2.server as unknown as WebSocket, 1000, 'shutdown', true);

    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(false);
    expect(client.client.popJson()).toMatchObject({ type: 'presence', hubId: hub.hubId, online: false });
    const statusRes = await woken.fetch(new Request('https://hub-signaling.internal/status'));
    expect(await statusRes.json()).toMatchObject({ hubOnline: false });

    // 4. Same guarantee for alarm() fallback: reconnect ws3 (generation 3), silently drop ws3
    // while ws1 still lingers, wake from hibernation, fire alarm -> marks offline!
    const ws3 = await doHarness.connect(hubHeaders(hub, 'hub_peer_3'));
    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(true);
    client.client.drainJson();

    doHarness.dropSocketSilently(ws3.server);
    const woken2 = doHarness.simulateHibernation();
    harness.clock.advance(60_000);
    await woken2.alarm();
    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(false);
    expect(client.client.popJson()).toMatchObject({ type: 'presence', hubId: hub.hubId, online: false });
    origClose1(4001, 'cleanup');

    // 5. Legacy POST /v1/hubs/:hubId/heartbeat updates endpoints/version/last_seen_at
    // compatibly without bypassing HubSignalingDO to flip hub_directory.online.
    const { env } = createMockWorkerEnv({ sqlite: harness.db, now: harness.clock.now });
    harness.clock.advance(5_000);
    const hbRes = await handleWorkerFetch(
      new Request(`https://api.example.test/v1/hubs/${hub.hubId}/heartbeat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${auth.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          online: true,
          version: '1.2.3-compat',
          endpoints: [{ kind: 'wss', url: 'wss://hub-compat.example.invalid:8443/hublink', priority: 10 }],
        }),
      }),
      env,
      { now: harness.clock.now },
    );
    expect(hbRes.status).toBe(200);
    const hbBody = (await hbRes.json()) as { hub: { online: boolean; version: string | null; endpoints: unknown[] } };
    expect(hbBody.hub.online).toBe(false);
    expect(hbBody.hub.version).toBe('1.2.3-compat');
    expect(hbBody.hub.endpoints).toHaveLength(1);
    expect((await getHubById(harness.db, hub.hubId))?.online).toBe(false);
  });
});

async function interleave<T>(ctx: TestHarness['ctx'], change: (delayed: TestHarness['ctx']) => Promise<T>, during: () => Promise<unknown>) {
  const gate = Promise.withResolvers<void>();
  const read = Promise.withResolvers<void>();
  const db = Object.create(ctx.db) as typeof ctx.db;
  db.first = async <R>(...args: Parameters<typeof ctx.db.first>) => {
    const result = await ctx.db.first<R>(...args);
    read.resolve();
    await gate.promise;
    return result;
  };
  const pending = change({ ...ctx, db });
  await read.promise;
  try {
    await during();
  } finally {
    gate.resolve();
  }
  return pending;
}

test('registration, publication and heartbeat preserve omitted fields and the newer observation time', async () => {
  harness = await createTestHarness();
  const { hub } = await setupUserHubDevice(harness);
  const { ctx, clock } = harness;
  const key = { accountId: hub.accountId, hubId: hub.hubId };
  const endpoints = [{ kind: 'rtc' as const, priority: 10 }];
  for (const reverse of [false, true]) {
    await heartbeatHub(ctx, { ...key, version: null, endpoints: [] });
    const a = { ...key, version: 'v2', online: true };
    const b = { ...key, endpoints };
    const last = await interleave(
      ctx,
      (c) => heartbeatHub(c, reverse ? b : a),
      async () => {
        clock.advance(100);
        await heartbeatHub(ctx, reverse ? a : b);
      },
    );
    expect(last).toMatchObject({ version: 'v2', endpoints, online: false, lastSeenAt: clock.now(), updatedAt: clock.now() });
    expect(await getHubById(ctx.db, hub.hubId)).toEqual(last);
  }

  const published = await interleave(
    ctx,
    (c) => setHubPublished(c, { ...key, published: true }),
    () => heartbeatHub(ctx, { ...key, endpoints: [], version: null }),
  );
  expect(published).toMatchObject({ published: true, endpoints: [], version: null, online: false });

  const registration = { ...key, name: 'Renamed', hubPubkey: hub.hubPubkey };
  const renamed = await interleave(
    ctx,
    (c) => registerHub(c, registration),
    () => setHubPublished(ctx, { ...key, published: false, endpoints, version: 'v3' }),
  );
  expect(renamed).toMatchObject({ name: 'Renamed', published: false, endpoints, version: 'v3' });

  await expect(
    interleave(
      ctx,
      (c) => setHubPublished(c, { ...key, published: true }),
      () => registerHub(ctx, { ...registration, hubPubkey: base64UrlEncode(randomBytes(32)) }),
    ),
  ).rejects.toMatchObject({ code: 'hub_not_found' });
  expect((await getHubById(ctx.db, hub.hubId))?.published).toBe(false);
});

test('registering over HTTP distinguishes omission from clearing a version and endpoints', async () => {
  harness = await createTestHarness();
  const { auth, hub } = await setupUserHubDevice(harness);
  const { env } = createMockWorkerEnv({ sqlite: harness.db, now: harness.clock.now });
  const overrides = { now: harness.clock.now };
  const put = async (patch: Record<string, unknown>) => {
    const reply = await handleWorkerFetch(
      new Request(`https://api.example.test/v1/hubs/${hub.hubId}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${auth.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Rename', hubPubkey: hub.hubPubkey, ...patch }),
      }),
      env,
      overrides,
    );
    expect(reply.status).toBe(200);
    return ((await reply.json()) as { hub: typeof hub }).hub;
  };
  await put({ version: 'v1' });
  expect(await put({})).toMatchObject({ version: 'v1', endpoints: hub.endpoints });
  expect(await put({ version: null, endpoints: [] })).toMatchObject({ version: null, endpoints: [] });
});

test('concurrent first registrations cannot both take the last directory slot', async () => {
  harness = await createTestHarness();
  const { ctx } = harness;
  const { user } = await createTestUser(harness);
  const add = (hubId: string) => registerHub(ctx, { accountId: user.id, hubId, name: hubId, hubPubkey: base64UrlEncode(randomBytes(32)) });
  for (let i = 1; i < MAX_HUBS_PER_ACCOUNT; i++) await add('hub-' + i);
  const results = await Promise.allSettled([add('left'), add('right')]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.find((r) => r.status === 'rejected')?.reason).toMatchObject({ code: 'hub_limit_reached' });
  expect(await listOwnedHubs(ctx, user.id)).toHaveLength(MAX_HUBS_PER_ACCOUNT);
});
