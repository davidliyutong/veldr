import { SESSION_COOKIE_NAME, SLUG } from '../brand';
import {
  CloudError,
  type AuthenticatedSession,
  type CloudConfig,
  type CloudServiceContext,
  type DeviceClass,
  type PublicSession,
  type PublicUser,
  type SessionKind,
  type SessionRecord,
  type UserRow,
} from '../types';
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  randomId,
  randomSessionToken,
  randomToken,
  randomUserCode,
  sha256Hex,
  timingSafeEqualString,
  verifyDummyPassword,
  verifyPassword,
} from './crypto';
import { assertRateLimit, resolveRateLimits } from './rateLimit';
import { getSettings } from './settings';
import { newTotpSecret, otpauthUrl, verifyTotp } from './totp';
import { getUserById, hasActiveAdmin, normalizeOptionalEmail, toPublicUser, validatePassword, validateUsername } from './users';

const DAY_MS = 86_400_000;
export const DEFAULT_WEB_SESSION_TTL_MS = 30 * DAY_MS;
export const MAX_WEB_SESSION_TTL_MS = 90 * DAY_MS;
export const MFA_PENDING_SESSION_TTL_MS = 10 * 60_000;
export const DEFAULT_CLI_SESSION_TTL_MS = 90 * DAY_MS;
export const MAX_CLI_SESSION_TTL_MS = 365 * DAY_MS;

export function resolveWebSessionTtlMs(config: CloudConfig): number {
  return Math.min(config.sessionTtlMs ?? DEFAULT_WEB_SESSION_TTL_MS, MAX_WEB_SESSION_TTL_MS);
}

export const DEFAULT_DEVICE_CODE_TTL_MS = 10 * 60_000;
export const MAX_DEVICE_CODE_TTL_MS = 15 * 60_000;
export const DEFAULT_DEVICE_CODE_POLL_INTERVAL_MS = 3_000;

export const MAX_MFA_FAILURES = 5;
const LAST_USED_THROTTLE_MS = 5 * 60_000;

interface SessionRow {
  id: string;
  user_id: string;
  kind: SessionKind;
  name: string | null;
  device_id: string | null;
  mfa_pending: number;
  mfa_failures: number;
  created_at: number;
  expires_at: number;
  last_used_at: number;
  revoked_at: number | null;
}

interface SessionJoinRow extends UserRow {
  s_id: string;
  s_kind: SessionKind;
  s_name: string | null;
  s_device_id: string | null;
  s_mfa_pending: number;
  s_mfa_failures: number;
  s_created_at: number;
  s_expires_at: number;
  s_last_used_at: number;
  s_revoked_at: number | null;
}

interface DeviceCodeRow {
  device_code_hash: string;
  user_code: string;
  client_name: string;
  device_class: DeviceClass;
  status: 'pending' | 'approved' | 'denied' | 'consumed' | 'expired';
  user_id: string | null;
  poll_interval_ms: number;
  last_polled_at: number | null;
  poll_count: number;
  expires_at: number;
  approved_at: number | null;
  consumed_at: number | null;
  created_at: number;
}

export function toPublicSession(row: SessionRecord, isCurrent: boolean): PublicSession {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    created_at: row.createdAt,
    last_used_at: row.lastUsedAt,
    expires_at: row.expiresAt,
    current: isCurrent,
  };
}

/** Resolves the canonical public origin for OIDC redirect_uri, device-code URLs, and cookie security. */
export function resolvePublicOrigin(request: Request, config: CloudConfig): string {
  if (config.publicUrl) {
    return config.publicUrl.replace(/\/+$/, '');
  }
  return new URL(request.url).origin;
}

export function shouldUseSecureCookie(request: Request, config: CloudConfig): boolean {
  if (typeof config.secureCookies === 'boolean') return config.secureCookies;
  return resolvePublicOrigin(request, config).startsWith('https:');
}

