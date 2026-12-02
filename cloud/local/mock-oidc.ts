// Local mock OIDC Identity Provider for offline unit tests and local browser dev.
// Supports RS256, ES256, and HS256 ID tokens, PKCE S256 verification, /userinfo,
// and JWKS key rotation.
import type { Server } from 'bun';
import { SLUG } from '../src/brand';
import { base64UrlEncode, hmacBytes, pkceCodeChallenge, randomToken, toBuffer, utf8Encode } from '../src/core/crypto';
import type { FetchLike } from '../src/types';

export type MockOidcAlg = 'RS256' | 'ES256' | 'HS256';

export interface MockOidcUserClaims {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  preferred_username?: string;
  groups?: string[];
}

export interface MockOidcOptions {
  issuer?: string;
  alg?: MockOidcAlg;
  clientId?: string;
  clientSecret?: string;
  now?: () => number;
  defaultUser?: MockOidcUserClaims;
  /** Optional extra claims merged into /userinfo only (not ID token). */
  userinfoExtra?: Record<string, unknown>;
}

interface PendingAuthCode {
  clientId: string;
  redirectUri: string;
  nonce: string;
  codeChallenge: string;
  user: MockOidcUserClaims;
  consumed: boolean;
}

export interface MockOidcIdp {
  readonly issuer: string;
  readonly alg: MockOidcAlg;
  readonly clientId: string;
  readonly clientSecret: string;
  kid: string;
  jwks: { keys: Array<Record<string, unknown>> };
  defaultUser: MockOidcUserClaims;
  userinfoExtra: Record<string, unknown>;
  /** Signs a custom ID token using the current active key (useful for negative claim tests). */
  signIdToken(claims: Record<string, unknown>, overrideAlg?: MockOidcAlg): Promise<string>;
  /** Rotates the RSA/EC signing key and updates the JWKS document. */
  rotateKey(): Promise<string>;
  /** Handles any HTTP request targeting this mock IdP (usable directly as FetchLike). */
  handleRequest(request: Request): Promise<Response>;
  /** FetchLike wrapper forwarding requests to this mock IdP (or a fallback handler). */
  createFetch(fallback?: FetchLike): FetchLike;
}

export interface MockOidcServerHandle extends MockOidcIdp {
  readonly server: Server<unknown>;
  readonly url: string;
  close(): void;
}

async function generateSigningMaterial(
  alg: MockOidcAlg,
  clientSecret: string,
  kid: string,
): Promise<{
  privateKey?: CryptoKey;
  publicJwk?: Record<string, unknown>;
  hmacSecret?: string;
}> {
  if (alg === 'HS256') {
    return { hmacSecret: clientSecret };
  }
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
  return {
    privateKey: kp.privateKey,
    publicJwk: { ...publicJwk, kid, alg, use: 'sig' },
  };
}

