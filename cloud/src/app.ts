import { Hono, type Context } from 'hono';
import { CLOUD_VERSION, NAME, OIDC_STATE_COOKIE_NAME, SESSION_COOKIE_NAME } from './brand';
import {
  adminCreateUser,
  adminDeleteUser,
  adminGetSettings,
  adminListUsers,
  adminResetUserMfa,
  adminTestOidcDiscovery,
  adminUpdateSettings,
  adminUpdateUser,
} from './core/admin';
import {
  authenticateRequest,
  changeUserPassword,
  deleteUserSession,
  disableUserTotp,
  enableUserTotp,
  extractBearerToken,
  extractSessionToken,
  formatClearSessionCookie,
  formatSessionCookie,
  getDeviceCodeInfo,
  listUserSessions,
  loginWithPassword,
  logoutSession,
  parseCookies,
  pollDeviceCodeLogin,
  requireAppSecret,
  resolveDeviceCodeLogin,
  resolvePublicOrigin,
  resolveSessionToken,
  resolveWebSessionTtlMs,
  revokeAllUserSessions,
  setupFirstAdmin,
  setupUserTotp,
  shouldUseSecureCookie,
  startDeviceCodeLogin,
  verifyMfaStep,
} from './core/auth';
import { listDevices, registerDevice, revokeDevice } from './core/devices';
import { heartbeatHub, listOwnedHubs, listPublishedDirectoryHubs, registerHub, requireOwnedHub, setHubPublished } from './core/directory';
import { issueSessionLease, renewSessionLease, revokeSessionLease, verifySessionLease } from './core/leases';
import { completeOidcBrowserCallback, formatClearOidcStateCookie, formatOidcStateCookie, startOidcBrowserFlow } from './core/oidc';
import {
  authenticatePublisher,
  enrollPublisher,
  issuePublisherSession,
  unregisterPublisher,
  openPairingWindow,
  closePairingWindow,
  HUB_SESSION_PREFIX,
} from './core/registrations';
import {
  cancelPairing,
  listDirectoryClaims,
  revokePairing,
  claimPairingSession,
  confirmPairingSession,
  createPairingSession,
  getPairingSession,
} from './core/pairing';
import { enqueuePushRelay, listPushSubscriptions, registerPushSubscription, unregisterPushSubscription } from './core/push';
import { getSettings, oidcReady } from './core/settings';
import { issueSignalingTicket, issueTurnCredentialsForAccount } from './core/signaling';
import { hasActiveAdmin, toPublicUser } from './core/users';
import {
  CloudError,
  type AuthenticatedSession,
  type CloudServiceContext,
  type DeviceClass,
  type EndpointCandidate,
  type SignalingRole,
  type SigningAlgorithm,
} from './types';

const MAX_JSON_BODY_BYTES = 64 * 1024;
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export interface CloudAppBindings {
  ctx: CloudServiceContext;
  waitUntil?: (p: Promise<unknown>) => void;
}

export type CloudHonoEnv = {
  Bindings: CloudAppBindings;
};

type AppCtx = Context<CloudHonoEnv>;

function applySecurityAndCorsHeaders(request: Request, ctx: CloudServiceContext, headers: Headers): void {
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'no-referrer');
  if (!headers.has('Cache-Control')) {
    headers.set('Cache-Control', 'no-store');
  }
  if (shouldUseSecureCookie(request, ctx.config)) {
    headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  const origin = request.headers.get('origin');
  if (origin && ctx.config.allowedOrigins?.includes(origin)) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Credentials', 'true');
    headers.set('Vary', 'Origin');
  }
}

export function errorResponse(request: Request, ctx: CloudServiceContext, err: unknown): Response {
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8' });
  applySecurityAndCorsHeaders(request, ctx, headers);

  if (err instanceof CloudError) {
    if (err.status === 429 && typeof err.details?.retryAfterSec === 'number') {
      headers.set('Retry-After', String(err.details.retryAfterSec));
    }
    const details = err.details ? { ...err.details } : undefined;
    if (details && details.clearCookie === true) {
      headers.append('Set-Cookie', formatClearSessionCookie(ctx.config, shouldUseSecureCookie(request, ctx.config)));
      delete details.clearCookie;
    }
    return new Response(
      JSON.stringify({
        error: err.code,
        message: err.message,
        ...(details ?? {}),
      }),
      { status: err.status, headers },
    );
  }

  return new Response(
    JSON.stringify({
      error: 'internal_error',
      message: 'Internal server error',
    }),
    { status: 500, headers },
  );
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const contentLength = request.headers.get('content-length');
  if (contentLength && Number(contentLength) > MAX_JSON_BODY_BYTES) {
    throw new CloudError(413, 'payload_too_large', 'Request body exceeds 64 KiB limit');
  }
  const text = await request.text();
  if (text.length > MAX_JSON_BODY_BYTES) {
    throw new CloudError(413, 'payload_too_large', 'Request body exceeds 64 KiB limit');
  }
  if (!text.trim()) return {};
  const rawContentType = request.headers.get('content-type') ?? '';
  const mediaType = rawContentType.split(';')[0]!.trim().toLowerCase();
  if (mediaType !== 'application/json') {
    throw new CloudError(415, 'unsupported_media_type', 'Content-Type must be application/json');
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new CloudError(400, 'invalid_json', 'Request body must be a valid JSON object');
  }
}

