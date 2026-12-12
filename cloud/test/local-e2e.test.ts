import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { runLocalDebugFlow } from '../local/client';
import { startMockOidcServer } from '../local/mock-oidc';
import { startLocalCloudServer } from '../local/server';
import { OIDC_STATE_COOKIE_NAME, SESSION_COOKIE_NAME, SLUG } from '../src/brand';
import { base64UrlEncode, randomBytes } from '../src/core/crypto';

function nextWsMessageOfType(ws: WebSocket, type: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const onMessage = (ev: MessageEvent) => {
      const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
      if (msg.type === type) {
        cleanup();
        resolve(msg);
      }
    };
    const onError = (err: Event) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('error', onError);
    };
    ws.addEventListener('message', onMessage);
    ws.addEventListener('error', onError);
  });
}

describe('Local Cloud server, static SPA, mock OIDC IdP & client full end-to-end flow', () => {
  test('exercises bootstrap, password login, device-code, Hub publish, QR pairing PoP, push relay, WS SDP/ICE, lease renewal, and cloud revoke', async () => {
    const server = await startLocalCloudServer({
      hostname: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      webDistDir: null,
      enableDebugEndpoints: false,
    });

    try {
      expect(server.bootstrapSecret).toBeTruthy();
      const summary = await runLocalDebugFlow({
        baseUrl: server.url,
        wsBaseUrl: server.wsUrl,
        bootstrapSecret: server.bootstrapSecret!,
      });

      expect(summary.sdpOfferRelayed).toBe(true);
      expect(summary.sdpAnswerRelayed).toBe(true);
      expect(summary.iceRelayedCount).toBe(2);
      expect(summary.leaseRenewedCount).toBe(1);
      expect(summary.pushDelivered).toBe(true);
      expect(summary.pushDeduplicated).toBe(true);
      expect(summary.revokedClosedCode).toBe(4003);
      expect(summary.revokedTicketRejected).toBe(true);
      expect(summary.revokedLeaseRejected).toBe(true);
      expect(summary.revokedPushRejected).toBe(true);

      // Verify exactly ONE encrypted RFC 8291 push was delivered (duplicate eventId suppressed)
      await server.flushPushQueue();
      expect(server.capturedPushes).toHaveLength(1);
      expect(server.capturedPushes[0]!.headers['content-encoding']).toBe('aes128gcm');
      expect(server.capturedPushes[0]!.headers.authorization).toMatch(/^vapid t=.+, k=.+$/);
    } finally {
      await server.close();
    }
  });

  test('serves static SPA assets with fallback, allows local dev CORS origins, and integrates with loopback mock OIDC IdP', async () => {
    const tmpWeb = mkdtempSync(join(tmpdir(), `${SLUG}-cloud-web-`));
    writeFileSync(join(tmpWeb, 'index.html'), '<!doctype html><html><body>cloud-portal-spa</body></html>');

    const oidcServer = await startMockOidcServer({
      hostname: '127.0.0.1',
      port: 0,
      alg: 'RS256',
      defaultUser: {
        sub: 'local-oidc-sub-1',
        email: 'local.oidc@example.com',
        email_verified: true,
        name: 'Local OIDC Dev',
        preferred_username: 'localdev',
      },
    });
    const server = await startLocalCloudServer({
      hostname: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      webDistDir: tmpWeb,
    });

    try {
      // Static SPA served with fallback on client routes AND strict security headers (no HSTS on HTTP)
      const spaRes = await fetch(`${server.url}/settings`);
      expect(spaRes.status).toBe(200);
      expect(await spaRes.text()).toContain('cloud-portal-spa');
      const csp = spaRes.headers.get('content-security-policy') ?? '';
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("object-src 'none'");
      expect(spaRes.headers.get('x-frame-options')).toBe('DENY');
      expect(spaRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(spaRes.headers.get('referrer-policy')).toBe('no-referrer');
      expect(spaRes.headers.get('strict-transport-security')).toBeNull();

      // Local dev CORS allows 127.0.0.1:5175 and 127.0.0.1:5174
      const corsRes = await fetch(`${server.url}/api/info`, {
        headers: { Origin: 'http://127.0.0.1:5175' },
      });
      expect(corsRes.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:5175');

      // Bootstrap admin -> configure OIDC pointing at live loopback mock OIDC server
      const setupRes = await fetch(`${server.url}/api/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          secret: server.bootstrapSecret,
          username: 'localadmin',
          password: 'local-admin-password',
        }),
      });
      expect(setupRes.status).toBe(201);
      const adminCookie = (setupRes.headers.get('set-cookie') ?? '').split(';')[0]!;
      expect(setupRes.headers.get('set-cookie')).not.toContain('Secure'); // HTTP local dev!

      const putSettings = await fetch(`${server.url}/api/admin/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          oidc: {
            enabled: true,
            issuer: oidcServer.url,
            client_id: oidcServer.clientId,
            client_secret: oidcServer.clientSecret,
          },
        }),
      });
      expect(putSettings.status).toBe(200);

      // Full HTTP redirect flow against live loopback mock OIDC IdP!
      const startRes = await fetch(`${server.url}/api/auth/oidc/start?redirect=${encodeURIComponent('http://127.0.0.1:5175/')}`, {
        redirect: 'manual',
      });
      expect(startRes.status).toBe(302);
      const stateCookie = (startRes.headers.get('set-cookie') ?? '')
        .split(',')
        .find((c) => c.trim().startsWith(`${OIDC_STATE_COOKIE_NAME}=`))!
        .trim()
        .split(';')[0]!;

      const idpRes = await fetch(startRes.headers.get('location')!, { redirect: 'manual' });
      expect(idpRes.status).toBe(302);

      const cbRes = await fetch(idpRes.headers.get('location')!, {
        redirect: 'manual',
        headers: { Cookie: stateCookie },
      });
      expect(cbRes.status).toBe(302);
      expect(cbRes.headers.get('location')).toBe('http://127.0.0.1:5175/');

      const hdrs = cbRes.headers as Headers & { getSetCookie?: () => string[] };
      const cookies = typeof hdrs.getSetCookie === 'function' ? hdrs.getSetCookie() : [cbRes.headers.get('set-cookie') ?? ''];
      const sessionPair = cookies.find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`))!.split(';')[0]!;

      const meRes = await fetch(`${server.url}/api/auth/me`, { headers: { Cookie: sessionPair } });
      expect(meRes.status).toBe(200);
      expect(await meRes.json()).toMatchObject({
        mfa_pending: false,
        user: { username: 'localdev', email: 'local.oidc@example.com', oidc_linked: true },
      });
    } finally {
      await server.close();
      oidcServer.close();
      rmSync(tmpWeb, { recursive: true, force: true });
    }
  });

  test('local server updates hub_directory.online via HubSignalingDO on connect, immediate reconnect, and disconnect', async () => {
    const server = await startLocalCloudServer({
      hostname: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      webDistDir: null,
    });

    try {
      const setupRes = await fetch(`${server.url}/api/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          secret: server.bootstrapSecret,
          username: 'presenceadmin',
          password: 'presence-password-1234',
        }),
      });
      expect(setupRes.status).toBe(201);
      const cookie = (setupRes.headers.get('set-cookie') ?? '').split(';')[0]!;

      const regRes = await fetch(`${server.url}/v1/hubs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: 'Presence Hub',
          hubPubkey: base64UrlEncode(randomBytes(32)),
          published: true,
        }),
      });
      expect(regRes.status).toBe(201);
      const { hub } = (await regRes.json()) as { hub: { hubId: string; online: boolean } };
      expect(hub.online).toBe(false);

      const devRes = await fetch(`${server.url}/v1/devices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: 'Watcher Phone',
          pubkey: base64UrlEncode(randomBytes(32)),
          deviceClass: 'mobile',
        }),
      });
      expect(devRes.status).toBe(201);
      const { device } = (await devRes.json()) as { device: { id: string } };

      const issueTicket = async (role: 'hub' | 'client') => {
        const res = await fetch(`${server.url}/v1/signal/tickets`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify(role === 'hub' ? { hubId: hub.hubId, role } : { hubId: hub.hubId, role, deviceId: device.id }),
        });
        expect(res.status).toBe(201);
        return ((await res.json()) as { ticket: string }).ticket;
      };

      const fetchHubOnline = async () => {
        const res = await fetch(`${server.url}/v1/directory/hubs`, { headers: { Cookie: cookie } });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { hubs: Array<{ hubId: string; online: boolean }> };
        return body.hubs.find((h) => h.hubId === hub.hubId)?.online;
      };

      // Client connects first to deterministically observe Hub presence broadcasts.
      const clientWs = new WebSocket(`${server.wsUrl}/v1/signal/${hub.hubId}?ticket=${encodeURIComponent(await issueTicket('client'))}`);
      const clientWelcome = await nextWsMessageOfType(clientWs, 'welcome');
      expect(clientWelcome.hubOnline).toBe(false);
      expect(await fetchHubOnline()).toBe(false);

      // 1. Hub connects -> HubSignalingDO marks hub online = true.
      const presenceOn1 = nextWsMessageOfType(clientWs, 'presence');
      const hubWs1 = new WebSocket(`${server.wsUrl}/v1/signal/${hub.hubId}?ticket=${encodeURIComponent(await issueTicket('hub'))}`);
      await nextWsMessageOfType(hubWs1, 'welcome');
      expect(await presenceOn1).toMatchObject({ type: 'presence', hubId: hub.hubId, online: true });
      expect(await fetchHubOnline()).toBe(true);

      // 2. Hub reconnects immediately (superseding hubWs1) -> remains online = true even after hubWs1 closes.
      const hubWs1Closed = new Promise<number>((resolve) => {
        hubWs1.addEventListener('close', (ev) => resolve(ev.code), { once: true });
      });
      const presenceOn2 = nextWsMessageOfType(clientWs, 'presence');
      const hubWs2 = new WebSocket(`${server.wsUrl}/v1/signal/${hub.hubId}?ticket=${encodeURIComponent(await issueTicket('hub'))}`);
      await nextWsMessageOfType(hubWs2, 'welcome');
      expect(await hubWs1Closed).toBe(4001);
      expect(await presenceOn2).toMatchObject({ type: 'presence', hubId: hub.hubId, online: true });
      expect(await fetchHubOnline()).toBe(true);

      // 3. Active hub disconnects -> HubSignalingDO writes online = false before broadcasting presence:false.
      const presenceOff = nextWsMessageOfType(clientWs, 'presence');
      hubWs2.close(1000, 'shutdown');
      expect(await presenceOff).toMatchObject({ type: 'presence', hubId: hub.hubId, online: false });
      expect(await fetchHubOnline()).toBe(false);

      clientWs.close(1000, 'done');
    } finally {
      await server.close();
    }
  });
});
