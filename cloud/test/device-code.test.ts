import { afterEach, describe, expect, test } from 'bun:test';
import { pollDeviceCodeLogin, resolveDeviceCodeLogin, sendEmailOtp, startDeviceCodeLogin, verifyEmailOtp } from '../src/core/auth';
import { createTestHarness, type TestHarness } from './helpers';

let harness: TestHarness | null = null;

afterEach(() => {
  harness?.close();
  harness = null;
});

async function createAccount(h: TestHarness, email = 'cli-user@example.com') {
  await sendEmailOtp(h.ctx, { email, callerKey: '198.51.100.5' });
  return verifyEmailOtp(h.ctx, { email, code: h.emails.at(-1)!.code });
}

describe('Headless CLI device-code login flow', () => {
  test('full flow: start -> pending -> approve -> single-use poll consumes code', async () => {
    harness = await createTestHarness({
      config: { deviceCodePollIntervalMs: 1_000, deviceCodeTtlMs: 120_000 },
    });
    const { ctx, clock, db } = harness;
    const webAuth = await createAccount(harness);

    const started = await startDeviceCodeLogin(ctx, {
      clientName: 'linux-box-cli',
      deviceClass: 'desktop',
      callerKey: '198.51.100.10',
    });
    expect(started.userCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(started.deviceCode.length).toBeGreaterThan(20);

    // Ensure plaintext deviceCode is NOT stored in SQLite.
    const row = await db.first<{ device_code_hash: string }>('SELECT device_code_hash FROM device_codes WHERE user_code = ?', [
      started.userCode,
    ]);
    expect(row).not.toBeNull();
    expect(row!.device_code_hash).not.toBe(started.deviceCode);

    // Poll before approval -> authorization_pending.
    await expect(pollDeviceCodeLogin(ctx, { deviceCode: started.deviceCode })).rejects.toMatchObject({
      status: 400,
      code: 'authorization_pending',
    });

    // Polling faster than interval triggers slow_down (429).
    clock.advance(200);
    await expect(pollDeviceCodeLogin(ctx, { deviceCode: started.deviceCode })).rejects.toMatchObject({
      status: 429,
      code: 'slow_down',
    });

    // Approve via authenticated account session (accepting unhyphenated lowercase input too).
    const approved = await resolveDeviceCodeLogin(ctx, {
      userCode: started.userCode.replace('-', '').toLowerCase(),
      accountId: webAuth.account.id,
      approve: true,
    });
    expect(approved.status).toBe('approved');

    // Poll now succeeds and issues a session.
    clock.advance(1_500);
    const cliSession = await pollDeviceCodeLogin(ctx, { deviceCode: started.deviceCode });
    expect(cliSession.account.id).toBe(webAuth.account.id);
    expect(cliSession.session.authMethod).toBe('device_code');
    expect(cliSession.setCookie).toContain('HttpOnly');
    expect(cliSession.setCookie).toContain('Secure');

    // Second poll with same deviceCode is rejected (single-use).
    await expect(pollDeviceCodeLogin(ctx, { deviceCode: started.deviceCode })).rejects.toMatchObject({
      status: 410,
      code: 'device_code_already_used',
    });
  });

  test('handles denial, TTL expiry, and poll rate limits', async () => {
    harness = await createTestHarness({
      config: {
        deviceCodeTtlMs: 30_000,
        deviceCodePollIntervalMs: 500,
        rateLimits: {
          deviceCodePollPerCode: { limit: 3, windowMs: 60_000 },
        },
      },
    });
    const { ctx, clock } = harness;
    const webAuth = await createAccount(harness);

    // Denial path
    const deniedFlow = await startDeviceCodeLogin(ctx, {
      clientName: 'untrusted-cli',
      callerKey: '198.51.100.11',
    });
    await resolveDeviceCodeLogin(ctx, {
      userCode: deniedFlow.userCode,
      accountId: webAuth.account.id,
      approve: false,
    });
    await expect(pollDeviceCodeLogin(ctx, { deviceCode: deniedFlow.deviceCode })).rejects.toMatchObject({
      status: 403,
      code: 'access_denied',
    });

    // Rate-limit path
    const rateFlow = await startDeviceCodeLogin(ctx, {
      clientName: 'noisy-cli',
      callerKey: '198.51.100.11',
    });
    for (let i = 0; i < 3; i++) {
      clock.advance(1_000);
      await expect(pollDeviceCodeLogin(ctx, { deviceCode: rateFlow.deviceCode })).rejects.toMatchObject({
        code: 'authorization_pending',
      });
    }
    clock.advance(1_000);
    await expect(pollDeviceCodeLogin(ctx, { deviceCode: rateFlow.deviceCode })).rejects.toMatchObject({
      status: 429,
      code: 'slow_down',
    });

    // Expiry path
    clock.advance(35_000);
    await expect(
      resolveDeviceCodeLogin(ctx, {
        userCode: rateFlow.userCode,
        accountId: webAuth.account.id,
        approve: true,
      }),
    ).rejects.toMatchObject({
      status: 410,
      code: 'expired_token',
    });
  });
});
