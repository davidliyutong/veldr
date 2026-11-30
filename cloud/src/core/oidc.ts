import { OIDC_STATE_COOKIE_NAME } from '../brand';
import {
  CloudError,
  type AccountRecord,
  type CloudConfig,
  type CloudServiceContext,
  type FetchLike,
  type OidcProviderConfig,
  type SessionRecord,
} from '../types';
import { createAccountSession, getAccountById, mapAccountRow, normalizeEmail, parseCookies } from './auth';
import {
  base64UrlDecode,
  pkceCodeChallenge,
  randomId,
  randomToken,
  sha256Hex,
  timingSafeEqualString,
  toBuffer,
  utf8Decode,
} from './crypto';

export const OIDC_STATE_TTL_MS = 10 * 60_000;
const OIDC_CLOCK_SKEW_SEC = 60;
const DISCOVERY_CACHE_TTL_MS = 10 * 60_000;
const JWKS_CACHE_TTL_MS = 5 * 60_000;

export interface OidcDiscoveryDocument {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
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
}

interface OidcStateRow {
  state: string;
  provider: string;
  code_verifier: string;
  nonce: string;
  redirect_uri: string;
  link_account_id: string | null;
  expires_at: number;
  consumed_at: number | null;
  created_at: number;
}

interface AccountRow {
  id: string;
  email: string;
  email_verified: number;
  display_name: string | null;
  oidc_issuer: string | null;
  oidc_subject: string | null;
  disabled: number;
  created_at: number;
  updated_at: number;
}

const discoveryCache = new Map<string, { doc: OidcDiscoveryDocument; expiresAt: number }>();
const jwksCache = new Map<string, { doc: JwksDocument; expiresAt: number }>();

export function clearOidcCaches(): void {
  discoveryCache.clear();
  jwksCache.clear();
}

function getProviderConfig(config: CloudConfig, providerId: string): OidcProviderConfig {
  const provider = config.oidcProviders?.[providerId];
  if (!provider) {
    throw new CloudError(404, 'oidc_provider_not_found', `Unknown OIDC provider: ${providerId}`);
  }
  return provider;
}

export function formatOidcStateCookie(stateHash: string, maxAgeSec: number, config: CloudConfig): string {
  const parts = [
    `${OIDC_STATE_COOKIE_NAME}=${encodeURIComponent(stateHash)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`,
  ];
  if (config.secureCookies) parts.push('Secure');
  if (config.cookieDomain) parts.push(`Domain=${config.cookieDomain}`);
  return parts.join('; ');
}