function callerKeyFromRequest(request: Request): string {
  const cfIp = request.headers.get('cf-connecting-ip');
  if (cfIp) return cfIp.trim();
  const xff = request.headers.get('x-forwarded-for');
  if (xff) return xff.split(',')[0]!.trim();
  return request.headers.get('x-client-ip')?.trim() || 'local';
}

function asString(v: unknown, field: string): string {
  if (typeof v !== 'string' || !v.trim()) {
    throw new CloudError(400, `missing_${field}`, `${field} is required`);
  }
  return v;
}

function asOptionalString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v : undefined;
}

function hubMetadata(body: Record<string, unknown>) {
  const { endpoints, version } = body;
  if (version != null && typeof version !== 'string') throw new CloudError(400, 'invalid_version', 'Invalid hub version');
  return { endpoints: endpoints as EndpointCandidate[] | undefined, version };
}

function asOptionalNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function requireLeaseToken(body: Record<string, unknown>, request: Request): string {
  const leaseToken = asOptionalString(body.leaseToken) ?? extractBearerToken(request);
  if (!leaseToken) {
    throw new CloudError(401, 'missing_lease_token', 'leaseToken is required');
  }
  return leaseToken;
}

function normalizeOrigin(raw: string): string {
  try {
    return new URL(raw).origin;
  } catch {
    return raw.replace(/\/+$/, '');
  }
}

/**
 * Enforces CSRF origin/fetch-metadata checks on all cookie-authenticated mutating
 * requests (non-Bearer POST/PUT/PATCH/DELETE), defending against sibling-subdomain
 * same-site simple-request attacks when `COOKIE_DOMAIN` spans an apex domain.
 */
function assertCsrfOrigin(request: Request, ctx: CloudServiceContext): void {
  if (!MUTATING_METHODS.has(request.method.toUpperCase())) return;
  if (extractBearerToken(request)) return;
  const cookies = parseCookies(request.headers.get('cookie'));
  if (!cookies[SESSION_COOKIE_NAME]) return;

  const publicOrigin = normalizeOrigin(resolvePublicOrigin(request, ctx.config));
  const isAllowedOrigin = (candidate: string): boolean =>
    candidate === publicOrigin || (ctx.config.allowedOrigins?.includes(candidate) ?? false);

  const origin = request.headers.get('origin');
  if (origin !== null) {
    if (!isAllowedOrigin(origin)) {
      throw new CloudError(403, 'csrf_origin_mismatch', 'Cross-origin request rejected');
    }
    return;
  }

  const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    throw new CloudError(403, 'csrf_origin_mismatch', 'Cross-site request rejected');
  }

  const referer = request.headers.get('referer');
  if (referer) {
    let refOrigin: string;
    try {
      refOrigin = new URL(referer).origin;
    } catch {
      throw new CloudError(403, 'csrf_origin_mismatch', 'Invalid Referer header');
    }
    if (!isAllowedOrigin(refOrigin)) {
      throw new CloudError(403, 'csrf_origin_mismatch', 'Cross-origin request rejected');
    }
  }
}

function requireAuth(c: AppCtx, opts?: { allowMfaPending?: boolean }): Promise<AuthenticatedSession> {
  return authenticateRequest(c.env.ctx, c.req.raw, {
    allowMfaPending: opts?.allowMfaPending,
    waitUntil: c.env.waitUntil,
  });
}

// A publisher credential is accepted only by operations on its own hub.
// User/account handlers continue to use requireAuth exclusively.
async function publisherFor(c: AppCtx, hubId?: string) {
  const pub = await authenticatePublisher(c.env.ctx, extractBearerToken(c.req.raw) ?? '');
  if (hubId !== undefined && pub.hubId !== hubId) throw new CloudError(403, 'hub_forbidden', 'Wrong Hub');
  return pub;
}
async function hubActor(c: AppCtx, hubId?: string) {
  if (!extractBearerToken(c.req.raw)?.startsWith(HUB_SESSION_PREFIX)) return { user: (await requireAuth(c)).user, publisher: undefined };
  const publisher = await publisherFor(c, hubId);
  return { user: { id: publisher.accountId, username: publisher.hubId, email: null }, publisher };
}
async function pairingActor(c: AppCtx, confirm = false) {
  const auth = await hubActor(c);
  if (auth.publisher || confirm) {
    const session = await getPairingSession(c.env.ctx, { accountId: auth.user.id, sessionId: c.req.param('id')! });
    if (confirm && session.directoryWindow && !auth.publisher)
      throw new CloudError(403, 'hub_forbidden', 'Approval requires this publisher');
    if (auth.publisher && (session.hubId !== auth.publisher.hubId || session.hubPubkey !== auth.publisher.hubPubkey))
      throw new CloudError(403, 'hub_forbidden', 'Wrong pairing target');
  }
  return auth;
}

