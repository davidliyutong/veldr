import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createMockOidcIdp } from '../local/mock-oidc';
import { handleCloudHttpRequest } from '../src/app';
import { adminTestOidcDiscovery, adminUpdateSettings } from '../src/core/admin';
import { DEFAULT_WEB_SESSION_TTL_MS, MFA_PENDING_SESSION_TTL_MS, resolvePublicOrigin } from '../src/core/auth';
import { base64UrlEncode, randomBytes } from '../src/core/crypto';
import { registerDevice } from '../src/core/devices';
import { clearOidcCaches, discoverOidc } from '../src/core/oidc';
import { deliverPushJob, enqueuePushRelay, registerPushSubscription, validatePushEndpoint } from '../src/core/push';
import { totpCode, verifyTotp } from '../src/core/totp';
import { assertSafeOutboundUrl, isExactLoopbackHost } from '../src/core/urlGuard';
import type { FetchLike } from '../src/types';
import { createTestAdmin, createTestHarness, createTestUser, type TestHarness } from './helpers';
import { extendedDescribe } from './extended';

const REPO_ROOT = resolve(import.meta.dir, '../..');

let harness: TestHarness | null = null;

beforeEach(() => {
  clearOidcCaches();
});

afterEach(() => {
  harness?.close();
  harness = null;
});

function extractCookiePair(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  return raw.split(';')[0] ?? '';
}

async function makePushSubscriberKeys() {
  const kp = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
  const p256dh = base64UrlEncode(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)));
  const auth = base64UrlEncode(randomBytes(16));
  return { p256dh, auth };
}

