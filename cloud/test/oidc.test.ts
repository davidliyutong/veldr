import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { sendEmailOtp, verifyEmailOtp } from '../src/core/auth';
import { base64UrlEncode, pkceCodeChallenge, toBuffer, utf8Encode } from '../src/core/crypto';
import { clearOidcCaches, completeOidcCallback, startOidcAuth, verifyOidcIdToken } from '../src/core/oidc';
import { handleCloudHttpRequest } from '../src/core/router';
import type { FetchLike } from '../src/types';
import { createTestHarness, type TestHarness } from './helpers';

let harness: TestHarness | null = null;

beforeEach(() => {
  clearOidcCaches();
});

afterEach(() => {
  harness?.close();
  harness = null;
});

async function signJwt(alg: 'RS256' | 'ES256', kid: string, privateKey: CryptoKey, claims: Record<string, unknown>): Promise<string> {
  const header = base64UrlEncode(utf8Encode(JSON.stringify({ typ: 'JWT', alg, kid })));
  const payload = base64UrlEncode(utf8Encode(JSON.stringify(claims)));
  const signingInput = `${header}.${payload}`;
  const sigBuf =
    alg === 'RS256'
      ? await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, toBuffer(signingInput))
      : await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, toBuffer(signingInput));
  return `${signingInput}.${base64UrlEncode(new Uint8Array(sigBuf))}`;
}

