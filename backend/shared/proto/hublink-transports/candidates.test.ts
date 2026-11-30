import { describe, expect, test } from 'bun:test';

import { CandidateExhaustedError, CandidateManager, type CandidateEndpoint } from './candidates.ts';
import { MIN_MAX_MESSAGE, type Lane, type Transport } from './transport.ts';

function fakeTransport(kind: Transport['kind']): Transport {
  const lane: Lane = {
    send: () => true,
    onDrain: () => {},
    onMessage: () => {},
  };
  return {
    kind,
    maxMessage: MIN_MAX_MESSAGE,
    lanes: { control: lane, events: lane, bulk: lane },
    close: () => {},
    onClose: () => {},
  };
}

describe('CandidateManager', () => {
  test('orders direct endpoints (LAN -> VPN -> public -> SSH) strictly before cloud rtc', () => {
    const candidates: CandidateEndpoint[] = [
      { id: 'cloud-1', kind: 'rtc', hubId: 'hub-1', priority: 0 }, // even with priority 0, rtc comes AFTER direct!
      { id: 'pub-wss', kind: 'wss', url: 'wss://hub.example/hublink', scope: 'public', tls: { mode: 'system' } },
      { id: 'ssh-1', kind: 'ssh', target: 'dev@box' },
      { id: 'vpn-wss', kind: 'wss', url: 'wss://100.64.0.1:8443/hublink', scope: 'vpn', tls: { mode: 'system' } },
      { id: 'lan-wss', kind: 'wss', url: 'wss://192.168.1.5:8443/hublink', scope: 'lan', tls: { mode: 'system' } },
      { id: 'pinned-first', kind: 'wss', url: 'wss://10.0.0.2:8443/hublink', scope: 'vpn', priority: 1, tls: { mode: 'system' } },
    ];

    const mgr = new CandidateManager(candidates);
    expect(mgr.orderedCandidates().map((c) => c.id)).toEqual([
      'pinned-first', // explicit priority 1 within direct tier
      'lan-wss',
      'vpn-wss',
      'pub-wss',
      'ssh-1',
      'cloud-1', // cloud rtc always last
    ]);
  });

  test('tries saved direct endpoints first and falls back to cloud rtc on failure', async () => {
    let now = 1_000_000;
    const mgr = new CandidateManager(
      [
        { id: 'rtc', kind: 'rtc', hubId: 'hub-a' },
        { id: 'lan', kind: 'wss', url: 'wss://192.168.1.10:8443/hublink', scope: 'lan', tls: { mode: 'system' } },
        { id: 'vpn', kind: 'wss', url: 'wss://100.64.0.2:8443/hublink', scope: 'vpn', tls: { mode: 'system' } },
      ],
      { now: () => now, initialCooldownMs: 5_000 },
    );

    const dialed: string[] = [];
    const res = await mgr.connect(async (cand) => {
      dialed.push(cand.id);
      if (cand.kind === 'wss') {
        throw new Error(`${cand.id} unreachable`);
      }
      return fakeTransport('rtc');
    });

    expect(dialed).toEqual(['lan', 'vpn', 'rtc']);
    expect(res.candidate.id).toBe('rtc');
    expect(res.transport.kind).toBe('rtc');
    expect(res.attempts.map((a) => [a.candidateId, a.outcome])).toEqual([
      ['lan', 'failed'],
      ['vpn', 'failed'],
      ['rtc', 'connected'],
    ]);

    // Failed direct endpoints are now in cooldown; next connect skips them and goes straight to rtc.
    dialed.length = 0;
    const res2 = await mgr.connect(async (cand) => {
      dialed.push(cand.id);
      return fakeTransport(cand.kind);
    });
    expect(dialed).toEqual(['rtc']);
    expect(res2.attempts.map((a) => [a.candidateId, a.outcome, a.reason])).toEqual([
      ['lan', 'skipped', 'cooldown'],
      ['vpn', 'skipped', 'cooldown'],
      ['rtc', 'connected', undefined],
    ]);

    // Once cooldown expires, direct endpoint is tried again and resets health upon success.
    now += 5_000;
    dialed.length = 0;
    const res3 = await mgr.connect(async (cand) => {
      dialed.push(cand.id);
      return fakeTransport(cand.kind);
    });
    expect(dialed).toEqual(['lan']);
    expect(res3.candidate.id).toBe('lan');
    expect(mgr.getHealth('lan')?.consecutiveFailures).toBe(0);
    expect(mgr.getHealth('lan')?.cooldownUntil).toBe(0);
  });

  test('bounds total fallback attempts per round with maxFallbackAttempts', async () => {
    const candidates: CandidateEndpoint[] = Array.from({ length: 6 }, (_, i) => ({
      id: `wss-${i}`,
      kind: 'wss' as const,
      url: `wss://10.0.0.${i + 1}:8443/hublink`,
      priority: i,
      tls: { mode: 'system' as const },
    }));

    const mgr = new CandidateManager(candidates, { maxFallbackAttempts: 3, initialCooldownMs: 1_000 });
    const dialed: string[] = [];

    let caught: unknown;
    try {
      await mgr.connect(async (c) => {
        dialed.push(c.id);
        throw new Error('refused');
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(CandidateExhaustedError);
    const err = caught as CandidateExhaustedError;
    expect(dialed).toEqual(['wss-0', 'wss-1', 'wss-2']);
    expect(err.attempts.filter((a) => a.outcome === 'failed').length).toBe(3);
    expect(err.attempts.filter((a) => a.outcome === 'skipped' && a.reason === 'max_fallback_attempts').length).toBe(3);
  });

  test('enforces exponential backoff cooldown and cloud signaling fallback window cap', async () => {
    let now = 10_000;
    const mgr = new CandidateManager(
      [
        { id: 'lan', kind: 'wss', url: 'wss://192.168.1.9:8443/hublink', scope: 'lan', tls: { mode: 'system' } },
        { id: 'cloud', kind: 'rtc', hubId: 'hub-b' },
      ],
      {
        now: () => now,
        initialCooldownMs: 5_000,
        maxCooldownMs: 20_000,
        cooldownMultiplier: 2,
        maxCloudFallbacks: 2,
        cloudFallbackWindowMs: 60_000,
      },
    );

    const failAll = async () => {
      throw new Error('down');
    };

    // Round 1 (t=10s): lan fails (cd=5s -> 15s), cloud fails #1 (cd=5s -> 15s).
    await expect(mgr.connect(failAll)).rejects.toBeInstanceOf(CandidateExhaustedError);
    expect(mgr.getHealth('lan')?.cooldownUntil).toBe(15_000);
    expect(mgr.getHealth('cloud')?.cooldownUntil).toBe(15_000);

    // Round 2 (t=15s): lan fails #2 (cd=10s -> 25s), cloud fails #2 (cd=10s -> 25s).
    now = 15_000;
    await expect(mgr.connect(failAll)).rejects.toBeInstanceOf(CandidateExhaustedError);
    expect(mgr.getHealth('lan')?.cooldownUntil).toBe(25_000);
    expect(mgr.getHealth('cloud')?.cooldownUntil).toBe(25_000);

    // Round 3 (t=25s): lan fails #3 (cd=20s -> 45s), cloud hits maxCloudFallbacks (2/60s)!
    now = 25_000;
    let err3!: CandidateExhaustedError;
    try {
      await mgr.connect(failAll);
    } catch (e) {
      err3 = e as CandidateExhaustedError;
    }
    expect(err3).toBeInstanceOf(CandidateExhaustedError);
    expect(mgr.getHealth('lan')?.cooldownUntil).toBe(45_000); // capped at maxCooldownMs=20s
    const cloudAttempt = err3.attempts.find((a) => a.candidateId === 'cloud');
    expect(cloudAttempt).toMatchObject({ outcome: 'skipped', reason: 'cloud_fallback_limit', cooldownUntil: 70_000 });

    // Round 4 (t=70s): oldest cloud fallback (t=10s) aged out of 60s window -> cloud eligible again!
    now = 70_000;
    const dialed: string[] = [];
    const ok = await mgr.connect(async (c) => {
      dialed.push(c.id);
      if (c.id === 'lan') throw new Error('still down');
      return fakeTransport('rtc');
    });
    expect(dialed).toEqual(['lan', 'cloud']);
    expect(ok.candidate.id).toBe('cloud');
  });

  test('times out hung direct endpoint and falls back cleanly', async () => {
    const mgr = new CandidateManager(
      [
        { id: 'hung-lan', kind: 'wss', url: 'wss://192.168.1.20:8443/hublink', scope: 'lan', tls: { mode: 'system' } },
        { id: 'cloud', kind: 'rtc', hubId: 'hub-c' },
      ],
      { attemptTimeoutMs: 30 },
    );

    let abortedFirst = false;
    const res = await mgr.connect(async (cand, signal) => {
      if (cand.id === 'hung-lan') {
        return new Promise<Transport>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            abortedFirst = true;
            reject(new Error('aborted'));
          });
        });
      }
      return fakeTransport('rtc');
    });

    expect(abortedFirst).toBe(true);
    expect(res.candidate.id).toBe('cloud');
    expect(res.attempts[0]).toMatchObject({ candidateId: 'hung-lan', outcome: 'failed' });
  });
});
