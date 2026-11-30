import { SESSION_COOKIE_NAME } from '../brand';
import type { SqlDatabase } from '../db/adapter';
import {
  CloudError,
  type AccountRecord,
  type AuthMethod,
  type AuthenticatedSession,
  type CloudConfig,
  type CloudServiceContext,
  type DeviceClass,
  type SessionRecord,
} from '../types';
import { hmacHex, randomId, randomNumericCode, randomToken, randomUserCode, sha256Hex, timingSafeEqualString } from './crypto';
import { assertRateLimit, resolveRateLimits } from './rateLimit';

export const DEFAULT_OTP_TTL_MS = 10 * 60_000;
export const MAX_OTP_TTL_MS = 15 * 60_000;
export const DEFAULT_OTP_MAX_ATTEMPTS = 5;

export const DEFAULT_DEVICE_CODE_TTL_MS = 10 * 60_000;
export const MAX_DEVICE_CODE_TTL_MS = 15 * 60_000;
export const DEFAULT_DEVICE_CODE_POLL_INTERVAL_MS = 5_000;

export const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60_000;
export const MAX_SESSION_TTL_MS = 30 * 24 * 60 * 60_000;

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

interface SessionJoinRow extends AccountRow {
  session_id: string;
  session_device_id: string | null;
  session_auth_method: AuthMethod;
  session_expires_at: number;
  session_revoked_at: number | null;
  session_last_seen_at: number;
  session_created_at: number;
}

interface EmailOtpRow {
  id: string;
  email: string;
  code_hash: string;
  salt: string;
  attempts: number;
  max_attempts: number;
  expires_at: number;
  consumed_at: number | null;
  created_at: number;
}

interface DeviceCodeRow {
  device_code_hash: string;
  user_code: string;
  client_name: string;
  device_class: DeviceClass;
  status: 'pending' | 'approved' | 'denied' | 'consumed' | 'expired';
  account_id: string | null;
  poll_interval_ms: number;
  last_polled_at: number | null;
  poll_count: number;
  expires_at: number;
  approved_at: number | null;
  consumed_at: number | null;
  created_at: number;
}