describe('Security Audit Regressions (#3, #4, #5, #6, #7, #9, #10)', () => {
  // ---- Finding #3: CSRF protection & Content-Type enforcement ----
  test('#3 blocks cross-origin / sibling-subdomain CSRF on cookie-authenticated mutations and enforces application/json', async () => {
    harness = await createTestHarness({
      config: {
        publicUrl: 'https://cloud.example.test',
        cookieDomain: 'example.test',
        allowedOrigins: ['https://m.example.test'],
      },
    });
    const { ctx } = harness;
    await createTestAdmin(harness, { username: 'csrfadmin', password: 'admin-password-123' });

    const loginRes = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'csrfadmin', password: 'admin-password-123' }),
      }),
      ctx,
    );
    expect(loginRes.status).toBe(200);
    const cookie = extractCookiePair(loginRes);

    // Start a device code that an attacker on a sibling subdomain will try to approve via CSRF.
    const dcStart = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/device-code/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: 'attacker-cli' }),
      }),
      ctx,
    );
    const { user_code } = (await dcStart.json()) as { user_code: string };

    // 1. Sibling subdomain Origin with valid cookie -> 403 csrf_origin_mismatch
    const evilApprove = await handleCloudHttpRequest(
      new Request(`https://cloud.example.test/api/device-code/${user_code}/approve`, {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Origin: 'https://evil.example.test',
        },
      }),
      ctx,
    );
    expect(evilApprove.status).toBe(403);
    expect(await evilApprove.json()).toMatchObject({ error: 'csrf_origin_mismatch' });

    // 2. Origin: null (sandboxed iframe / data URL) -> 403 csrf_origin_mismatch
    const nullOrigin = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/auth/sessions/revoke-all', {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Origin: 'null',
        },
      }),
      ctx,
    );
    expect(nullOrigin.status).toBe(403);
    expect(await nullOrigin.json()).toMatchObject({ error: 'csrf_origin_mismatch' });

    // 3. Absent Origin + Sec-Fetch-Site: same-site or cross-site -> 403 csrf_origin_mismatch
    for (const sfs of ['same-site', 'cross-site']) {
      const sfsRes = await handleCloudHttpRequest(
        new Request(`https://cloud.example.test/api/device-code/${user_code}/approve`, {
          method: 'POST',
          headers: {
            Cookie: cookie,
            'Sec-Fetch-Site': sfs,
          },
        }),
        ctx,
      );
      expect(sfsRes.status).toBe(403);
      expect(await sfsRes.json()).toMatchObject({ error: 'csrf_origin_mismatch' });
    }

    // 4. Absent Origin + mismatched Referer -> 403 csrf_origin_mismatch
    const badReferer = await handleCloudHttpRequest(
      new Request(`https://cloud.example.test/api/device-code/${user_code}/approve`, {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Referer: 'https://evil.example.test/csrf.html',
        },
      }),
      ctx,
    );
    expect(badReferer.status).toBe(403);
    expect(await badReferer.json()).toMatchObject({ error: 'csrf_origin_mismatch' });

    // 5. Simple text/plain POST with JSON body -> 415 unsupported_media_type
    const textPlainCreate = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/admin/users', {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Origin: 'https://cloud.example.test',
          'Content-Type': 'text/plain',
        },
        body: JSON.stringify({ username: 'sneaky', password: 'password-1234', role: 'admin' }),
      }),
      ctx,
    );
    expect(textPlainCreate.status).toBe(415);
    expect(await textPlainCreate.json()).toMatchObject({ error: 'unsupported_media_type' });

    // Missing Content-Type with non-empty body -> 415 unsupported_media_type
    const noCtCreate = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/admin/users', {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Origin: 'https://cloud.example.test',
        },
        body: JSON.stringify({ username: 'sneaky2', password: 'password-1234' }),
      }),
      ctx,
    );
    expect(noCtCreate.status).toBe(415);

    // 6. Allowed origin from CORS_ALLOWED_ORIGINS (same-site PWA) succeeds with valid cookie + application/json
    const allowedOriginCreate = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/admin/users', {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Origin: 'https://m.example.test',
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify({ username: 'legituser', password: 'password-1234' }),
      }),
      ctx,
    );
    expect(allowedOriginCreate.status).toBe(201);

    // 7. Same-origin Sec-Fetch-Site without Origin succeeds
    const sameOriginApprove = await handleCloudHttpRequest(
      new Request(`https://cloud.example.test/api/device-code/${user_code}/approve`, {
        method: 'POST',
        headers: {
          Cookie: cookie,
          'Sec-Fetch-Site': 'same-origin',
        },
      }),
      ctx,
    );
    expect(sameOriginApprove.status).toBe(204);
  });

  // ---- Finding #4: Never trust X-Forwarded-Host / X-Forwarded-Proto ----
  test('#4 ignores spoofed X-Forwarded-Host and X-Forwarded-Proto when PUBLIC_URL is unset', async () => {
    harness = await createTestHarness({
      config: {
        publicUrl: undefined,
        secureCookies: undefined,
      },
    });
    const { ctx } = harness;
    await createTestUser(harness, { username: 'fwduser', password: 'password-1234' });

    const spoofHeaders = {
      'X-Forwarded-Host': 'evil.attacker.example',
      'X-Forwarded-Proto': 'http',
    };

    const rawReq = new Request('https://cloud.example.test/api/info', { headers: spoofHeaders });
    expect(resolvePublicOrigin(rawReq, ctx.config)).toBe('https://cloud.example.test');

    const infoRes = await handleCloudHttpRequest(rawReq, ctx);
    expect(infoRes.status).toBe(200);
    expect(infoRes.headers.get('strict-transport-security')).toContain('max-age=');
    expect(await infoRes.json()).toMatchObject({ public_url: 'https://cloud.example.test' });

    // Login cookie must STILL carry Secure even with spoofed X-Forwarded-Proto: http
    const loginRes = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...spoofHeaders },
        body: JSON.stringify({ username: 'fwduser', password: 'password-1234' }),
      }),
      ctx,
    );
    expect(loginRes.status).toBe(200);
    expect(loginRes.headers.get('set-cookie')).toContain('Secure');
    expect(loginRes.headers.get('strict-transport-security')).toContain('max-age=');

    // Device-code verification URL must use the real origin, never X-Forwarded-Host
    const dcRes = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/device-code/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...spoofHeaders },
        body: JSON.stringify({ client_name: 'hub-1' }),
      }),
      ctx,
    );
    expect(dcRes.status).toBe(200);
    expect(await dcRes.json()).toMatchObject({
      verification_url: 'https://cloud.example.test/device',
    });
  });

  // ---- Finding #5: Unified outbound URL SSRF/cleartext validator & redirect: 'error' ----
  test('#5 blocks private/loopback/metadata/IPv4-mapped IPv6/cleartext outbound URLs across urlGuard, OIDC, admin, and push', async () => {
    const blockedUrls = [
      'http://idp.example.com',
      'ftp://idp.example.com/file',
      'https://user:pass@idp.example.com',
      'https://127.0.0.1/path',
      'https://127.0.0.2/path',
      'https://0.0.0.0/path',
      'https://10.0.0.1/path',
      'https://172.16.0.1/path',
      'https://172.31.255.254/path',
      'https://192.168.1.1/path',
      'https://169.254.169.254/latest/meta-data/',
      'https://100.64.0.1/path',
      'https://100.127.255.254/path',
      'https://0x7f000001/path',
      'https://2130706433/path',
      'https://[::]/path',
      'https://[::1]/path',
      'https://[fc00::1]/path',
      'https://[fd12:3456::1]/path',
      'https://[fe80::1]/path',
      'https://[febf::1]/path',
      'https://[::ffff:127.0.0.1]/path',
      'https://[::ffff:7f00:1]/path',
      'https://[::ffff:169.254.169.254]/path',
      'https://[::ffff:a9fe:a9fe]/path',
      'https://[::ffff:10.0.0.1]/path',
      'https://[::7f00:1]/path',
      'https://[64:ff9b::127.0.0.1]/path',
      'https://[64:ff9b:1::1]/path',
      'https://[2002:7f00:1::1]/path',
      'https://[2001:0000::1]/path',
      'https://[2001:db8::1]/path',
      'https://192.0.2.1/path',
      'https://198.18.0.1/path',
      'https://198.51.100.1/path',
      'https://203.0.113.1/path',
      'https://localhost/path',
      'https://sub.localhost/path',
      'https://printer.local/path',
      'https://metadata.google.internal/path',
      'https://metadata/path',
    ];

    for (const u of blockedUrls) {
      expect(() => assertSafeOutboundUrl(u)).toThrow();
    }

    // Shared spec/vectors/ip-hosts.json assertions across private/reserved, mapped public, and public IPs
    const ipVectors = JSON.parse(readFileSync(resolve(REPO_ROOT, 'spec/vectors/ip-hosts.json'), 'utf8')) as {
      privateOrReservedIps: string[];
      publicIps: string[];
      mappedPublicIpv4: string[];
    };
    const asUrlHost = (ip: string) => {
      const bare = ip.replace(/^\[|\]$/g, '');
      return bare.includes(':') ? `[${bare}]` : bare;
    };
    for (const ip of [...ipVectors.privateOrReservedIps, ...ipVectors.mappedPublicIpv4]) {
      expect(() => assertSafeOutboundUrl(`https://${asUrlHost(ip)}/path`)).toThrow();
    }
    for (const ip of ipVectors.publicIps) {
      expect(assertSafeOutboundUrl(`https://${asUrlHost(ip)}/path`).protocol).toBe('https:');
    }

    // Reject bare trailing `?` and `#` (empty URL.search / URL.hash) when rejectQueryOrFragment is enabled
    for (const qfUrl of [
      'https://auth.example.com/oidc?',
      'https://auth.example.com/oidc#',
      'https://auth.example.com/oidc?a=1',
      'https://auth.example.com/oidc#frag',
    ]) {
      expect(() => assertSafeOutboundUrl(qfUrl, { rejectQueryOrFragment: true })).toThrow();
    }

    // Exact loopback helper never strips trailing dots off IPv6/IPv4 literals
    expect(isExactLoopbackHost('[::1]')).toBe(true);
    expect(isExactLoopbackHost('[::1].')).toBe(false);
    expect(isExactLoopbackHost('::1.')).toBe(false);
    expect(isExactLoopbackHost('127.0.0.1.')).toBe(false);
    expect(isExactLoopbackHost('localhost.')).toBe(true);

    // Public HTTPS URLs and public IPs are allowed
    expect(assertSafeOutboundUrl('https://auth.example.com/oidc').origin).toBe('https://auth.example.com');
    expect(assertSafeOutboundUrl('https://93.184.216.34/push').origin).toBe('https://93.184.216.34');
    expect(assertSafeOutboundUrl('https://[2606:4700:4700::1111]/push').hostname).toBe('[2606:4700:4700::1111]');

    // allowLoopbackHttp allows exact loopback only, still blocking private/metadata/cleartext non-loopback/mapped IPv6
    expect(assertSafeOutboundUrl('http://127.0.0.1:8788', { allowLoopbackHttp: true }).origin).toBe('http://127.0.0.1:8788');
    expect(assertSafeOutboundUrl('http://localhost:8788', { allowLoopbackHttp: true }).origin).toBe('http://localhost:8788');
    expect(assertSafeOutboundUrl('http://[::1]:8788', { allowLoopbackHttp: true }).origin).toBe('http://[::1]:8788');
    expect(() => assertSafeOutboundUrl('http://169.254.169.254/', { allowLoopbackHttp: true })).toThrow();
    expect(() => assertSafeOutboundUrl('http://example.com/', { allowLoopbackHttp: true })).toThrow();
    expect(() => assertSafeOutboundUrl('https://[::ffff:127.0.0.1]/', { allowLoopbackHttp: true })).toThrow();

    // Admin settings & discovery test reject SSRF/cleartext issuers BEFORE making any outbound fetch
    let fetchCalls = 0;
    const seenRedirects: Array<string | undefined> = [];
    const spyFetch: FetchLike = async () => {
      fetchCalls++;
      return new Response('{}', { status: 200 });
    };
    harness = await createTestHarness({
      fetchImpl: spyFetch,
      config: { publicUrl: 'https://cloud.example.test', allowLoopbackOidc: false },
    });
    const { ctx } = harness;

    for (const badIssuer of [
      'http://169.254.169.254',
      'http://127.0.0.1:8788',
      'https://[::ffff:127.0.0.1]',
      'http://idp.example.com',
      'https://idp.example.com?',
      'https://idp.example.com#',
    ]) {
      await expect(
        adminUpdateSettings(ctx, { publicOrigin: 'https://cloud.example.test', oidc: { issuer: badIssuer } }),
      ).rejects.toMatchObject({ status: 400, code: 'invalid_oidc_issuer' });
      await expect(adminTestOidcDiscovery(ctx, badIssuer)).rejects.toMatchObject({ status: 400, code: 'invalid_oidc_issuer' });
    }
    expect(fetchCalls).toBe(0);

    // discoverOidc rejects discovery documents with internal/cleartext returned endpoints
    const badDocs = [
      {
        issuer: 'https://good-idp.example.invalid',
        authorization_endpoint: 'http://169.254.169.254/auth',
        token_endpoint: 'https://good-idp.example.invalid/token',
        jwks_uri: 'https://good-idp.example.invalid/jwks',
      },
      {
        issuer: 'https://good-idp.example.invalid',
        authorization_endpoint: 'https://good-idp.example.invalid/auth',
        token_endpoint: 'https://[::ffff:127.0.0.1]/token',
        jwks_uri: 'https://good-idp.example.invalid/jwks',
      },
      {
        issuer: 'https://good-idp.example.invalid',
        authorization_endpoint: 'https://good-idp.example.invalid/auth',
        token_endpoint: 'https://good-idp.example.invalid/token',
        jwks_uri: 'https://10.0.0.5/jwks',
      },
      {
        issuer: 'https://good-idp.example.invalid',
        authorization_endpoint: 'https://good-idp.example.invalid/auth',
        token_endpoint: 'https://good-idp.example.invalid/token',
        jwks_uri: 'https://good-idp.example.invalid/jwks',
        userinfo_endpoint: 'http://good-idp.example.invalid/userinfo',
      },
    ];
    for (const doc of badDocs) {
      clearOidcCaches();
      await expect(
        discoverOidc(
          'https://good-idp.example.invalid',
          async (_in, init) => {
            seenRedirects.push(init?.redirect);
            return Response.json(doc);
          },
          ctx.now(),
          true,
        ),
      ).rejects.toMatchObject({ status: 502, code: 'oidc_discovery_invalid' });
    }
    expect(seenRedirects.every((r) => r === 'error')).toBe(true);

    // Verify redirect: 'error' is passed on ALL OIDC server-side fetches (discovery, token, JWKS, userinfo)
    const idp = await createMockOidcIdp({ alg: 'RS256', now: () => harness!.clock.now() });
    const oidcFetchRedirects: Array<{ url: string; redirect: string | undefined }> = [];
    const baseIdpFetch = idp.createFetch();
    const trackingOidcFetch: FetchLike = async (input, init) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      oidcFetchRedirects.push({ url: u, redirect: init?.redirect });
      return baseIdpFetch(input, init);
    };
    const oidcCtx = { ...ctx, fetchImpl: trackingOidcFetch };
    await adminUpdateSettings(oidcCtx, {
      publicOrigin: 'https://cloud.example.test',
      oidc: { enabled: true, issuer: idp.issuer, client_id: idp.clientId, client_secret: idp.clientSecret, auto_register: true },
    });
    const startRes = await handleCloudHttpRequest(new Request('https://cloud.example.test/api/auth/oidc/start'), oidcCtx);
    const stateCookie = (startRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    const idpRes = await idp.handleRequest(new Request(startRes.headers.get('location')!));
    const cbRes = await handleCloudHttpRequest(new Request(idpRes.headers.get('location')!, { headers: { Cookie: stateCookie } }), oidcCtx);
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get('location')).toBe('/');
    expect(oidcFetchRedirects.length).toBeGreaterThanOrEqual(4); // discovery, token, jwks, userinfo
    expect(oidcFetchRedirects.every((r) => r.redirect === 'error')).toBe(true);

    // Push endpoint validator blocks IPv4-mapped IPv6, 0.0.0.0, 100.64.0.0/10, ULA, link-local IPv6, and uses redirect: 'error'
    for (const badPush of [
      'https://[::ffff:127.0.0.1]/push',
      'https://[::ffff:7f00:1]/push',
      'https://[::ffff:169.254.169.254]/push',
      'https://0.0.0.0/push',
      'https://100.64.0.1/push',
      'https://[fe80::1]/push',
      'https://[fc00::1]/push',
      'https://[::]/push',
    ]) {
      expect(() => validatePushEndpoint(badPush, ctx.config)).toThrow();
    }

    const pushRedirects: Array<string | undefined> = [];
    const pushCtx = {
      ...ctx,
      fetchImpl: (async (_in, init) => {
        pushRedirects.push(init?.redirect);
        return new Response(null, { status: 201 });
      }) as FetchLike,
    };
    const u = await createTestUser(harness, { username: 'pushguard', email: 'pushguard@example.com' });
    const dev = await registerDevice(pushCtx, {
      accountId: u.user.id,
      name: 'Phone',
      pubkey: base64UrlEncode(randomBytes(32)),
      deviceClass: 'mobile',
    });
    const keys = await makePushSubscriberKeys();
    const sub = await registerPushSubscription(pushCtx, {
      accountId: u.user.id,
      deviceId: dev.id,
      endpoint: 'https://push.example.invalid/send/ok',
      keys,
    });
    await enqueuePushRelay(pushCtx, {
      accountId: u.user.id,
      rawPayload: { routingId: sub.routingId, eventId: 'evt-redirect-check', ciphertext: base64UrlEncode(randomBytes(32)) },
    });
    const delivered = await deliverPushJob(pushCtx, harness.queuedPushes[0]!);
    expect(delivered.status).toBe('delivered');
    expect(pushRedirects).toEqual(['error']);
  });

  // ---- Finding #6: TOTP replay guard, short mfa_pending TTL, atomic MFA failure cap, rate-limit & password check ----
  test('#6 enforces mfa_pending 10-min TTL, atomic concurrent failure cap, TOTP step replay guard, and TOTP manage rate-limits', async () => {
    harness = await createTestHarness();
    const { ctx, clock, db } = harness;
    const { user, token } = await createTestUser(harness, {
      username: 'totphard',
      email: 'totphard@example.com',
      password: 'strong-password-999',
    });

    // Direct verifyTotp unit check: returns matched step and rejects <= lastAcceptedStep
    const setupRes = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/auth/totp/setup', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      }),
      ctx,
    );
    const { secret } = (await setupRes.json()) as { secret: string };
    const step0 = Math.floor(clock.now() / 30_000);
    const code0 = await totpCode(secret, step0);
    expect(await verifyTotp(secret, code0, clock.now(), null)).toBe(step0);
    expect(await verifyTotp(secret, code0, clock.now(), step0)).toBeNull();
    expect(await verifyTotp(secret, code0, clock.now(), step0 + 1)).toBeNull();

    // Enable TOTP with step0 -> sets totp_last_step = step0
    const enOk = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/auth/totp/enable', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: code0 }),
      }),
      ctx,
    );
    expect(enOk.status).toBe(204);

    // 1. mfa_pending session has 10-minute TTL (not 30 days!) and expires after 10 min
    const loginShort = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'totphard', password: 'strong-password-999' }),
      }),
      ctx,
    );
    expect(loginShort.status).toBe(200);
    expect(loginShort.headers.get('set-cookie')).toContain(`Max-Age=${Math.floor(MFA_PENDING_SESSION_TTL_MS / 1000)}`);
    const shortCookie = extractCookiePair(loginShort);

    // Replaying step0 code during MFA login is rejected!
    const replayMfa = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/auth/mfa', {
        method: 'POST',
        headers: { Cookie: shortCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: code0 }),
      }),
      ctx,
    );
    expect(replayMfa.status).toBe(400);
    expect(await replayMfa.json()).toMatchObject({ error: 'invalid_code' });

    // Advance past 10-minute mfa_pending TTL -> session expired!
    clock.advance(MFA_PENDING_SESSION_TTL_MS + 1_000);
    const expiredMfa = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/auth/me', { headers: { Cookie: shortCookie } }),
      ctx,
    );
    expect(expiredMfa.status).toBe(401);
    expect(await expiredMfa.json()).toMatchObject({ error: 'session_expired' });

    // 2. Concurrent brute-force burst against one mfa_pending session cannot exceed MAX_MFA_FAILURES (5)
    const loginBurst = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'totphard', password: 'strong-password-999' }),
      }),
      ctx,
    );
    const burstCookie = extractCookiePair(loginBurst);
    const stepNow = Math.floor(clock.now() / 30_000);
    const validNow = await totpCode(secret, stepNow);
    const badCode = validNow === '123456' ? '654321' : '123456';

    const burstRes = await Promise.all(
      Array.from({ length: 10 }, () =>
        handleCloudHttpRequest(
          new Request('https://cloud.example.test/api/auth/mfa', {
            method: 'POST',
            headers: { Cookie: burstCookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: badCode }),
          }),
          ctx,
        ),
      ),
    );
    const status400 = burstRes.filter((r) => r.status === 400);
    const status401 = burstRes.filter((r) => r.status === 401);
    expect(status400.length).toBe(4);
    expect(status401.length).toBe(6);

    // 3. Valid MFA completion upgrades expires_at to full 30-day web TTL and refreshes cookie Max-Age
    const loginFull = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'totphard', password: 'strong-password-999' }),
      }),
      ctx,
    );
    const fullCookie = extractCookiePair(loginFull);
    const mfaStartMs = clock.now();
    const mfaSuccess = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/auth/mfa', {
        method: 'POST',
        headers: { Cookie: fullCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: validNow }),
      }),
      ctx,
    );
    expect(mfaSuccess.status).toBe(200);
    expect(mfaSuccess.headers.get('set-cookie')).toContain(`Max-Age=${Math.floor(DEFAULT_WEB_SESSION_TTL_MS / 1000)}`);

    const upgradedRow = await db.first<{ expires_at: number; mfa_pending: number; mfa_failures: number }>(
      'SELECT expires_at, mfa_pending, mfa_failures FROM sessions WHERE user_id = ? AND mfa_pending = 0 ORDER BY created_at DESC LIMIT 1',
      [user.id],
    );
    expect(upgradedRow).toEqual({
      expires_at: mfaStartMs + DEFAULT_WEB_SESSION_TTL_MS,
      mfa_pending: 0,
      mfa_failures: 0,
    });

    // 3b. Concurrent same-step replay across two mfa_pending logins allows at most ONE winner
    clock.advance(30_000);
    const raceStep = Math.floor(clock.now() / 30_000);
    const raceCode = await totpCode(secret, raceStep);
    const [raceLoginA, raceLoginB] = await Promise.all([
      handleCloudHttpRequest(
        new Request('https://cloud.example.test/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'totphard', password: 'strong-password-999' }),
        }),
        ctx,
      ),
      handleCloudHttpRequest(
        new Request('https://cloud.example.test/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'totphard', password: 'strong-password-999' }),
        }),
        ctx,
      ),
    ]);
    const [raceMfaA, raceMfaB] = await Promise.all([
      handleCloudHttpRequest(
        new Request('https://cloud.example.test/api/auth/mfa', {
          method: 'POST',
          headers: { Cookie: extractCookiePair(raceLoginA), 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: raceCode }),
        }),
        ctx,
      ),
      handleCloudHttpRequest(
        new Request('https://cloud.example.test/api/auth/mfa', {
          method: 'POST',
          headers: { Cookie: extractCookiePair(raceLoginB), 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: raceCode }),
        }),
        ctx,
      ),
    ]);
    const raceStatuses = [raceMfaA.status, raceMfaB.status].sort((a, b) => a - b);
    expect(raceStatuses).toEqual([200, 400]);

    // 4. Rate-limit on POST /api/auth/totp/disable (5 attempts / 15 min per user)
    for (let i = 0; i < 5; i++) {
      const r = await handleCloudHttpRequest(
        new Request('https://cloud.example.test/api/auth/totp/disable', {
          method: 'POST',
          headers: { Cookie: fullCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: badCode, current_password: 'strong-password-999' }),
        }),
        ctx,
      );
      expect(r.status).toBe(400);
    }
    const sixthDisable = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/auth/totp/disable', {
        method: 'POST',
        headers: { Cookie: fullCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: badCode, current_password: 'strong-password-999' }),
      }),
      ctx,
    );
    expect(sixthDisable.status).toBe(429);
    expect(sixthDisable.headers.get('retry-after')).toBeTruthy();

    // 5. OIDC-only user (password_hash = NULL) can disable TOTP without current_password, and enableUserTotp is also rate-limited
    const ssoUser = await createTestUser(harness, {
      username: 'ssouser',
      email: 'ssouser@example.com',
      password: 'temp-password-123',
    });
    await db.run('UPDATE users SET password_hash = NULL WHERE id = ?', [ssoUser.user.id]);
    const ssoSetup = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/auth/totp/setup', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ssoUser.token}` },
      }),
      ctx,
    );
    const { secret: ssoSecret } = (await ssoSetup.json()) as { secret: string };

    // 5 bad enable attempts trigger 429 on the 6th
    for (let i = 0; i < 5; i++) {
      const r = await handleCloudHttpRequest(
        new Request('https://cloud.example.test/api/auth/totp/enable', {
          method: 'POST',
          headers: { Authorization: `Bearer ${ssoUser.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: '000000' }),
        }),
        ctx,
      );
      expect(r.status).toBe(400);
    }
    const sixthEnable = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/auth/totp/enable', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ssoUser.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: '000000' }),
      }),
      ctx,
    );
    expect(sixthEnable.status).toBe(429);

    // Advance past 15-minute rate-limit window -> enable then disable without current_password works
    clock.advance(16 * 60_000);
    const ssoStep1 = Math.floor(clock.now() / 30_000);
    const ssoEn = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/auth/totp/enable', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ssoUser.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: await totpCode(ssoSecret, ssoStep1) }),
      }),
      ctx,
    );
    expect(ssoEn.status).toBe(204);

    clock.advance(30_000);
    const ssoStep2 = Math.floor(clock.now() / 30_000);
    const ssoDis = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/auth/totp/disable', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ssoUser.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: await totpCode(ssoSecret, ssoStep2) }),
      }),
      ctx,
    );
    expect(ssoDis.status).toBe(204);
  });

  // ---- Finding #7: Cloud Portal SPA _headers ----
  test('#7 ships strict security headers in cloud/web/public/_headers', () => {
    const headersFile = readFileSync(resolve(REPO_ROOT, 'cloud/web/public/_headers'), 'utf8');
    expect(headersFile).toContain("Content-Security-Policy: default-src 'self'");
    expect(headersFile).toContain("script-src 'self'");
    expect(headersFile).toContain("style-src 'self' 'unsafe-inline'");
    expect(headersFile).toContain("frame-ancestors 'none'");
    expect(headersFile).toContain("object-src 'none'");
    expect(headersFile).toContain("base-uri 'none'");
    expect(headersFile).toContain('X-Frame-Options: DENY');
    expect(headersFile).toContain('X-Content-Type-Options: nosniff');
    expect(headersFile).toContain('Referrer-Policy: no-referrer');
    expect(headersFile).toContain('Strict-Transport-Security: max-age=31536000; includeSubDomains');
  });

  // ---- Finding #9: .dev.vars ignored and checked ----
  test('#9 ignores .dev.vars in root and cloud .gitignore and checks it in scripts/check.sh', () => {
    const rootIgnore = readFileSync(resolve(REPO_ROOT, '.gitignore'), 'utf8');
    const cloudIgnore = readFileSync(resolve(REPO_ROOT, 'cloud/.gitignore'), 'utf8');
    const checkSh = readFileSync(resolve(REPO_ROOT, 'scripts/check.sh'), 'utf8');

    expect(rootIgnore).toMatch(/^\.dev\.vars$/m);
    expect(rootIgnore).toMatch(/^\.dev\.vars\.\*$/m);
    expect(cloudIgnore).toMatch(/^\.dev\.vars$/m);
    expect(cloudIgnore).toMatch(/^\.dev\.vars\.\*$/m);
    expect(checkSh).toContain('*.dev.vars*');
  });
});

extendedDescribe('Security Audit Regressions (#10 shell config scripts)', () => {
  // ---- Finding #10: Multiline newline/CR injection rejection in Cloudflare config scripts ----
  test.skipIf(process.platform === 'win32')(
    '#10 rejects multiline newline and CR inputs in scripts/cloud-cf-config.sh and scripts/mobile-cf-config.sh',
    () => {
      const cloudScript = resolve(REPO_ROOT, 'scripts/cloud-cf-config.sh');
      const mobileScript = resolve(REPO_ROOT, 'scripts/mobile-cf-config.sh');

      // cloud-cf-config.sh rejects LF and CR in any env var before touching wrangler.local.toml
      for (const [envKey, badVal] of [
        ['CF_D1_ID', '11111111-2222-3333-4444-555555555555\naccount_id = "evil"'],
        ['CF_DOMAIN', 'cloud.example.com\r\nworkers_dev = true'],
        ['PUBLIC_URL', 'https://cloud.example.com\n[vars]\nEVIL = "1"'],
        ['COOKIE_DOMAIN', 'example.com\r'],
      ] as const) {
        const proc = Bun.spawnSync(['bash', cloudScript], {
          env: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            CF_D1_ID: '11111111-2222-3333-4444-555555555555',
            [envKey]: badVal,
          },
          stderr: 'pipe',
          stdout: 'pipe',
        });
        expect(proc.exitCode).not.toBe(0);
        expect(proc.stderr.toString()).toContain('newline or carriage return');
      }

      // mobile-cf-config.sh rejects LF and CR in MOBILE_DOMAIN, CLOUD_URL, and WORKER_NAME
      for (const [envKey, badVal] of [
        ['MOBILE_DOMAIN', 'm.example.com\nname = "pwned"'],
        ['MOBILE_DOMAIN', 'm.example.com\r'],
        ['CLOUD_URL', 'https://cloud.example.com\n"injected": true'],
        ['WORKER_NAME', 'my-worker\naccount_id = "evil"'],
      ] as const) {
        const proc = Bun.spawnSync(['bash', mobileScript], {
          env: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            [envKey]: badVal,
          },
          stderr: 'pipe',
          stdout: 'pipe',
        });
        expect(proc.exitCode).not.toBe(0);
        expect(proc.stderr.toString()).toContain('newline or carriage return');
      }
    },
  );
});
