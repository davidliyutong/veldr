import { afterEach, describe, expect, test } from 'bun:test';
import { CLOUD_VERSION, NAME, SESSION_COOKIE_NAME } from '../src/brand';
import { totpCode } from '../src/core/totp';
import { pruneExpiredRecords } from '../src/db/migrations';
import { handleWorkerFetch, handleWorkerScheduled } from '../src/worker';
import {
  buildCloudRequest,
  cloudRequest,
  createCloudClient,
  createMockWorkerEnv,
  createTestHarness,
  createTestUser,
  type TestHarness,
} from './helpers';

let harness: TestHarness | null = null;

afterEach(() => {
  harness?.close();
  harness = null;
});

describe('Health, Info, Bootstrap Setup, Password Auth, TOTP MFA & Sessions', () => {
  test('serves /health and /api/info, rejects legacy /v1/auth/otp/*, and enforces APP_SECRET', async () => {
    harness = await createTestHarness({
      config: { publicUrl: 'https://cloud.example.test' },
    });
    const { ctx } = harness;
    const api = createCloudClient(ctx);

    const health = await api.get('/health');
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      ok: true,
      service: `${NAME}-cloud`,
      version: CLOUD_VERSION,
    });

    const info = await api.get('/api/info');
    expect(info.status).toBe(200);
    expect(await info.json()).toMatchObject({
      version: CLOUD_VERSION,
      setup_required: true,
      oidc_enabled: false,
      oidc_button_label: 'SSO',
      public_url: 'https://cloud.example.test',
      vapid_public_key: ctx.config.vapid!.publicKey,
    });

    // Legacy Email OTP routes are completely removed.
    const otpSend = await api.post('/v1/auth/otp/send', { json: { email: 'a@example.com' } });
    expect(otpSend.status).toBe(404);
    expect((await otpSend.json()) as { error: string }).toMatchObject({ error: 'not_found' });

    const otpVerify = await api.post('/v1/auth/otp/verify', { json: { email: 'a@example.com', code: '123456' } });
    expect(otpVerify.status).toBe(404);

    // Missing APP_SECRET fails cleanly with 503 not_configured on /api/*.
    const noSecretRes = await cloudRequest({ ...ctx, config: { ...ctx.config, appSecret: '' } }, '/api/info');
    expect(noSecretRes.status).toBe(503);
    expect(await noSecretRes.json()).toMatchObject({ error: 'not_configured' });
  });

  test('first-run /api/setup validates BOOTSTRAP_SECRET, sets HttpOnly cookie, and allows only one concurrent winner', async () => {
    harness = await createTestHarness({
      config: {
        cookieDomain: 'example.test',
        allowedOrigins: ['https://m.example.test'],
      },
    });
    const { ctx } = harness;
    const api = createCloudClient(ctx);

    // Wrong bootstrap secret -> 403
    const badSecret = await api.post('/api/setup', {
      json: { secret: 'wrong', username: 'rootadmin', password: 'strong-password-1' },
    });
    expect(badSecret.status).toBe(403);
    expect(await badSecret.json()).toMatchObject({ error: 'invalid_secret' });

    // Concurrent setup race -> exactly ONE 201 winner, rest get 409 setup_done or name_taken
    const race = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        api.post('/api/setup', {
          headers: { 'CF-Connecting-IP': `198.51.100.${i + 10}` },
          json: {
            secret: ctx.config.bootstrapSecret,
            username: `admin${i}`,
            password: 'strong-password-1',
            email: `admin${i}@example.com`,
          },
        }),
      ),
    );
    const created = race.filter((r) => r.status === 201);
    const rejected = race.filter((r) => r.status === 409);
    expect(created).toHaveLength(1);
    expect(rejected).toHaveLength(4);

    const winner = created[0]!;
    const setCookie = winner.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('Domain=example.test');

    // /api/info now reports setup_required: false
    const info = (await (await api.get('/api/info')).json()) as { setup_required: boolean };
    expect(info.setup_required).toBe(false);

    // Subsequent setup attempt -> 409 setup_done
    const again = await api.post('/api/setup', {
      json: { secret: ctx.config.bootstrapSecret, username: 'another', password: 'strong-password-1' },
    });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: 'setup_done' });
  });

  test('login by username or email (case-insensitive), password change revokes other sessions, and session management works', async () => {
    harness = await createTestHarness({
      config: { cookieDomain: 'example.test' },
    });
    const api = createCloudClient(harness.ctx);
    const { user } = await createTestUser(harness, {
      username: 'AliceDev',
      password: 'initial-password-123',
      email: 'Alice.Dev@Example.COM',
    });

    // Wrong password -> 401
    const badPw = await api.login('alicedev', 'wrong-password');
    expect(badPw.status).toBe(401);
    expect(await badPw.json()).toMatchObject({ error: 'invalid_credentials' });

    // Login by email (case-insensitive)
    const { res: login1, cookie: cookie1 } = await api.loginCookie('ALICE.DEV@example.com', 'initial-password-123', {
      headers: { 'User-Agent': 'Mozilla/5.0 Chrome/130.0 Mac OS X' },
    });
    const login1Body = (await login1.json()) as { user: { id: string; username: string; has_password: boolean }; mfa_required: boolean };
    expect(login1Body.user.id).toBe(user.id);
    expect(login1Body.user.has_password).toBe(true);
    expect(login1Body.mfa_required).toBe(false);

    // Second login by username
    const { cookie: cookie2 } = await api.loginCookie('alicedev', 'initial-password-123', {
      headers: { 'User-Agent': 'Mozilla/5.0 Firefox/130.0 Linux' },
    });

    // Session list shows current flag and client names
    const listRes = await api.get('/api/auth/sessions', { cookie: cookie2 });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { sessions: Array<{ id: string; name: string; current: boolean }> };
    expect(listed.sessions.length).toBeGreaterThanOrEqual(2);
    expect(listed.sessions.find((s) => s.current)?.name).toBe('Firefox on Linux');

    // Password change requires correct current_password and revokes OTHER sessions
    const badChange = await api.post('/api/auth/password', {
      cookie: cookie2,
      json: { current_password: 'nope', new_password: 'rotated-password-456' },
    });
    expect(badChange.status).toBe(401);

    const changeOk = await api.post('/api/auth/password', {
      cookie: cookie2,
      json: { current_password: 'initial-password-123', new_password: 'rotated-password-456' },
    });
    expect(changeOk.status).toBe(204);

    // cookie1 was revoked, cookie2 stays valid
    expect((await api.me({ cookie: cookie1 })).status).toBe(401);
    expect((await api.me({ cookie: cookie2 })).status).toBe(200);

    // Revoke-all signs out everywhere and clears cookie with matching Domain
    const revokeAll = await api.post('/api/auth/sessions/revoke-all', { cookie: cookie2 });
    expect(revokeAll.status).toBe(200);
    expect(await revokeAll.json()).toEqual({ ok: true, revoked: 1 });
    expect(revokeAll.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(revokeAll.headers.get('set-cookie')).toContain('Domain=example.test');

    expect((await api.me({ cookie: cookie2 })).status).toBe(401);
  });

  test('TOTP 2FA setup/enable/verify/5-failure lockout/disable & blocks mfa_pending sessions on protected APIs', async () => {
    harness = await createTestHarness();
    const { ctx, clock, db } = harness;
    const api = createCloudClient(ctx);
    const { user, token } = await createTestUser(harness, {
      username: 'mfauser',
      password: 'mfa-password-1234',
      role: 'admin',
    });

    // 1. Setup TOTP -> encrypted at rest in D1
    const setupRes = await api.setupTotp({ token });
    expect(setupRes.status).toBe(200);
    const { secret, otpauth_url } = (await setupRes.json()) as { secret: string; otpauth_url: string };
    expect(otpauth_url).toContain(`secret=${secret}`);

    const storedRow = await db.first<{ totp_secret: string }>('SELECT totp_secret FROM users WHERE id = ?', [user.id]);
    expect(storedRow!.totp_secret).toMatch(/^v1\./);
    expect(storedRow!.totp_secret).not.toContain(secret);

    // 2. Enable TOTP rejects wrong code and accepts valid TOTP code
    expect((await api.enableTotp({ token }, '000000')).status).toBe(400);

    const step = Math.floor(clock.now() / 30_000);
    const goodCode = await totpCode(secret, step);
    expect((await api.enableTotp({ token }, goodCode)).status).toBe(204);

    // 3. Login returns mfa_required: true and sets an mfa_pending session cookie
    const { res: loginRes, cookie: pendingCookie } = await api.loginCookie('mfauser', 'mfa-password-1234');
    const loginBody = (await loginRes.json()) as { mfa_required: boolean };
    expect(loginBody.mfa_required).toBe(true);

    // /api/auth/me works and reports mfa_pending: true
    const mePending = await api.me({ cookie: pendingCookie });
    expect(mePending.status).toBe(200);
    expect(await mePending.json()).toMatchObject({ mfa_pending: true });

    // Protected /api/* and /v1/* routes MUST reject mfa_pending with 401 mfa_required
    for (const [method, path] of [
      ['GET', '/api/auth/sessions'],
      ['GET', '/api/admin/users'],
      ['GET', '/v1/devices'],
      ['GET', '/v1/hubs'],
    ] as const) {
      const blocked = await api.request(path, { method, cookie: pendingCookie });
      expect(blocked.status).toBe(401);
      expect(await blocked.json()).toMatchObject({ error: 'mfa_required' });
    }

    // 4. 5 wrong MFA attempts delete the session and clear cookie!
    const wrongCode = goodCode === '111111' ? '222222' : '111111';
    for (let i = 0; i < 4; i++) {
      const fail = await api.submitMfa(pendingCookie, wrongCode);
      expect(fail.status).toBe(400);
      expect(await fail.json()).toMatchObject({ error: 'invalid_code' });
    }
    const fifthFail = await api.submitMfa(pendingCookie, wrongCode);
    expect(fifthFail.status).toBe(401);
    expect(fifthFail.headers.get('set-cookie')).toContain('Max-Age=0');

    // Session is deleted even if attacker now submits the right code
    expect((await api.submitMfa(pendingCookie, goodCode)).status).toBe(401);

    // 5. Fresh login + valid MFA code (step + 1 clock drift) unlocks full access
    const { cookie: cookie2 } = await api.loginCookie('mfauser', 'mfa-password-1234');
    const driftCode = await totpCode(secret, step + 1);
    expect((await api.submitMfa(cookie2, driftCode)).status).toBe(200);
    expect((await api.get('/v1/devices', { cookie: cookie2 })).status).toBe(200);

    // 6. Disable TOTP requires current_password (when password_hash is set) and a fresh TOTP step (> totp_last_step)
    const disableNoPw = await api.disableTotp({ cookie: cookie2 }, { code: goodCode });
    expect(disableNoPw.status).toBe(401);
    expect(await disableNoPw.json()).toMatchObject({ error: 'invalid_credentials' });

    // Replaying an older TOTP step (goodCode from `step`, while totp_last_step is `step + 1`) is rejected
    const disableReplay = await api.disableTotp({ cookie: cookie2 }, { code: goodCode, current_password: 'mfa-password-1234' });
    expect(disableReplay.status).toBe(400);
    expect(await disableReplay.json()).toMatchObject({ error: 'invalid_code' });

    // Advance into a fresh TOTP step -> disable succeeds with current_password + fresh code
    clock.advance(60_000);
    const freshDisableCode = await totpCode(secret, Math.floor(clock.now() / 30_000));
    const disableRes = await api.disableTotp({ cookie: cookie2 }, { code: freshDisableCode, current_password: 'mfa-password-1234' });
    expect(disableRes.status).toBe(204);

    // Logout deletes session and returns 204
    const logoutRes = await api.post('/api/auth/logout', { cookie: cookie2 });
    expect(logoutRes.status).toBe(204);
    expect(logoutRes.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  test('CORS preflight, Worker ASSETS fallback, and scheduled cron retention pruning', async () => {
    harness = await createTestHarness({
      config: {
        allowedOrigins: ['https://m.example.test'],
        sessionTtlMs: 60_000,
      },
    });
    const { ctx, clock, db } = harness;
    const api = createCloudClient(ctx);
    await createTestUser(harness, { username: 'pruneuser', password: 'password-1234' });

    // CORS preflight allows configured origin & includes PATCH
    const preflight = await api.request('/api/admin/users/u1', {
      method: 'OPTIONS',
      headers: { Origin: 'https://m.example.test' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://m.example.test');
    expect(preflight.headers.get('access-control-allow-credentials')).toBe('true');
    expect(preflight.headers.get('access-control-allow-methods')).toContain('PATCH');

    // Disallowed origin gets no ACAO header
    const badCors = await api.get('/api/info', { headers: { Origin: 'https://evil.example' } });
    expect(badCors.headers.get('access-control-allow-origin')).toBeNull();

    // Advance past session expiry -> Worker scheduled handler prunes expired rows
    clock.advance(120_000);
    const { env } = createMockWorkerEnv({
      sqlite: db,
      now: clock.now,
      extra: {
        ASSETS: {
          fetch: async () => new Response('<html>portal</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
        } as unknown as Fetcher,
      },
    });

    const spaRes = await handleWorkerFetch(buildCloudRequest('/settings'), env, { now: clock.now });
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain('portal');

    await handleWorkerScheduled(env, { now: clock.now });
    const remainingSessions = await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM sessions');
    expect(remainingSessions?.n).toBe(0);

    // Direct prune helper smoke check
    await pruneExpiredRecords(db, clock.now());
  });
});
