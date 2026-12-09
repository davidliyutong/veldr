// OpenID Connect relying party (Authorization Code + PKCE S256 + signed HttpOnly state cookie).
// Configuration is read dynamically from the D1 `settings` table (`oidc`).
import { OIDC_STATE_COOKIE_NAME } from '../brand';
import type { SqlDatabase } from '../db/adapter';
import { CloudError, type CloudServiceContext, type FetchLike, type OidcSettings, type PublicUser, type UserRow } from '../types';
import { createSession, parseClientName, requireAppSecret } from './auth';
import {
  base64UrlDecode,
  decryptSecret,
  hmacBytes,
  pkceCodeChallenge,
  randomId,
  randomToken,
  signHs256Jwt,
  timingSafeEqualBytes,
  timingSafeEqualString,
  toBuffer,
  utf8Decode,
  verifyHs256Jwt,
  type InternalJwtPayload,
} from './crypto';
import { getSettings, oidcReady } from './settings';
import { assertSafeOutboundUrl } from './urlGuard';
import { getUserById, normalizeEmail, toPublicUser, uniqueUsername } from './users';

export const OIDC_STATE_TTL_SEC = 600;
export const OIDC_COOKIE_PATH = '/api/auth/oidc';
const OIDC_CLOCK_SKEW_SEC = 60;
const DISCOVERY_CACHE_TTL_MS = 10 * 60_000;
const JWKS_CACHE_TTL_MS = 5 * 60_000;

export interface OidcDiscoveryDocument {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint?: string;
  jwks_uri: string;
  end_session_endpoint?: string;
  id_token_signing_alg_values_supported?: string[];
}

export interface JwkKey extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

export interface JwksDocument {
  keys: JwkKey[];
}

export interface VerifiedIdTokenClaims {
  iss: string;
  sub: string;
  aud: string | string[];
  exp: number;
  iat?: number;
  nbf?: number;
  nonce?: string;
  azp?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  preferred_username?: string;
  nickname?: string;
  groups?: unknown;
}

interface OidcStatePayload extends InternalJwtPayload {
  state: string;
  nonce: string;
  verifier: string;
  redirect: string;
}

const discoveryCache = new Map<string, { doc: OidcDiscoveryDocument; expiresAt: number }>();
const jwksCache = new Map<string, { doc: JwksDocument; expiresAt: number }>();

export function clearOidcCaches(): void {
  discoveryCache.clear();
  jwksCache.clear();
}

export function oidcCallbackUri(publicOrigin: string): string {
  return `${publicOrigin.replace(/\/+$/, '')}/api/auth/oidc/callback`;
}

/**
 * Validates the OIDC post-login redirect target:
 * - Safe relative paths (`/foo`, `/device?code=...`)
 * - Full URLs whose origin matches `publicOrigin` OR is listed in `CORS_ALLOWED_ORIGINS`
 *   (enabling same-site PWA bounce such as `https://m.example.com/` -> `cloud.example.com` -> `https://m.example.com/`).
 * Anything else falls back to `/`.
 */
export function validateOidcRedirect(raw: string | undefined, publicOrigin: string, allowedOrigins?: string[]): string {
  if (!raw) return '/';
  if (/[\u0000-\u001f\u007f]/.test(raw)) return '/';
  if (raw.startsWith('/')) {
    if (raw.startsWith('//') || raw.startsWith('/\\')) return '/';
    return raw;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '/';
    const normalizedPublic = new URL(publicOrigin).origin;
    if (parsed.origin === normalizedPublic) {
      return parsed.toString();
    }
    if (allowedOrigins?.includes(parsed.origin)) {
      return parsed.toString();
    }
  } catch {
    return '/';
  }
  return '/';
}