export function parseCookies(cookieHeader: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function formatSessionCookie(token: string, maxAgeSec: number, config: CloudConfig, secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`,
  ];
  if (secure) {
    parts.push('Secure');
  }
  if (config.cookieDomain) {
    parts.push(`Domain=${config.cookieDomain}`);
  }
  return parts.join('; ');
}

export function formatClearSessionCookie(config: CloudConfig, secure: boolean): string {
  return formatSessionCookie('', 0, config, secure);
}

/** Short human-readable client label for the sessions list (e.g. "Chrome on macOS"). */
export function parseClientName(userAgent: string | null | undefined): string {
  const ua = userAgent ?? '';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Browser';
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /Mac OS X/.test(ua)
      ? 'macOS'
      : /Android/.test(ua)
        ? 'Android'
        : /iPhone|iPad/.test(ua)
          ? 'iOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : '';
  return os ? `${browser} on ${os}` : browser;
}

export function normalizeUserCode(raw: string): string {
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (cleaned.length !== 8) {
    throw new CloudError(400, 'invalid_user_code', 'Invalid verification code format');
  }
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
}

export function requireAppSecret(config: CloudConfig): string {
  if (!config.appSecret) {
    throw new CloudError(503, 'not_configured', 'APP_SECRET is not set on the server');
  }
  return config.appSecret;
}

export async function createSession(
  ctx: CloudServiceContext,
  input: {
    userId: string;
    kind: SessionKind;
    name: string | null;
    deviceId?: string | null;
    mfaPending: boolean;
  },
): Promise<{ session: SessionRecord; token: string; ttlSec: number }> {
  const now = ctx.now();
  const fullTtlMs =
    input.kind === 'web'
      ? resolveWebSessionTtlMs(ctx.config)
      : Math.min(ctx.config.cliSessionTtlMs ?? DEFAULT_CLI_SESSION_TTL_MS, MAX_CLI_SESSION_TTL_MS);
  const ttlMs = input.mfaPending ? Math.min(fullTtlMs, MFA_PENDING_SESSION_TTL_MS) : fullTtlMs;
  const expiresAt = now + ttlMs;
  const token = randomSessionToken();
  const id = await sha256Hex(token);
  const name = input.name ? input.name.slice(0, 128) : null;

  await ctx.db.run(
    `INSERT INTO sessions (id, user_id, kind, name, device_id, mfa_pending, mfa_failures, created_at, expires_at, last_used_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, NULL)`,
    [id, input.userId, input.kind, name, input.deviceId ?? null, input.mfaPending ? 1 : 0, now, expiresAt, now],
  );

  const session: SessionRecord = {
    id,
    userId: input.userId,
    kind: input.kind,
    name,
    deviceId: input.deviceId ?? null,
    mfaPending: input.mfaPending,
    mfaFailures: 0,
    createdAt: now,
    expiresAt,
    lastUsedAt: now,
    revokedAt: null,
  };

  return {
    session,
    token,
    ttlSec: Math.floor(ttlMs / 1000),
  };
}

export function extractSessionToken(request: Request): string | null {
  const authHeader = request.headers.get('authorization');
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (token) return token;
  }
  const cookies = parseCookies(request.headers.get('cookie'));
  return cookies[SESSION_COOKIE_NAME] ?? null;
}

export async function resolveSessionToken(
  ctx: CloudServiceContext,
  token: string,
  options?: { allowMfaPending?: boolean; waitUntil?: (p: Promise<unknown>) => void },
): Promise<AuthenticatedSession> {
  if (!token || token.length > 512) {
    throw new CloudError(401, 'unauthorized', 'Authentication required');
  }
  const now = ctx.now();
  const sessionId = await sha256Hex(token);
  const row = await ctx.db.first<SessionJoinRow>(
    `SELECT
       u.*,
       s.id AS s_id,
       s.kind AS s_kind,
       s.name AS s_name,
       s.device_id AS s_device_id,
       s.mfa_pending AS s_mfa_pending,
       s.mfa_failures AS s_mfa_failures,
       s.created_at AS s_created_at,
       s.expires_at AS s_expires_at,
       s.last_used_at AS s_last_used_at,
       s.revoked_at AS s_revoked_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.id = ?`,
    [sessionId],
  );

  if (!row) {
    throw new CloudError(401, 'unauthorized', 'Invalid session');
  }
  if (row.s_revoked_at !== null) {
    throw new CloudError(401, 'session_revoked', 'Session has been revoked');
  }
  if (row.s_expires_at <= now) {
    throw new CloudError(401, 'session_expired', 'Session has expired');
  }
  if (row.status !== 'active') {
    throw new CloudError(403, 'account_disabled', 'Account is disabled');
  }
  if (!options?.allowMfaPending && row.s_mfa_pending === 1) {
    throw new CloudError(401, 'mfa_required', 'Two-factor verification required');
  }

  let lastUsedAt = row.s_last_used_at;
  if (now - row.s_last_used_at > LAST_USED_THROTTLE_MS) {
    lastUsedAt = now;
    const updatePromise = ctx.db.run('UPDATE sessions SET last_used_at = ? WHERE id = ?', [now, row.s_id]);
    if (options?.waitUntil) {
      options.waitUntil(updatePromise);
    } else {
      await updatePromise;
    }
  }

  const user: UserRow = {
    id: row.id,
    username: row.username,
    email: row.email,
    display_name: row.display_name,
    password_hash: row.password_hash,
    oidc_issuer: row.oidc_issuer,
    oidc_subject: row.oidc_subject,
    role: row.role,
    status: row.status,
    totp_secret: row.totp_secret,
    totp_enabled: row.totp_enabled,
    totp_last_step: row.totp_last_step,
    created_at: row.created_at,
    last_login_at: row.last_login_at,
    updated_at: row.updated_at,
  };

  const session: SessionRecord = {
    id: row.s_id,
    userId: row.id,
    kind: row.s_kind,
    name: row.s_name,
    deviceId: row.s_device_id,
    mfaPending: row.s_mfa_pending === 1,
    mfaFailures: row.s_mfa_failures,
    createdAt: row.s_created_at,
    expiresAt: row.s_expires_at,
    lastUsedAt,
    revokedAt: row.s_revoked_at,
  };

  return { user, session };
}

export async function authenticateRequest(
  ctx: CloudServiceContext,
  request: Request,
  options?: { allowMfaPending?: boolean; waitUntil?: (p: Promise<unknown>) => void },
): Promise<AuthenticatedSession> {
  const token = extractSessionToken(request);
  if (!token) {
    throw new CloudError(401, 'unauthorized', 'Authentication required');
  }
  return resolveSessionToken(ctx, token, options);
}

// ---- First-run Bootstrap Setup ----

export async function setupFirstAdmin(
  ctx: CloudServiceContext,
  input: {
    secret: unknown;
    username: unknown;
    password: unknown;
    email?: unknown;
    callerKey: string;
  },
): Promise<{ user: PublicUser; session: SessionRecord; token: string; ttlSec: number }> {
  requireAppSecret(ctx.config);
  const expected = ctx.config.bootstrapSecret;
  if (!expected) {
    throw new CloudError(503, 'not_configured', 'BOOTSTRAP_SECRET is not set on the server');
  }

  const now = ctx.now();
  const limits = resolveRateLimits(ctx.config);
  const callerHash = await sha256Hex(input.callerKey || 'unknown');
  await assertRateLimit(ctx.db, `setup:${callerHash}`, limits.setupPerCaller.limit, limits.setupPerCaller.windowMs, now, 'rate_limited');

  if (await hasActiveAdmin(ctx.db)) {
    throw new CloudError(409, 'setup_done', 'Setup already completed');
  }
  if (typeof input.secret !== 'string' || !input.secret || input.secret.length > 512 || !timingSafeEqualString(input.secret, expected)) {
    throw new CloudError(403, 'invalid_secret', 'Wrong bootstrap secret');
  }

  const username = validateUsername(input.username);
  const pw = validatePassword(input.password);
  const email = normalizeOptionalEmail(input.email);

  const dupName = await ctx.db.first<{ x: number }>('SELECT 1 AS x FROM users WHERE username = ? COLLATE NOCASE', [username]);
  if (dupName) {
    throw new CloudError(409, 'name_taken', 'Username already exists');
  }
  if (email) {
    const dupEmail = await ctx.db.first<{ x: number }>('SELECT 1 AS x FROM users WHERE email = ? COLLATE NOCASE', [email]);
    if (dupEmail) {
      throw new CloudError(409, 'email_taken', 'Email already exists');
    }
  }

  const id = randomId('usr');
  const passwordHash = await hashPassword(pw);

  // Atomic check-and-insert ensures concurrent setup calls produce at most one bootstrap admin.
  const res = await ctx.db.run(
    `INSERT INTO users (id, username, email, display_name, password_hash, role, status, totp_enabled, created_at, last_login_at, updated_at)
     SELECT ?, ?, ?, NULL, ?, 'admin', 'active', 0, ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin' AND status = 'active')`,
    [id, username, email, passwordHash, now, now, now],
  );
  if (res.changes !== 1) {
    throw new CloudError(409, 'setup_done', 'Setup already completed');
  }

  const createdSession = await createSession(ctx, {
    userId: id,
    kind: 'web',
    name: 'setup',
    mfaPending: false,
  });
  const user = await getUserById(ctx.db, id);
  return {
    user: toPublicUser(user!),
    ...createdSession,
  };
}