export async function createMockOidcIdp(options: MockOidcOptions = {}): Promise<MockOidcIdp> {
  const alg: MockOidcAlg = options.alg ?? 'RS256';
  const issuer = (options.issuer ?? `https://mock-idp-${alg.toLowerCase()}.example.invalid`).replace(/\/+$/, '');
  const clientId = options.clientId ?? 'mock-cloud-client';
  const clientSecret = options.clientSecret ?? 'mock-cloud-secret';
  const nowFn = options.now ?? (() => Date.now());

  let keyCounter = 1;
  let kid = `mock-${alg.toLowerCase()}-${keyCounter}`;
  let material = await generateSigningMaterial(alg, clientSecret, kid);
  const authCodes = new Map<string, PendingAuthCode>();
  const accessTokens = new Map<string, MockOidcUserClaims>();

  const idp: MockOidcIdp = {
    issuer,
    alg,
    clientId,
    clientSecret,
    kid,
    jwks: { keys: material.publicJwk ? [material.publicJwk] : [] },
    defaultUser: options.defaultUser ?? {
      sub: 'mock-oidc-user-1',
      email: 'oidc-user@example.com',
      email_verified: true,
      name: 'Mock OIDC User',
      preferred_username: 'oidcuser',
      groups: [],
    },
    userinfoExtra: options.userinfoExtra ?? {},

    async signIdToken(claims: Record<string, unknown>, overrideAlg?: MockOidcAlg): Promise<string> {
      const useAlg = overrideAlg ?? alg;
      const header = base64UrlEncode(utf8Encode(JSON.stringify({ typ: 'JWT', alg: useAlg, ...(useAlg !== 'HS256' ? { kid } : {}) })));
      const payload = base64UrlEncode(utf8Encode(JSON.stringify(claims)));
      const signingInput = `${header}.${payload}`;
      let sigBytes: Uint8Array;
      if (useAlg === 'HS256') {
        sigBytes = await hmacBytes(clientSecret, signingInput, 'SHA-256');
      } else if (useAlg === 'RS256') {
        sigBytes = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', material.privateKey!, toBuffer(signingInput)));
      } else {
        sigBytes = new Uint8Array(
          await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, material.privateKey!, toBuffer(signingInput)),
        );
      }
      return `${signingInput}.${base64UrlEncode(sigBytes)}`;
    },

    async rotateKey(): Promise<string> {
      keyCounter++;
      kid = `mock-${alg.toLowerCase()}-${keyCounter}`;
      idp.kid = kid;
      material = await generateSigningMaterial(alg, clientSecret, kid);
      idp.jwks = { keys: material.publicJwk ? [material.publicJwk] : [] };
      return kid;
    },

    async handleRequest(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const path = url.pathname;

      if (request.method === 'GET' && path === '/.well-known/openid-configuration') {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          userinfo_endpoint: `${issuer}/userinfo`,
          jwks_uri: `${issuer}/jwks.json`,
          id_token_signing_alg_values_supported: [alg],
        });
      }

      if (request.method === 'GET' && path === '/jwks.json') {
        return Response.json(idp.jwks);
      }

      if (request.method === 'GET' && path === '/authorize') {
        const redirectUri = url.searchParams.get('redirect_uri') ?? '';
        const state = url.searchParams.get('state') ?? '';
        const nonce = url.searchParams.get('nonce') ?? '';
        const reqClientId = url.searchParams.get('client_id') ?? '';
        const codeChallenge = url.searchParams.get('code_challenge') ?? '';
        const codeChallengeMethod = url.searchParams.get('code_challenge_method') ?? '';
        if (!redirectUri || !state || reqClientId !== clientId || codeChallengeMethod !== 'S256' || !codeChallenge) {
          return Response.json({ error: 'invalid_request' }, { status: 400 });
        }
        const code = randomToken(24);
        authCodes.set(code, {
          clientId: reqClientId,
          redirectUri,
          nonce,
          codeChallenge,
          user: { ...idp.defaultUser },
          consumed: false,
        });
        const target = new URL(redirectUri);
        target.searchParams.set('code', code);
        target.searchParams.set('state', state);
        return Response.redirect(target.toString(), 302);
      }

      if (request.method === 'POST' && path === '/token') {
        const params = new URLSearchParams(await request.text());
        const grantType = params.get('grant_type');
        const code = params.get('code') ?? '';
        const redirectUri = params.get('redirect_uri') ?? '';
        const reqClientId = params.get('client_id') ?? '';
        const reqSecret = params.get('client_secret') ?? '';
        const verifier = params.get('code_verifier') ?? '';

        const entry = authCodes.get(code);
        if (!entry || entry.consumed || grantType !== 'authorization_code') {
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        if (entry.clientId !== reqClientId || entry.redirectUri !== redirectUri) {
          return Response.json({ error: 'invalid_client' }, { status: 401 });
        }
        if (clientSecret && reqSecret && reqSecret !== clientSecret) {
          return Response.json({ error: 'invalid_client' }, { status: 401 });
        }
        const expectedChallenge = await pkceCodeChallenge(verifier);
        if (expectedChallenge !== entry.codeChallenge) {
          return Response.json({ error: 'invalid_grant', error_description: 'PKCE verification failed' }, { status: 400 });
        }
        entry.consumed = true;

        const nowSec = Math.floor(nowFn() / 1000);
        const idToken = await idp.signIdToken({
          iss: issuer,
          sub: entry.user.sub,
          aud: clientId,
          exp: nowSec + 600,
          iat: nowSec,
          nonce: entry.nonce,
          ...(entry.user.email !== undefined ? { email: entry.user.email } : {}),
          ...(entry.user.email_verified !== undefined ? { email_verified: entry.user.email_verified } : {}),
          ...(entry.user.name !== undefined ? { name: entry.user.name } : {}),
          ...(entry.user.preferred_username !== undefined ? { preferred_username: entry.user.preferred_username } : {}),
          ...(entry.user.groups !== undefined ? { groups: entry.user.groups } : {}),
        });
        const accessToken = randomToken(24);
        accessTokens.set(accessToken, entry.user);

        return Response.json({
          token_type: 'Bearer',
          expires_in: 600,
          access_token: accessToken,
          id_token: idToken,
        });
      }

      if (request.method === 'GET' && path === '/userinfo') {
        const authz = request.headers.get('authorization') ?? '';
        const token = authz.replace(/^Bearer\s+/i, '').trim();
        const user = accessTokens.get(token);
        if (!user) return Response.json({ error: 'invalid_token' }, { status: 401 });
        return Response.json({
          sub: user.sub,
          ...(user.email !== undefined ? { email: user.email } : {}),
          ...(user.email_verified !== undefined ? { email_verified: user.email_verified } : {}),
          ...(user.name !== undefined ? { name: user.name } : {}),
          ...(user.preferred_username !== undefined ? { preferred_username: user.preferred_username } : {}),
          ...(user.groups !== undefined ? { groups: user.groups } : {}),
          ...idp.userinfoExtra,
        });
      }

      return Response.json({ error: 'not_found' }, { status: 404 });
    },

    createFetch(fallback?: FetchLike): FetchLike {
      return async (input, init) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        if (req.url.startsWith(`${issuer}/`) || req.url === issuer) {
          return idp.handleRequest(req);
        }
        if (fallback) return fallback(input, init);
        throw new Error(`Unexpected external fetch to ${req.url}`);
      };
    },
  };

  return idp;
}

