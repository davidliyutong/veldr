import { afterEach, describe, expect, test } from 'bun:test';
import { base64UrlEncode, randomBytes } from '../src/core/crypto';
import { registerDevice, revokeDevice } from '../src/core/devices';
import { listPublishedDirectoryHubs, registerHub, setHubPublished } from '../src/core/directory';
import {
  DEFAULT_CLOUDFLARE_STUN_URL,
  generateCloudflareTurnCredentials,
  generateTurnCredentials,
  issueSignalingTicket,
  issueTurnCredentialsForAccount,
  MAX_TURN_TTL_SECONDS,
  redeemSignalingTicket,
  verifyTurnCredentials,
} from '../src/core/signaling';
import {
  DO_HEADER_DEVICE_CLASS,
  DO_HEADER_DEVICE_ID,
  DO_HEADER_HUB_ID,
  DO_HEADER_LEASE_ID,
  DO_HEADER_PEER_ID,
  DO_HEADER_ROLE,
} from '../src/do/hubSignaling';
import { buildWorkerConfig, createWorkerFetch, handleWorkerFetch } from '../src/worker';
import { createMockSignalingDOHarness, createMockWorkerEnv, createTestHarness, createTestUser, type TestHarness } from './helpers';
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
    let now = 1_760_000_000_000;
    const doHarness = createMockSignalingDOHarness(() => now);

    // 1. Hub connects
    const hubConn = await doHarness.connect({
      [DO_HEADER_HUB_ID]: 'hub_alpha',
      [DO_HEADER_ROLE]: 'hub',
      [DO_HEADER_PEER_ID]: 'hub:hub_alpha',
    });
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
});