export async function discoverOidcProvider(
  provider: OidcProviderConfig,
  fetchImpl: FetchLike,
  now: number,
): Promise<OidcDiscoveryDocument> {
  if (provider.authorizationEndpoint && provider.tokenEndpoint && provider.jwksUri) {
    return {
      issuer: provider.issuer,
      authorization_endpoint: provider.authorizationEndpoint,
      token_endpoint: provider.tokenEndpoint,
      jwks_uri: provider.jwksUri,
    };
  }

  const discoveryUrl = provider.discoveryUrl ?? `${provider.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
  const cached = discoveryCache.get(discoveryUrl);
  if (cached && cached.expiresAt > now) {
    return cached.doc;
  }

  const res = await fetchImpl(discoveryUrl, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new CloudError(502, 'oidc_discovery_failed', `OIDC discovery failed with status ${res.status}`);
  }
  const doc = (await res.json()) as Partial<OidcDiscoveryDocument>;
  if (!doc.issuer || !doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) {
    throw new CloudError(502, 'oidc_discovery_invalid', 'Incomplete OIDC discovery document');
  }
  if (doc.issuer !== provider.issuer) {
    throw new CloudError(502, 'oidc_issuer_mismatch', 'OIDC discovery issuer does not match configured issuer');
  }

  const fullDoc: OidcDiscoveryDocument = {
    issuer: doc.issuer,
    authorization_endpoint: doc.authorization_endpoint,
    token_endpoint: doc.token_endpoint,
    jwks_uri: doc.jwks_uri,
  };
  discoveryCache.set(discoveryUrl, { doc: fullDoc, expiresAt: now + DISCOVERY_CACHE_TTL_MS });
  return fullDoc;
}

async function fetchJwks(jwksUri: string, fetchImpl: FetchLike, now: number, forceRefresh = false): Promise<JwksDocument> {
  if (!forceRefresh) {
    const cached = jwksCache.get(jwksUri);
    if (cached && cached.expiresAt > now) {
      return cached.doc;
    }
  }
  const res = await fetchImpl(jwksUri, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new CloudError(502, 'oidc_jwks_fetch_failed', `JWKS fetch failed with status ${res.status}`);
  }
  const doc = (await res.json()) as Partial<JwksDocument>;
  if (!Array.isArray(doc.keys)) {
    throw new CloudError(502, 'oidc_jwks_invalid', 'Invalid JWKS response');
  }
  const fullDoc: JwksDocument = { keys: doc.keys };
  jwksCache.set(jwksUri, { doc: fullDoc, expiresAt: now + JWKS_CACHE_TTL_MS });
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
 * Verifies an OIDC ID Token (compact JWS) against the provider's JWKS and validates
 * issuer, audience, azp, expiration, iat/nbf, subject, and nonce claims.
 */
export async function verifyOidcIdToken(input: {
  idToken: string;
  issuer: string;
  clientId: string;
  expectedNonce: string;
  jwksUri: string;
  fetchImpl: FetchLike;
  now: number;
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

  if (header.alg !== 'RS256' && header.alg !== 'ES256') {
    throw new CloudError(401, 'oidc_unsupported_alg', `Unsupported ID token algorithm: ${String(header.alg)}`);
  }

  const pickKeys = (jwks: JwksDocument): JwkKey[] =>
    jwks.keys.filter((k) => {
      if (k.use && k.use !== 'sig') return false;
      if (k.alg && k.alg !== header.alg) return false;
      if (header.kid && k.kid && k.kid !== header.kid) return false;
      return true;
    });

  let jwks = await fetchJwks(input.jwksUri, input.fetchImpl, input.now, false);
  let candidates = pickKeys(jwks);
  if (candidates.length === 0) {
    jwks = await fetchJwks(input.jwksUri, input.fetchImpl, input.now, true);
    candidates = pickKeys(jwks);
  }
  if (candidates.length === 0) {
    throw new CloudError(401, 'oidc_unknown_kid', 'No matching JWKS verification key');
  }

  const signingInput = `${headerB64}.${payloadB64}`;
  let verified = false;
  for (const jwk of candidates) {
    if (await verifyJwsWithJwk(header.alg, jwk, signingInput, sigB64)) {
      verified = true;
      break;
    }
  }
  if (!verified) {
    throw new CloudError(401, 'oidc_invalid_signature', 'ID token signature verification failed');
  }

  // OpenID Connect Core 1.0 §3.1.3.7 claim checks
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

/**
 * Starts an OIDC Authorization Code + PKCE (S256) flow, persisting state,
 * code_verifier, and nonce in D1/SQLite and returning a state-binding cookie.
 */
export async function startOidcAuth(
  ctx: CloudServiceContext,
  input: { providerId: string; linkAccountId?: string | null },
): Promise<{ authorizationUrl: string; state: string; setCookie: string; expiresAt: number }> {
  const now = ctx.now();
  const provider = getProviderConfig(ctx.config, input.providerId);
  const discovery = await discoverOidcProvider(provider, ctx.fetchImpl, now);

  const state = randomToken(32);
  const nonce = randomToken(32);
  const codeVerifier = randomToken(32);
  const codeChallenge = await pkceCodeChallenge(codeVerifier);
  const expiresAt = now + OIDC_STATE_TTL_MS;

  await ctx.db.run(
    `INSERT INTO oidc_states (state, provider, code_verifier, nonce, redirect_uri, link_account_id, expires_at, consumed_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    [state, provider.id, codeVerifier, nonce, provider.redirectUri, input.linkAccountId ?? null, expiresAt, now],
  );

  const authUrl = new URL(discovery.authorization_endpoint);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', provider.clientId);
  authUrl.searchParams.set('redirect_uri', provider.redirectUri);
  authUrl.searchParams.set('scope', (provider.scopes ?? ['openid', 'email', 'profile']).join(' '));
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('nonce', nonce);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');

  const stateHash = await sha256Hex(state);
  const setCookie = formatOidcStateCookie(stateHash, Math.floor(OIDC_STATE_TTL_MS / 1000), ctx.config);

  return {
    authorizationUrl: authUrl.toString(),
    state,
    setCookie,
    expiresAt,
  };
}

