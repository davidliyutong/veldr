import {
  CloudError,
  type CloudServiceContext,
  type CloudSettings,
  type PublicCloudSettings,
  type PublicUser,
  type UserRole,
  type UserRow,
  type UserStatus,
} from '../types';
import { requireAppSecret } from './auth';
import { encryptSecret, hashPassword, randomId } from './crypto';
import { clearOidcCaches, discoverOidc, oidcCallbackUri, type OidcDiscoveryDocument } from './oidc';
import { getSettings, putSetting } from './settings';
import { assertSafeOutboundUrl } from './urlGuard';
import {
  collectUserSignalingTargets,
  getUserById,
  likeArg,
  normalizeOptionalDisplayName,
  normalizeOptionalEmail,
  notifyUserSocketsRevoked,
  otherActiveAdmins,
  toPublicUser,
  validatePassword,
  validateUsername,
} from './users';

function parseBoundedInt(raw: string | undefined, fallback: number, field: string, min: number, max: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new CloudError(400, `invalid_${field}`, `${field} must be an integer in [${min}, ${max}]`);
  }
  return n;
}

export async function adminListUsers(
  ctx: CloudServiceContext,
  input: { q?: string; limit?: string; offset?: string },
): Promise<{ users: PublicUser[]; total: number }> {
  const q = (input.q ?? '').trim();
  const limit = parseBoundedInt(input.limit, 50, 'limit', 1, 500);
  const offset = parseBoundedInt(input.offset, 0, 'offset', 0, 1_000_000_000);
  const where = q ? "WHERE username LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\'" : '';
  const args = q ? [likeArg(q), likeArg(q), likeArg(q)] : [];

  const [rows, totalRow] = await Promise.all([
    ctx.db.all<UserRow>(`SELECT * FROM users ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`, [...args, limit, offset]),
    ctx.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM users ${where}`, args),
  ]);

  return {
    users: rows.map(toPublicUser),
    total: totalRow?.n ?? 0,
  };
}

export async function adminCreateUser(
  ctx: CloudServiceContext,
  input: {
    username: unknown;
    password: unknown;
    email?: unknown;
    display_name?: unknown;
    role?: unknown;
  },
): Promise<PublicUser> {
  const username = validateUsername(input.username);
  const pw = validatePassword(input.password);
  const email = normalizeOptionalEmail(input.email);
  const displayName = normalizeOptionalDisplayName(input.display_name);
  const role: UserRole = input.role === undefined ? 'user' : (input.role as UserRole);
  if (role !== 'admin' && role !== 'user') {
    throw new CloudError(400, 'invalid_role', 'role must be admin or user');
  }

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

  const now = ctx.now();
  const id = randomId('usr');
  const passwordHash = await hashPassword(pw);

  await ctx.db.run(
    `INSERT INTO users (id, username, email, display_name, password_hash, role, status, totp_enabled, created_at, last_login_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'active', 0, ?, NULL, ?)`,
    [id, username, email, displayName, passwordHash, role, now, now],
  );
  const created = await getUserById(ctx.db, id);
  return toPublicUser(created!);
}

export async function adminUpdateUser(
  ctx: CloudServiceContext,
  input: {
    userId: string;
    role?: unknown;
    status?: unknown;
    display_name?: unknown;
    email?: unknown;
  },
): Promise<PublicUser> {
  const existing = await getUserById(ctx.db, input.userId);
  if (!existing) {
    throw new CloudError(404, 'user_not_found', 'User not found');
  }

  const role: UserRole = input.role === undefined ? existing.role : (input.role as UserRole);
  if (role !== 'admin' && role !== 'user') {
    throw new CloudError(400, 'invalid_role', 'role must be admin or user');
  }

  const status: UserStatus = input.status === undefined ? existing.status : (input.status as UserStatus);
  if (status !== 'active' && status !== 'disabled') {
    throw new CloudError(400, 'invalid_status', 'status must be active or disabled');
  }

  const displayName = input.display_name === undefined ? existing.display_name : normalizeOptionalDisplayName(input.display_name);
  const email = input.email === undefined ? existing.email : normalizeOptionalEmail(input.email);

  if (email && email.toLowerCase() !== existing.email?.toLowerCase()) {
    const dupEmail = await ctx.db.first<{ id: string }>('SELECT id FROM users WHERE email = ? COLLATE NOCASE AND id != ?', [
      email,
      existing.id,
    ]);
    if (dupEmail) {
      throw new CloudError(409, 'email_taken', 'Email already exists');
    }
  }

  const losesActiveAdmin = existing.role === 'admin' && existing.status === 'active' && (role !== 'admin' || status !== 'active');
  if (losesActiveAdmin && (await otherActiveAdmins(ctx.db, existing.id)) === 0) {
    throw new CloudError(409, 'last_admin', 'Cannot remove or disable the last active admin');
  }

  const now = ctx.now();
  const isDisabling = status === 'disabled';
  const signalingTargets = isDisabling ? await collectUserSignalingTargets(ctx.db, existing.id) : null;

  const statements = [
    {
      sql: 'UPDATE users SET role = ?, status = ?, display_name = ?, email = ?, updated_at = ? WHERE id = ?',
      params: [role, status, displayName, email, now, existing.id],
    },
  ];

  if (isDisabling) {
    statements.push(
      { sql: 'DELETE FROM sessions WHERE user_id = ?', params: [existing.id] },
      { sql: 'UPDATE devices SET revoked_at = COALESCE(revoked_at, ?) WHERE account_id = ?', params: [now, existing.id] },
      {
        sql: 'UPDATE session_leases SET revoked_at = COALESCE(revoked_at, ?), updated_at = ? WHERE account_id = ?',
        params: [now, now, existing.id],
      },
      {
        sql: 'UPDATE signaling_tickets SET redeemed_at = COALESCE(redeemed_at, ?) WHERE account_id = ?',
        params: [now, existing.id],
      },
      {
        sql: 'UPDATE hub_device_pairings SET revoked_at = COALESCE(revoked_at, ?) WHERE account_id = ?',
        params: [now, existing.id],
      },
      {
        sql: 'UPDATE push_subscriptions SET disabled_at = COALESCE(disabled_at, ?), updated_at = ? WHERE account_id = ?',
        params: [now, now, existing.id],
      },
      { sql: 'UPDATE hub_directory SET published = 0, online = 0, updated_at = ? WHERE account_id = ?', params: [now, existing.id] },
      { sql: "UPDATE device_codes SET status = 'denied' WHERE user_id = ? AND status = 'approved'", params: [existing.id] },
    );
  }

  await ctx.db.batch(statements);

  if (isDisabling && signalingTargets) {
    await notifyUserSocketsRevoked(ctx, signalingTargets, 'account_disabled');
  }

  const updated = await getUserById(ctx.db, existing.id);
  return toPublicUser(updated!);
}

export async function adminResetUserMfa(ctx: CloudServiceContext, userId: string): Promise<void> {
  const now = ctx.now();
  const existing = await getUserById(ctx.db, userId);
  if (!existing) {
    throw new CloudError(404, 'user_not_found', 'User not found');
  }
  await ctx.db.batch([
    {
      sql: 'UPDATE users SET totp_enabled = 0, totp_secret = NULL, totp_last_step = NULL, updated_at = ? WHERE id = ?',
      params: [now, userId],
    },
    { sql: 'DELETE FROM sessions WHERE user_id = ? AND mfa_pending = 1', params: [userId] },
  ]);
}

export async function adminDeleteUser(ctx: CloudServiceContext, input: { actorUserId: string; targetUserId: string }): Promise<void> {
  if (input.actorUserId === input.targetUserId) {
    throw new CloudError(400, 'cannot_delete_self', 'You cannot delete yourself');
  }
  const existing = await getUserById(ctx.db, input.targetUserId);
  if (!existing) {
    throw new CloudError(404, 'user_not_found', 'User not found');
  }
  if (existing.role === 'admin' && existing.status === 'active' && (await otherActiveAdmins(ctx.db, existing.id)) === 0) {
    throw new CloudError(409, 'last_admin', 'Cannot delete the last active admin');
  }

  const signalingTargets = await collectUserSignalingTargets(ctx.db, existing.id);

  await ctx.db.batch([
    { sql: 'DELETE FROM sessions WHERE user_id = ?', params: [existing.id] },
    { sql: 'DELETE FROM device_codes WHERE user_id = ?', params: [existing.id] },
    { sql: 'DELETE FROM push_subscriptions WHERE account_id = ?', params: [existing.id] },
    { sql: 'DELETE FROM signaling_tickets WHERE account_id = ?', params: [existing.id] },
    { sql: 'DELETE FROM session_leases WHERE account_id = ?', params: [existing.id] },
    { sql: 'DELETE FROM hub_device_pairings WHERE account_id = ?', params: [existing.id] },
    { sql: 'DELETE FROM pairing_sessions WHERE account_id = ?', params: [existing.id] },
    { sql: 'DELETE FROM hub_directory WHERE account_id = ?', params: [existing.id] },
    { sql: 'DELETE FROM devices WHERE account_id = ?', params: [existing.id] },
    { sql: 'DELETE FROM users WHERE id = ?', params: [existing.id] },
  ]);

  await notifyUserSocketsRevoked(ctx, signalingTargets, 'account_deleted');
}

// ---- Settings & OIDC Admin ----

export function formatPublicSettings(settings: CloudSettings, publicOrigin: string): PublicCloudSettings {
  return {
    site: {
      name: settings.site.name,
    },
    oidc: {
      enabled: settings.oidc.enabled,
      issuer: settings.oidc.issuer,
      client_id: settings.oidc.client_id,
      client_secret_set: Boolean(settings.oidc.client_secret),
      scopes: settings.oidc.scopes,
      button_label: settings.oidc.button_label,
      admin_group: settings.oidc.admin_group,
      auto_register: settings.oidc.auto_register,
      allow_email_link: settings.oidc.allow_email_link,
      redirect_uri: oidcCallbackUri(publicOrigin),
    },
  };
}

export async function adminGetSettings(ctx: CloudServiceContext, publicOrigin: string): Promise<PublicCloudSettings> {
  const settings = await getSettings(ctx.db);
  return formatPublicSettings(settings, publicOrigin);
}

export async function adminUpdateSettings(
  ctx: CloudServiceContext,
  input: {
    publicOrigin: string;
    site?: Record<string, unknown>;
    oidc?: Record<string, unknown>;
  },
): Promise<PublicCloudSettings> {
  const appSecret = requireAppSecret(ctx.config);
  const now = ctx.now();
  const current = await getSettings(ctx.db);

  if (input.site) {
    const nextSite = { ...current.site };
    if (input.site.name !== undefined) {
      if (typeof input.site.name !== 'string' || !input.site.name.trim() || input.site.name.trim().length > 64) {
        throw new CloudError(400, 'invalid_site_name', 'site.name must be 1..64 characters');
      }
      nextSite.name = input.site.name.trim();
    }
    await putSetting(ctx.db, 'site', nextSite, now);
  }

  if (input.oidc) {
    const x = input.oidc;
    const nextOidc = { ...current.oidc };
    if (x.enabled !== undefined) nextOidc.enabled = Boolean(x.enabled);
    if (x.issuer !== undefined) nextOidc.issuer = String(x.issuer ?? '').trim();
    if (x.client_id !== undefined) nextOidc.client_id = String(x.client_id ?? '').trim();
    if (typeof x.client_secret === 'string' && x.client_secret.length > 0) {
      nextOidc.client_secret = await encryptSecret(appSecret, x.client_secret);
    } else if (x.client_secret === null) {
      nextOidc.client_secret = '';
    }
    if (x.scopes !== undefined) {
      nextOidc.scopes = String(x.scopes ?? '').trim() || 'openid profile email';
    }
    if (x.button_label !== undefined) {
      nextOidc.button_label =
        String(x.button_label ?? '')
          .trim()
          .slice(0, 64) || 'SSO';
    }
    if (x.admin_group !== undefined) {
      nextOidc.admin_group = String(x.admin_group ?? '')
        .trim()
        .slice(0, 128);
    }
    if (x.auto_register !== undefined) {
      nextOidc.auto_register = Boolean(x.auto_register);
    }
    if (x.allow_email_link !== undefined) {
      nextOidc.allow_email_link = Boolean(x.allow_email_link);
    }

    if (nextOidc.issuer) {
      assertSafeOutboundUrl(nextOidc.issuer, {
        allowLoopbackHttp: Boolean(ctx.config.allowLoopbackOidc),
        rejectQueryOrFragment: true,
        errorCode: 'invalid_oidc_issuer',
        status: 400,
        label: 'OIDC issuer',
      });
    }
    if (!nextOidc.scopes.split(/\s+/).includes('openid')) {
      throw new CloudError(400, 'invalid_oidc_scopes', 'scopes must include openid');
    }
    if (nextOidc.enabled && (!nextOidc.issuer || !nextOidc.client_id)) {
      throw new CloudError(400, 'invalid_oidc_config', 'issuer and client_id are required to enable OIDC');
    }

    await putSetting(ctx.db, 'oidc', nextOidc, now);
    if (nextOidc.issuer !== current.oidc.issuer) {
      clearOidcCaches();
    }
  }

  return formatPublicSettings(await getSettings(ctx.db), input.publicOrigin);
}

export async function adminTestOidcDiscovery(
  ctx: CloudServiceContext,
  rawIssuer: unknown,
): Promise<{ ok: true; discovery: OidcDiscoveryDocument } | { ok: false; error: string }> {
  if (typeof rawIssuer !== 'string' || !rawIssuer.trim() || rawIssuer.trim().length > 512) {
    throw new CloudError(400, 'invalid_issuer', 'issuer is required');
  }
  const allowLoopbackHttp = Boolean(ctx.config.allowLoopbackOidc);
  assertSafeOutboundUrl(rawIssuer.trim(), {
    allowLoopbackHttp,
    rejectQueryOrFragment: true,
    errorCode: 'invalid_oidc_issuer',
    status: 400,
    label: 'OIDC issuer',
  });
  try {
    const discovery = await discoverOidc(rawIssuer.trim(), ctx.fetchImpl, ctx.now(), true, { allowLoopbackHttp });
    return { ok: true, discovery };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