/** Host-only HttpOnly state cookie scoped strictly to `/api/auth/oidc`. */
export function formatOidcStateCookie(jwt: string, maxAgeSec: number, secure: boolean): string {
  const parts = [
    `${OIDC_STATE_COOKIE_NAME}=${encodeURIComponent(jwt)}`,
    `Path=${OIDC_COOKIE_PATH}`,
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function formatClearOidcStateCookie(secure: boolean): string {
  return formatOidcStateCookie('', 0, secure);
}

export async function discoverOidc(
  issuer: string,
  fetchImpl: FetchLike,
  now: number,
  fresh = false,
  options?: { allowLoopbackHttp?: boolean },
): Promise<OidcDiscoveryDocument> {
  const allowLoopbackHttp = Boolean(options?.allowLoopbackHttp);
  assertSafeOutboundUrl(issuer, {
    allowLoopbackHttp,
    rejectQueryOrFragment: true,
    errorCode: 'invalid_oidc_issuer',
    status: 400,
    label: 'OIDC issuer',
  });
  const normalizedIssuer = issuer.trim().replace(/\/+$/, '');
  const discoveryUrl = `${normalizedIssuer}/.well-known/openid-configuration`;
  assertSafeOutboundUrl(discoveryUrl, {
    allowLoopbackHttp,
    errorCode: 'invalid_oidc_issuer',
    status: 400,
    label: 'OIDC discovery URL',
  });
  const cacheKey = `${allowLoopbackHttp ? '1' : '0'}:${discoveryUrl}`;
  if (!fresh) {
    const cached = discoveryCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.doc;
    }
  }

  let res: Response;
  try {
    res = await fetchImpl(discoveryUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
    });
  } catch (err) {
    throw new CloudError(
      502,
      'oidc_discovery_failed',
      `OIDC discovery request failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!res.ok) {
    throw new CloudError(502, 'oidc_discovery_failed', `OIDC discovery failed with status ${res.status}`);
  }
  const doc = (await res.json()) as Partial<OidcDiscoveryDocument>;
  if (!doc.issuer || !doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) {
    throw new CloudError(502, 'oidc_discovery_invalid', 'Incomplete OIDC discovery document');
  }
  if (doc.issuer.replace(/\/+$/, '') !== normalizedIssuer) {
    throw new CloudError(502, 'oidc_issuer_mismatch', 'OIDC discovery issuer does not match configured issuer');
  }

  assertSafeOutboundUrl(doc.authorization_endpoint, {
    allowLoopbackHttp,
    errorCode: 'oidc_discovery_invalid',
    status: 502,
    label: 'OIDC authorization_endpoint',
  });
  assertSafeOutboundUrl(doc.token_endpoint, {
    allowLoopbackHttp,
    errorCode: 'oidc_discovery_invalid',
    status: 502,
    label: 'OIDC token_endpoint',
  });
  assertSafeOutboundUrl(doc.jwks_uri, {
    allowLoopbackHttp,
    errorCode: 'oidc_discovery_invalid',
    status: 502,
    label: 'OIDC jwks_uri',
  });
  if (doc.userinfo_endpoint) {
    assertSafeOutboundUrl(doc.userinfo_endpoint, {
      allowLoopbackHttp,
      errorCode: 'oidc_discovery_invalid',
      status: 502,
      label: 'OIDC userinfo_endpoint',
    });
  }

  const fullDoc: OidcDiscoveryDocument = {
    issuer: doc.issuer,
    authorization_endpoint: doc.authorization_endpoint,
    token_endpoint: doc.token_endpoint,
    ...(doc.userinfo_endpoint ? { userinfo_endpoint: doc.userinfo_endpoint } : {}),
    jwks_uri: doc.jwks_uri,
    ...(doc.end_session_endpoint ? { end_session_endpoint: doc.end_session_endpoint } : {}),
    ...(doc.id_token_signing_alg_values_supported
      ? { id_token_signing_alg_values_supported: doc.id_token_signing_alg_values_supported }
      : {}),
  };
  discoveryCache.set(cacheKey, { doc: fullDoc, expiresAt: now + DISCOVERY_CACHE_TTL_MS });
  return fullDoc;
}

async function fetchJwks(
  jwksUri: string,
  fetchImpl: FetchLike,
  now: number,
  forceRefresh = false,
  allowLoopbackHttp = false,
): Promise<JwksDocument> {
  assertSafeOutboundUrl(jwksUri, {
    allowLoopbackHttp,
    errorCode: 'oidc_jwks_invalid',
    status: 502,
    label: 'OIDC jwks_uri',
  });
  const cacheKey = `${allowLoopbackHttp ? '1' : '0'}:${jwksUri}`;
  if (!forceRefresh) {
    const cached = jwksCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.doc;
    }
  }
  const res = await fetchImpl(jwksUri, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    redirect: 'error',
  });
  if (!res.ok) {
    throw new CloudError(502, 'oidc_jwks_fetch_failed', `JWKS fetch failed with status ${res.status}`);
  }
  const doc = (await res.json()) as Partial<JwksDocument>;
  if (!Array.isArray(doc.keys)) {
    throw new CloudError(502, 'oidc_jwks_invalid', 'Invalid JWKS response');
  }
  const fullDoc: JwksDocument = { keys: doc.keys };
  jwksCache.set(cacheKey, { doc: fullDoc, expiresAt: now + JWKS_CACHE_TTL_MS });
  return fullDoc;
}

async function verifyJwsWithJwk(alg: 'RS256' | 'ES256', jwk: JwkKey, signingInput: string, signatureB64Url: string): Promise<boolean> {
  try {
    const sig = base64UrlDecode(signatureB64Url);
    if (alg === 'RS256') {
      if (jwk.kty !== 'RSA') return false;
      const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
      return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig, toBuffer(signingInput));
    }
    if (alg === 'ES256') {
      if (jwk.kty !== 'EC' || jwk.crv !== 'P-256') return false;
      if (sig.byteLength !== 64) return false;
      const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, toBuffer(signingInput));
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Verifies an OIDC ID Token (RS256/ES256 via JWKS with key rotation refresh,
 * or HS256 using clientSecret when configured) and validates all OIDC Core 1.0 claims.
 */
export async function verifyOidcIdToken(input: {
  idToken: string;
  issuer: string;
  clientId: string;
  clientSecret?: string;
  expectedNonce: string;
  jwksUri: string;
  fetchImpl: FetchLike;
  now: number;
  allowLoopbackHttp?: boolean;
}): Promise<VerifiedIdTokenClaims> {
  const segments = input.idToken.split('.');
  if (segments.length !== 3) {
    throw new CloudError(401, 'oidc_invalid_token', 'Malformed ID token');
  }
  const [headerB64, payloadB64, sigB64] = segments as [string, string, string];

  let header: { alg?: string; kid?: string; typ?: string };
  let claims: VerifiedIdTokenClaims;
  try {
    header = JSON.parse(utf8Decode(base64UrlDecode(headerB64))) as { alg?: string; kid?: string; typ?: string };
    claims = JSON.parse(utf8Decode(base64UrlDecode(payloadB64))) as VerifiedIdTokenClaims;
  } catch {
    throw new CloudError(401, 'oidc_invalid_token', 'Invalid ID token encoding');
  }

  const signingInput = `${headerB64}.${payloadB64}`;

  if (header.alg === 'HS256') {
    if (!input.clientSecret) {
      throw new CloudError(401, 'oidc_unsupported_alg', 'HS256 ID token requires configured client_secret');
    }
    try {
      const expectedSig = await hmacBytes(input.clientSecret, signingInput, 'SHA-256');
      const actualSig = base64UrlDecode(sigB64);
      if (!timingSafeEqualBytes(actualSig, expectedSig)) {
        throw new CloudError(401, 'oidc_invalid_signature', 'ID token signature verification failed');
      }
    } catch (err) {
      if (err instanceof CloudError) throw err;
      throw new CloudError(401, 'oidc_invalid_signature', 'ID token signature verification failed');
    }
  } else if (header.alg === 'RS256' || header.alg === 'ES256') {
    const alg = header.alg;
    const pickKeys = (jwks: JwksDocument): JwkKey[] =>
      jwks.keys.filter((k) => {
        if (k.use && k.use !== 'sig') return false;
        if (k.alg && k.alg !== alg) return false;
        if (header.kid && k.kid && k.kid !== header.kid) return false;
        return true;
      });

    const allowLoopbackHttp = Boolean(input.allowLoopbackHttp);
    let jwks = await fetchJwks(input.jwksUri, input.fetchImpl, input.now, false, allowLoopbackHttp);
    let candidates = pickKeys(jwks);
    if (candidates.length === 0) {
      jwks = await fetchJwks(input.jwksUri, input.fetchImpl, input.now, true, allowLoopbackHttp);
      candidates = pickKeys(jwks);
    }
    if (candidates.length === 0) {
      throw new CloudError(401, 'oidc_unknown_kid', 'No matching JWKS verification key');
    }

    let verified = false;
    for (const jwk of candidates) {
      if (await verifyJwsWithJwk(alg, jwk, signingInput, sigB64)) {
        verified = true;
        break;
      }
    }
    if (!verified) {
      // Retry once after refreshing JWKS in case key material rotated under the same kid.
      jwks = await fetchJwks(input.jwksUri, input.fetchImpl, input.now, true, allowLoopbackHttp);
      for (const jwk of pickKeys(jwks)) {
        if (await verifyJwsWithJwk(alg, jwk, signingInput, sigB64)) {
          verified = true;
          break;
        }
      }
    }
    if (!verified) {
      throw new CloudError(401, 'oidc_invalid_signature', 'ID token signature verification failed');
    }
  } else {
    throw new CloudError(401, 'oidc_unsupported_alg', `Unsupported ID token algorithm: ${String(header.alg)}`);
  }

  // OpenID Connect Core 1.0 §3.1.3.7 claim validation
  if (claims.iss !== input.issuer) {
    throw new CloudError(401, 'oidc_invalid_issuer', 'ID token issuer mismatch');
  }
  if (!claims.sub || typeof claims.sub !== 'string') {
    throw new CloudError(401, 'oidc_invalid_subject', 'ID token missing sub claim');
  }

  const audList = Array.isArray(claims.aud) ? claims.aud : typeof claims.aud === 'string' ? [claims.aud] : [];
  if (!audList.includes(input.clientId)) {
    throw new CloudError(401, 'oidc_invalid_audience', 'ID token audience mismatch');
  }
  if (audList.length > 1 && claims.azp !== input.clientId) {
    throw new CloudError(401, 'oidc_invalid_azp', 'ID token azp mismatch for multi-audience token');
  }

  const nowSec = Math.floor(input.now / 1000);
  if (typeof claims.exp !== 'number' || claims.exp <= nowSec - OIDC_CLOCK_SKEW_SEC) {
    throw new CloudError(401, 'oidc_token_expired', 'ID token has expired');
  }
  if (typeof claims.nbf === 'number' && claims.nbf > nowSec + OIDC_CLOCK_SKEW_SEC) {
    throw new CloudError(401, 'oidc_token_not_yet_valid', 'ID token is not yet valid');
  }
  if (typeof claims.iat === 'number' && claims.iat > nowSec + OIDC_CLOCK_SKEW_SEC) {
    throw new CloudError(401, 'oidc_invalid_iat', 'ID token issued-at is in the future');
  }
  if (!claims.nonce || !timingSafeEqualString(claims.nonce, input.expectedNonce)) {
    throw new CloudError(401, 'oidc_invalid_nonce', 'ID token nonce mismatch');
  }

  return claims;
}

async function fetchUserinfo(
  discovery: OidcDiscoveryDocument,
  accessToken: string,
  fetchImpl: FetchLike,
  allowLoopbackHttp = false,
): Promise<Record<string, unknown>> {
  if (!discovery.userinfo_endpoint) return {};
  try {
    assertSafeOutboundUrl(discovery.userinfo_endpoint, {
      allowLoopbackHttp,
      errorCode: 'oidc_discovery_invalid',
      status: 502,
      label: 'OIDC userinfo_endpoint',
    });
    const res = await fetchImpl(discovery.userinfo_endpoint, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      redirect: 'error',
    });
    if (!res.ok) return {};
    const parsed = (await res.json()) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export async function startOidcBrowserFlow(
  ctx: CloudServiceContext,
  input: {
    publicOrigin: string;
    redirectParam?: string;
  },
): Promise<{ ok: true; authorizationUrl: string; stateCookieJwt: string } | { ok: false; errorCode: string }> {
  const appSecret = requireAppSecret(ctx.config);
  const { oidc } = await getSettings(ctx.db);
  if (!oidcReady(oidc)) {
    return { ok: false, errorCode: 'not_configured' };
  }

  let discovery: OidcDiscoveryDocument;
  try {
    discovery = await discoverOidc(oidc.issuer, ctx.fetchImpl, ctx.now(), false, {
      allowLoopbackHttp: Boolean(ctx.config.allowLoopbackOidc),
    });
  } catch {
    return { ok: false, errorCode: 'oidc_error' };
  }

  const state = randomToken(24);
  const nonce = randomToken(24);
  const verifier = randomToken(48);
  const redirect = validateOidcRedirect(input.redirectParam, input.publicOrigin, ctx.config.allowedOrigins);
  const stateCookieJwt = await signHs256Jwt(appSecret, { state, nonce, verifier, redirect }, OIDC_STATE_TTL_SEC, ctx.now());

  const authUrl = new URL(discovery.authorization_endpoint);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', oidc.client_id);
  authUrl.searchParams.set('redirect_uri', oidcCallbackUri(input.publicOrigin));
  authUrl.searchParams.set('scope', oidc.scopes || 'openid profile email');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('nonce', nonce);
  authUrl.searchParams.set('code_challenge', await pkceCodeChallenge(verifier));
  authUrl.searchParams.set('code_challenge_method', 'S256');

  return {
    ok: true,
    authorizationUrl: authUrl.toString(),
    stateCookieJwt,
  };
}

export async function completeOidcBrowserCallback(
  ctx: CloudServiceContext,
  input: {
    publicOrigin: string;
    code?: string;
    state?: string;
    error?: string;
    stateCookieJwt?: string;
    userAgent?: string | null;
  },
): Promise<
  | {
      ok: true;
      user: PublicUser;
      token: string;
      ttlSec: number;
      mfaPending: boolean;
      redirectTo: string;
    }
  | { ok: false; errorCode: string }
> {
  const appSecret = requireAppSecret(ctx.config);
  const now = ctx.now();

  const st = await verifyHs256Jwt<OidcStatePayload>(appSecret, input.stateCookieJwt, now);
  if (!st || !input.state || !timingSafeEqualString(st.state, input.state)) {
    return { ok: false, errorCode: 'oidc_error' };
  }
  if (input.error || !input.code) {
    return { ok: false, errorCode: 'access_denied' };
  }

  try {
    const { oidc } = await getSettings(ctx.db);
    if (!oidcReady(oidc)) {
      return { ok: false, errorCode: 'not_configured' };
    }

    const allowLoopbackHttp = Boolean(ctx.config.allowLoopbackOidc);
    const discovery = await discoverOidc(oidc.issuer, ctx.fetchImpl, now, false, { allowLoopbackHttp });
    const clientSecret = oidc.client_secret ? await decryptSecret(appSecret, oidc.client_secret) : '';

    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: oidcCallbackUri(input.publicOrigin),
      client_id: oidc.client_id,
      code_verifier: st.verifier,
    });
    if (clientSecret) {
      form.set('client_secret', clientSecret);
    }

    const tokenRes = await ctx.fetchImpl(discovery.token_endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
      redirect: 'error',
    });
    const tokenJson = (await tokenRes.json().catch(() => ({}))) as { id_token?: string; access_token?: string };
    if (!tokenRes.ok || !tokenJson.id_token || typeof tokenJson.id_token !== 'string') {
      return { ok: false, errorCode: 'oidc_error' };
    }

    const idClaims = await verifyOidcIdToken({
      idToken: tokenJson.id_token,
      issuer: discovery.issuer,
      clientId: oidc.client_id,
      clientSecret,
      expectedNonce: st.nonce,
      jwksUri: discovery.jwks_uri,
      fetchImpl: ctx.fetchImpl,
      now,
      allowLoopbackHttp,
    });

    const rawInfo = tokenJson.access_token ? await fetchUserinfo(discovery, tokenJson.access_token, ctx.fetchImpl, allowLoopbackHttp) : {};
    // Only trust userinfo if it belongs to the same subject (OIDC Core 1.0 §5.3.4).
    const info = !rawInfo.sub || rawInfo.sub === idClaims.sub ? rawInfo : {};

    // Verified ID-token email/email_verified take precedence over userinfo.
    const emailRaw = typeof idClaims.email === 'string' ? idClaims.email : typeof info.email === 'string' ? info.email : undefined;
    const emailVerified = typeof idClaims.email === 'string' ? idClaims.email_verified === true : info.email_verified === true;
    const displayName = typeof idClaims.name === 'string' ? idClaims.name : typeof info.name === 'string' ? info.name : null;
    const preferredUsername =
      typeof idClaims.preferred_username === 'string'
        ? idClaims.preferred_username
        : typeof idClaims.nickname === 'string'
          ? idClaims.nickname
          : typeof info.preferred_username === 'string'
            ? info.preferred_username
            : typeof info.nickname === 'string'
              ? info.nickname
              : undefined;
    const rawGroups = idClaims.groups ?? info.groups;
    const groups = Array.isArray(rawGroups) ? rawGroups.map(String) : [];

    const user = await upsertOidcUser(ctx.db, oidc, {
      issuer: discovery.issuer,
      subject: idClaims.sub,
      email: emailRaw,
      emailVerified,
      displayName,
      preferredUsername,
      groups,
      now,
    });

    if (user.status !== 'active') {
      return { ok: false, errorCode: 'account_disabled' };
    }

    const mfaPending = user.totp_enabled === 1;
    const created = await createSession(ctx, {
      userId: user.id,
      kind: 'web',
      name: parseClientName(input.userAgent),
      mfaPending,
    });

    let finalUser = user;
    if (!mfaPending) {
      await ctx.db.run('UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?', [now, now, user.id]);
      finalUser = (await getUserById(ctx.db, user.id)) ?? user;
    }

    const safeTarget = validateOidcRedirect(st.redirect, input.publicOrigin, ctx.config.allowedOrigins);
    const redirectTo = mfaPending ? `/login?mfa=1&redirect=${encodeURIComponent(safeTarget)}` : safeTarget;

    return {
      ok: true,
      user: toPublicUser(finalUser),
      token: created.token,
      ttlSec: created.ttlSec,
      mfaPending,
      redirectTo,
    };
  } catch (err) {
    if (err instanceof CloudError) {
      return { ok: false, errorCode: err.code };
    }
    return { ok: false, errorCode: 'oidc_error' };
  }
}

export async function upsertOidcUser(
  db: SqlDatabase,
  oidc: OidcSettings,
  input: {
    issuer: string;
    subject: string;
    email?: string;
    emailVerified: boolean;
    displayName: string | null;
    preferredUsername?: string;
    groups: string[];
    now: number;
  },
): Promise<UserRow> {
  const normalizedEmail = input.email ? normalizeEmail(input.email) : null;
  const makeAdmin = Boolean(oidc.admin_group && input.groups.includes(oidc.admin_group));

  // 1. Existing user already bound to this (oidc_issuer, oidc_subject).
  const bySub = await db.first<UserRow>('SELECT * FROM users WHERE oidc_issuer = ? AND oidc_subject = ?', [input.issuer, input.subject]);
  if (bySub) {
    if (bySub.status !== 'active') {
      throw new CloudError(403, 'account_disabled', 'Account is disabled');
    }
    // Only backfill email if missing and verified (and not owned by another user).
    let emailToSet = bySub.email;
    if (!emailToSet && normalizedEmail && input.emailVerified) {
      const collision = await db.first<{ id: string }>('SELECT id FROM users WHERE email = ? COLLATE NOCASE AND id != ?', [
        normalizedEmail,
        bySub.id,
      ]);
      if (!collision) emailToSet = normalizedEmail;
    }
    await db.run(
      `UPDATE users
       SET email = ?,
           display_name = COALESCE(?, display_name),
           role = CASE WHEN ? = 1 THEN 'admin' ELSE role END,
           updated_at = ?
       WHERE id = ?`,
      [emailToSet, input.displayName, makeAdmin ? 1 : 0, input.now, bySub.id],
    );
    return (await getUserById(db, bySub.id))!;
  }

  // 2. Existing user with matching email (requires allow_email_link AND email_verified === true!).
  if (normalizedEmail) {
    const byEmail = await db.first<UserRow>('SELECT * FROM users WHERE email = ? COLLATE NOCASE', [normalizedEmail]);
    if (byEmail) {
      if (byEmail.status !== 'active') {
        throw new CloudError(403, 'account_disabled', 'Account is disabled');
      }
      if (!oidc.allow_email_link) {
        throw new CloudError(403, 'email_link_disabled', 'Linking OIDC login to existing local accounts by email is disabled');
      }
      if (!input.emailVerified) {
        throw new CloudError(403, 'oidc_email_unverified', 'Cannot link existing account with unverified OIDC email');
      }
      if (byEmail.oidc_subject && (byEmail.oidc_issuer !== input.issuer || byEmail.oidc_subject !== input.subject)) {
        throw new CloudError(409, 'oidc_account_conflict', 'Account is already linked to a different OIDC identity');
      }
      await db.run(
        `UPDATE users
         SET oidc_issuer = ?,
             oidc_subject = ?,
             display_name = COALESCE(display_name, ?),
             role = CASE WHEN ? = 1 THEN 'admin' ELSE role END,
             updated_at = ?
         WHERE id = ?`,
        [input.issuer, input.subject, input.displayName, makeAdmin ? 1 : 0, input.now, byEmail.id],
      );
      return (await getUserById(db, byEmail.id))!;
    }
  }

  // 3. Auto-register new OIDC user.
  if (!oidc.auto_register) {
    throw new CloudError(403, 'registration_disabled', 'Automatic registration for new OIDC users is disabled');
  }

  const wanted = input.preferredUsername ?? normalizedEmail?.split('@')[0] ?? input.subject;
  const username = await uniqueUsername(db, wanted);
  const id = randomId('usr');
  await db.run(
    `INSERT INTO users (
       id, username, email, display_name, password_hash, oidc_issuer, oidc_subject,
       role, status, totp_secret, totp_enabled, created_at, last_login_at, updated_at
     ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 'active', NULL, 0, ?, NULL, ?)`,
    [
      id,
      username,
      input.emailVerified ? normalizedEmail : null,
      input.displayName,
      input.issuer,
      input.subject,
      makeAdmin ? 'admin' : 'user',
      input.now,
      input.now,
    ],
  );
  return (await getUserById(db, id))!;
}