// ---- Password Login & MFA ----

export async function loginWithPassword(
  ctx: CloudServiceContext,
  input: {
    username: unknown;
    password: unknown;
    userAgent?: string | null;
    callerKey: string;
  },
): Promise<{ user: PublicUser; mfa_required: boolean; session: SessionRecord; token: string; ttlSec: number }> {
  requireAppSecret(ctx.config);
  const now = ctx.now();
  if (typeof input.username !== 'string' || !input.username.trim() || input.username.length > 254) {
    throw new CloudError(400, 'invalid_username', 'username is required');
  }
  if (typeof input.password !== 'string' || !input.password || input.password.length > 256) {
    throw new CloudError(400, 'invalid_password', 'password is required');
  }

  const login = input.username.trim();
  const limits = resolveRateLimits(ctx.config);
  const callerHash = await sha256Hex(input.callerKey || 'unknown');
  const idHash = await sha256Hex(login.toLowerCase());
  await assertRateLimit(
    ctx.db,
    `login_caller:${callerHash}`,
    limits.loginPerCaller.limit,
    limits.loginPerCaller.windowMs,
    now,
    'login_rate_limited',
  );
  await assertRateLimit(
    ctx.db,
    `login_id:${idHash}`,
    limits.loginPerIdentity.limit,
    limits.loginPerIdentity.windowMs,
    now,
    'login_rate_limited',
  );

  const user = await ctx.db.first<UserRow>(
    'SELECT * FROM users WHERE username = ? COLLATE NOCASE OR (email = ? COLLATE NOCASE AND password_hash IS NOT NULL) LIMIT 1',
    [login, login],
  );
  if (!user) {
    await verifyDummyPassword(input.password);
    throw new CloudError(401, 'invalid_credentials', 'Wrong username or password');
  }
  if (!(await verifyPassword(input.password, user.password_hash))) {
    throw new CloudError(401, 'invalid_credentials', 'Wrong username or password');
  }
  if (user.status !== 'active') {
    throw new CloudError(403, 'account_disabled', 'Account is disabled');
  }

  const mfaRequired = user.totp_enabled === 1;
  const createdSession = await createSession(ctx, {
    userId: user.id,
    kind: 'web',
    name: parseClientName(input.userAgent),
    mfaPending: mfaRequired,
  });

  let finalUser = user;
  if (!mfaRequired) {
    await ctx.db.run('UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?', [now, now, user.id]);
    finalUser = (await getUserById(ctx.db, user.id)) ?? user;
  }

  return {
    user: toPublicUser(finalUser),
    mfa_required: mfaRequired,
    ...createdSession,
  };
}