/**
 * Starts a real loopback HTTP Mock OIDC IdP on Bun for local manual and
 * browser E2E testing.
 */
export async function startMockOidcServer(
  options: Omit<MockOidcOptions, 'issuer'> & { hostname?: string; port?: number } = {},
): Promise<MockOidcServerHandle> {
  const hostname = options.hostname ?? '127.0.0.1';
  const port = options.port ?? 0;

  let idpRef: MockOidcIdp | null = null;
  const server = Bun.serve({
    hostname,
    port,
    fetch(request) {
      if (!idpRef) return Response.json({ error: 'starting' }, { status: 503 });
      return idpRef.handleRequest(request);
    },
  });

  const url = `http://${server.hostname}:${server.port}`;
  idpRef = await createMockOidcIdp({ ...options, issuer: url });

  return {
    ...idpRef,
    server,
    url,
    close() {
      server.stop(true);
    },
  };
}

if (import.meta.main) {
  const port = Number(process.env.MOCK_OIDC_PORT ?? 8788);
  const srv = await startMockOidcServer({
    port,
    clientId: process.env.MOCK_OIDC_CLIENT_ID ?? `${SLUG}-local`,
    clientSecret: process.env.MOCK_OIDC_CLIENT_SECRET ?? `${SLUG}-local-secret`,
  });
  console.log(`[mock-oidc] listening on ${srv.url} (client_id=${srv.clientId}, client_secret=${srv.clientSecret})`);
  const shutdown = () => {
    srv.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