export function mapAccountRow(row: AccountRow): AccountRecord {
  return {
    id: row.id,
    email: row.email,
    emailVerified: row.email_verified === 1,
    displayName: row.display_name,
    oidcIssuer: row.oidc_issuer,
    oidcSubject: row.oidc_subject,
    disabled: row.disabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function normalizeEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new CloudError(400, 'invalid_email', 'Valid email address is required');
  }
  return email;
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

export function parseCookies(cookieHeader: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

export function formatSessionCookie(token: string, maxAgeSec: number, config: CloudConfig): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`,
  ];
  if (config.secureCookies) {
    parts.push('Secure');
  }
  if (config.cookieDomain) {
    parts.push(`Domain=${config.cookieDomain}`);
  }
  return parts.join('; ');
}

export function formatClearSessionCookie(config: CloudConfig): string {
  return formatSessionCookie('', 0, config);
}

export async function getAccountById(db: SqlDatabase, accountId: string): Promise<AccountRecord | null> {
  const row = await db.first<AccountRow>('SELECT * FROM accounts WHERE id = ?', [accountId]);
  return row ? mapAccountRow(row) : null;
}

export async function upsertAccountByEmail(
  db: SqlDatabase,
  email: string,
  now: number,
  options?: { emailVerified?: boolean; displayName?: string | null },
): Promise<AccountRecord> {
  const normalized = normalizeEmail(email);
  const existing = await db.first<AccountRow>('SELECT * FROM accounts WHERE email = ?', [normalized]);
  if (existing) {
    if (existing.disabled === 1) {
      throw new CloudError(403, 'account_disabled', 'Account is disabled');
    }
    const verified = options?.emailVerified ? 1 : existing.email_verified;
    const displayName = options?.displayName ?? existing.display_name;
    if (verified !== existing.email_verified || displayName !== existing.display_name) {
      await db.run('UPDATE accounts SET email_verified = ?, display_name = ?, updated_at = ? WHERE id = ?', [
        verified,
        displayName,
        now,
        existing.id,
      ]);
      const updated = await db.first<AccountRow>('SELECT * FROM accounts WHERE id = ?', [existing.id]);
      return mapAccountRow(updated!);
    }
    return mapAccountRow(existing);
  }

  const id = randomId('acc');
  await db.run(
    `INSERT INTO accounts (id, email, email_verified, display_name, disabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, ?, ?)`,
    [id, normalized, options?.emailVerified ? 1 : 0, options?.displayName ?? null, now, now],
  );
  const inserted = await db.first<AccountRow>('SELECT * FROM accounts WHERE id = ?', [id]);
  return mapAccountRow(inserted!);
}

export async function createAccountSession(
  ctx: CloudServiceContext,
  input: {
    accountId: string;
    authMethod: AuthMethod;
    deviceId?: string | null;
    userAgent?: string | null;
  },
): Promise<{ session: SessionRecord; token: string; setCookie: string }> {
  const now = ctx.now();
  const ttlMs = Math.min(ctx.config.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS, MAX_SESSION_TTL_MS);
  const expiresAt = now + ttlMs;
  const sessionId = randomId('ses');
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);

  await ctx.db.run(
    `INSERT INTO account_sessions (id, account_id, token_hash, device_id, auth_method, user_agent, expires_at, revoked_at, last_seen_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    [
      sessionId,
      input.accountId,
      tokenHash,
      input.deviceId ?? null,
      input.authMethod,
      input.userAgent ? input.userAgent.slice(0, 256) : null,
      expiresAt,
      now,
      now,
    ],
  );

  const session: SessionRecord = {
    id: sessionId,
    accountId: input.accountId,
    deviceId: input.deviceId ?? null,
    authMethod: input.authMethod,
    expiresAt,
    revokedAt: null,
    lastSeenAt: now,
    createdAt: now,
  };

  return {
    session,
    token,
    setCookie: formatSessionCookie(token, Math.floor(ttlMs / 1000), ctx.config),
  };
}

export async function authenticateSessionToken(ctx: CloudServiceContext, token: string): Promise<AuthenticatedSession> {
  if (!token || token.length > 512) {
    throw new CloudError(401, 'unauthorized', 'Authentication required');
  }
  const now = ctx.now();
  const tokenHash = await sha256Hex(token);
  const row = await ctx.db.first<SessionJoinRow>(
    `SELECT
       a.*,
       s.id AS session_id,
       s.device_id AS session_device_id,
       s.auth_method AS session_auth_method,
       s.expires_at AS session_expires_at,
       s.revoked_at AS session_revoked_at,
       s.last_seen_at AS session_last_seen_at,
       s.created_at AS session_created_at
     FROM account_sessions s
     JOIN accounts a ON a.id = s.account_id
     WHERE s.token_hash = ?`,
    [tokenHash],
  );

  if (!row) {
    throw new CloudError(401, 'unauthorized', 'Invalid session');
  }
  if (row.session_revoked_at !== null) {
    throw new CloudError(401, 'session_revoked', 'Session has been revoked');
  }
  if (row.session_expires_at <= now) {
    throw new CloudError(401, 'session_expired', 'Session has expired');
  }
  if (row.disabled === 1) {
    throw new CloudError(403, 'account_disabled', 'Account is disabled');
  }

  if (now - row.session_last_seen_at > 60_000) {
    await ctx.db.run('UPDATE account_sessions SET last_seen_at = ? WHERE id = ?', [now, row.session_id]);
  }

  return {
    account: mapAccountRow(row),
    session: {
      id: row.session_id,
      accountId: row.id,
      deviceId: row.session_device_id,
      authMethod: row.session_auth_method,
      expiresAt: row.session_expires_at,
      revokedAt: row.session_revoked_at,
      lastSeenAt: now,
      createdAt: row.session_created_at,
    },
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

export async function authenticateRequest(ctx: CloudServiceContext, request: Request): Promise<AuthenticatedSession> {
  const token = extractSessionToken(request);
  if (!token) {
    throw new CloudError(401, 'unauthorized', 'Authentication required');
  }
  return authenticateSessionToken(ctx, token);
}

export async function revokeSession(ctx: CloudServiceContext, sessionId: string, accountId: string): Promise<void> {
  await ctx.db.run('UPDATE account_sessions SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL', [
    ctx.now(),
    sessionId,
    accountId,
  ]);
}

export async function revokeAllAccountSessions(ctx: CloudServiceContext, accountId: string): Promise<number> {
  const res = await ctx.db.run('UPDATE account_sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL', [
    ctx.now(),
    accountId,
  ]);
  return res.changes;
}

async function hashOtpCode(pepper: string, salt: string, code: string): Promise<string> {
  return hmacHex(pepper, `${salt}:${code}`, 'SHA-256');
}

/**
 * Issues a short-lived, single-use 6-digit email OTP with dedicated send rate limiting.
 */
export async function sendEmailOtp(
  ctx: CloudServiceContext,
  input: { email: string; callerKey: string },
): Promise<{ sent: true; expiresAt: number }> {
  const now = ctx.now();
  const email = normalizeEmail(input.email);
  const limits = resolveRateLimits(ctx.config);
  const emailKey = await sha256Hex(email);
  const callerHash = await sha256Hex(input.callerKey || 'unknown');

  await assertRateLimit(
    ctx.db,
    `otp_send_email:${emailKey}`,
    limits.otpSendPerEmail.limit,
    limits.otpSendPerEmail.windowMs,
    now,
    'otp_send_rate_limited',
  );
  await assertRateLimit(
    ctx.db,
    `otp_send_caller:${callerHash}`,
    limits.otpSendPerCaller.limit,
    limits.otpSendPerCaller.windowMs,
    now,
    'otp_send_rate_limited',
  );

  const ttlMs = Math.min(ctx.config.otpTtlMs ?? DEFAULT_OTP_TTL_MS, MAX_OTP_TTL_MS);
  const expiresAt = now + ttlMs;
  const code = randomNumericCode(6);
  const salt = randomToken(16);
  const codeHash = await hashOtpCode(ctx.config.otpPepper, salt, code);
  const otpId = randomId('otp');

  // Supersede previous unconsumed OTPs for this email before issuing the new one.
  await ctx.db.batch([
    {
      sql: 'UPDATE email_otps SET consumed_at = ? WHERE email = ? AND consumed_at IS NULL',
      params: [now, email],
    },
    {
      sql: `INSERT INTO email_otps (id, email, code_hash, salt, attempts, max_attempts, expires_at, consumed_at, created_at)
            VALUES (?, ?, ?, ?, 0, ?, ?, NULL, ?)`,
      params: [otpId, email, codeHash, salt, DEFAULT_OTP_MAX_ATTEMPTS, expiresAt, now],
    },
  ]);

  await ctx.sendOtpEmail({ email, code, expiresAt });
  return { sent: true, expiresAt };
}

/**
 * Verifies a 6-digit email OTP with dedicated verify rate limiting, constant-time
 * hash comparison, and atomic single-use consumption.
 */
export async function verifyEmailOtp(
  ctx: CloudServiceContext,
  input: { email: string; code: string; userAgent?: string | null },
): Promise<{ account: AccountRecord; session: SessionRecord; token: string; setCookie: string }> {
  const now = ctx.now();
  const email = normalizeEmail(input.email);
  const code = input.code.trim();
  const limits = resolveRateLimits(ctx.config);
  const emailKey = await sha256Hex(email);

  await assertRateLimit(
    ctx.db,
    `otp_verify_email:${emailKey}`,
    limits.otpVerifyPerEmail.limit,
    limits.otpVerifyPerEmail.windowMs,
    now,
    'otp_verify_rate_limited',
  );

  if (!/^\d{6}$/.test(code)) {
    throw new CloudError(400, 'otp_invalid', 'Invalid verification code');
  }

  const otp = await ctx.db.first<EmailOtpRow>(
    `SELECT * FROM email_otps
     WHERE email = ?
     ORDER BY (consumed_at IS NULL) DESC, created_at DESC, rowid DESC
     LIMIT 1`,
    [email],
  );

  if (!otp) {
    throw new CloudError(401, 'otp_invalid', 'Invalid verification code');
  }
  if (otp.consumed_at !== null) {
    throw new CloudError(401, 'otp_already_used', 'Verification code has already been used');
  }
  if (otp.expires_at <= now) {
    throw new CloudError(410, 'otp_expired', 'Verification code has expired');
  }
  if (otp.attempts >= otp.max_attempts) {
    throw new CloudError(429, 'otp_attempts_exceeded', 'Too many failed verification attempts');
  }

  const candidateHash = await hashOtpCode(ctx.config.otpPepper, otp.salt, code);
  if (!timingSafeEqualString(candidateHash, otp.code_hash)) {
    const nextAttempts = otp.attempts + 1;
    await ctx.db.run(
      `UPDATE email_otps
       SET attempts = attempts + 1,
           consumed_at = CASE WHEN attempts + 1 >= max_attempts THEN ? ELSE consumed_at END
       WHERE id = ? AND consumed_at IS NULL`,
      [now, otp.id],
    );
    if (nextAttempts >= otp.max_attempts) {
      throw new CloudError(429, 'otp_attempts_exceeded', 'Too many failed verification attempts');
    }
    throw new CloudError(401, 'otp_invalid', 'Invalid verification code');
  }

  // Atomic single-use consumption guarantees concurrent verifications cannot both succeed.
  const consumeRes = await ctx.db.run(
    `UPDATE email_otps
     SET consumed_at = ?
     WHERE id = ? AND consumed_at IS NULL AND expires_at > ? AND attempts < max_attempts`,
    [now, otp.id, now],
  );
  if (consumeRes.changes !== 1) {
    throw new CloudError(401, 'otp_already_used', 'Verification code has already been used');
  }

  const account = await upsertAccountByEmail(ctx.db, email, now, { emailVerified: true });
  const created = await createAccountSession(ctx, {
    accountId: account.id,
    authMethod: 'email_otp',
    userAgent: input.userAgent,
  });

  return { account, ...created };
}

/**
 * Initiates headless CLI device-code login (RFC 8628 semantics).
 */
export async function startDeviceCodeLogin(
  ctx: CloudServiceContext,
  input: { clientName: string; deviceClass?: DeviceClass; callerKey: string },
): Promise<{
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  expiresAt: number;
  interval: number;
}> {
  const now = ctx.now();
  const clientName = input.clientName.trim();
  if (!clientName || clientName.length > 64) {
    throw new CloudError(400, 'invalid_client_name', 'Client name must be 1..64 characters');
  }
  const deviceClass: DeviceClass = input.deviceClass ?? 'desktop';
  if (deviceClass !== 'desktop' && deviceClass !== 'mobile') {
    throw new CloudError(400, 'invalid_device_class', 'Device class must be desktop or mobile');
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
       device_code_hash, user_code, client_name, device_class, status, account_id,
       poll_interval_ms, last_polled_at, poll_count, expires_at, approved_at, consumed_at, created_at
     ) VALUES (?, ?, ?, ?, 'pending', NULL, ?, NULL, 0, ?, NULL, NULL, ?)`,
    [deviceCodeHash, userCode, clientName, deviceClass, pollIntervalMs, expiresAt, now],
  );

  return {
    deviceCode,
    userCode,
    verificationUri: ctx.config.deviceVerifyUrl,
    expiresIn: Math.ceil(ttlMs / 1000),
    expiresAt,
    interval: Math.max(1, Math.ceil(pollIntervalMs / 1000)),
  };
}

/**
 * Approves or denies a pending headless CLI device code from an authenticated account session.
 */
export async function resolveDeviceCodeLogin(
  ctx: CloudServiceContext,
  input: { userCode: string; accountId: string; approve: boolean },
): Promise<{ status: 'approved' | 'denied'; clientName: string; deviceClass: DeviceClass }> {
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
     SET status = ?, account_id = ?, approved_at = ?
     WHERE device_code_hash = ? AND status = 'pending' AND expires_at > ?`,
    [nextStatus, input.approve ? input.accountId : null, now, row.device_code_hash, now],
  );
  if (res.changes !== 1) {
    throw new CloudError(409, 'device_code_already_resolved', 'Verification code has already been processed');
  }

  return {
    status: nextStatus,
    clientName: row.client_name,
    deviceClass: row.device_class,
  };
}

/**
 * Polls a headless CLI device code; enforces poll interval and rate limits,
 * and consumes an approved code atomically (single-use).
 */
export async function pollDeviceCodeLogin(
  ctx: CloudServiceContext,
  input: { deviceCode: string; userAgent?: string | null },
): Promise<{ account: AccountRecord; session: SessionRecord; token: string; setCookie: string }> {
  const now = ctx.now();
  if (!input.deviceCode || input.deviceCode.length > 256) {
    throw new CloudError(400, 'invalid_grant', 'Invalid device code');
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
  );

  const row = await ctx.db.first<DeviceCodeRow>('SELECT * FROM device_codes WHERE device_code_hash = ?', [deviceCodeHash]);
  if (!row) {
    throw new CloudError(400, 'invalid_grant', 'Invalid device code');
  }
  if (row.status === 'consumed') {
    throw new CloudError(410, 'device_code_already_used', 'Device code has already been redeemed');
  }
  if (row.expires_at <= now || row.status === 'expired') {
    if (row.status !== 'expired') {
      await ctx.db.run("UPDATE device_codes SET status = 'expired' WHERE device_code_hash = ?", [deviceCodeHash]);
    }
    throw new CloudError(410, 'expired_token', 'Device code has expired');
  }
  if (row.status === 'denied') {
    throw new CloudError(403, 'access_denied', 'User denied the device login request');
  }

  if (row.status === 'pending') {
    if (row.last_polled_at !== null && now - row.last_polled_at < row.poll_interval_ms) {
      await ctx.db.run('UPDATE device_codes SET poll_count = poll_count + 1, last_polled_at = ? WHERE device_code_hash = ?', [
        now,
        deviceCodeHash,
      ]);
      throw new CloudError(429, 'slow_down', 'Polling too frequently', {
        interval: Math.max(1, Math.ceil(row.poll_interval_ms / 1000)),
      });
    }
    await ctx.db.run('UPDATE device_codes SET poll_count = poll_count + 1, last_polled_at = ? WHERE device_code_hash = ?', [
      now,
      deviceCodeHash,
    ]);
    throw new CloudError(400, 'authorization_pending', 'Waiting for user authorization', {
      interval: Math.max(1, Math.ceil(row.poll_interval_ms / 1000)),
    });
  }

  // status === 'approved' -> atomic single-use consumption
  const consumeRes = await ctx.db.run(
    `UPDATE device_codes
     SET status = 'consumed', consumed_at = ?
     WHERE device_code_hash = ? AND status = 'approved' AND consumed_at IS NULL AND expires_at > ?`,
    [now, deviceCodeHash, now],
  );
  if (consumeRes.changes !== 1) {
    throw new CloudError(410, 'device_code_already_used', 'Device code has already been redeemed');
  }

  if (!row.account_id) {
    throw new CloudError(500, 'invalid_device_code_state', 'Approved device code missing account');
  }
  const account = await getAccountById(ctx.db, row.account_id);
  if (!account || account.disabled) {
    throw new CloudError(403, 'account_disabled', 'Account is disabled');
  }

  const created = await createAccountSession(ctx, {
    accountId: account.id,
    authMethod: 'device_code',
    userAgent: input.userAgent,
  });

  return { account, ...created };
}