export async function verifyMfaStep(ctx: CloudServiceContext, auth: AuthenticatedSession, rawCode: unknown): Promise<{ user: PublicUser }> {
  const appSecret = requireAppSecret(ctx.config);
  if (!auth.session.mfaPending) {
    return { user: toPublicUser(auth.user) };
  }
  if (typeof rawCode !== 'string' || !rawCode.trim() || rawCode.length > 16) {
    throw new CloudError(400, 'invalid_code', 'Wrong verification code');
  }

  const now = ctx.now();
  // Atomically reserve an MFA attempt BEFORE checking the TOTP code so concurrent
  // brute-force requests can never exceed MAX_MFA_FAILURES on a single mfa_pending session.
  const attempt = await ctx.db.first<{ mfa_failures: number }>(
    `UPDATE sessions
     SET mfa_failures = mfa_failures + 1
     WHERE id = ? AND mfa_pending = 1 AND revoked_at IS NULL AND expires_at > ? AND mfa_failures < ?
     RETURNING mfa_failures`,
    [auth.session.id, now, MAX_MFA_FAILURES],
  );
  if (!attempt) {
    await ctx.db.run('DELETE FROM sessions WHERE id = ? AND mfa_pending = 1', [auth.session.id]);
    throw new CloudError(401, 'mfa_attempts_exceeded', 'Too many invalid codes, please sign in again', {
      clearCookie: true,
    });
  }

  const matchedStep = auth.user.totp_secret
    ? await verifyTotp(await decryptSecret(appSecret, auth.user.totp_secret), rawCode.trim(), now, auth.user.totp_last_step)
    : null;

  if (matchedStep === null) {
    if (attempt.mfa_failures >= MAX_MFA_FAILURES) {
      await ctx.db.run('DELETE FROM sessions WHERE id = ? AND mfa_pending = 1', [auth.session.id]);
      throw new CloudError(401, 'mfa_attempts_exceeded', 'Too many invalid codes, please sign in again', {
        clearCookie: true,
      });
    }
    throw new CloudError(400, 'invalid_code', 'Wrong verification code');
  }

  // Atomically claim the TOTP time step to prevent same-step/older-step replay (including concurrent races).
  const stepClaim = await ctx.db.run(
    'UPDATE users SET totp_last_step = ?, last_login_at = ?, updated_at = ? WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)',
    [matchedStep, now, now, auth.user.id, matchedStep],
  );
  if (stepClaim.changes !== 1) {
    if (attempt.mfa_failures >= MAX_MFA_FAILURES) {
      await ctx.db.run('DELETE FROM sessions WHERE id = ? AND mfa_pending = 1', [auth.session.id]);
      throw new CloudError(401, 'mfa_attempts_exceeded', 'Too many invalid codes, please sign in again', {
        clearCookie: true,
      });
    }
    throw new CloudError(400, 'invalid_code', 'Wrong verification code');
  }

  const fullTtlMs = resolveWebSessionTtlMs(ctx.config);
  const sessUpdate = await ctx.db.run(
    'UPDATE sessions SET mfa_pending = 0, mfa_failures = 0, expires_at = ? WHERE id = ? AND mfa_pending = 1 AND revoked_at IS NULL AND expires_at > ?',
    [now + fullTtlMs, auth.session.id, now],
  );
  if (sessUpdate.changes !== 1) {
    throw new CloudError(401, 'mfa_attempts_exceeded', 'Too many invalid codes, please sign in again', {
      clearCookie: true,
    });
  }

  const refreshed = await getUserById(ctx.db, auth.user.id);
  return { user: toPublicUser(refreshed ?? auth.user) };
}

