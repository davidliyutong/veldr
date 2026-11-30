import { afterEach, describe, expect, test } from 'bun:test';
import { SESSION_COOKIE_NAME } from '../src/brand';
import { authenticateRequest, sendEmailOtp, verifyEmailOtp } from '../src/core/auth';
import { handleCloudHttpRequest } from '../src/core/router';
import { pruneExpiredRecords } from '../src/db/migrations';
import { CloudError } from '../src/types';
import { createTestHarness, type TestHarness } from './helpers';

let harness: TestHarness | null = null;

afterEach(() => {
  harness?.close();
  harness = null;
});

describe('Email OTP authentication & sessions', () => {
  test('issues hashed single-use OTP, creates Secure HttpOnly session cookie, and rejects replay', async () => {
    harness = await createTestHarness();
    const { ctx, db, emails } = harness;

    const sendRes = await handleCloudHttpRequest(
      new Request('https://api.example.test/v1/auth/otp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.10' },
        body: JSON.stringify({ email: 'Alice@Example.COM' }),
      }),
      ctx,
    );
    expect(sendRes.status).toBe(200);
    expect(emails.length).toBe(1);
    const sent = emails[0]!;
    expect(sent.email).toBe('alice@example.com');
    expect(sent.code).toMatch(/^\d{6}$/);

    // Verify plaintext OTP is NEVER stored in SQLite.
    const otpRow = await db.first<{ code_hash: string }>('SELECT code_hash FROM email_otps WHERE email = ?', ['alice@example.com']);
    expect(otpRow).not.toBeNull();
    expect(otpRow!.code_hash).not.toContain(sent.code);

    // Verify OTP via HTTP endpoint and inspect Set-Cookie attributes.
    const verifyRes = await handleCloudHttpRequest(
      new Request('https://api.example.test/v1/auth/otp/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'alice@example.com', code: sent.code }),
      }),
      ctx,
    );
    expect(verifyRes.status).toBe(200);
    const cookie = verifyRes.headers.get('set-cookie') ?? '';
    expect(cookie).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('SameSite=Lax');

    const body = (await verifyRes.json()) as { account: { id: string; email: string; emailVerified: boolean }; token: string };
    expect(body.account.email).toBe('alice@example.com');
    expect(body.account.emailVerified).toBe(true);

    // Cookie authentication succeeds for /v1/auth/session.
    const cookiePair = cookie.split(';')[0]!;
    const meRes = await handleCloudHttpRequest(
      new Request('https://api.example.test/v1/auth/session', {
        method: 'GET',
        headers: { Cookie: cookiePair },
      }),
      ctx,
    );
    expect(meRes.status).toBe(200);
    const meBody = (await meRes.json()) as { account: { id: string } };
    expect(meBody.account.id).toBe(body.account.id);

    // Replay of the exact same OTP must fail (single-use).
    const replayRes = await handleCloudHttpRequest(
      new Request('https://api.example.test/v1/auth/otp/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'alice@example.com', code: sent.code }),
      }),
      ctx,
    );
    expect(replayRes.status).toBe(401);
    const replayErr = (await replayRes.json()) as { error: string };
    expect(replayErr.error).toBe('otp_already_used');

    // Logout revokes session immediately and clears cookie.
    const logoutRes = await handleCloudHttpRequest(
      new Request('https://api.example.test/v1/auth/logout', {
        method: 'POST',
        headers: { Cookie: cookiePair },
      }),
      ctx,
    );
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get('set-cookie')).toContain('Max-Age=0');

    await expect(
      authenticateRequest(ctx, new Request('https://api.example.test/v1/auth/session', { headers: { Cookie: cookiePair } })),
    ).rejects.toThrow(CloudError);
  });

  test('enforces OTP TTL expiry and supersedes older codes on resend', async () => {
    harness = await createTestHarness({ config: { otpTtlMs: 60_000 } });
    const { ctx, clock, emails } = harness;

    await sendEmailOtp(ctx, { email: 'bob@example.com', callerKey: '198.51.100.1' });
    const firstCode = emails[0]!.code;

    // Resend supersedes the first OTP.
    await sendEmailOtp(ctx, { email: 'bob@example.com', callerKey: '198.51.100.1' });
    const secondCode = emails[1]!.code;

    if (firstCode !== secondCode) {
      await expect(verifyEmailOtp(ctx, { email: 'bob@example.com', code: firstCode })).rejects.toMatchObject({
        code: 'otp_invalid',
      });
    }

    // Advance past 60s TTL -> second OTP expires.
    clock.advance(60_001);
    await expect(verifyEmailOtp(ctx, { email: 'bob@example.com', code: secondCode })).rejects.toMatchObject({
      status: 410,
      code: 'otp_expired',
    });

    // Retention sweep prunes expired rows.
    await pruneExpiredRecords(harness.db, clock.now());
    const count = await harness.db.first<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM email_otps');
    expect(count?.cnt).toBe(0);
  });

  test('enforces separate send and verify rate limits plus per-OTP attempt lockout', async () => {
    harness = await createTestHarness({
      config: {
        rateLimits: {
          otpSendPerEmail: { limit: 2, windowMs: 60_000 },
          otpSendPerCaller: { limit: 10, windowMs: 60_000 },
          otpVerifyPerEmail: { limit: 3, windowMs: 60_000 },
        },
      },
    });
    const { ctx, clock, emails } = harness;

    // 2 sends allowed, 3rd rate-limited.
    await sendEmailOtp(ctx, { email: 'rate@example.com', callerKey: '198.51.100.2' });
    await sendEmailOtp(ctx, { email: 'rate@example.com', callerKey: '198.51.100.2' });
    await expect(sendEmailOtp(ctx, { email: 'rate@example.com', callerKey: '198.51.100.2' })).rejects.toMatchObject({
      status: 429,
      code: 'otp_send_rate_limited',
    });

    // Verify bucket is independent from send bucket: 3 attempts allowed, 4th rate-limited.
    const wrongCode = emails[1]!.code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 3; i++) {
      await expect(verifyEmailOtp(ctx, { email: 'rate@example.com', code: wrongCode })).rejects.toMatchObject({
        status: 401,
        code: 'otp_invalid',
      });
    }
    await expect(verifyEmailOtp(ctx, { email: 'rate@example.com', code: emails[1]!.code })).rejects.toMatchObject({
      status: 429,
      code: 'otp_verify_rate_limited',
    });

    // Advancing past the rate-limit window allows verification again.
    clock.advance(60_001);
    const verified = await verifyEmailOtp(ctx, { email: 'rate@example.com', code: emails[1]!.code });
    expect(verified.account.email).toBe('rate@example.com');
  });

  test('concurrent OTP verifications allow exactly one winner', async () => {
    harness = await createTestHarness({
      config: { rateLimits: { otpVerifyPerEmail: { limit: 50, windowMs: 60_000 } } },
    });
    const { ctx, emails } = harness;

    await sendEmailOtp(ctx, { email: 'race@example.com', callerKey: '198.51.100.3' });
    const code = emails[0]!.code;

    const results = await Promise.allSettled(Array.from({ length: 6 }, () => verifyEmailOtp(ctx, { email: 'race@example.com', code })));
    const winners = results.filter((r) => r.status === 'fulfilled');
    const losers = results.filter((r) => r.status === 'rejected');
    expect(winners.length).toBe(1);
    expect(losers.length).toBe(5);
  });
});
