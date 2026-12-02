import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createMockOidcIdp } from '../local/mock-oidc';
import { handleCloudHttpRequest } from '../src/app';
import { OIDC_STATE_COOKIE_NAME, SESSION_COOKIE_NAME } from '../src/brand';
import { adminUpdateSettings } from '../src/core/admin';
import { base64UrlEncode, utf8Encode } from '../src/core/crypto';
import { clearOidcCaches, validateOidcRedirect, verifyOidcIdToken } from '../src/core/oidc';
import { totpCode } from '../src/core/totp';
import { createTestHarness, createTestUser, type TestHarness } from './helpers';

let harness: TestHarness | null = null;

beforeEach(() => {
  clearOidcCaches();
});

afterEach(() => {
  harness?.close();
  harness = null;
});

function getSetCookies(res: Response): string[] {
  const hdrs = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof hdrs.getSetCookie === 'function') return hdrs.getSetCookie();
  const single = res.headers.get('set-cookie');
  return single ? [single] : [];
}

function cookiePairByName(res: Response, name: string): string {
  const found = getSetCookies(res).find((c) => c.startsWith(`${name}=`));
  return found ? found.split(';')[0]! : '';
}

describe('DB-configured OIDC SSO (PKCE S256, state cookie, JWKS RS256/ES256/HS256, cross-origin PWA redirect)', () => {
  test('validates RS256 OIDC browser flow end-to-end with cross-origin PWA redirect, admin_group, and state cookie protection', async () => {
    const idp = await createMockOidcIdp({
      alg: 'RS256',
      now: () => harness!.clock.now(),
      defaultUser: {
        sub: 'oidc-sub-alice-42',
        email: 'alice.oidc@example.com',
        email_verified: true,
        name: 'Alice OIDC',
        preferred_username: 'alice.oidc',
        groups: ['engineering', 'cloud-admins'],
      },
    });

    harness = await createTestHarness({
      fetchImpl: idp.createFetch(),
      config: {
        publicUrl: 'https://cloud.example.test',
        cookieDomain: 'example.test',
        allowedOrigins: ['https://m.example.test'],
      },
    });

    await adminUpdateSettings(harness.ctx, {
      publicOrigin: 'https://cloud.example.test',
      oidc: {
        enabled: true,
        issuer: idp.issuer,
        client_id: idp.clientId,
        client_secret: idp.clientSecret,
        button_label: 'Corp SSO',
        admin_group: 'cloud-admins',
        auto_register: true,
        allow_email_link: true,
      },
    });

    // 1. Start OIDC with same-site Mobile PWA redirect (in CORS_ALLOWED_ORIGINS!)
    const startRes = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/auth/oidc/start?redirect=https%3A%2F%2Fm.example.test%2F%3Ftab%3Dhubs'),
      harness.ctx,
    );
    expect(startRes.status).toBe(302);
    const authorizeUrl = startRes.headers.get('location')!;
    expect(authorizeUrl).toContain(`${idp.issuer}/authorize`);
    const parsedAuth = new URL(authorizeUrl);
    expect(parsedAuth.searchParams.get('code_challenge_method')).toBe('S256');
    expect(parsedAuth.searchParams.get('redirect_uri')).toBe('https://cloud.example.test/api/auth/oidc/callback');

    const stateCookieHeader = getSetCookies(startRes).find((c) => c.startsWith(`${OIDC_STATE_COOKIE_NAME}=`))!;
    expect(stateCookieHeader).toContain('HttpOnly');
    expect(stateCookieHeader).toContain('Path=/api/auth/oidc');
    expect(stateCookieHeader).not.toContain('Domain='); // host-only state cookie!
    const stateCookiePair = stateCookieHeader.split(';')[0]!;

    // 2. Hit Mock IdP /authorize to obtain authorization code
    const idpAuthRes = await idp.handleRequest(new Request(authorizeUrl));
    expect(idpAuthRes.status).toBe(302);
    const callbackUrl = idpAuthRes.headers.get('location')!;

    // 3. Missing state cookie must fail (login CSRF protection)
    const noCookieCb = await handleCloudHttpRequest(new Request(callbackUrl), harness.ctx);
    expect(noCookieCb.status).toBe(302);
    expect(noCookieCb.headers.get('location')).toBe('/login?error=oidc_error');

    // 4. Valid callback with state cookie creates user, promotes via admin_group, sets session cookie, redirects back to m.example.test!
    const cbRes = await handleCloudHttpRequest(new Request(callbackUrl, { headers: { Cookie: stateCookiePair } }), harness.ctx);
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get('location')).toBe('https://m.example.test/?tab=hubs');

    const sessionCookiePair = cookiePairByName(cbRes, SESSION_COOKIE_NAME);
    expect(sessionCookiePair).toContain(`${SESSION_COOKIE_NAME}=`);
    const clearedState = getSetCookies(cbRes).find((c) => c.startsWith(`${OIDC_STATE_COOKIE_NAME}=`));
    expect(clearedState).toContain('Max-Age=0');

    // Verify authenticated user has admin role and oidc_linked: true
    const meRes = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/auth/me', { headers: { Cookie: sessionCookiePair } }),
      harness.ctx,
    );
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toMatchObject({
      mfa_pending: false,
      user: {
        username: 'alice.oidc',
        email: 'alice.oidc@example.com',
        role: 'admin',
        oidc_linked: true,
        has_password: false,
      },
    });
  });

  test('validates ES256 JWKS, HS256 client_secret tokens, rejects alg=none/bad claims, and supports key rotation', async () => {
    const idp = await createMockOidcIdp({ alg: 'ES256', now: () => 1_760_000_000_000 });
    const fetchImpl = idp.createFetch();
    const now = 1_760_000_000_000;
    const nowSec = Math.floor(now / 1000);
    const jwksUri = `${idp.issuer}/jwks.json`;

    const baseClaims = {
      iss: idp.issuer,
      sub: 'user-es256',
      aud: idp.clientId,
      exp: nowSec + 300,
      iat: nowSec,
      nonce: 'nonce-xyz',
    };

    // Valid ES256 token passes
    const validToken = await idp.signIdToken(baseClaims);
    const claims = await verifyOidcIdToken({
      idToken: validToken,
      issuer: idp.issuer,
      clientId: idp.clientId,
      expectedNonce: 'nonce-xyz',
      jwksUri,
      fetchImpl,
      now,
    });
    expect(claims.sub).toBe('user-es256');

    // Valid HS256 token passes when clientSecret is supplied
    const hsToken = await idp.signIdToken(baseClaims, 'HS256');
    const hsClaims = await verifyOidcIdToken({
      idToken: hsToken,
      issuer: idp.issuer,
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
      expectedNonce: 'nonce-xyz',
      jwksUri,
      fetchImpl,
      now,
    });
    expect(hsClaims.sub).toBe('user-es256');

    // alg=none rejected
    const noneToken = `${base64UrlEncode(utf8Encode(JSON.stringify({ alg: 'none' })))}.${base64UrlEncode(utf8Encode(JSON.stringify(baseClaims)))}.`;
    await expect(
      verifyOidcIdToken({
        idToken: noneToken,
        issuer: idp.issuer,
        clientId: idp.clientId,
        expectedNonce: 'nonce-xyz',
        jwksUri,
        fetchImpl,
        now,
      }),
    ).rejects.toMatchObject({ code: 'oidc_unsupported_alg' });

    // Wrong nonce rejected
    const badNonce = await idp.signIdToken({ ...baseClaims, nonce: 'wrong' });
    await expect(
      verifyOidcIdToken({
        idToken: badNonce,
        issuer: idp.issuer,
        clientId: idp.clientId,
        expectedNonce: 'nonce-xyz',
        jwksUri,
        fetchImpl,
        now,
      }),
    ).rejects.toMatchObject({ code: 'oidc_invalid_nonce' });

    // Expired token rejected
    const expired = await idp.signIdToken({ ...baseClaims, exp: nowSec - 120 });
    await expect(
      verifyOidcIdToken({
        idToken: expired,
        issuer: idp.issuer,
        clientId: idp.clientId,
        expectedNonce: 'nonce-xyz',
        jwksUri,
        fetchImpl,
        now,
      }),
    ).rejects.toMatchObject({ code: 'oidc_token_expired' });

    // Wrong audience rejected
    const badAud = await idp.signIdToken({ ...baseClaims, aud: 'other-client' });
    await expect(
      verifyOidcIdToken({
        idToken: badAud,
        issuer: idp.issuer,
        clientId: idp.clientId,
        expectedNonce: 'nonce-xyz',
        jwksUri,
        fetchImpl,
        now,
      }),
    ).rejects.toMatchObject({ code: 'oidc_invalid_audience' });

    // Key rotation triggers JWKS refresh and verifies the rotated key
    await idp.rotateKey();
    const rotated = await idp.signIdToken(baseClaims);
    const rotatedClaims = await verifyOidcIdToken({
      idToken: rotated,
      issuer: idp.issuer,
      clientId: idp.clientId,
      expectedNonce: 'nonce-xyz',
      jwksUri,
      fetchImpl,
      now,
    });
    expect(rotatedClaims.sub).toBe('user-es256');
  });

  test('blocks unverified email hijack, enforces allow_email_link/auto_register, handles TOTP MFA redirect, and blocks open redirects', async () => {
    const idp = await createMockOidcIdp({
      alg: 'ES256',
      now: () => harness!.clock.now(),
      defaultUser: {
        sub: 'attacker-sub',
        email: 'victim@example.com',
        email_verified: false,
      },
    });
    harness = await createTestHarness({
      fetchImpl: idp.createFetch(),
      config: { publicUrl: 'https://cloud.example.test', allowedOrigins: ['https://m.example.test'] },
    });

    // Verify redirect validator blocks open redirects while allowing safe relative and allowed origins
    expect(validateOidcRedirect('/settings', 'https://cloud.example.test', ['https://m.example.test'])).toBe('/settings');
    expect(validateOidcRedirect('https://m.example.test/hubs', 'https://cloud.example.test', ['https://m.example.test'])).toBe(
      'https://m.example.test/hubs',
    );
    expect(validateOidcRedirect('https://evil.example/steal', 'https://cloud.example.test', ['https://m.example.test'])).toBe('/');
    expect(validateOidcRedirect('//evil.example/steal', 'https://cloud.example.test', ['https://m.example.test'])).toBe('/');
    expect(validateOidcRedirect('/\\evil.example', 'https://cloud.example.test', ['https://m.example.test'])).toBe('/');

    // Pre-existing local user with email victim@example.com
    const victim = await createTestUser(harness, { username: 'victim', email: 'victim@example.com' });

    await adminUpdateSettings(harness.ctx, {
      publicOrigin: 'https://cloud.example.test',
      oidc: {
        enabled: true,
        issuer: idp.issuer,
        client_id: idp.clientId,
        auto_register: true,
        allow_email_link: true,
      },
    });

    async function runOidcRoundTrip(redirect?: string): Promise<Response> {
      const startUrl = `https://cloud.example.test/api/auth/oidc/start${redirect ? `?redirect=${encodeURIComponent(redirect)}` : ''}`;
      const start = await handleCloudHttpRequest(new Request(startUrl), harness!.ctx);
      const stateCookie = cookiePairByName(start, OIDC_STATE_COOKIE_NAME);
      const idpRes = await idp.handleRequest(new Request(start.headers.get('location')!));
      return handleCloudHttpRequest(new Request(idpRes.headers.get('location')!, { headers: { Cookie: stateCookie } }), harness!.ctx);
    }

    // 1. Unverified email hijack blocked
    const hijackRes = await runOidcRoundTrip();
    expect(hijackRes.status).toBe(302);
    expect(hijackRes.headers.get('location')).toBe('/login?error=oidc_email_unverified');

    // 2. allow_email_link=false blocks even verified email linking
    idp.defaultUser = { sub: 'legit-sub', email: 'victim@example.com', email_verified: true };
    await adminUpdateSettings(harness.ctx, {
      publicOrigin: 'https://cloud.example.test',
      oidc: { allow_email_link: false },
    });
    const noLinkRes = await runOidcRoundTrip();
    expect(noLinkRes.headers.get('location')).toBe('/login?error=email_link_disabled');

    // 3. auto_register=false blocks brand-new OIDC user
    idp.defaultUser = { sub: 'new-stranger', email: 'stranger@example.com', email_verified: true };
    await adminUpdateSettings(harness.ctx, {
      publicOrigin: 'https://cloud.example.test',
      oidc: { auto_register: false, allow_email_link: true },
    });
    const noRegRes = await runOidcRoundTrip();
    expect(noRegRes.headers.get('location')).toBe('/login?error=registration_disabled');

    // 4. Verified email links existing account with TOTP enabled -> redirects to /login?mfa=1&redirect=...
    const setupRes = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/auth/totp/setup', {
        method: 'POST',
        headers: { Authorization: `Bearer ${victim.token}` },
      }),
      harness.ctx,
    );
    const { secret } = (await setupRes.json()) as { secret: string };
    const code = await totpCode(secret, Math.floor(harness.clock.now() / 30_000));
    await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/auth/totp/enable', {
        method: 'POST',
        headers: { Authorization: `Bearer ${victim.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      }),
      harness.ctx,
    );

    idp.defaultUser = { sub: 'victim-linked-sub', email: 'victim@example.com', email_verified: true };
    const mfaRedirectRes = await runOidcRoundTrip('https://m.example.test/');
    expect(mfaRedirectRes.status).toBe(302);
    expect(mfaRedirectRes.headers.get('location')).toBe('/login?mfa=1&redirect=https%3A%2F%2Fm.example.test%2F');

    const pendingCookie = cookiePairByName(mfaRedirectRes, SESSION_COOKIE_NAME);
    const mePending = await handleCloudHttpRequest(
      new Request('https://cloud.example.test/api/auth/me', { headers: { Cookie: pendingCookie } }),
      harness.ctx,
    );
    expect(await mePending.json()).toMatchObject({ mfa_pending: true, user: { id: victim.user.id, oidc_linked: true } });
  });
});