export async function logoutSession(ctx: CloudServiceContext, sessionId: string): Promise<void> {
  await ctx.db.run('DELETE FROM sessions WHERE id = ?', [sessionId]);
}

// ---- Password & TOTP Management ----

export async function changeUserPassword(
  ctx: CloudServiceContext,
  auth: AuthenticatedSession,
  input: { current_password?: unknown; new_password: unknown },
): Promise<void> {
  if (auth.user.password_hash) {
    const cur = typeof input.current_password === 'string' ? input.current_password : '';
    if (!(await verifyPassword(cur, auth.user.password_hash))) {
      throw new CloudError(401, 'invalid_credentials', 'Current password is wrong');
    }
  }
  const newPw = validatePassword(input.new_password, 'new_password');
  const hash = await hashPassword(newPw);
  const now = ctx.now();
  await ctx.db.batch([
    { sql: 'UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', params: [hash, now, auth.user.id] },
    { sql: 'DELETE FROM sessions WHERE user_id = ? AND id != ?', params: [auth.user.id, auth.session.id] },
  ]);
}

export async function setupUserTotp(
  ctx: CloudServiceContext,
  auth: AuthenticatedSession,
): Promise<{ secret: string; otpauth_url: string }> {
  const appSecret = requireAppSecret(ctx.config);
  if (auth.user.totp_enabled === 1) {
    throw new CloudError(409, 'totp_already_enabled', 'Two-factor authentication is already enabled');
  }
  const secret = newTotpSecret();
  const encrypted = await encryptSecret(appSecret, secret);
  await ctx.db.run('UPDATE users SET totp_secret = ?, totp_last_step = NULL, updated_at = ? WHERE id = ?', [
    encrypted,
    ctx.now(),
    auth.user.id,
  ]);
  const settings = await getSettings(ctx.db);
  return {
    secret,
    otpauth_url: otpauthUrl(secret, auth.user.username, settings.site.name),
  };
}