/**
 * Handles an OIDC callback: validates & atomically consumes state (including
 * cookie binding), exchanges the authorization code with PKCE code_verifier,
 * validates the ID token against JWKS, links/creates the account, and issues a session.
 */
export async function completeOidcCallback(
  ctx: CloudServiceContext,
  input: {
    providerId: string;
    code: string;
    state: string;
    cookieHeader: string | null;
    userAgent?: string | null;
  },
): Promise<{
  account: AccountRecord;
  session: SessionRecord;
  token: string;
  setCookies: string[];
  claims: VerifiedIdTokenClaims;
}> {
  const now = ctx.now();
  const provider = getProviderConfig(ctx.config, input.providerId);
  if (!input.code || !input.state) {
    throw new CloudError(400, 'oidc_missing_params', 'Missing OIDC code or state');
  }

  // Enforce login-CSRF state cookie binding.
  const cookies = parseCookies(input.cookieHeader);
  const cookieStateHash = cookies[OIDC_STATE_COOKIE_NAME];
  const expectedStateHash = await sha256Hex(input.state);
  if (!cookieStateHash || !timingSafeEqualString(cookieStateHash, expectedStateHash)) {
    throw new CloudError(401, 'oidc_state_cookie_mismatch', 'OIDC state cookie mismatch');
  }

  const stateRow = await ctx.db.first<OidcStateRow>('SELECT * FROM oidc_states WHERE state = ? AND provider = ?', [
    input.state,
    provider.id,
  ]);
  if (!stateRow) {
    throw new CloudError(401, 'oidc_invalid_state', 'Unknown OIDC state');
  }
  if (stateRow.consumed_at !== null) {
    throw new CloudError(401, 'oidc_state_replayed', 'OIDC state has already been used');
  }
  if (stateRow.expires_at <= now) {
    throw new CloudError(410, 'oidc_state_expired', 'OIDC state has expired');
  }

  // Atomic single-use state consumption.
  const consumeRes = await ctx.db.run(
    'UPDATE oidc_states SET consumed_at = ? WHERE state = ? AND provider = ? AND consumed_at IS NULL AND expires_at > ?',
    [now, input.state, provider.id, now],
  );
  if (consumeRes.changes !== 1) {
    throw new CloudError(401, 'oidc_state_replayed', 'OIDC state has already been used');
  }

  const discovery = await discoverOidcProvider(provider, ctx.fetchImpl, now);

  const form = new URLSearchParams();
  form.set('grant_type', 'authorization_code');
  form.set('code', input.code);
  form.set('redirect_uri', stateRow.redirect_uri);
  form.set('client_id', provider.clientId);
  form.set('code_verifier', stateRow.code_verifier);
  if (provider.clientSecret) {
    form.set('client_secret', provider.clientSecret);
  }

  const tokenRes = await ctx.fetchImpl(discovery.token_endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: form.toString(),
  });
  if (!tokenRes.ok) {
    throw new CloudError(502, 'oidc_token_exchange_failed', `OIDC token exchange failed with status ${tokenRes.status}`);
  }
  const tokenJson = (await tokenRes.json()) as { id_token?: string; access_token?: string };
  if (!tokenJson.id_token || typeof tokenJson.id_token !== 'string') {
    throw new CloudError(502, 'oidc_missing_id_token', 'OIDC token response missing id_token');
  }

  const claims = await verifyOidcIdToken({
    idToken: tokenJson.id_token,
    issuer: discovery.issuer,
    clientId: provider.clientId,
    expectedNonce: stateRow.nonce,
    jwksUri: discovery.jwks_uri,
    fetchImpl: ctx.fetchImpl,
    now,
  });

  const account = await linkOrCreateOidcAccount(ctx, {
    issuer: claims.iss,
    subject: claims.sub,
    email: claims.email,
    emailVerified: claims.email_verified === true,
    displayName: claims.name ?? null,
    linkAccountId: stateRow.link_account_id,
    now,
  });

  const created = await createAccountSession(ctx, {
    accountId: account.id,
    authMethod: 'oidc',
    userAgent: input.userAgent,
  });

  return {
    account,
    session: created.session,
    token: created.token,
    setCookies: [created.setCookie, formatOidcStateCookie('', 0, ctx.config)],
    claims,
  };
}