async function requireAdmin(c: AppCtx): Promise<AuthenticatedSession> {
  const auth = await requireAuth(c, { allowMfaPending: false });
  if (auth.user.role !== 'admin') {
    throw new CloudError(403, 'forbidden', 'Admin access required');
  }
  return auth;
}

function redirectResponse(request: Request, ctx: CloudServiceContext, location: string, setCookies: string[] = []): Response {
  const headers = new Headers({ Location: location });
  applySecurityAndCorsHeaders(request, ctx, headers);
  for (const cookie of setCookies) {
    headers.append('Set-Cookie', cookie);
  }
  return new Response(null, { status: 302, headers });
}

/**
 * Creates the unified Hono application shared verbatim across the Cloudflare
 * Worker (`src/worker.ts`), the local Bun server (`local/server.ts`), and tests.
 */
export function createCloudApp(): Hono<CloudHonoEnv> {
  const app = new Hono<CloudHonoEnv>({ strict: false });

  // Global CORS preflight and security headers middleware.
  app.use('*', async (c, next) => {
    const ctx = c.env.ctx;
    if (c.req.method === 'OPTIONS') {
      const headers = new Headers();
      applySecurityAndCorsHeaders(c.req.raw, ctx, headers);
      const origin = c.req.header('origin');
      if (origin && ctx.config.allowedOrigins?.includes(origin)) {
        headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
        headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Signaling-Ticket');
        headers.set('Access-Control-Max-Age', '600');
      }
      return new Response(null, { status: 204, headers });
    }

    assertCsrfOrigin(c.req.raw, ctx);
    await next();
    applySecurityAndCorsHeaders(c.req.raw, ctx, c.res.headers);
  });

  // Require APP_SECRET for all /api/* routes.
  app.use('/api/*', async (c, next) => {
    requireAppSecret(c.env.ctx.config);
    await next();
  });

  // ---- Health ----
  app.get('/health', (c) => {
    return c.json({
      ok: true,
      service: `${NAME}-cloud`,
      version: CLOUD_VERSION,
    });
  });

  // ---- Public Info & First-Run Setup ----
  app.get('/api/info', async (c) => {
    const ctx = c.env.ctx;
    const [settings, adminExists] = await Promise.all([getSettings(ctx.db), hasActiveAdmin(ctx.db)]);
    return c.json({
      name: settings.site.name,
      version: CLOUD_VERSION,
      setup_required: !adminExists,
      oidc_enabled: oidcReady(settings.oidc),
      oidc_button_label: settings.oidc.button_label,
      public_url: resolvePublicOrigin(c.req.raw, ctx.config),
      vapid_public_key: ctx.config.vapid?.publicKey ?? null,
    });
  });

  app.post('/api/setup', async (c) => {
    const ctx = c.env.ctx;
    const body = await readJsonObject(c.req.raw);
    const created = await setupFirstAdmin(ctx, {
      secret: body.secret,
      username: body.username,
      password: body.password,
      email: body.email,
      callerKey: callerKeyFromRequest(c.req.raw),
    });
    const secure = shouldUseSecureCookie(c.req.raw, ctx.config);
    c.header('Set-Cookie', formatSessionCookie(created.token, created.ttlSec, ctx.config, secure));
    return c.json({ user: created.user }, 201);
  });

  // ---- Auth: Local Password, TOTP MFA, Sessions ----
  app.post('/api/auth/login', async (c) => {
    const ctx = c.env.ctx;
    const body = await readJsonObject(c.req.raw);
    const loggedIn = await loginWithPassword(ctx, {
      username: body.username,
      password: body.password,
      userAgent: c.req.header('user-agent'),
      callerKey: callerKeyFromRequest(c.req.raw),
    });
    const secure = shouldUseSecureCookie(c.req.raw, ctx.config);
    c.header('Set-Cookie', formatSessionCookie(loggedIn.token, loggedIn.ttlSec, ctx.config, secure));
    return c.json({
      user: loggedIn.user,
      mfa_required: loggedIn.mfa_required,
    });
  });

  app.post('/api/auth/mfa', async (c) => {
    const ctx = c.env.ctx;
    const auth = await requireAuth(c, { allowMfaPending: true });
    const body = await readJsonObject(c.req.raw);
    const wasPending = auth.session.mfaPending;
    const result = await verifyMfaStep(ctx, auth, body.code);
    if (wasPending && !extractBearerToken(c.req.raw)) {
      const cookies = parseCookies(c.req.header('cookie') ?? null);
      const cookieToken = cookies[SESSION_COOKIE_NAME];
      if (cookieToken) {
        const secure = shouldUseSecureCookie(c.req.raw, ctx.config);
        const fullTtlSec = Math.floor(resolveWebSessionTtlMs(ctx.config) / 1000);
        c.header('Set-Cookie', formatSessionCookie(cookieToken, fullTtlSec, ctx.config, secure));
      }
    }
    return c.json(result);
  });

  app.post('/api/auth/logout', async (c) => {
    const ctx = c.env.ctx;
    const token = extractSessionToken(c.req.raw);
    if (token) {
      try {
        const auth = await resolveSessionToken(ctx, token, { allowMfaPending: true });
        await logoutSession(ctx, auth.session.id);
      } catch {
        // Logout is idempotent; still clear cookie even if session was expired/invalid.
      }
    }
    const secure = shouldUseSecureCookie(c.req.raw, ctx.config);
    c.header('Set-Cookie', formatClearSessionCookie(ctx.config, secure));
    return c.body(null, 204);
  });

  app.get('/api/auth/me', async (c) => {
    const auth = await requireAuth(c, { allowMfaPending: true });
    return c.json({
      user: toPublicUser(auth.user),
      mfa_pending: auth.session.mfaPending,
    });
  });

  app.post('/api/auth/password', async (c) => {
    const auth = await requireAuth(c);
    const body = await readJsonObject(c.req.raw);
    await changeUserPassword(c.env.ctx, auth, {
      current_password: body.current_password,
      new_password: body.new_password,
    });
    return c.body(null, 204);
  });

  app.post('/api/auth/totp/setup', async (c) => {
    const auth = await requireAuth(c);
    const result = await setupUserTotp(c.env.ctx, auth);
    return c.json(result);
  });

  app.post('/api/auth/totp/enable', async (c) => {
    const auth = await requireAuth(c);
    const body = await readJsonObject(c.req.raw);
    await enableUserTotp(c.env.ctx, auth, body.code);
    return c.body(null, 204);
  });

  app.post('/api/auth/totp/disable', async (c) => {
    const auth = await requireAuth(c);
    const body = await readJsonObject(c.req.raw);
    await disableUserTotp(c.env.ctx, auth, {
      code: body.code,
      current_password: body.current_password,
    });
    return c.body(null, 204);
  });

  app.get('/api/auth/sessions', async (c) => {
    const auth = await requireAuth(c);
    const sessions = await listUserSessions(c.env.ctx, auth);
    return c.json({ sessions });
  });

  app.post('/api/auth/sessions/revoke-all', async (c) => {
    const ctx = c.env.ctx;
    const auth = await requireAuth(c);
    const revoked = await revokeAllUserSessions(ctx, auth.user.id);
    const secure = shouldUseSecureCookie(c.req.raw, ctx.config);
    c.header('Set-Cookie', formatClearSessionCookie(ctx.config, secure));
    return c.json({ ok: true, revoked });
  });

  app.delete('/api/auth/sessions/:id', async (c) => {
    const ctx = c.env.ctx;
    const auth = await requireAuth(c);
    const { isCurrent } = await deleteUserSession(ctx, auth, c.req.param('id'));
    if (isCurrent) {
      const secure = shouldUseSecureCookie(c.req.raw, ctx.config);
      c.header('Set-Cookie', formatClearSessionCookie(ctx.config, secure));
    }
    return c.body(null, 204);
  });

  // ---- Auth: External OIDC SSO (DB-configured) ----
  app.get('/api/auth/oidc/start', async (c) => {
    const ctx = c.env.ctx;
    const origin = resolvePublicOrigin(c.req.raw, ctx.config);
    const secure = shouldUseSecureCookie(c.req.raw, ctx.config);
    const started = await startOidcBrowserFlow(ctx, {
      publicOrigin: origin,
      redirectParam: c.req.query('redirect'),
    });
    if (!started.ok) {
      return redirectResponse(c.req.raw, ctx, `/login?error=${encodeURIComponent(started.errorCode)}`);
    }
    return redirectResponse(c.req.raw, ctx, started.authorizationUrl, [formatOidcStateCookie(started.stateCookieJwt, 600, secure)]);
  });

  app.get('/api/auth/oidc/callback', async (c) => {
    const ctx = c.env.ctx;
    const origin = resolvePublicOrigin(c.req.raw, ctx.config);
    const secure = shouldUseSecureCookie(c.req.raw, ctx.config);
    const cookies = parseCookies(c.req.header('cookie') ?? null);
    const clearStateCookie = formatClearOidcStateCookie(secure);

    const completed = await completeOidcBrowserCallback(ctx, {
      publicOrigin: origin,
      code: c.req.query('code'),
      state: c.req.query('state'),
      error: c.req.query('error'),
      stateCookieJwt: cookies[OIDC_STATE_COOKIE_NAME],
      userAgent: c.req.header('user-agent'),
    });

    if (!completed.ok) {
      return redirectResponse(c.req.raw, ctx, `/login?error=${encodeURIComponent(completed.errorCode)}`, [clearStateCookie]);
    }
    return redirectResponse(c.req.raw, ctx, completed.redirectTo, [
      clearStateCookie,
      formatSessionCookie(completed.token, completed.ttlSec, ctx.config, secure),
    ]);
  });

  // ---- Device-Code Authorization Flow (/api/device-code/*) ----
  app.post('/api/device-code/start', async (c) => {
    const ctx = c.env.ctx;
    const body = await readJsonObject(c.req.raw);
    const started = await startDeviceCodeLogin(ctx, {
      clientName: body.client_name,
      deviceClass: body.device_class,
      callerKey: callerKeyFromRequest(c.req.raw),
      publicOrigin: resolvePublicOrigin(c.req.raw, ctx.config),
    });
    return c.json(started);
  });

  app.post('/api/device-code/poll', async (c) => {
    const body = await readJsonObject(c.req.raw);
    const result = await pollDeviceCodeLogin(c.env.ctx, {
      deviceCode: body.device_code,
    });
    return c.json(result);
  });

  app.get('/api/device-code/:code', async (c) => {
    await requireAuth(c);
    const info = await getDeviceCodeInfo(c.env.ctx, c.req.param('code'));
    return c.json(info);
  });

  const handleDeviceCodeResolve = async (c: AppCtx, userCode: string, approve: boolean) => {
    const auth = await requireAuth(c);
    await resolveDeviceCodeLogin(c.env.ctx, { userCode, userId: auth.user.id, approve });
    return c.body(null, 204);
  };
  app.post('/api/device-code/:code/approve', (c) => handleDeviceCodeResolve(c, c.req.param('code'), true));
  app.post('/api/device-code/:code/deny', (c) => handleDeviceCodeResolve(c, c.req.param('code'), false));

  // ---- Admin Routes (/api/admin/*) ----
  app.get('/api/admin/users', async (c) => {
    await requireAdmin(c);
    const res = await adminListUsers(c.env.ctx, {
      q: c.req.query('q'),
      limit: c.req.query('limit'),
      offset: c.req.query('offset'),
    });
    return c.json(res);
  });

  app.post('/api/admin/users', async (c) => {
    await requireAdmin(c);
    const body = await readJsonObject(c.req.raw);
    const user = await adminCreateUser(c.env.ctx, {
      username: body.username,
      password: body.password,
      email: body.email,
      display_name: body.display_name,
      role: body.role,
    });
    return c.json({ user }, 201);
  });

  app.patch('/api/admin/users/:id', async (c) => {
    await requireAdmin(c);
    const body = await readJsonObject(c.req.raw);
    const user = await adminUpdateUser(c.env.ctx, {
      userId: c.req.param('id'),
      role: body.role,
      status: body.status,
      display_name: body.display_name,
      email: body.email,
    });
    return c.json({ user });
  });

  app.post('/api/admin/users/:id/reset-mfa', async (c) => {
    await requireAdmin(c);
    await adminResetUserMfa(c.env.ctx, c.req.param('id'));
    return c.body(null, 204);
  });

  app.delete('/api/admin/users/:id', async (c) => {
    const admin = await requireAdmin(c);
    await adminDeleteUser(c.env.ctx, {
      actorUserId: admin.user.id,
      targetUserId: c.req.param('id'),
    });
    return c.body(null, 204);
  });

  app.get('/api/admin/settings', async (c) => {
    await requireAdmin(c);
    const origin = resolvePublicOrigin(c.req.raw, c.env.ctx.config);
    return c.json(await adminGetSettings(c.env.ctx, origin));
  });

  app.put('/api/admin/settings', async (c) => {
    await requireAdmin(c);
    const body = await readJsonObject(c.req.raw);
    const origin = resolvePublicOrigin(c.req.raw, c.env.ctx.config);
    const site =
      body.site && typeof body.site === 'object' && !Array.isArray(body.site) ? (body.site as Record<string, unknown>) : undefined;
    const oidc =
      body.oidc && typeof body.oidc === 'object' && !Array.isArray(body.oidc) ? (body.oidc as Record<string, unknown>) : undefined;
    return c.json(await adminUpdateSettings(c.env.ctx, { publicOrigin: origin, site, oidc }));
  });

  app.post('/api/admin/oidc/test', async (c) => {
    await requireAdmin(c);
    const body = await readJsonObject(c.req.raw);
    return c.json(await adminTestOidcDiscovery(c.env.ctx, body.issuer));
  });

  // ---- /v1/* Devices ----
  app.post('/v1/devices', async (c) => {
    const auth = await requireAuth(c);
    const body = await readJsonObject(c.req.raw);
    const device = await registerDevice(c.env.ctx, {
      accountId: auth.user.id,
      name: asString(body.name, 'name'),
      pubkey: asString(body.pubkey, 'pubkey'),
      signingPubkey: asOptionalString(body.signingPubkey),
      signingAlg: body.signingAlg as SigningAlgorithm | undefined,
      deviceClass: body.deviceClass as DeviceClass,
      pushPubkey: asOptionalString(body.pushPubkey) ?? null,
    });
    return c.json({ device }, 201);
  });

  app.get('/v1/devices', async (c) => {
    const auth = await requireAuth(c);
    const devices = await listDevices(c.env.ctx, auth.user.id);
    return c.json({ devices });
  });

  const handleRevokeDevice = async (c: AppCtx, deviceId: string) => {
    const auth = await requireAuth(c);
    const result = await revokeDevice(c.env.ctx, { accountId: auth.user.id, deviceId });
    return c.json(result);
  };
  app.post('/v1/devices/:id/revoke', (c) => handleRevokeDevice(c, c.req.param('id')));
  app.delete('/v1/devices/:id', (c) => handleRevokeDevice(c, c.req.param('id')));

  app.post('/v1/hubs/:hubId/registration', async (c) => {
    const auth = await requireAuth(c);
    const body = await readJsonObject(c.req.raw);
    return c.json(
      await enrollPublisher(c.env.ctx, {
        accountId: auth.user.id,
        hubId: c.req.param('hubId'),
        name: asString(body.name, 'name'),
        hubPubkey: asString(body.hubPubkey, 'hubPubkey'),
      }),
      201,
    );
  });
  app.post('/v1/hubs/:hubId/session', async (c) => {
    return c.json(await issuePublisherSession(c.env.ctx, c.req.param('hubId'), extractBearerToken(c.req.raw) ?? ''));
  });
  app.delete('/v1/hubs/:hubId/registration/:id', async (c) => {
    const auth = await hubActor(c, c.req.param('hubId'));
    if (auth.publisher && auth.publisher.registrationId !== c.req.param('id'))
      throw new CloudError(403, 'hub_forbidden', 'Wrong registration');
    await unregisterPublisher(c.env.ctx, auth.user.id, c.req.param('hubId'), c.req.param('id'));
    return c.json({ ok: true });
  });
  app.post('/v1/hubs/:hubId/pairing-window', async (c) => {
    return c.json(await openPairingWindow(c.env.ctx, await publisherFor(c, c.req.param('hubId'))));
  });
  app.get('/v1/hubs/:hubId/pairing-window/:id', async (c) => {
    const pub = await publisherFor(c, c.req.param('hubId'));
    return c.json({ sessions: await listDirectoryClaims(c.env.ctx, pub.accountId, pub.hubId, c.req.param('id')) });
  });
  app.delete('/v1/hubs/:hubId/pairing-window/:id', async (c) => {
    await closePairingWindow(c.env.ctx, await publisherFor(c, c.req.param('hubId')), c.req.param('id'));
    return c.json({ ok: true });
  });
  app.delete('/v1/pairing/sessions/:id', async (c) => {
    const auth = await pairingActor(c);
    await cancelPairing(c.env.ctx, auth.user.id, c.req.param('id'));
    return c.json({ ok: true });
  });
  app.delete('/v1/hubs/:hubId/pairings/:deviceId/:sessionId', async (c) => {
    const pub = await publisherFor(c, c.req.param('hubId'));
    await revokePairing(c.env.ctx, pub.accountId, pub.hubId, c.req.param('deviceId'), c.req.param('sessionId'));
    return c.json({ ok: true });
  });

  // ---- /v1/* Hub Directory ----
  app.post('/v1/hubs', async (c) => {
    const auth = await requireAuth(c);
    const body = await readJsonObject(c.req.raw);
    const hub = await registerHub(c.env.ctx, {
      accountId: auth.user.id,
      hubId: asOptionalString(body.hubId),
      name: asString(body.name, 'name'),
      hubPubkey: asString(body.hubPubkey, 'hubPubkey'),
      published: typeof body.published === 'boolean' ? body.published : undefined,
      ...hubMetadata(body),
    });
    return c.json({ hub }, 201);
  });

  app.put('/v1/hubs/:hubId', async (c) => {
    const auth = await hubActor(c, c.req.param('hubId'));
    const body = await readJsonObject(c.req.raw);
    if (auth.publisher && body.hubPubkey !== auth.publisher.hubPubkey) throw new CloudError(403, 'hub_forbidden', 'Wrong Hub key');
    const hub = await registerHub(c.env.ctx, {
      accountId: auth.user.id,
      registrationId: auth.publisher?.registrationId,
      hubId: c.req.param('hubId'),
      name: asString(body.name, 'name'),
      hubPubkey: asString(body.hubPubkey, 'hubPubkey'),
      published: typeof body.published === 'boolean' ? body.published : undefined,
      ...hubMetadata(body),
    });
    return c.json({ hub });
  });

  app.get('/v1/hubs', async (c) => {
    const auth = await requireAuth(c);
    const hubs = await listOwnedHubs(c.env.ctx, auth.user.id);
    return c.json({ hubs });
  });

  app.post('/v1/hubs/:hubId/publish', async (c) => {
    const auth = await hubActor(c, c.req.param('hubId'));
    const body = await readJsonObject(c.req.raw);
    if (typeof body.published !== 'boolean') {
      throw new CloudError(400, 'invalid_published', 'published boolean is required');
    }
    const hub = await setHubPublished(c.env.ctx, {
      accountId: auth.user.id,
      registrationId: auth.publisher?.registrationId,
      hubId: c.req.param('hubId'),
      published: body.published,
      ...hubMetadata(body),
    });
    return c.json({ hub });
  });

  app.post('/v1/hubs/:hubId/heartbeat', async (c) => {
    const auth = await requireAuth(c);
    const body = await readJsonObject(c.req.raw);
    const hub = await heartbeatHub(c.env.ctx, {
      accountId: auth.user.id,
      hubId: c.req.param('hubId'),
      online: typeof body.online === 'boolean' ? body.online : undefined,
      ...hubMetadata(body),
    });
    return c.json({ hub });
  });

  app.get('/v1/hubs/:hubId/status', async (c) => {
    const auth = await requireAuth(c);
    const ctx = c.env.ctx;
    const hub = await requireOwnedHub(ctx.db, auth.user.id, c.req.param('hubId'));
    const signaling = ctx.signalingNotifier?.getHubStatus
      ? await ctx.signalingNotifier.getHubStatus(hub.hubId)
      : { hubOnline: hub.online, clientCount: 0 };
    return c.json({ hub, signaling });
  });

  app.get('/v1/directory/hubs', async (c) => {
    const auth = await requireAuth(c);
    const hubs = await listPublishedDirectoryHubs(c.env.ctx, auth.user.id);
    return c.json({ hubs });
  });

  // ---- /v1/* QR Pairing ----
  app.post('/v1/pairing/sessions', async (c) => {
    const body = await readJsonObject(c.req.raw);
    const auth = await hubActor(c, asString(body.hubId, 'hubId'));
    const created = await createPairingSession(c.env.ctx, {
      accountId: auth.user.id,
      hubId: asString(body.hubId, 'hubId'),
      directory: body.directory === true,
      ttlMs: asOptionalNumber(body.ttlMs),
      directEndpoints: body.directEndpoints as EndpointCandidate[] | undefined,
    });
    return c.json(created, 201);
  });

  app.get('/v1/pairing/sessions/:id', async (c) => {
    const auth = await pairingActor(c);
    const session = await getPairingSession(c.env.ctx, {
      sessionId: c.req.param('id'),
      accountId: auth.user.id,
    });
    return c.json({ session });
  });

  app.post('/v1/pairing/sessions/:id/claim', async (c) => {
    const auth = await requireAuth(c);
    const body = await readJsonObject(c.req.raw);
    const session = await claimPairingSession(c.env.ctx, {
      sessionId: c.req.param('id'),
      accountId: auth.user.id,
      credential: asString(body.credential, 'credential'),
      deviceId: asOptionalString(body.deviceId),
      deviceName: asOptionalString(body.deviceName),
      deviceClass: body.deviceClass as DeviceClass | undefined,
      devicePubkey: asOptionalString(body.devicePubkey),
      signingPubkey: asOptionalString(body.signingPubkey),
      signingAlg: body.signingAlg as SigningAlgorithm | undefined,
      pushPubkey: asOptionalString(body.pushPubkey) ?? null,
      popSignature: asString(body.popSignature, 'popSignature'),
    });
    return c.json({ session });
  });

  app.post('/v1/pairing/sessions/:id/confirm', async (c) => {
    const auth = await pairingActor(c, true);
    const body = await readJsonObject(c.req.raw);
    const confirmed = await confirmPairingSession(c.env.ctx, {
      sessionId: c.req.param('id'),
      accountId: auth.user.id,
      confirmedBy: asOptionalString(body.confirmedBy) ?? auth.user.email ?? auth.user.username,
      expectedDevicePubkey: asOptionalString(body.expectedDevicePubkey),
    });
    return c.json(confirmed);
  });

  // ---- /v1/* Short-Lived Discovery Session Leases ----
  app.post('/v1/leases', async (c) => {
    const auth = await requireAuth(c);
    const body = await readJsonObject(c.req.raw);
    const issued = await issueSessionLease(c.env.ctx, {
      accountId: auth.user.id,
      hubId: asString(body.hubId, 'hubId'),
      deviceId: asString(body.deviceId, 'deviceId'),
      ttlMs: asOptionalNumber(body.ttlMs),
      requirePairing: typeof body.requirePairing === 'boolean' ? body.requirePairing : undefined,
    });
    return c.json(issued, 201);
  });

  app.post('/v1/leases/:id/renew', async (c) => {
    const body = await readJsonObject(c.req.raw);
    const leaseToken = requireLeaseToken(body, c.req.raw);
    const renewed = await renewSessionLease(c.env.ctx, {
      leaseId: c.req.param('id'),
      leaseToken,
      ttlMs: asOptionalNumber(body.ttlMs),
    });
    return c.json(renewed);
  });

  app.post('/v1/leases/:id/verify', async (c) => {
    const body = await readJsonObject(c.req.raw);
    const leaseToken = requireLeaseToken(body, c.req.raw);
    const lease = await verifySessionLease(c.env.ctx, {
      leaseId: c.req.param('id'),
      leaseToken,
    });
    return c.json({ valid: true, lease });
  });

  app.post('/v1/leases/:id/revoke', async (c) => {
    const auth = await requireAuth(c);
    await revokeSessionLease(c.env.ctx, {
      leaseId: c.req.param('id'),
      accountId: auth.user.id,
    });
    return c.json({ ok: true });
  });

  // ---- /v1/* Signaling Tickets & TURN Credentials ----
  app.post('/v1/signal/tickets', async (c) => {
    const body = await readJsonObject(c.req.raw);
    const auth = await hubActor(c, asString(body.hubId, 'hubId'));
    if (auth.publisher && body.role !== 'hub') throw new CloudError(403, 'hub_forbidden', 'Wrong signaling role');
    const issued = await issueSignalingTicket(c.env.ctx, {
      accountId: auth.user.id,
      registrationId: auth.publisher?.registrationId,
      hubId: asString(body.hubId, 'hubId'),
      role: asString(body.role, 'role') as SignalingRole,
      deviceId: asOptionalString(body.deviceId) ?? null,
      requirePairing: typeof body.requirePairing === 'boolean' ? body.requirePairing : undefined,
      leaseTtlMs: asOptionalNumber(body.leaseTtlMs),
    });
    return c.json(issued, 201);
  });

  app.post('/v1/turn/credentials', async (c) => {
    const body = await readJsonObject(c.req.raw);
    const auth = await hubActor(c, asString(body.hubId, 'hubId'));
    if (auth.publisher && body.deviceId) throw new CloudError(403, 'hub_forbidden', 'Wrong TURN subject');
    const turn = await issueTurnCredentialsForAccount(c.env.ctx, {
      accountId: auth.user.id,
      hubId: asString(body.hubId, 'hubId'),
      deviceId: asOptionalString(body.deviceId) ?? null,
      ttlSeconds: asOptionalNumber(body.ttlSeconds),
    });
    return c.json({ turn });
  });

  // ---- /v1/* Web Push Subscriptions & Opaque Push Relay ----
  app.post('/v1/push/subscriptions', async (c) => {
    const auth = await requireAuth(c);
    const body = await readJsonObject(c.req.raw);
    const keys = body.keys as { p256dh?: unknown; auth?: unknown } | undefined;
    if (!keys || typeof keys !== 'object') {
      throw new CloudError(400, 'invalid_push_keys', 'keys { p256dh, auth } is required');
    }
    const subscription = await registerPushSubscription(c.env.ctx, {
      accountId: auth.user.id,
      deviceId: asString(body.deviceId, 'deviceId'),
      hubId: asOptionalString(body.hubId) ?? null,
      endpoint: asString(body.endpoint, 'endpoint'),
      keys: {
        p256dh: asString(keys.p256dh, 'p256dh'),
        auth: asString(keys.auth, 'auth'),
      },
    });
    return c.json({ subscription }, 201);
  });

  app.get('/v1/push/subscriptions', async (c) => {
    const auth = await requireAuth(c);
    const deviceId = c.req.query('deviceId') ?? undefined;
    const subscriptions = await listPushSubscriptions(c.env.ctx, auth.user.id, deviceId);
    return c.json({ subscriptions });
  });

  app.delete('/v1/push/subscriptions/:routingId', async (c) => {
    const auth = await requireAuth(c);
    await unregisterPushSubscription(c.env.ctx, {
      accountId: auth.user.id,
      routingId: c.req.param('routingId'),
    });
    return c.json({ ok: true });
  });

  app.post('/v1/push/relay', async (c) => {
    const auth = await hubActor(c);
    const body = await readJsonObject(c.req.raw);
    const result = await enqueuePushRelay(c.env.ctx, {
      accountId: auth.user.id,
      hubId: auth.publisher?.hubId,
      rawPayload: body,
    });
    return c.json(result, 202);
  });

  // ---- Uniform 404 & Error Handler ----
  app.notFound((c) => {
    return errorResponse(c.req.raw, c.env.ctx, new CloudError(404, 'not_found', 'Route not found'));
  });

  app.onError((err, c) => {
    return errorResponse(c.req.raw, c.env.ctx, err);
  });

  return app;
}

const sharedApp = createCloudApp();

/**
 * Convenience entrypoint invoking the shared Hono app directly with a
 * `CloudServiceContext` (used by tests and standalone handlers).
 */
export async function handleCloudHttpRequest(
  request: Request,
  ctx: CloudServiceContext,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<Response> {
  return sharedApp.fetch(request, { ctx, waitUntil });
}