export async function enableUserTotp(ctx: CloudServiceContext, auth: AuthenticatedSession, rawCode: unknown): Promise<void> {
  const appSecret = requireAppSecret(ctx.config);
  if (auth.user.totp_enabled === 1) {
    throw new CloudError(409, 'totp_already_enabled', 'Two-factor authentication is already enabled');
  }
  if (!auth.user.totp_secret) {
    throw new CloudError(409, 'totp_not_setup', 'Call /api/auth/totp/setup first');
  }
  const now = ctx.now();
  const limits = resolveRateLimits(ctx.config);
  await assertRateLimit(
    ctx.db,
    `totp_enable:${auth.user.id}`,
    limits.totpManagePerUser.limit,
    limits.totpManagePerUser.windowMs,
    now,
    'rate_limited',
  );
  if (typeof rawCode !== 'string' || !rawCode.trim() || rawCode.length > 16) {
    throw new CloudError(400, 'invalid_code', 'Wrong verification code');
  }
  const secret = await decryptSecret(appSecret, auth.user.totp_secret);
  const matchedStep = await verifyTotp(secret, rawCode.trim(), now, auth.user.totp_last_step);
  if (matchedStep === null) {
    throw new CloudError(400, 'invalid_code', 'Wrong verification code');
  }
  const res = await ctx.db.run(
    'UPDATE users SET totp_enabled = 1, totp_last_step = ?, updated_at = ? WHERE id = ? AND totp_enabled = 0 AND (totp_last_step IS NULL OR totp_last_step < ?)',
    [matchedStep, now, auth.user.id, matchedStep],
  );
  if (res.changes !== 1) {
    throw new CloudError(400, 'invalid_code', 'Wrong verification code');
  }
}

export async function disableUserTotp(
  ctx: CloudServiceContext,
  auth: AuthenticatedSession,
  input: { code: unknown; current_password?: unknown },
): Promise<void> {
  const appSecret = requireAppSecret(ctx.config);
  if (auth.user.totp_enabled !== 1 || !auth.user.totp_secret) {
    throw new CloudError(409, 'totp_not_enabled', 'Two-factor authentication is not enabled');
  }
  const now = ctx.now();
  const limits = resolveRateLimits(ctx.config);
  await assertRateLimit(
    ctx.db,
    `totp_disable:${auth.user.id}`,
    limits.totpManagePerUser.limit,
    limits.totpManagePerUser.windowMs,
    now,
    'rate_limited',
  );
  if (auth.user.password_hash) {
    const cur = typeof input.current_password === 'string' ? input.current_password : '';
    if (!(await verifyPassword(cur, auth.user.password_hash))) {
      throw new CloudError(401, 'invalid_credentials', 'Current password is wrong');
    }
  }
  if (typeof input.code !== 'string' || !input.code.trim() || input.code.length > 16) {
    throw new CloudError(400, 'invalid_code', 'Wrong verification code');
  }
  const secret = await decryptSecret(appSecret, auth.user.totp_secret);
  const matchedStep = await verifyTotp(secret, input.code.trim(), now, auth.user.totp_last_step);
  if (matchedStep === null) {
    throw new CloudError(400, 'invalid_code', 'Wrong verification code');
  }
  const res = await ctx.db.run(
    'UPDATE users SET totp_enabled = 0, totp_secret = NULL, totp_last_step = NULL, updated_at = ? WHERE id = ? AND totp_enabled = 1 AND (totp_last_step IS NULL OR totp_last_step < ?)',
    [now, auth.user.id, matchedStep],
  );
  if (res.changes !== 1) {
    throw new CloudError(400, 'invalid_code', 'Wrong verification code');
  }
}

// ---- Session Listing & Revocation ----

export async function listUserSessions(ctx: CloudServiceContext, auth: AuthenticatedSession): Promise<PublicSession[]> {
  const rows = await ctx.db.all<SessionRow>(
    `SELECT * FROM sessions
     WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? AND mfa_pending = 0
     ORDER BY last_used_at DESC`,
    [auth.user.id, ctx.now()],
  );
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    name: r.name,
    created_at: r.created_at,
    last_used_at: r.last_used_at,
    expires_at: r.expires_at,
    current: r.id === auth.session.id,
  }));
}

export async function deleteUserSession(
  ctx: CloudServiceContext,
  auth: AuthenticatedSession,
  sessionId: string,
): Promise<{ isCurrent: boolean }> {
  const res = await ctx.db.run('DELETE FROM sessions WHERE id = ? AND user_id = ?', [sessionId, auth.user.id]);
  if (res.changes === 0) {
    throw new CloudError(404, 'session_not_found', 'Session not found');
  }
  return { isCurrent: sessionId === auth.session.id };
}

export async function revokeAllUserSessions(ctx: CloudServiceContext, userId: string): Promise<number> {
  const res = await ctx.db.run('DELETE FROM sessions WHERE user_id = ?', [userId]);
  return res.changes;
}

// ---- Headless Hub / CLI Device-Code Authorization Flow (RFC 8628) ----

