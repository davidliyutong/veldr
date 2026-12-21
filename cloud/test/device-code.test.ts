import { afterEach, describe, expect, test } from 'bun:test';
import { pollDeviceCodeLogin, resolveDeviceCodeLogin, startDeviceCodeLogin } from '../src/core/auth';
import { createCloudClient, createTestHarness, createTestUser, type TestHarness } from './helpers';

let harness: TestHarness | null = null;

afterEach(() => {
  harness?.close();
  harness = null;
});

describe('Headless Hub/CLI device-code login flow (/api/device-code/*)', () => {
  test('full HTTP flow: start -> pending (400) -> slow_down (400) -> GET info -> approve (204) -> single-use poll (200)', async () => {
    harness = await createTestHarness({
      config: { deviceCodePollIntervalMs: 1_000, deviceCodeTtlMs: 120_000 },
    });
    const { ctx, clock, db } = harness;
    const api = createCloudClient(ctx);
    const webAuth = await createTestUser(harness, { username: 'cliuser', email: 'cli@example.com' });

    const startRes = await api.startDeviceCode(
      { client_name: 'linux-box-hub', device_class: 'desktop' },
      { headers: { 'CF-Connecting-IP': '198.51.100.10' } },
    );
    expect(startRes.status).toBe(200);
    const started = (await startRes.json()) as {
      device_code: string;
      user_code: string;
      verification_url: string;
      verification_url_complete: string;
      interval: number;
      expires_in: number;
    };
    expect(started.user_code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(started.device_code.length).toBeGreaterThan(20);
    expect(started.verification_url).toBe('https://cloud.example.test/device');
    expect(started.verification_url_complete).toBe(`https://cloud.example.test/device?code=${started.user_code}`);

    // Plaintext device_code is NEVER stored in D1.
    const row = await db.first<{ device_code_hash: string }>('SELECT device_code_hash FROM device_codes WHERE user_code = ?', [
      started.user_code,
    ]);
    expect(row).not.toBeNull();
    expect(row!.device_code_hash).not.toBe(started.device_code);

    // Poll before approval -> 400 authorization_pending.
    const pendingRes = await api.pollDeviceCode(started.device_code);
    expect(pendingRes.status).toBe(400);
    expect(await pendingRes.json()).toMatchObject({ error: 'authorization_pending' });

    // Polling faster than interval -> 400 slow_down.
    clock.advance(200);
    const slowRes = await api.pollDeviceCode(started.device_code);
    expect(slowRes.status).toBe(400);
    expect(await slowRes.json()).toMatchObject({ error: 'slow_down' });

    // Unauthenticated GET info fails with 401.
    expect((await api.get(`/api/device-code/${started.user_code}`)).status).toBe(401);

    // Authenticated GET info returns request details (accepting unhyphenated lowercase too).
    const infoRes = await api.get(`/api/device-code/${started.user_code.replace('-', '').toLowerCase()}`, { token: webAuth.token });
    expect(infoRes.status).toBe(200);
    expect(await infoRes.json()).toMatchObject({
      user_code: started.user_code,
      client_name: 'linux-box-hub',
      device_class: 'desktop',
      status: 'pending',
    });

    // Approve returns 204.
    expect((await api.post(`/api/device-code/${started.user_code}/approve`, { token: webAuth.token })).status).toBe(204);

    // Poll now succeeds with 200 { token, user, session }.
    clock.advance(1_500);
    const pollOk = await api.pollDeviceCode(started.device_code);
    expect(pollOk.status).toBe(200);
    const cliSession = (await pollOk.json()) as {
      token: string;
      user: { id: string; username: string };
      session: { kind: string; name: string };
    };
    expect(cliSession.user.id).toBe(webAuth.user.id);
    expect(cliSession.session.kind).toBe('cli');
    expect(cliSession.session.name).toBe('linux-box-hub');

    // Returned bearer token authenticates /api/auth/me.
    expect((await api.me({ token: cliSession.token })).status).toBe(200);

    // Second poll with same device_code is rejected (single-use -> 400 expired_token).
    const replayRes = await api.pollDeviceCode(started.device_code);
    expect(replayRes.status).toBe(400);
    expect(await replayRes.json()).toMatchObject({ error: 'expired_token' });
  });

  test('handles denial (400 access_denied), TTL expiry (400 expired_token), rate limits, and concurrent poll race', async () => {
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
    const api = createCloudClient(ctx);
    const webAuth = await createTestUser(harness, { username: 'cliuser2', email: 'cli2@example.com' });

    // Denial path
    const deniedFlow = await startDeviceCodeLogin(ctx, {
      clientName: 'untrusted-cli',
      callerKey: '198.51.100.11',
      publicOrigin: 'https://cloud.example.test',
    });
    expect((await api.post(`/api/device-code/${deniedFlow.user_code}/deny`, { token: webAuth.token })).status).toBe(204);

    await expect(pollDeviceCodeLogin(ctx, { deviceCode: deniedFlow.device_code })).rejects.toMatchObject({
      status: 400,
      code: 'access_denied',
    });

    // Rate-limit path
    const rateFlow = await startDeviceCodeLogin(ctx, {
      clientName: 'noisy-cli',
      callerKey: '198.51.100.11',
      publicOrigin: 'https://cloud.example.test',
    });
    for (let i = 0; i < 3; i++) {
      clock.advance(1_000);
      await expect(pollDeviceCodeLogin(ctx, { deviceCode: rateFlow.device_code })).rejects.toMatchObject({
        status: 400,
        code: 'authorization_pending',
      });
    }
    clock.advance(1_000);
    await expect(pollDeviceCodeLogin(ctx, { deviceCode: rateFlow.device_code })).rejects.toMatchObject({
      status: 400,
      code: 'slow_down',
    });

    // Expiry path
    clock.advance(35_000);
    await expect(
      resolveDeviceCodeLogin(ctx, {
        userCode: rateFlow.user_code,
        userId: webAuth.user.id,
        approve: true,
      }),
    ).rejects.toMatchObject({
      status: 410,
      code: 'expired_token',
    });

    // Concurrent poll race on approved code allows exactly ONE winner
    const raceFlow = await startDeviceCodeLogin(ctx, {
      clientName: 'race-cli',
      callerKey: '198.51.100.12',
      publicOrigin: 'https://cloud.example.test',
    });
    await resolveDeviceCodeLogin(ctx, { userCode: raceFlow.user_code, userId: webAuth.user.id, approve: true });
    const outcomes = await Promise.allSettled(
      Array.from({ length: 3 }, () => pollDeviceCodeLogin(ctx, { deviceCode: raceFlow.device_code })),
    );
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((o) => o.status === 'rejected')).toHaveLength(2);
  });
});