async function linkOrCreateOidcAccount(
  ctx: CloudServiceContext,
  input: {
    issuer: string;
    subject: string;
    email?: string;
    emailVerified: boolean;
    displayName: string | null;
    linkAccountId: string | null;
    now: number;
  },
): Promise<AccountRecord> {
  const existingBySub = await ctx.db.first<AccountRow>('SELECT * FROM accounts WHERE oidc_issuer = ? AND oidc_subject = ?', [
    input.issuer,
    input.subject,
  ]);

  if (input.linkAccountId) {
    if (existingBySub && existingBySub.id !== input.linkAccountId) {
      throw new CloudError(409, 'oidc_subject_already_linked', 'OIDC identity is already linked to another account');
    }
    const target = await getAccountById(ctx.db, input.linkAccountId);
    if (!target || target.disabled) {
      throw new CloudError(403, 'account_disabled', 'Target account is unavailable');
    }
    await ctx.db.run('UPDATE accounts SET oidc_issuer = ?, oidc_subject = ?, updated_at = ? WHERE id = ?', [
      input.issuer,
      input.subject,
      input.now,
      target.id,
    ]);
    const refreshed = await getAccountById(ctx.db, target.id);
    return refreshed!;
  }

  if (existingBySub) {
    if (existingBySub.disabled === 1) {
      throw new CloudError(403, 'account_disabled', 'Account is disabled');
    }
    return mapAccountRow(existingBySub);
  }

  if (!input.email) {
    throw new CloudError(400, 'oidc_email_required', 'OIDC provider did not supply an email address');
  }
  const email = normalizeEmail(input.email);
  const existingByEmail = await ctx.db.first<AccountRow>('SELECT * FROM accounts WHERE email = ?', [email]);
  if (existingByEmail) {
    if (existingByEmail.disabled === 1) {
      throw new CloudError(403, 'account_disabled', 'Account is disabled');
    }
    if (!input.emailVerified) {
      throw new CloudError(403, 'oidc_email_unverified', 'Cannot link existing account with unverified OIDC email');
    }
    if (existingByEmail.oidc_subject && (existingByEmail.oidc_issuer !== input.issuer || existingByEmail.oidc_subject !== input.subject)) {
      throw new CloudError(409, 'oidc_account_conflict', 'Account is already linked to a different OIDC identity');
    }
    await ctx.db.run(
      'UPDATE accounts SET oidc_issuer = ?, oidc_subject = ?, email_verified = 1, display_name = COALESCE(display_name, ?), updated_at = ? WHERE id = ?',
      [input.issuer, input.subject, input.displayName, input.now, existingByEmail.id],
    );
    const updated = await getAccountById(ctx.db, existingByEmail.id);
    return updated!;
  }

  const id = randomId('acc');
  await ctx.db.run(
    `INSERT INTO accounts (id, email, email_verified, display_name, oidc_issuer, oidc_subject, disabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    [id, email, input.emailVerified ? 1 : 0, input.displayName, input.issuer, input.subject, input.now, input.now],
  );
  const created = await getAccountById(ctx.db, id);
  return created!;
}