export async function startDeviceCodeLogin(
  ctx: CloudServiceContext,
  input: {
    clientName?: unknown;
    deviceClass?: unknown;
    callerKey: string;
    publicOrigin: string;
  },
): Promise<{
  device_code: string;
  user_code: string;
  verification_url: string;
  verification_url_complete: string;
  interval: number;
  expires_in: number;
}> {
  const now = ctx.now();
  const rawName = input.clientName === undefined || input.clientName === null || input.clientName === '' ? `${SLUG}-cli` : input.clientName;
  if (typeof rawName !== 'string' || !rawName.trim() || rawName.trim().length > 100) {
    throw new CloudError(400, 'invalid_client_name', 'client_name must be 1..100 characters');
  }
  const clientName = rawName.trim();

  const deviceClass: DeviceClass =
    input.deviceClass === undefined || input.deviceClass === null ? 'desktop' : (input.deviceClass as DeviceClass);
  if (deviceClass !== 'desktop' && deviceClass !== 'mobile') {
    throw new CloudError(400, 'invalid_device_class', 'device_class must be desktop or mobile');
  }

  const limits = resolveRateLimits(ctx.config);
  const callerHash = await sha256Hex(input.callerKey || 'unknown');
  await assertRateLimit(
    ctx.db,
    `device_code_start:${callerHash}`,
    limits.deviceCodeStartPerCaller.limit,
    limits.deviceCodeStartPerCaller.windowMs,
    now,
    'device_code_rate_limited',
  );

  const ttlMs = Math.min(ctx.config.deviceCodeTtlMs ?? DEFAULT_DEVICE_CODE_TTL_MS, MAX_DEVICE_CODE_TTL_MS);
  const pollIntervalMs = Math.max(100, ctx.config.deviceCodePollIntervalMs ?? DEFAULT_DEVICE_CODE_POLL_INTERVAL_MS);
  const expiresAt = now + ttlMs;
  const deviceCode = randomToken(32);
  const deviceCodeHash = await sha256Hex(deviceCode);
  const userCode = randomUserCode();

  await ctx.db.run(
    `INSERT INTO device_codes (
       device_code_hash, user_code, client_name, device_class, status, user_id,
       poll_interval_ms, last_polled_at, poll_count, expires_at, approved_at, consumed_at, created_at
     ) VALUES (?, ?, ?, ?, 'pending', NULL, ?, NULL, 0, ?, NULL, NULL, ?)`,
    [deviceCodeHash, userCode, clientName, deviceClass, pollIntervalMs, expiresAt, now],
  );

  const origin = input.publicOrigin.replace(/\/+$/, '');
  return {
    device_code: deviceCode,
    user_code: userCode,
    verification_url: `${origin}/device`,
    verification_url_complete: `${origin}/device?code=${userCode}`,
    interval: Math.max(1, Math.ceil(pollIntervalMs / 1000)),
    expires_in: Math.ceil(ttlMs / 1000),
  };
}

export async function getDeviceCodeInfo(
  ctx: CloudServiceContext,
  rawCode: string,
): Promise<{
  user_code: string;
  client_name: string;
  device_class: DeviceClass;
  status: 'pending' | 'approved' | 'denied' | 'consumed' | 'expired';
  created_at: number;
  expires_at: number;
}> {
  const now = ctx.now();
  const userCode = normalizeUserCode(rawCode);
  const row = await ctx.db.first<DeviceCodeRow>('SELECT * FROM device_codes WHERE user_code = ?', [userCode]);
  if (!row) {
    throw new CloudError(404, 'device_code_not_found', 'Verification code not found');
  }
  let status = row.status;
  if (status === 'pending' && row.expires_at <= now) {
    await ctx.db.run("UPDATE device_codes SET status = 'expired' WHERE device_code_hash = ? AND status = 'pending'", [
      row.device_code_hash,
    ]);
    status = 'expired';
  }
  return {
    user_code: row.user_code,
    client_name: row.client_name,
    device_class: row.device_class,
    status,
    created_at: row.created_at,
    expires_at: row.expires_at,
  };
}