async function createMockOidcIdp(alg: 'RS256' | 'ES256') {
  const kp =
    alg === 'RS256'
      ? ((await crypto.subtle.generateKey(
          {
            name: 'RSASSA-PKCS1-v1_5',
            modulusLength: 2048,
            publicExponent: new Uint8Array([1, 0, 1]),
            hash: 'SHA-256',
          },
          true,
          ['sign', 'verify'],
        )) as CryptoKeyPair)
      : ((await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair);

  const publicJwk = (await crypto.subtle.exportKey('jwk', kp.publicKey)) as Record<string, unknown>;
  const kid = `kid-${alg.toLowerCase()}-1`;
  const issuer = `https://idp-${alg.toLowerCase()}.example.invalid`;

  return {
    issuer,
    kid,
    privateKey: kp.privateKey,
    jwks: {
      keys: [{ ...publicJwk, kid, alg, use: 'sig' }],
    },
  };
}

describe('External OIDC discovery, PKCE (S256), state cookie & JWKS verification', () => {
  test('validates RS256 OIDC login end-to-end with discovery, PKCE S256, state cookie, and subject linkage', async () => {
    const idp = await createMockOidcIdp('RS256');
    const clientId = 'cloud-client-123';
    const redirectUri = 'https://api.example.test/v1/auth/oidc/corp/callback';

    let seenChallenge = '';
    let seenNonce = '';
    let seenVerifier = '';
    let tokenNowSec = 0;

    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === `${idp.issuer}/.well-known/openid-configuration`) {
        return new Response(
          JSON.stringify({
            issuer: idp.issuer,
            authorization_endpoint: `${idp.issuer}/authorize`,
            token_endpoint: `${idp.issuer}/token`,
            jwks_uri: `${idp.issuer}/jwks.json`,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === `${idp.issuer}/jwks.json`) {
        return new Response(JSON.stringify(idp.jwks), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === `${idp.issuer}/token`) {
        const params = new URLSearchParams(String(init?.body ?? ''));
        seenVerifier = params.get('code_verifier') ?? '';
        expect(await pkceCodeChallenge(seenVerifier)).toBe(seenChallenge);
        expect(params.get('grant_type')).toBe('authorization_code');
        expect(params.get('client_id')).toBe(clientId);
        expect(params.get('redirect_uri')).toBe(redirectUri);

        const idToken = await signJwt('RS256', idp.kid, idp.privateKey, {
          iss: idp.issuer,
          sub: 'oidc-sub-alice-42',
          aud: clientId,
          exp: tokenNowSec + 600,
          iat: tokenNowSec,
          nonce: seenNonce,
          email: 'alice.oidc@example.com',
          email_verified: true,
          name: 'Alice OIDC',
        });
        return new Response(JSON.stringify({ id_token: idToken, access_token: 'mock-access' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    harness = await createTestHarness({
      fetchImpl: mockFetch,
      config: {
        oidcProviders: {
          corp: { id: 'corp', issuer: idp.issuer, clientId, redirectUri },
        },
      },
    });
    tokenNowSec = Math.floor(harness.clock.now() / 1000);

    // 1. Start OIDC auth via HTTP router
    const startRes = await handleCloudHttpRequest(new Request('https://api.example.test/v1/auth/oidc/corp/start'), harness.ctx);
    expect(startRes.status).toBe(200);
    const stateCookie = (startRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    const started = (await startRes.json()) as { authorizationUrl: string; state: string };

    const authUrl = new URL(started.authorizationUrl);
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    seenChallenge = authUrl.searchParams.get('code_challenge') ?? '';
    seenNonce = authUrl.searchParams.get('nonce') ?? '';
    expect(seenChallenge.length).toBeGreaterThan(20);
    expect(seenNonce.length).toBeGreaterThan(20);

    // Missing state cookie must fail (login CSRF protection).
    const noCookieRes = await handleCloudHttpRequest(
      new Request(`https://api.example.test/v1/auth/oidc/corp/callback?code=auth-code-1&state=${started.state}`),
      harness.ctx,
    );
    expect(noCookieRes.status).toBe(401);
    expect(((await noCookieRes.json()) as { error: string }).error).toBe('oidc_state_cookie_mismatch');

    // Valid callback with state cookie succeeds.
    const cbRes = await handleCloudHttpRequest(
      new Request(`https://api.example.test/v1/auth/oidc/corp/callback?code=auth-code-1&state=${started.state}`, {
        headers: { Cookie: stateCookie },
      }),
      harness.ctx,
    );
    expect(cbRes.status).toBe(200);
    expect(seenVerifier.length).toBeGreaterThan(20);
    const cbBody = (await cbRes.json()) as {
      account: { id: string; email: string; oidcIssuer: string; oidcSubject: string };
      session: { authMethod: string };
    };
    expect(cbBody.account.email).toBe('alice.oidc@example.com');
    expect(cbBody.account.oidcIssuer).toBe(idp.issuer);
    expect(cbBody.account.oidcSubject).toBe('oidc-sub-alice-42');
    expect(cbBody.session.authMethod).toBe('oidc');

    // Replaying the same state must fail.
    const replayRes = await handleCloudHttpRequest(
      new Request(`https://api.example.test/v1/auth/oidc/corp/callback?code=auth-code-1&state=${started.state}`, {
        headers: { Cookie: stateCookie },
      }),
      harness.ctx,
    );
    expect(replayRes.status).toBe(401);
    expect(((await replayRes.json()) as { error: string }).error).toBe('oidc_state_replayed');
  });

  test('validates ES256 JWKS, rejects tampered/wrong-claim/alg=none tokens, and supports key rotation', async () => {
    const idp1 = await createMockOidcIdp('ES256');
    const idp2 = await createMockOidcIdp('ES256');
    const rotatedKid = 'kid-es256-rotated';
    let currentJwks = idp1.jwks;
    const jwksUri = `${idp1.issuer}/jwks.json`;

    const mockFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === jwksUri) {
        return new Response(JSON.stringify(currentJwks), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const now = 1_760_000_000_000;
    const nowSec = Math.floor(now / 1000);
    const baseClaims = {
      iss: idp1.issuer,
      sub: 'user-es256',
      aud: 'client-es256',
      exp: nowSec + 300,
      iat: nowSec,
      nonce: 'nonce-xyz',
    };

    // Valid ES256 token passes
    const validToken = await signJwt('ES256', idp1.kid, idp1.privateKey, baseClaims);
    const claims = await verifyOidcIdToken({
      idToken: validToken,
      issuer: idp1.issuer,
      clientId: 'client-es256',
      expectedNonce: 'nonce-xyz',
      jwksUri,
      fetchImpl: mockFetch,
      now,
    });
    expect(claims.sub).toBe('user-es256');

    // alg: none rejected
    const noneToken = `${base64UrlEncode(utf8Encode(JSON.stringify({ alg: 'none' })))}.${base64UrlEncode(utf8Encode(JSON.stringify(baseClaims)))}.`;
    await expect(
      verifyOidcIdToken({
        idToken: noneToken,
        issuer: idp1.issuer,
        clientId: 'client-es256',
        expectedNonce: 'nonce-xyz',
        jwksUri,
        fetchImpl: mockFetch,
        now,
      }),
    ).rejects.toMatchObject({ code: 'oidc_unsupported_alg' });

    // Wrong nonce rejected
    const badNonce = await signJwt('ES256', idp1.kid, idp1.privateKey, { ...baseClaims, nonce: 'wrong-nonce' });
    await expect(
      verifyOidcIdToken({
        idToken: badNonce,
        issuer: idp1.issuer,
        clientId: 'client-es256',
        expectedNonce: 'nonce-xyz',
        jwksUri,
        fetchImpl: mockFetch,
        now,
      }),
    ).rejects.toMatchObject({ code: 'oidc_invalid_nonce' });

    // Expired token rejected
    const expired = await signJwt('ES256', idp1.kid, idp1.privateKey, { ...baseClaims, exp: nowSec - 120 });
    await expect(
      verifyOidcIdToken({
        idToken: expired,
        issuer: idp1.issuer,
        clientId: 'client-es256',
        expectedNonce: 'nonce-xyz',
        jwksUri,
        fetchImpl: mockFetch,
        now,
      }),
    ).rejects.toMatchObject({ code: 'oidc_token_expired' });

    // Wrong audience rejected
    const badAud = await signJwt('ES256', idp1.kid, idp1.privateKey, { ...baseClaims, aud: 'other-client' });
    await expect(
      verifyOidcIdToken({
        idToken: badAud,
        issuer: idp1.issuer,
        clientId: 'client-es256',
        expectedNonce: 'nonce-xyz',
        jwksUri,
        fetchImpl: mockFetch,
        now,
      }),
    ).rejects.toMatchObject({ code: 'oidc_invalid_audience' });

    // Key rotation: unknown kid triggers JWKS refresh and succeeds with rotated key!
    currentJwks = {
      keys: [{ ...idp2.jwks.keys[0]!, kid: rotatedKid }],
    };
    const rotatedToken = await signJwt('ES256', rotatedKid, idp2.privateKey, baseClaims);
    const rotatedClaims = await verifyOidcIdToken({
      idToken: rotatedToken,
      issuer: idp1.issuer,
      clientId: 'client-es256',
      expectedNonce: 'nonce-xyz',
      jwksUri,
      fetchImpl: mockFetch,
      now,
    });
    expect(rotatedClaims.sub).toBe('user-es256');
  });

  test('blocks unverified email hijack of existing account during OIDC login', async () => {
    const idp = await createMockOidcIdp('ES256');
    let nextNonce = '';
    let nowSec = 0;

    const mockFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === `${idp.issuer}/jwks.json`) return new Response(JSON.stringify(idp.jwks), { status: 200 });
      if (url === `${idp.issuer}/token`) {
        const idToken = await signJwt('ES256', idp.kid, idp.privateKey, {
          iss: idp.issuer,
          sub: 'attacker-sub',
          aud: 'client-1',
          exp: nowSec + 300,
          nonce: nextNonce,
          email: 'victim@example.com',
          email_verified: false,
        });
        return new Response(JSON.stringify({ id_token: idToken }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    harness = await createTestHarness({
      fetchImpl: mockFetch,
      config: {
        oidcProviders: {
          ext: {
            id: 'ext',
            issuer: idp.issuer,
            clientId: 'client-1',
            redirectUri: 'https://api.example.test/v1/auth/oidc/ext/callback',
            authorizationEndpoint: `${idp.issuer}/authorize`,
            tokenEndpoint: `${idp.issuer}/token`,
            jwksUri: `${idp.issuer}/jwks.json`,
          },
        },
      },
    });
    nowSec = Math.floor(harness.clock.now() / 1000);

    // Pre-existing OTP account for victim@example.com
    await sendEmailOtp(harness.ctx, { email: 'victim@example.com', callerKey: '198.51.100.20' });
    await verifyEmailOtp(harness.ctx, { email: 'victim@example.com', code: harness.emails[0]!.code });

    const started = await startOidcAuth(harness.ctx, { providerId: 'ext' });
    nextNonce = new URL(started.authorizationUrl).searchParams.get('nonce')!;
    const stateCookie = started.setCookie.split(';')[0]!;

    await expect(
      completeOidcCallback(harness.ctx, {
        providerId: 'ext',
        code: 'c1',
        state: started.state,
        cookieHeader: stateCookie,
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: 'oidc_email_unverified',
    });
  });
});