export async function resolveDeviceCodeLogin(
  ctx: CloudServiceContext,
  input: { userCode: string; userId: string; approve: boolean },
): Promise<void> {
  const now = ctx.now();
  const userCode = normalizeUserCode(input.userCode);
  const row = await ctx.db.first<DeviceCodeRow>('SELECT * FROM device_codes WHERE user_code = ?', [userCode]);
  if (!row) {
    throw new CloudError(404, 'device_code_not_found', 'Verification code not found');
  }
  if (row.expires_at <= now) {
    await ctx.db.run("UPDATE device_codes SET status = 'expired' WHERE device_code_hash = ? AND status = 'pending'", [
      row.device_code_hash,
    ]);
    throw new CloudError(410, 'expired_token', 'Verification code has expired');
  }
  if (row.status !== 'pending') {
    throw new CloudError(409, 'device_code_already_resolved', 'Verification code has already been processed');
  }

  const nextStatus = input.approve ? 'approved' : 'denied';
  const res = await ctx.db.run(
    `UPDATE device_codes
     SET status = ?, user_id = ?, approved_at = ?
     WHERE device_code_hash = ? AND status = 'pending' AND expires_at > ?`,
    [nextStatus, input.approve ? input.userId : null, now, row.device_code_hash, now],
  );
  if (res.changes !== 1) {
    throw new CloudError(409, 'device_code_already_resolved', 'Verification code has already been processed');
  }
}

/**
 * Polls a headless Hub/CLI device code following RFC 8628 Section 3.5:
 * returns HTTP 400 with `{ error: 'authorization_pending' | 'access_denied' | 'expired_token' | 'slow_down', message }`
 * until approved, then atomically consumes the code once and returns `{ token, user, session }`.
 */
export async function pollDeviceCodeLogin(
  ctx: CloudServiceContext,
  input: { deviceCode: unknown },
): Promise<{ token: string; user: PublicUser; session: PublicSession }> {
  const now = ctx.now();
  if (typeof input.deviceCode !== 'string' || !input.deviceCode.trim() || input.deviceCode.length > 256) {
    throw new CloudError(400, 'expired_token', 'Invalid or expired device code');
  }
  const deviceCodeHash = await sha256Hex(input.deviceCode);
  const limits = resolveRateLimits(ctx.config);
  await assertRateLimit(
    ctx.db,
    `device_code_poll:${deviceCodeHash}`,
    limits.deviceCodePollPerCode.limit,
    limits.deviceCodePollPerCode.windowMs,
    now,
    'slow_down',
    400,
  );

  const row = await ctx.db.first<DeviceCodeRow>('SELECT * FROM device_codes WHERE device_code_hash = ?', [deviceCodeHash]);
  if (!row || row.status === 'consumed' || row.status === 'expired' || row.expires_at <= now) {
    if (row && row.status === 'pending' && row.expires_at <= now) {
      await ctx.db.run("UPDATE device_codes SET status = 'expired' WHERE device_code_hash = ?", [deviceCodeHash]);
    }
    throw new CloudError(400, 'expired_token', 'Device code has expired');
  }
  if (row.status === 'denied') {
    throw new CloudError(400, 'access_denied', 'User denied the device login request');
  }

  if (row.status === 'pending') {
    const intervalSec = Math.max(1, Math.ceil(row.poll_interval_ms / 1000));
    if (row.last_polled_at !== null && now - row.last_polled_at < row.poll_interval_ms) {
      await ctx.db.run('UPDATE device_codes SET poll_count = poll_count + 1, last_polled_at = ? WHERE device_code_hash = ?', [
        now,
        deviceCodeHash,
      ]);
      throw new CloudError(400, 'slow_down', 'Polling too frequently', { interval: intervalSec });
    }
    await ctx.db.run('UPDATE device_codes SET poll_count = poll_count + 1, last_polled_at = ? WHERE device_code_hash = ?', [
      now,
      deviceCodeHash,
    ]);
    throw new CloudError(400, 'authorization_pending', 'Waiting for user authorization', { interval: intervalSec });
  }

  // status === 'approved' -> atomic single-use consumption
  const consumeRes = await ctx.db.run(
    `UPDATE device_codes
     SET status = 'consumed', consumed_at = ?
     WHERE device_code_hash = ? AND status = 'approved' AND consumed_at IS NULL AND expires_at > ?`,
    [now, deviceCodeHash, now],
  );
  if (consumeRes.changes !== 1) {
    throw new CloudError(400, 'expired_token', 'Device code has already been redeemed');
  }

  if (!row.user_id) {
    throw new CloudError(400, 'access_denied', 'Approved device code missing user');
  }
  const user = await getUserById(ctx.db, row.user_id);
  if (!user || user.status !== 'active') {
    throw new CloudError(400, 'access_denied', 'Account is disabled');
  }

  const created = await createSession(ctx, {
    userId: user.id,
    kind: 'cli',
    name: row.client_name,
    mfaPending: false,
  });

  return {
    token: created.token,
    user: toPublicUser(user),
    session: toPublicSession(created.session, true),
  };
}
