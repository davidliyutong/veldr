// The AI usage scheduler, its snapshot and the spend, with machines whose
// agents answer what each test gives them and a clock of the test's.
import { afterAll, expect, test } from 'bun:test';
import { statSync } from 'node:fs';
import { Fail, offline } from '../../../../backend/kernel/fail.ts';
import { waitFor } from '../../../../backend/kernel/testing.ts';
import { COST_FRESH } from '../cost.ts';
import { pace, windowIDs } from '../history.ts';
import type { Account, CostParams } from '../../protocol.ts';
import { PROVIDERS } from '../settings.ts';
import { hubDBFile } from '../store.ts';
import {
  acc,
  DAY,
  fakePricing,
  find,
  HOUR,
  MIN,
  removeTempDirs,
  report,
  T0,
  tempDir,
  testUsage,
  win,
} from '../../tests/fixtures/testing.ts';
import { DEFAULT_CADENCE, interval, MIN_REFRESH_GAP, POLL_CONCURRENCY, STALE_AFTER, Usage } from '../usage.ts';

afterAll(removeTempDirs);

test('interval', () => {
  const cases: [string, boolean, boolean, number][] = [
    ['manual', true, true, 0],
    ['1', false, false, MIN],
    ['15', true, false, 15 * MIN],
    ['60', false, false, HOUR],
    ['adaptive', true, true, 5 * MIN],
    ['adaptive', false, true, 10 * MIN],
    ['adaptive', false, false, 30 * MIN],
  ];
  for (const [mode, watching, working, want] of cases)
    expect([mode, interval(mode, watching, working, DEFAULT_CADENCE)]).toEqual([mode, want]);
});

test('a queued one-time read cannot cross replacement, revocation or a reconnect during local polling', async () => {
  const t = testUsage({ ready: ['local', 'box'] });
  const calls: boolean[] = [];
  let permitted = true;
  let reconnect = false;
  const ask = () =>
    t.u.refresh({
      machine: 'box',
      current: () => permitted,
    });
  t.f.limits = (machine, params) => {
    if (machine === 'local' && reconnect) {
      t.u.onMachine({ id: 'box', status: 'error' });
      t.u.onMachine({ id: 'box', status: 'ready' });
    }
    if (machine === 'box') calls.push(!!params.antigravityCli);
    return [];
  };
  ask();
  ask();
  await t.poll();
  ask();
  permitted = false;
  await t.poll();
  permitted = true;
  ask();
  reconnect = true;
  await t.poll();
  expect(calls).toEqual([true, false, false]);
});

test('cadence', async () => {
  const t = testUsage();
  expect(t.u.due()).toBe(true);
  await t.poll();
  t.clock.now += 29 * MIN;
  expect(t.u.due()).toBe(false);
  // A coding agent working: every 10 minutes.
  t.u.onAgent({ m: 'local', data: { terminal: 't1', agent_status: 'working' } });
  expect(t.u.due()).toBe(true);
  t.u.onAgent({ m: 'local', data: { terminal: 't1', agent_status: 'idle' } });
  expect(t.u.due()).toBe(false);
  // The panel open (GET ?watch=1): every 5 minutes.
  await t.poll();
  t.clock.now += 2 * MIN;
  t.u.watch();
  expect(t.u.due()).toBe(false);
  t.clock.now += 3 * MIN;
  t.u.watch();
  expect(t.u.due()).toBe(true);
  expect([t.snap().interval, t.snap().refresh]).toEqual([300, 'adaptive']);
  // The adaptive cadences are settings.
  t.st.set('usage.refreshOpen', '', 15);
  expect(() => t.st.set('usage.refreshOpen', '', 0.5)).toThrow();
  expect(t.snap().interval).toBe(900);
  // Manual: never by itself.
  t.st.set('usage.refresh', '', 'manual');
  t.clock.now += HOUR;
  expect(t.u.due()).toBe(false);
  // A machine that goes away takes its agents along.
  t.u.onAgent({ m: 'box', data: { terminal: 't2', agent_status: 'working' } });
  t.u.onMachine({ id: 'box', status: 'error' });
  expect(t.u.working.size).toBe(0);
});

test('a poll asks an account once, and lists every machine it is on', async () => {
  let skips: string[] | undefined;
  const t = testUsage({ ready: ['local', 'box'] });
  const shared = () =>
    acc({
      provider: 'claude',
      id: 'acc-1',
      email: 'a@example.com',
      status: 'ok',
      asOf: t.sec(),
      windows: [win('session', 40, t.sec() + 3600, 18000)],
    });
  t.f.limits = (m, o) => {
    if (m === 'box') {
      skips = o.skip;
      const out = [
        acc({ provider: 'codex', status: 'ok', asOf: t.sec(), windows: [win('weekly', 10)] }),
        acc({ provider: 'kimi', status: 'missing' }),
      ];
      return o.skip?.includes('claude:acc-1') ? [...out, acc({ provider: 'claude', id: 'acc-1', status: 'skipped' })] : [...out, shared()];
    }
    return [shared(), acc({ provider: 'codex', status: 'ok', asOf: t.sec(), windows: [win('weekly', 20)] })];
  };
  await t.poll();
  expect(skips).toContain('claude:acc-1');
  const s = t.snap();
  expect(s.accounts).toHaveLength(3);
  const a = find(s, 'claude:acc-1')!;
  expect([a.machines, a.windows[0]!.usedPct]).toEqual([['local', 'box'], 40]);
  // Accounts without an id stay apart per machine.
  expect([find(s, 'codex:@local'), find(s, 'codex:@box')].every(Boolean)).toBe(true);
  expect(s.machines.local!.status).toBe('ok');
  expect(t.sent.length).toBeGreaterThanOrEqual(2);
  // The pace of the session window: 4 h of 5 gone.
  expect(Math.trunc(a.windows[0]!.pace!.expectedPct)).toBe(80);
  expect(a.windows[0]!.pace!.beforeReset).toBeUndefined();
});

// Machines asked at the same time cannot skip what the others answer: an
// account the hub knows on several is read on one of them, where it was
// last read well; a machine where its token ended hands it to another for
// good, though skipped it shows no issue.
test('an account on several machines is read on one of them, on another for good once that one fails', async () => {
  const t = testUsage({ ready: ['local', 'a', 'b'] });
  const reads: string[] = [];
  let ended = '';
  t.f.limits = (m, o) => {
    if (m === 'local') return [];
    if (o.skip?.includes('claude:acc-1')) return [acc({ provider: 'claude', id: 'acc-1', status: 'skipped' })];
    reads.push(m);
    if (m === ended) return [acc({ provider: 'claude', id: 'acc-1', status: 'stale', code: 'token_expired' })];
    return [acc({ provider: 'claude', id: 'acc-1', status: 'ok', asOf: t.sec(), windows: [win('session', 40, t.sec() + 3600, 18000)] })];
  };
  await t.poll();
  expect(find(t.snap(), 'claude:acc-1')!.machines.toSorted()).toEqual(['a', 'b']);
  reads.length = 0;
  await t.poll();
  expect(reads).toHaveLength(1);
  const [reader] = reads;
  const other = reader === 'a' ? 'b' : 'a';
  // Its token ends there: read there once more, then on the other only.
  ended = reader!;
  for (const want of [[reader], [other], [other], [other]]) {
    reads.length = 0;
    await t.poll();
    expect(reads).toEqual(want);
  }
  const a = find(t.snap(), 'claude:acc-1')!;
  expect([a.status, a.machines.toSorted()]).toEqual(['ok', ['a', 'b']]);
});
test('an account on several machines is read on one of them, on another once that one fails', async () => {
  const t = testUsage({ ready: ['local', 'a', 'b'] });
  const reads: string[] = [];
  let down = '';
  t.f.limits = (m, o) => {
    if (m === 'local') return [];
    if (m === down) throw offline();
    if (o.skip?.includes('claude:acc-1')) return [acc({ provider: 'claude', id: 'acc-1', status: 'skipped' })];
    reads.push(m);
    return [acc({ provider: 'claude', id: 'acc-1', status: 'ok', asOf: t.sec(), windows: [win('session', 40, t.sec() + 3600, 18000)] })];
  };
  await t.poll();
  expect(find(t.snap(), 'claude:acc-1')!.machines.toSorted()).toEqual(['a', 'b']);
  reads.length = 0;
  await t.poll();
  expect(reads).toHaveLength(1);
  const [reader] = reads;
  const other = reader === 'a' ? 'b' : 'a';
  // The reader fails: this poll reads it nowhere, the next on the other.
  down = reader!;
  reads.length = 0;
  await t.poll();
  expect(reads).toEqual([]);
  await t.poll();
  expect(reads).toEqual([other]);
  expect(find(t.snap(), 'claude:acc-1')!.machines.toSorted()).toEqual(['a', 'b']);
});
test('an answer without numbers keeps the last good ones', async () => {
  let fail = false;
  const t = testUsage();
  t.f.limits = () =>
    fail
      ? [acc({ provider: 'claude', id: 'acc-1', status: 'error', code: 'rate_limited', retryAfter: 600 })]
      : [acc({ provider: 'claude', id: 'acc-1', plan: 'Max', status: 'ok', asOf: t.sec(), windows: [win('weekly', 55)] })];
  await t.poll();
  fail = true;
  t.clock.now += MIN;
  await t.poll();
  let a = find(t.snap(), 'claude:acc-1')!;
  expect([a.status, a.code, a.windows.length, a.windows[0]!.usedPct, a.plan, a.fetchedAt]).toEqual([
    'error',
    'rate_limited',
    1,
    55,
    'Max',
    T0,
  ]);
  // Retry-After: the account is skipped until then.
  let skip: string[] | undefined;
  t.f.limits = (_, o) => {
    skip = o.skip;
    return [];
  };
  await t.poll();
  expect(skip).toContain('claude:acc-1');
  // An offline machine: its poll fails with the agent's code.
  t.f.limits = () => {
    throw offline();
  };
  await t.poll();
  expect(t.snap().machines.local!.code).toBe('offline');
  a = find(t.snap(), 'claude:acc-1')!;
  expect(a).toBeDefined();
  // Accounts no machine reported for a week are forgotten.
  t.clock.now += 8 * DAY;
  t.f.limits = () => [];
  await t.poll();
  expect(t.snap().accounts).toHaveLength(0);
});

test('history', async () => {
  let pct = 10;
  const t = testUsage();
  t.f.limits = () => [
    acc({ provider: 'claude', id: 'acc-1', status: 'ok', asOf: t.sec(), windows: [win('weekly', pct, T0 + 3 * 86400, 7 * 86400)] }),
  ];
  for (let i = 0; i < 5; i++) {
    await t.poll();
    t.clock.now += HOUR;
    pct += 5;
  }
  // Kept in the hub's database beside the settings file.
  const st = statSync(hubDBFile(t.st.path));
  if (process.platform !== 'win32') expect(st.mode & 0o777).toBe(0o600);
  const w = t.snap().accounts[0]!.windows[0]!;
  const pts = t.u.history.windows.get('claude:acc-1')!.get(w.id)!;
  expect([pts.length, pts[4]![1]]).toEqual([5, 30]);
  // 20 % in 4 h: runs out long before the reset 3 days on.
  expect(w.pace!.beforeReset).toBe(true);
  expect(w.pace!.exhaustsAt).toBeGreaterThan(0);
  // A restart shows the accounts again, with their history (the pace from
  // it).
  const q = testUsage({ dir: t.dir, ready: [], now: t.clock.now });
  await q.u.loadHistory();
  const s2 = q.snap();
  expect(s2.accounts).toHaveLength(1);
  expect(s2.accounts[0]!.windows[0]!.pace).toEqual(w.pace!);
  // Points older than 30 days go.
  q.u.history.prune(q.sec() + 31 * 86400);
  expect(q.u.history.windows.size).toBe(0);
});

test('pace', () => {
  const now = 1_000_000;
  // Half the time gone, half used: an even pace.
  expect(pace(win('session', 50, now + 3600, 7200), undefined, now)).toEqual({
    expectedPct: 50,
    exhaustsAt: now + 3600,
    beforeReset: undefined,
  });
  expect(pace(win('session', 100, now + 3600, 7200), undefined, now)?.beforeReset).toBe(true);
  expect(pace(win('weekly', 10), undefined, now)).toBeUndefined();
});

test('status pages', async () => {
  const t = testUsage({ ready: [] });
  t.f.status = async (url) => {
    if (url.includes('claude')) return Response.json({ status: { indicator: 'minor', description: 'Partially Degraded Service' } });
    if (url.includes('google'))
      return Response.json([
        { end: '', severity: 'high', external_desc: 'Antigravity errors', affected_products: [{ id: 'npdyhgECDJ6tB66MxXyo' }] },
        { end: '2026-01-01', severity: 'high', affected_products: [{ id: 'npdyhgECDJ6tB66MxXyo' }] },
        { severity: 'high', affected_products: [{ id: 'other' }] },
      ]);
    throw new Error('EOF'); // OpenAI's page does not answer
  };
  const signal = new AbortController().signal;
  await t.u.pollStatus(signal);
  const s = t.snap();
  expect([s.status.claude!.indicator, s.status.antigravity!.indicator, s.status.antigravity!.description]).toEqual([
    'minor',
    'major',
    'Antigravity errors',
  ]);
  expect([s.status.codex!.indicator, s.status.codex!.url, s.status.grok!.url]).toEqual([
    undefined,
    'https://status.openai.com',
    'https://status.x.ai',
  ]);
  // A provider turned off has no status.
  t.st.set('usage.providers.grok', '', false);
  await t.u.pollStatus(signal);
  expect(t.snap().status.grok).toBeUndefined();
});

test('the spend of the machines', async () => {
  const t = testUsage({ ready: ['local', 'box'], now: Date.UTC(2026, 10, 16, 3) });
  const since: number[] = [];
  const recent: number[] = [];
  t.f.cost = (m, o) => {
    since.push(o.since);
    recent.push(o.recentSince ?? 0);
    if (m === 'box') throw new Fail('transport', 502);
    return report({
      files: 3,
      rows: [{ day: '2026-11-16', provider: 'claude', model: 'claude-opus-4-6', cost: 1.5, priced: true }],
      recent: [{ at: t.sec() - 1800, provider: 'claude', tokens: 10, requests: 1, cost: 0.5, priced: true }],
    });
  };
  const { rep } = await t.report(7, 480);
  expect([rep.days, rep.tzOffset, rep.rows.length, rep.rows[0]!.machine, rep.machines.box, rep.monthHours]).toEqual([
    7,
    480,
    1,
    'local',
    { error: 'transport', files: 0 },
    750,
  ]);
  // The user's day (UTC+8: 11:00 on the 16th) and 6 before it.
  expect(since[0]).toBe((Date.UTC(2026, 10, 10) - 8 * HOUR) / 1000);
  // Quarters of an hour from the UTC day 8 days back, the machine's.
  expect([recent[0], rep.recentSince]).toEqual([Date.UTC(2026, 10, 8) / 1000, Date.UTC(2026, 10, 8) / 1000]);
  expect(rep.recent).toEqual([expect.objectContaining({ machine: 'local', cost: 0.5 })]);
  // Served again within a minute.
  await t.report(7, 480);
  expect(since).toHaveLength(2);
});

// The user's prices reach the machines' scans, and a change of them is not
// served from the spend's cache.
test('the spend at the user’s prices', async () => {
  const pricing = fakePricing();
  const t = testUsage({ pricing, now: Date.UTC(2026, 10, 16, 3) });
  const got: CostParams['prices'][] = [];
  t.f.cost = (_, o) => {
    got.push(o.prices);
    return report({ files: 1 });
  };
  const original = (await t.report(7, 0)).rep;
  expect(original.priceRevision).toBe(t.u.snapshot().priceRevision);
  expect(() => pricing.setLines(['grok-5 x 1 2'])).toThrow();
  pricing.setLines(['grok-5 3 0.75 9']);
  const changed = (await t.report(7, 0)).rep;
  expect(changed.priceVersion).toBe(original.priceVersion);
  expect(changed.priceRevision).not.toBe(original.priceRevision);
  expect(changed.priceRevision).toBe(t.u.snapshot().priceRevision);
  await t.report(7, 0);
  expect(got).toEqual([undefined, { 'grok-5': { inputMax: null, input: 3, cached: 0.75, output: 9 } }]);
});

test('a disconnected machine retains its recorded charges after a price edit', async () => {
  const pricing = fakePricing();
  const t = testUsage({ pricing, ready: ['box'], known: ['box'], now: Date.UTC(2026, 10, 16, 12) });
  t.f.cost = () =>
    report({
      files: 1,
      rows: [{ day: '2026-11-16', provider: 'grok', model: 'grok-5', requests: 1, input: 1000, cost: 17, priced: true }],
      recent: [{ at: Date.UTC(2026, 10, 16) / 1000, provider: 'grok', tokens: 1000, requests: 1, cost: 17, priced: true }],
    });
  const first = (await t.report(7, 0)).rep;
  expect(first.rows[0]?.cost).toBe(17);
  t.env.ready = [];
  pricing.setLines(['grok-5 3 0.75 9']);
  const rep = (await t.report(7, 0)).rep;
  expect(rep.rows[0]).toMatchObject({ input: 1000, cost: 17, priced: true });
  expect(rep.recent[0]).toMatchObject({ tokens: 1000, cost: 17, priced: true });
  expect(rep.machines.box?.unpriced).toBeUndefined();
  expect(first.rows[0]?.cost).toBe(17);
});

test('disabled pricing preserves prior charges and omits current price metadata', async () => {
  const pricing = fakePricing();
  const t = testUsage({ pricing, ready: ['box'], known: ['box'], now: Date.UTC(2026, 10, 16, 12) });
  const paramsSeen: CostParams[] = [];
  t.f.cost = (_, o) => {
    paramsSeen.push(o);
    return report({
      files: 1,
      rows: [{ day: '2026-11-16', provider: 'grok', model: 'grok-5', requests: 2, input: 1000, output: 200, cost: 17, priced: true }],
      recent: [{ at: Date.UTC(2026, 10, 16) / 1000, provider: 'grok', tokens: 1200, requests: 2, cost: 17, priced: true }],
    });
  };
  await t.report(7, 0);
  pricing.state.enabled = false;
  expect(t.u.snapshot().priceVersion).toBeUndefined();
  expect(t.u.snapshot().priceRevision).toBeUndefined();
  const live = (await t.report(7, 0)).rep;
  expect(live.priceVersion).toBeUndefined();
  expect(live.priceRevision).toBeUndefined();
  expect(paramsSeen.at(-1)?.pricingDisabled).toBe(true);
  expect(paramsSeen.at(-1)?.prices).toBeUndefined();
  expect(live.rows[0]).toMatchObject({ input: 1000, output: 200, requests: 2, cost: 17, priced: true });
  expect(live.recent[0]).toMatchObject({ tokens: 1200, requests: 2, cost: 17, priced: true });
  t.env.ready = [];
  const offlineRep = (await t.report(7, 0)).rep;
  expect(offlineRep.rows[0]).toMatchObject({ input: 1000, output: 200, requests: 2, cost: 17, priced: true });
});

test('settings', () => {
  const t = testUsage();
  expect([t.st.string('usage.refresh'), t.st.get('usage.thresholds')]).toEqual(['adaptive', ['80', '95']]);
  expect(() => t.st.set('usage.thresholds', '', ['80', '101'])).toThrow();
  t.st.set('usage.thresholds', '', ['50']);
  // agy is never run for Antigravity's quotas unless the user turns it on.
  expect(t.u.options()).toEqual({
    providers: [...PROVIDERS],
    codexHomes: [],
    claudeKeychain: true,
    kimiRefresh: true,
    antigravityCli: false,
  });
  t.st.set('usage.providers.deepseek', '', false);
  t.st.set('usage.claudeKeychain', '', false);
  t.st.set('usage.kimiRefresh', '', false);
  t.st.set('usage.antigravityCli', '', true);
  t.st.set('usage.codexHomes', '', ['~/work-codex']);
  const others = PROVIDERS.filter((p) => p !== 'deepseek');
  expect(t.u.options()).toEqual({
    providers: others,
    codexHomes: ['~/work-codex'],
    claudeKeychain: false,
    kimiRefresh: false,
    antigravityCli: true,
  });
  t.st.set('usage.kimiRefresh', '', true);
  expect([t.u.options().kimiRefresh, t.u.options().providers]).toEqual([true, others]);
  // Every provider off: none is read.
  for (const p of PROVIDERS) t.st.set(`usage.providers.${p}`, '', false);
  expect(t.u.options().providers).toEqual(['none']);
});

test('a refresh waits for the least gap between polls', async () => {
  let polls = 0;
  const t = testUsage();
  t.f.limits = () => {
    polls++;
    return [];
  };
  t.st.set('usage.refresh', '', 'manual');
  // The first refresh runs at once.
  expect(t.u.refresh()).toBe(t.clock.now);
  expect(t.u.due()).toBe(true);
  await t.poll();
  expect(t.u.due()).toBe(false);
  // Refreshes within the gap wait for it and share one poll.
  t.clock.now += 10_000;
  const want = t.clock.now - 10_000 + MIN_REFRESH_GAP;
  expect([t.u.refresh(), t.u.refresh(), t.u.due(), t.snap().nextAt]).toEqual([want, want, false, want / 1000]);
  t.clock.now += 20_000;
  expect(t.u.due()).toBe(true);
  await t.poll();
  expect([t.u.due(), polls]).toEqual([false, 2]);
  // A refresh while a poll runs waits for the gap after it.
  const response = Promise.withResolvers<Account[]>();
  t.f.limits = () => response.promise;
  const active = t.poll();
  expect(t.u.refresh()).toBe(t.clock.now + MIN_REFRESH_GAP);
  t.clock.now += MIN;
  response.resolve([]);
  await active;
  expect(t.u.due()).toBe(false);
  t.clock.now += MIN_REFRESH_GAP;
  expect(t.u.due()).toBe(true);
});

test('Retry-After of an account without an id', async () => {
  const got: Record<string, string[] | undefined> = {};
  let limited = true;
  const t = testUsage({ ready: ['local', 'box'] });
  t.f.limits = (m, o) => {
    got[m] = o.skipLocal;
    if (o.skipLocal?.includes('codex:/srv/codex2')) return [acc({ provider: 'codex', home: '/srv/codex2', status: 'skipped' })];
    if (m === 'local' && limited)
      return [acc({ provider: 'codex', home: '/srv/codex2', status: 'error', code: 'rate_limited', retryAfter: 300 })];
    return [acc({ provider: 'codex', home: '/srv/codex2', status: 'ok', asOf: t.sec(), windows: [win('weekly', 5)] })];
  };
  await t.poll();
  expect(find(t.snap(), 'codex:@local:/srv/codex2')?.code).toBe('rate_limited');
  // Until Retry-After has passed, only that machine skips it.
  t.clock.now += MIN;
  await t.poll();
  expect(got).toEqual({ local: ['codex:/srv/codex2'], box: undefined });
  const a = find(t.snap(), 'codex:@local:/srv/codex2')!;
  expect([a.code, a.machines]).toEqual(['rate_limited', ['local']]);
  // Afterwards it is asked again.
  limited = false;
  t.clock.now += 5 * MIN;
  await t.poll();
  expect(got.local).toBeUndefined();
  expect(find(t.snap(), 'codex:@local:/srv/codex2')?.status).toBe('ok');
});

test('removing a machine retires the scan before its id is reused, including across a restart', async () => {
  const dir = tempDir();
  const t = testUsage({ dir, ready: ['box'] });
  const started = Promise.withResolvers<AbortSignal>();
  const old = Promise.withResolvers<void>();
  t.f.cost = async (_, _params, signal) => {
    started.resolve(signal);
    await old.promise;
    return report({ files: 91, etag: 'old' });
  };
  const previous = t.report(7, 0);
  const signal = await started.promise;
  t.u.forget('box');
  expect(signal.aborted).toBe(true);
  t.f.cost = (_, params) => {
    expect(params.ifNoneMatch).toBeUndefined();
    return report({ files: 2, etag: 'new' });
  };
  expect((await t.report(7, 0)).rep.machines.box?.files).toBe(2);
  old.resolve();
  expect((await previous).rep.machines).toEqual({});
  const restarted = testUsage({ dir, ready: [], known: ['box'] });
  expect((await restarted.report(7, 0)).rep.machines.box?.files).toBe(2);
});

test('requests share a machine’s scan; a request that gives up does not wait', async () => {
  const t = testUsage({ now: Date.UTC(2026, 10, 16, 3) });
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let calls = 0;
  t.f.cost = async () => {
    calls++;
    await gate;
    return report({ files: 1 });
  };
  const all = Promise.all([t.report(30, 0), t.report(30, 0), t.report(30, 0)]);
  await waitFor('first cost scan in flight', () => calls === 1);
  await new Promise((r) => setTimeout(r, 0));
  expect(t.u.spend.flights.size).toBe(1);
  release();
  await all;
  expect(calls).toBe(1);
  // A few ranges are kept.
  await t.report(7, 0);
  await t.report(30, 0);
  await t.report(7, 0);
  expect(calls).toBe(2);
  let unblock!: () => void;
  const block = new Promise<void>((r) => (unblock = r));
  let entered = false;
  t.f.cost = async () => {
    entered = true;
    await block;
    return report({});
  };
  const firstReader = new AbortController();
  const bg = t.report(1, 0, firstReader.signal);
  await waitFor('second cost scan in flight', () => entered);
  expect(t.u.spend.flights.size).toBe(1);
  const ac = new AbortController();
  ac.abort();
  expect((await t.report(1, 0, ac.signal)).rep.machines.local).toEqual({ error: 'failed', files: 0 });
  firstReader.abort();
  expect((await bg).rep.machines.local?.error).toBe('failed');
  expect(t.u.spend.flights.size).toBe(1);
  const remaining = t.report(1, 0);
  unblock();
  expect((await remaining).rep.machines.local?.error).toBeUndefined();
});

// A machine that connects after the first poll is asked at the next tick,
// alone, without the accounts already read; the cadence stays.
test('a machine that joins is asked at once', async () => {
  const asked: string[] = [];
  let boxSkip: string[] | undefined;
  const t = testUsage();
  t.f.limits = (m, o) => {
    asked.push(m);
    if (m === 'box') {
      boxSkip = o.skip;
      return [
        acc({ provider: 'claude', id: 'acc-1', status: 'skipped' }),
        acc({ provider: 'kimi', status: 'ok', asOf: t.sec(), windows: [win('weekly', 5)] }),
      ];
    }
    return [acc({ provider: 'claude', id: 'acc-1', status: 'ok', asOf: t.sec(), windows: [win('weekly', 40)] })];
  };
  const signal = new AbortController().signal;
  t.u.onMachine({ id: 'local', status: 'ready' });
  await t.u.pollDue(signal);
  const first = t.u.lastPoll;
  t.clock.now += 20_000;
  t.env.ready = ['local', 'box'];
  t.u.onMachine({ id: 'box', status: 'ready' });
  t.u.onMachine({ id: 'box', status: 'ready' }); // again: no second poll
  await t.u.pollDue(signal);
  await t.u.pollDue(signal);
  expect([asked, boxSkip]).toEqual([['local', 'box'], ['claude:acc-1']]);
  const s = t.snap();
  expect(find(s, 'claude:acc-1')?.machines).toEqual(['box', 'local']);
  expect([!!find(s, 'kimi:@box'), t.u.lastPoll, s.machines.local!.status]).toEqual([true, first, 'ok']);
});

// No poll runs, and none counts as the last, while no machine is connected.
test('no poll without machines', async () => {
  const t = testUsage({ ready: [] });
  t.u.refresh();
  expect(t.u.due()).toBe(false);
  await t.poll();
  expect([t.u.lastPoll, t.u.polling]).toEqual([0, false]);
  t.env.ready = ['local'];
  t.st.set('usage.refresh', '', 'manual');
  expect(t.u.due()).toBe(true);
});

test('removal retires both a completed reply waiting for peers and a late in-flight reply', async () => {
  const t = testUsage({ ready: ['local', 'box'] });
  const entered = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<Account[]>();
  const observed = [acc({ provider: 'codex', status: 'ok', windows: [win('weekly', 20)] })];
  t.f.limits = (id) => {
    if (id === 'local') return observed;
    entered.resolve();
    return delayed.promise;
  };
  const pending = t.poll();
  await entered.promise;
  for (const id of t.env.ready) {
    t.u.forget(id);
    t.u.onMachine({ id, status: 'ready' });
  }
  delayed.resolve(observed);
  await pending;
  expect(t.snap()).toMatchObject({ polling: false, accounts: [], updatedAt: 0 });
  expect(t.snap().machines).toEqual({});
});

// A machine whose poll failed stays among an account's machines; the
// history gets points only for numbers read again.
test('a failed machine, and numbers not read again', async () => {
  let failBox = false;
  const t = testUsage({ ready: ['local', 'box'] });
  t.f.limits = (m, o) => {
    if (m === 'box' && failBox) throw offline();
    if (o.skip?.includes('claude:acc-1')) return [acc({ provider: 'claude', id: 'acc-1', status: 'skipped' })];
    return [acc({ provider: 'claude', id: 'acc-1', status: 'ok', asOf: t.sec(), windows: [win('weekly', 40)] })];
  };
  await t.poll();
  failBox = true;
  t.clock.now += HOUR;
  await t.poll();
  expect(find(t.snap(), 'claude:acc-1')?.machines).toEqual(['local', 'box']);
  // Every machine offline: the numbers stay, the history gets no point.
  t.f.limits = () => {
    throw offline();
  };
  for (let i = 0; i < 4; i++) {
    t.clock.now += HOUR;
    await t.poll();
  }
  expect(t.u.history.windows.get('claude:acc-1')!.get('weekly|')).toHaveLength(2);
});

test('a provider turned off leaves the snapshot at once', async () => {
  const t = testUsage();
  t.f.limits = () => [acc({ provider: 'claude', id: 'acc-1', status: 'ok', asOf: t.sec(), windows: [win('weekly', 40)] })];
  await t.poll();
  t.st.set('usage.providers.claude', '', false);
  expect(t.snap().accounts).toHaveLength(0);
  t.st.set('usage.providers.claude', '', true);
  expect(t.snap().accounts).toHaveLength(1);
});

test('window ids', () => {
  const ws = [win('session', 1, 0, 18000), win('session', 2, 0, 3600), win('weekly', 3), win('weekly', 4), win('model', 0, 0, 0, 'M')];
  expect(windowIDs(ws)).toEqual(['session||18000', 'session||3600', 'weekly||0', 'weekly||0#1', 'model|M']);
});

// The best answer of a poll counts whatever the machines' order: a sign-in
// expired on one machine does not hide the numbers another read; it is
// listed as an issue.
test('the best answer wins', async () => {
  const t = testUsage({ ready: ['local', 'box'] });
  t.f.limits = (m) =>
    m === 'local'
      ? [acc({ provider: 'kimi', id: 'u1', status: 'stale', code: 'token_expired' })]
      : [acc({ provider: 'kimi', id: 'u1', status: 'ok', asOf: t.sec(), windows: [win('weekly', 30)] })];
  await t.poll();
  const a = find(t.snap(), 'kimi:u1')!;
  expect([a.status, a.windows.length, a.issues]).toEqual(['ok', 1, [{ machine: 'local', status: 'stale', code: 'token_expired' }]]);
  // The other order: the same.
  const t2 = testUsage({ ready: ['box', 'local'] });
  t2.f.limits = (m) =>
    m === 'local'
      ? [acc({ provider: 'kimi', id: 'u1', status: 'unauth', code: 'unauthorized' })]
      : [acc({ provider: 'kimi', id: 'u1', status: 'error', code: 'network' })];
  await t2.poll();
  const b = find(t2.snap(), 'kimi:u1')!;
  expect([b.status, b.issues?.length]).toEqual(['error', 2]);
});

test('an account named replaces its stand-in', async () => {
  let named = false;
  const t = testUsage({ ready: ['local', 'box'] });
  t.f.limits = (m) => [
    acc({ provider: 'antigravity', id: named && m === 'local' ? 'h1' : '', status: 'ok', asOf: t.sec(), windows: [win('weekly', 50)] }),
  ];
  await t.poll();
  expect(find(t.snap(), 'antigravity:@local')).toBeDefined();
  // The machine reads the account's id: one card, not two.
  named = true;
  t.clock.now += HOUR;
  await t.poll();
  const s = t.snap();
  expect([!!find(s, 'antigravity:@local'), !!find(s, 'antigravity:h1'), !!find(s, 'antigravity:@box')]).toEqual([false, true, true]);
});

// Machines that read the account's id after another one did are told to
// skip it: their answers, skipped, replace their accounts without an id all
// the same, and the account lists every machine.
test('skipped answers replace their stand-ins', async () => {
  let named = false;
  const t = testUsage({ ready: ['local', 'box', 'gpu'] });
  t.f.limits = (_, o) => {
    if (named && o.skip?.includes('antigravity:h1')) return [acc({ provider: 'antigravity', id: 'h1', status: 'skipped' })];
    return [acc({ provider: 'antigravity', id: named ? 'h1' : '', status: 'ok', asOf: t.sec(), windows: [win('weekly', 50)] })];
  };
  await t.poll();
  expect(t.snap().accounts).toHaveLength(3);
  named = true;
  t.clock.now += HOUR;
  await t.poll();
  const s = t.snap();
  expect(s.accounts).toHaveLength(1);
  expect(find(s, 'antigravity:h1')?.machines).toHaveLength(3);
});

// Turning a provider off or changing usage.codexHomes is a new report, not
// the cached one.
test('the spend’s cache is per providers and Codex homes', async () => {
  const t = testUsage({ now: Date.UTC(2026, 10, 16, 3) });
  const got: CostParams[] = [];
  t.f.cost = (_, o) => {
    got.push(o);
    return report({ files: got.length });
  };
  await t.report(30, 0);
  await t.report(30, 0);
  expect(got).toHaveLength(1);
  t.st.set('usage.providers.grok', '', false);
  await t.report(30, 0);
  expect([got.length, got[1]!.providers?.includes('grok')]).toEqual([2, false]);
  t.st.set('usage.codexHomes', '', ['/srv/codex-alt']);
  await t.report(30, 0);
  expect([got.length, got[2]!.codexHomes]).toEqual([3, ['/srv/codex-alt']]);
});

// A machine is asked with its report's ETag and its last report is reused
// when it answers notModified; the report's own ETag is of its content.
test('ETags of the machines and of the report', async () => {
  const t = testUsage({ now: Date.UTC(2026, 10, 16, 3) });
  const seen: (string | undefined)[] = [];
  let agentETag = 'cost-v1';
  t.f.cost = (_, o) => {
    seen.push(o.ifNoneMatch);
    if (o.ifNoneMatch === agentETag) return report({ since: o.since, etag: agentETag, notModified: true });
    return report({
      since: o.since,
      etag: agentETag,
      files: 2,
      rows: [{ day: '2026-11-16', provider: 'claude', model: 'claude-opus-4-6', cost: 1.5, requests: 1, priced: true }],
    });
  };
  const first = await t.report(30, 0);
  expect(first.rep.rows).toHaveLength(1);
  expect((await t.report(30, 0)).etag).toBe(first.etag);
  t.clock.now += COST_FRESH + 1000;
  const second = await t.report(30, 0);
  expect([seen, second.etag, second.rep.rows.length]).toEqual([[undefined, 'cost-v1'], first.etag, 1]);
  // A new ETag of the machine with the same rows: the same report.
  agentETag = 'cost-v2';
  t.clock.now += COST_FRESH + 1000;
  expect((await t.report(30, 0)).etag).toBe(first.etag);
  t.f.cost = (_, o) =>
    report({
      since: o.since,
      etag: 'cost-v3',
      files: 3,
      rows: [{ day: '2026-11-16', provider: 'claude', model: 'claude-opus-4-6', cost: 3, requests: 2, priced: true }],
    });
  t.clock.now += COST_FRESH + 1000;
  expect((await t.report(30, 0)).etag).not.toBe(first.etag);
});

// A background poll does not announce its start; a watched or asked-for one
// does; the snapshot's ETag holds between polls.
test('the snapshot’s ETag and broadcasts', async () => {
  const t = testUsage();
  t.f.limits = () => [
    acc({ provider: 'claude', id: 'acc-1', status: 'ok', asOf: t.sec(), windows: [win('session', 25, t.sec() + 3600, 18000)] }),
  ];
  await t.poll();
  expect(t.sent).toHaveLength(2);
  t.sent.length = 0;
  t.clock.now += 30 * MIN;
  await t.poll();
  expect(t.sent.map((s) => s.polling)).toEqual([false]);
  t.u.watch();
  const etag = Usage.etag(t.u.snapshot());
  t.clock.now += 2 * MIN;
  t.u.watch();
  expect(Usage.etag(t.u.snapshot())).toBe(etag);
  t.sent.length = 0;
  await t.poll();
  expect(t.sent.map((s) => s.polling)).toEqual([true, false]);
});

// Machines not connected (disabled, offline) are not asked, yet their last
// spend stays in the report, also narrowed to a range or providers and
// after a restart, until the machine is removed.
test('the spend of machines not connected', async () => {
  const dir = tempDir();
  const polled: string[] = [];
  const start = (ready: string[]) => {
    const t = testUsage({ dir, ready, known: ['local', 'box'], now: Date.UTC(2026, 10, 16, 12) });
    t.f.limits = (m) => {
      polled.push(`limits:${m}`);
      return [];
    };
    t.f.cost = (m) => {
      polled.push(`cost:${m}`);
      if (m === 'local')
        return report({
          etag: 'local-1',
          files: 1,
          rows: [
            { day: '2026-11-16', provider: 'claude', model: 'claude-opus-4-6', input: 10, output: 5, requests: 1, cost: 1, priced: true },
          ],
        });
      return report({
        etag: 'box-1',
        files: 2,
        rows: [
          { day: '2026-11-16', provider: 'claude', model: 'claude-opus-4-6', input: 20, output: 10, requests: 2, cost: 2.5, priced: true },
          { day: '2026-11-01', provider: 'codex', model: 'gpt-5', input: 30, output: 15, requests: 1, cost: 3, priced: true },
        ],
      });
    };
    return t;
  };
  const t = start(['local', 'box']);
  expect((await t.report(30, 0)).rep.rows).toHaveLength(3);
  // Disabled: box is not asked again.
  t.env.ready = ['local'];
  polled.length = 0;
  t.clock.now += COST_FRESH + 1000;
  await t.poll();
  const r2 = (await t.report(30, 0)).rep;
  expect([r2.rows.length, r2.machines.box?.files]).toEqual([3, 2]);
  // A narrower range and a provider off filter its rows without asking it.
  expect((await t.report(7, 0)).rep.rows).toHaveLength(2);
  t.st.set('usage.providers.codex', '', false);
  expect((await t.report(30, 0)).rep.rows).toHaveLength(2);
  t.st.set('usage.providers.codex', '', true);
  expect(polled.some((p) => p.endsWith(':box'))).toBe(false);
  // After a restart its spend is still there.
  const q = start(['local']);
  const r3 = (await q.report(30, 0)).rep;
  expect([r3.rows.length, r3.machines.box?.files]).toEqual([3, 2]);
  expect(polled.some((p) => p.endsWith(':box'))).toBe(false);
  // Removed: its spend goes.
  q.u.forget('box');
  expect((await q.report(30, 0)).rep.rows.map((r) => r.machine)).toEqual(['local']);
});

// Actively disabled hosts: never reported as error/offline or account issues,
// and their cached spend is marked disabled without error/failed banners.
test('disabled hosts emit disabled status instead of error or account issues', async () => {
  const t = testUsage({ ready: ['local', 'box'], known: ['local', 'box'], now: Date.UTC(2026, 10, 16, 12) });
  let failBox = false;
  t.f.limits = (m) => {
    if (m === 'box' && failBox) return [acc({ provider: 'claude', id: 'c1', status: 'error', code: 'network' })];
    return [acc({ provider: 'claude', id: 'c1', status: 'ok', asOf: t.sec(), windows: [win('weekly', 40)] })];
  };
  t.f.cost = (m) => {
    if (m === 'box' && failBox) throw new Error('offline');
    return report({
      etag: `${m}-1`,
      files: m === 'box' ? 2 : 1,
      failed: m === 'box' ? ['claude:read'] : undefined,
      rows: [{ day: '2026-11-16', provider: 'claude', model: 'claude-opus-4-6', cost: m === 'box' ? 2.5 : 1, requests: 1, priced: true }],
    });
  };
  await t.poll();
  expect((await t.report(30, 0)).rep.machines.box).toMatchObject({ files: 2, failed: ['claude:read'] });
  // Box fails once while enabled -> issue recorded on account.
  failBox = true;
  t.clock.now += HOUR;
  await t.poll();
  expect(find(t.snap(), 'claude:c1')?.issues).toEqual([{ machine: 'box', status: 'error', code: 'network' }]);
  // User actively disables box: status becomes 'disabled', issues drop box, cached spend has disabled: true and no error/failed.
  t.env.ready = ['local'];
  t.env.disabled = ['box'];
  t.u.onMachine({ id: 'box', status: 'disabled', label: 'Box', kind: 'ssh', enabled: false, updated_at: t.sec() } as never);
  expect(t.snap().machines.box?.status).toBe('disabled');
  expect(find(t.snap(), 'claude:c1')?.issues).toBeUndefined();
  const rep = (await t.report(30, 0)).rep;
  expect(rep.rows).toHaveLength(2);
  expect(rep.machines.box).toMatchObject({ files: 2, disabled: true });
  // Even if box is still transiently in ready when a scan/poll races with disable, no error is emitted.
  t.env.ready = ['local', 'box'];
  t.clock.now += COST_FRESH + 1000;
  await t.poll();
  expect(t.snap().machines.box?.status).toBe('disabled');
  expect(find(t.snap(), 'claude:c1')?.issues).toBeUndefined();
  const rep2 = (await t.report(30, 0)).rep;
  expect(rep2.machines.box).toMatchObject({ files: 2, disabled: true });
});

// Switching accounts on a machine evicts the prior account immediately for
// that machine (while keeping other machines' accounts and ignoring transient
// failures); refresh() sends force: true on the next poll.
test('account switches evict stale accounts immediately and refresh forces probing', async () => {
  const t = testUsage({ ready: ['local', 'box'] });
  let localAg: Account[] = [
    acc({ provider: 'antigravity', id: 'a1', email: 'a1@example.com', status: 'ok', asOf: t.sec(), windows: [win('weekly', 30)] }),
  ];
  let boxAg: Account[] = [
    acc({ provider: 'antigravity', id: 'a1', email: 'a1@example.com', status: 'ok', asOf: t.sec(), windows: [win('weekly', 30)] }),
  ];
  let localClaude: Account[] = [acc({ provider: 'claude', id: 'c1', status: 'ok', asOf: t.sec(), windows: [win('weekly', 20)] })];
  const forces: (boolean | undefined)[] = [];
  t.f.limits = (m, p) => {
    forces.push(p.force);
    return m === 'local' ? [...localAg, ...localClaude] : boxAg;
  };
  await t.poll();
  expect(find(t.snap(), 'antigravity:a1')?.machines).toEqual(['local', 'box']);
  expect(forces).toEqual([undefined, undefined]);

  // local switches from a1 -> a2 while box still has a1.
  localAg = [
    acc({ provider: 'antigravity', id: 'a2', email: 'a2@example.com', status: 'ok', asOf: t.sec() + 60, windows: [win('weekly', 10)] }),
  ];
  t.clock.now += HOUR;
  await t.poll();
  expect(find(t.snap(), 'antigravity:a1')?.machines).toEqual(['box']);
  expect(find(t.snap(), 'antigravity:a2')?.machines).toEqual(['local']);

  // box also switches to a2 -> a1 is evicted immediately instead of lingering for 7 days.
  boxAg = [
    acc({ provider: 'antigravity', id: 'a2', email: 'a2@example.com', status: 'ok', asOf: t.sec() + 60, windows: [win('weekly', 10)] }),
  ];
  t.clock.now += HOUR;
  await t.poll();
  expect(find(t.snap(), 'antigravity:a1')).toBeUndefined();
  expect(find(t.snap(), 'antigravity:a2')?.machines).toEqual(['local', 'box']);

  // Signing out of Claude (non-transient missing) evicts claude:c1 immediately;
  // transient not_running or error for Antigravity does NOT evict a2.
  localClaude = [acc({ provider: 'claude', status: 'missing', code: 'no_credentials' })];
  localAg = [acc({ provider: 'antigravity', status: 'missing', code: 'not_running' })];
  boxAg = [acc({ provider: 'antigravity', status: 'error', code: 'network' })];
  t.clock.now += HOUR;
  await t.poll();
  expect(find(t.snap(), 'claude:c1')).toBeUndefined();
  expect(find(t.snap(), 'antigravity:a2')).toBeDefined();

  // Manual refresh sets force: true for the next poll only.
  forces.length = 0;
  t.clock.now += HOUR;
  t.u.refresh();
  await t.poll();
  expect(forces).toEqual([true, true]);
  forces.length = 0;
  t.clock.now += HOUR;
  await t.poll();
  expect(forces).toEqual([undefined, undefined]);
});

// Antigravity closed on a machine (not_running): its accounts there keep
// their last numbers and say why they were not read, until read again;
// usage.antigravityCli reaches the machines only when on.
test('an account whose program is not running there says so, and agy is asked for only when turned on', async () => {
  const t = testUsage({ ready: ['local', 'box'] });
  const named = () =>
    acc({ provider: 'antigravity', id: 'a1', email: 'a1@example.com', status: 'ok', asOf: t.sec(), windows: [win('weekly', 30)] });
  let local: Account[] = [named()];
  let box: Account[] = [named()];
  const cli: (boolean | undefined)[] = [];
  t.f.limits = (m, p) => {
    cli.push(p.antigravityCli);
    return m === 'local' ? local : box;
  };
  await t.poll();
  expect(cli).toEqual([undefined, undefined]);
  expect(find(t.snap(), 'antigravity:a1')?.issues).toBeUndefined();

  // Closed on both: kept with its last numbers, each machine saying why.
  local = [acc({ provider: 'antigravity', status: 'missing', code: 'not_running' })];
  box = local;
  t.clock.now += HOUR;
  await t.poll();
  const a = find(t.snap(), 'antigravity:a1');
  expect([a?.windows.length, a?.machines]).toEqual([1, ['local', 'box']]);
  expect(a?.issues).toEqual([
    { machine: 'local', status: 'missing', code: 'not_running' },
    { machine: 'box', status: 'missing', code: 'not_running' },
  ]);
  // Asked again while closed: one note per machine.
  t.clock.now += HOUR;
  await t.poll();
  expect(find(t.snap(), 'antigravity:a1')?.issues).toHaveLength(2);

  // Opened again on box: read there, and the notes go; local, which
  // answered without it, is no longer listed. During an unattended poll,
  // antigravityCli is still omitted even when enabled; watching or refresh sends it.
  box = [named()];
  t.st.set('usage.antigravityCli', '', true);
  cli.length = 0;
  t.clock.now += HOUR;
  await t.poll();
  expect(find(t.snap(), 'antigravity:a1')?.issues).toBeUndefined();
  expect(find(t.snap(), 'antigravity:a1')?.machines).toEqual(['box']);
  expect(cli).toEqual([undefined, undefined]);
  // Machine-level probe diagnostic for local is still visible in snapshot.machines.
  expect(t.snap().machines.local?.providers?.antigravity).toEqual({ status: 'missing', code: 'not_running' });
  expect(t.snap().machines.box?.providers?.antigravity).toEqual({ status: 'ok' });

  // Watching or manual refresh forwards antigravityCli: true.
  cli.length = 0;
  t.clock.now += HOUR;
  t.u.watch();
  await t.poll();
  expect(cli).toEqual([true, true]);
  cli.length = 0;
  t.clock.now += HOUR;
  t.u.refresh();
  await t.poll();
  expect(cli).toEqual([true, true]);
});

// An unnamed stale/unauth/error response (e.g. expired token before profile
// lookup or Kimi lock_busy) must NOT evict a previously cached named account.
test('unnamed stale or unauth poll does not evict a cached named account', async () => {
  const t = testUsage({ ready: ['local'] });
  let resp: Account[] = [
    acc({
      provider: 'claude',
      id: 'uuid-1',
      email: 'u@example.com',
      plan: 'Max',
      status: 'ok',
      asOf: t.sec(),
      windows: [win('weekly', 42)],
    }),
  ];
  t.f.limits = () => resp;
  await t.poll();
  expect(find(t.snap(), 'claude:uuid-1')?.windows[0]?.usedPct).toBe(42);

  // Token expires and profile id is unavailable: unnamed stale keeps claude:uuid-1 intact.
  resp = [acc({ provider: 'claude', id: '', status: 'stale', code: 'token_expired' })];
  t.clock.now += HOUR;
  await t.poll();
  const kept = find(t.snap(), 'claude:uuid-1');
  expect(kept).toBeDefined();
  expect([kept?.plan, kept?.windows[0]?.usedPct]).toEqual(['Max', 42]);

  // Same for unnamed unauth.
  resp = [acc({ provider: 'claude', id: '', status: 'unauth', code: 'unauthorized' })];
  t.clock.now += HOUR;
  await t.poll();
  expect(find(t.snap(), 'claude:uuid-1')?.windows[0]?.usedPct).toBe(42);

  // Same for unnamed skipped (e.g. anonymous skipLocal fallback for Antigravity).
  let agResp: Account[] = [
    acc({
      provider: 'antigravity',
      id: 'ag-1',
      email: 'ag@example.com',
      status: 'ok',
      asOf: t.sec(),
      windows: [win('weekly', 35)],
    }),
  ];
  t.f.limits = () => agResp;
  t.clock.now += HOUR;
  await t.poll();
  expect(find(t.snap(), 'antigravity:ag-1')?.windows[0]?.usedPct).toBe(35);

  agResp = [acc({ provider: 'antigravity', id: '', status: 'skipped' })];
  t.clock.now += HOUR;
  await t.poll();
  expect(find(t.snap(), 'antigravity:ag-1')?.windows[0]?.usedPct).toBe(35);
});

test('snapshot filters stale alerts for accounts removed while usage.alerts was disabled', async () => {
  const t = testUsage({ ready: ['local'] });
  let pct = 50;
  let signedIn = true;
  t.f.limits = () =>
    signedIn
      ? [acc({ provider: 'claude', id: 'c1', status: 'ok', asOf: t.sec(), windows: [win('weekly', pct)] })]
      : [acc({ provider: 'claude', status: 'missing', code: 'no_credentials' })];
  await t.poll();
  // Cross the 80% alert threshold to populate this.recent.
  pct = 85;
  t.clock.now += 10 * MIN;
  await t.poll();
  expect(t.snap().alerts?.some((a) => a.key === 'claude:c1')).toBe(true);

  // Turn alerts off, remove account on next poll, then turn alerts back on within ALERT_KEEP.
  t.st.set('usage.alerts', '', false);
  signedIn = false;
  t.clock.now += 10 * MIN;
  await t.poll();
  expect(find(t.snap(), 'claude:c1')).toBeUndefined();
  t.st.set('usage.alerts', '', true);
  expect(t.snap().alerts).toBeUndefined();
});

test('Spend.report does not cache stale pre-disable state when invalidated mid-flight', async () => {
  const t = testUsage({ ready: ['local', 'box'], known: ['local', 'box'], now: Date.UTC(2026, 10, 16, 12) });
  let releaseBox!: () => void;
  const boxGate = new Promise<void>((r) => (releaseBox = r));
  let localCalls = 0;
  let localDone = false;
  let boxEntered = false;
  t.f.cost = async (m) => {
    if (m === 'local') {
      localCalls++;
      localDone = true;
      return report({
        etag: `local-${localCalls}`,
        files: 1,
        failed: ['claude:read'],
        rows: [{ day: '2026-11-16', provider: 'claude', model: 'claude-opus-4-6', cost: 1, requests: 1, priced: true }],
      });
    }
    boxEntered = true;
    await boxGate;
    return report({
      etag: 'box-1',
      files: 1,
      rows: [{ day: '2026-11-16', provider: 'claude', model: 'claude-opus-4-6', cost: 2, requests: 1, priced: true }],
    });
  };
  const inflight = t.report(30, 0);
  // Let local finish its scan before disabling it while box is still scanning.
  await waitFor('local done and box in flight', () => localDone && boxEntered);
  await new Promise((r) => setTimeout(r, 0));
  t.env.ready = ['box'];
  t.env.disabled = ['local'];
  t.u.onMachine({ id: 'local', status: 'disabled', label: 'Local', kind: 'local', enabled: false, updated_at: t.sec() } as never);
  releaseBox();
  await inflight;

  // Next report must not serve the stale pre-disable report from Spend's cache.
  const fresh = (await t.report(30, 0)).rep;
  expect(fresh.machines.local).toMatchObject({ files: 1, disabled: true });
});

// Lazy macOS Keychain gating: claudeKeychain is omitted during unattended
// startup/background polls and only enabled while actively watching Usage or
// on an explicit manual refresh, without evicting previously loaded accounts.
test('claudeKeychain is only sent while watching or on manual refresh, and deferred background polls do not evict Claude accounts', async () => {
  const t = testUsage({ ready: ['local'] });
  const seen: Array<{ kc: boolean | undefined; force: boolean | undefined }> = [];
  let claudeAccounts: Account[] = [];
  t.f.limits = (_m, p) => {
    seen.push({ kc: p.claudeKeychain, force: p.force });
    if (p.claudeKeychain) {
      return [acc({ provider: 'claude', id: 'kc-1', status: 'ok', asOf: t.sec(), windows: [win('weekly', 33)] })];
    }
    return claudeAccounts;
  };

  // 1. Unattended startup poll: claudeKeychain omitted even though setting defaults to true.
  claudeAccounts = [acc({ provider: 'claude', status: 'missing' })];
  await t.poll();
  expect(seen.at(-1)).toEqual({ kc: undefined, force: undefined });

  // 2. Opening the Usage panel (watch) enables claudeKeychain for the active watch window.
  t.clock.now += 5 * MIN;
  t.u.watch();
  await t.poll();
  expect(seen.at(-1)).toEqual({ kc: true, force: undefined });
  expect(find(t.snap(), 'claude:kc-1')?.windows[0]?.usedPct).toBe(33);

  // 3. After the watch window expires, background poll omits claudeKeychain and keeps kc-1 intact
  // even when the machine reports plain missing (absent .credentials.json while Keychain was skipped).
  t.clock.now += 30 * MIN;
  await t.poll();
  expect(seen.at(-1)).toEqual({ kc: undefined, force: undefined });
  expect(find(t.snap(), 'claude:kc-1')?.windows[0]?.usedPct).toBe(33);

  // 4. Manual refresh enables claudeKeychain + force for that poll only.
  t.clock.now += MIN;
  t.u.refresh();
  await t.poll();
  expect(seen.at(-1)).toEqual({ kc: true, force: true });
  t.clock.now += 30 * MIN;
  await t.poll();
  expect(seen.at(-1)).toEqual({ kc: undefined, force: undefined });

  // 5. Turning usage.claudeKeychain off suppresses it even during watch() and refresh().
  t.st.set('usage.claudeKeychain', '', false);
  t.u.watch();
  t.u.refresh();
  t.clock.now += MIN;
  await t.poll();
  expect(seen.at(-1)).toEqual({ kc: undefined, force: true });
  // Now that claudeKeychain is explicitly disabled, plain missing IS definitive and evicts kc-1.
  expect(find(t.snap(), 'claude:kc-1')).toBeUndefined();
});

// Event-driven exact-deadline scheduler: computes exact sleep duration (or null
// when idle/manual/disabled) and wakes immediately on machine ready, settings
// changes, watch, refresh, and agent activity without a 10s polling loop.
test('nextWakeMs computes exact deadlines and run() wakes immediately on events', async () => {
  const t = testUsage({ ready: ['local'] });
  const env = { ready: [] as string[] };
  let polls = 0;
  const paramsSeen: Array<{ m: string; kc?: boolean; force?: boolean }> = [];
  const u = new Usage({
    settings: t.st,
    pricing: fakePricing(),
    limits: async (m, p) => {
      polls++;
      paramsSeen.push({ m, kc: p.claudeKeychain, force: p.force });
      return [acc({ provider: 'claude', id: 'ev-1', status: 'ok', asOf: t.sec(), windows: [win('weekly', 20)] })];
    },
    cost: () => Promise.resolve(report({})),
    ready: () => env.ready,
    known: (m) => env.ready.includes(m),
    broadcast: () => {},
    log: () => {},
    store: { file: '' } as never,
    now: () => t.clock.now,
    status: () => Promise.reject(new Error('offline')),
  });

  // Start in manual mode with no machines connected; no tickMs override (pure event-driven).
  t.st.set('usage.refresh', '', 'manual');
  expect(u.nextWakeMs()).toBe(0); // initial status check due

  const ac = new AbortController();
  const loop = u.run(ac.signal);
  try {
    // Allow initial status pass to settle; manual mode then parks indefinitely (nextWakeMs === null).
    await waitFor('initial status pass settled', () => u.nextWakeMs() === null);
    expect(polls).toBe(0);
    expect(u.nextWakeMs()).toBeNull();

    // First machine connects in manual mode: still 0 polls, still parked indefinitely.
    env.ready = ['local'];
    u.onMachine({ id: 'local', status: 'ready' });
    await new Promise((r) => setTimeout(r, 0));
    expect(polls).toBe(0);
    expect(u.nextWakeMs()).toBeNull();

    // Switching usage.refresh -> adaptive fires settings.onChange and wakes immediately!
    t.st.set('usage.refresh', '', 'adaptive');
    await waitFor('adaptive poll ran', () => polls >= 1);
    expect(polls).toBe(1);
    expect(paramsSeen[0]).toEqual({ m: 'local', kc: undefined, force: undefined });

    // After poll + status poll: adaptive idle (30m) vs status (10m) -> exact min is 10m.
    expect(u.nextWakeMs()).toBe(10 * MIN);
    // Turning off status-feed providers leaves exact 30m idle cadence.
    for (const p of ['claude', 'codex', 'antigravity']) t.st.set(`usage.providers.${p}`, '', false);
    expect(u.nextWakeMs()).toBe(30 * MIN);
    // Agent working shortens deadline to 10m; panel watching shortens to 5m.
    u.onAgent({ m: 'local', data: { terminal: 't1', agent_status: 'working' } });
    expect(u.nextWakeMs()).toBe(10 * MIN);
    u.watch();
    expect(u.nextWakeMs()).toBe(5 * MIN);
    u.onAgent({ m: 'local', data: { terminal: 't1', agent_status: 'idle' } });
    for (const p of ['claude', 'codex', 'antigravity']) t.st.set(`usage.providers.${p}`, '', true);

    // Manual refresh within MIN_REFRESH_GAP schedules exact remaining gap; once clock advances it runs immediately.
    t.st.set('usage.refresh', '', 'manual');
    t.clock.now += 10_000;
    u.refresh();
    expect(u.nextWakeMs()).toBe(MIN_REFRESH_GAP - 10_000);
    t.clock.now += 20_000;
    u.refresh();
    await waitFor('manual refresh poll ran', () => polls >= 2);
    expect(polls).toBe(2);
    expect(paramsSeen[1]).toEqual({ m: 'local', kc: true, force: true });

    // Joining a second machine in adaptive mode wakes immediately and polls only the newcomer.
    t.st.set('usage.refresh', '', 'adaptive');
    env.ready = ['local', 'box'];
    u.onMachine({ id: 'box', status: 'ready' });
    await waitFor('newcomer poll ran', () => polls >= 3);
    expect(polls).toBe(3);
    expect(paramsSeen[2]?.m).toBe('box');
  } finally {
    ac.abort();
    await loop;
  }
});

test('polls primary/local machine first to populate skip, then remote machines with bounded concurrency', async () => {
  const ready = ['local', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6'];
  const t = testUsage({ ready });
  const order: string[] = [];
  const skipsByMachine = new Map<string, string[] | undefined>();
  let inflight = 0;
  let maxInflight = 0;
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((r) => (releaseSlow = r));
  let remotesDone = 0;

  t.f.limits = async (m, p) => {
    order.push(m);
    skipsByMachine.set(m, p.skip);
    if (m === 'local') {
      expect(inflight).toBe(0);
      return [acc({ provider: 'claude', id: 'shared-1', status: 'ok', asOf: t.sec(), windows: [win('weekly', 35)] })];
    }
    inflight++;
    maxInflight = Math.max(maxInflight, inflight);
    try {
      if (m === 'r1') {
        // Slow/hanging SSH machine: other remote machines must still finish while r1 is blocked.
        await slowGate;
      } else {
        await new Promise((r) => setTimeout(r, 0));
        remotesDone++;
        if (remotesDone === 5) releaseSlow();
      }
      return [
        acc({ provider: 'claude', id: 'shared-1', status: 'skipped' }),
        acc({ provider: 'codex', id: `c-${m}`, status: 'ok', asOf: t.sec(), windows: [win('weekly', 10)] }),
      ];
    } finally {
      inflight--;
    }
  };

  await t.poll();
  expect(order[0]).toBe('local');
  expect(maxInflight).toBeGreaterThan(1);
  expect(maxInflight).toBeLessThanOrEqual(POLL_CONCURRENCY);
  for (const r of ready.slice(1)) expect(skipsByMachine.get(r)).toContain('claude:shared-1');
  // Deterministic machine ordering matching ready order.
  expect(find(t.snap(), 'claude:shared-1')?.machines).toEqual(ready);
});

test('multi-machine diagnostics surface failures on machine B when machine A succeeds', async () => {
  const t = testUsage({ ready: ['local', 'box', 'gpu'] });
  let phase = 0;
  t.f.limits = (m) => {
    if (phase === 0) {
      return [
        acc({
          provider: 'antigravity',
          id: 'a1',
          email: 'a1@example.com',
          status: 'ok',
          source: 'ls',
          asOf: t.sec(),
          windows: [win('weekly', 20)],
        }),
      ];
    }
    if (m === 'local') {
      return [
        acc({
          provider: 'antigravity',
          id: 'a1',
          email: 'a1@example.com',
          status: 'ok',
          source: 'ls',
          asOf: t.sec(),
          windows: [win('weekly', 25)],
        }),
      ];
    }
    if (m === 'box') {
      return [acc({ provider: 'antigravity', status: 'error', code: 'no_answer' })];
    }
    throw offline();
  };

  await t.poll();
  phase = 1;
  t.clock.now += 10 * MIN;
  await t.poll();

  const snap = t.snap();
  // Machine-level diagnostics preserve every machine's outcome without masking box or gpu.
  expect(snap.machines.local?.providers?.antigravity).toEqual({ status: 'ok', source: 'ls' });
  expect(snap.machines.box?.providers?.antigravity).toEqual({ status: 'error', code: 'no_answer' });
  expect(snap.machines.gpu).toMatchObject({ status: 'error', code: 'offline' });
  // No phantom unnamed antigravity:@box card created beside antigravity:a1.
  expect(find(snap, 'antigravity:@box')).toBeUndefined();
  const a1 = find(snap, 'antigravity:a1')!;
  expect(a1.status).toBe('ok');
  // gpu RPC failure is attached as an issue on a1 while gpu remains in a1.machines.
  expect(a1.issues).toEqual(expect.arrayContaining([{ machine: 'gpu', status: 'error', code: 'offline' }]));
});

test('stale account visibility marks past-reset, unreachable, and outdated accounts as stale', async () => {
  const t = testUsage({ ready: ['local'] });
  let resp: () => Account[] = () => [
    acc({
      provider: 'antigravity',
      id: 'a1',
      email: 'a1@example.com',
      status: 'ok',
      asOf: t.sec(),
      windows: [win('session', 45, t.sec() + 3600, 18000)],
    }),
  ];
  t.f.limits = () => resp();

  await t.poll();
  const fresh1 = find(t.snap(), 'antigravity:a1')!;
  expect([fresh1.status, fresh1.stale, fresh1.staleReason]).toEqual(['ok', undefined, undefined]);

  // 1. Reset time passed without a fresh read -> stale (past_reset).
  t.clock.now += 3601 * 1000;
  expect(find(t.snap(), 'antigravity:a1')).toMatchObject({ status: 'stale', stale: true, staleReason: 'past_reset' });

  // Fresh poll clears staleness.
  await t.poll();
  const fresh2 = find(t.snap(), 'antigravity:a1')!;
  expect([fresh2.status, fresh2.stale, fresh2.staleReason]).toEqual(['ok', undefined, undefined]);

  // 2. All hosting machines unreachable / not_running -> stale (unreachable).
  resp = () => [acc({ provider: 'antigravity', status: 'missing', code: 'not_running' })];
  t.clock.now += 10 * MIN;
  await t.poll();
  expect(find(t.snap(), 'antigravity:a1')).toMatchObject({ status: 'stale', stale: true, staleReason: 'unreachable' });

  // 3. Account whose fetchedAt exceeds STALE_AFTER without a fresh read -> stale (outdated).
  const t2 = testUsage({ ready: ['local'] });
  t2.f.limits = () => [acc({ provider: 'claude', id: 'c1', status: 'ok', asOf: t2.sec(), windows: [win('weekly', 20)] })];
  await t2.poll();
  expect(find(t2.snap(), 'claude:c1')?.status).toBe('ok');
  t2.clock.now += (STALE_AFTER + 60) * 1000;
  expect(find(t2.snap(), 'claude:c1')).toMatchObject({ status: 'stale', stale: true, staleReason: 'outdated' });
});

test('antigravityCli is never sent on unattended startup and is sent with watching/force when enabled', async () => {
  const t = testUsage({ ready: ['local'] });
  t.st.set('usage.antigravityCli', '', true);
  const seen: Array<{ cli?: boolean; watching?: boolean; force?: boolean }> = [];
  t.f.limits = (_m, p) => {
    seen.push({ cli: p.antigravityCli, watching: p.watching, force: p.force });
    return [acc({ provider: 'antigravity', status: 'missing', code: 'not_running' })];
  };
  // Startup unattended poll: antigravityCli omitted.
  await t.poll();
  expect(seen.at(-1)).toEqual({ cli: undefined, watching: undefined, force: undefined });
  // Watching poll: antigravityCli + watching sent.
  t.clock.now += 5 * MIN;
  t.u.watch();
  await t.poll();
  expect(seen.at(-1)).toEqual({ cli: true, watching: true, force: undefined });
  // Manual refresh after watch expires: antigravityCli + force sent.
  t.clock.now += 10 * MIN;
  t.u.refresh();
  await t.poll();
  expect(seen.at(-1)).toEqual({ cli: true, watching: undefined, force: true });
  // When setting is off, never sent even during watch + refresh.
  t.st.set('usage.antigravityCli', '', false);
  t.clock.now += MIN;
  t.u.watch();
  t.u.refresh();
  await t.poll();
  expect(seen.at(-1)).toEqual({ cli: undefined, watching: true, force: true });
});

test('offline usage schedules no provider or status reads even after watch and machine events', async () => {
  const t = testUsage({ offline: true });
  let requests = 0;
  t.f.status = async () => {
    requests++;
    return Response.json({});
  };
  t.f.limits = () => {
    requests++;
    return [];
  };
  const signal = new AbortController().signal;
  t.u.watch();
  t.u.onMachine({ id: 'box', status: 'ready' });
  await t.u.pollStatus(signal);
  await t.u.pollDue(signal);
  await t.poll();
  expect(requests).toBe(0);
  expect(t.u.due()).toBe(false);
  expect(t.u.nextWakeMs()).toBeNull();
  expect(t.snap()).toMatchObject({ offline: true, interval: 0 });
  expect(() => t.u.refresh()).toThrow();
});

test('status replies cannot undo a newer check, cancellation or a provider being disabled', async () => {
  const t = testUsage({ ready: [] });
  const controller = new AbortController();
  const late = Promise.withResolvers<unknown>();
  t.f.status = async () => Response.json(await late.promise);
  const obsolete = t.u.pollStatus(controller.signal);
  t.f.status = async () => Response.json({ status: { indicator: 'none' } });
  await t.u.pollStatus(controller.signal);
  await obsolete;
  late.resolve({ status: { indicator: 'major' } });
  expect(t.snap().status.claude?.indicator).toBe('none');
  const cancelled = t.u.pollStatus(controller.signal);
  controller.abort();
  const count = t.sent.length;
  await cancelled;
  expect(t.sent.length).toBe(count);
  const removed = t.u.pollStatus(new AbortController().signal);
  t.st.set('usage.providers.claude', '', false);
  await removed;
  expect(t.snap().status.claude).toBeUndefined();
});

test('an offline restart retains the observation time and cached numbers without reporting a new poll', async () => {
  const t = testUsage();
  t.f.limits = () => [acc({ provider: 'codex', id: 'cached', status: 'ok', asOf: t.sec(), windows: [win('weekly', 17)] })];
  await t.poll();
  const original = find(t.snap(), 'codex:cached')!;
  const restored = testUsage({ offline: true, dir: t.dir, now: t.clock.now + MIN });
  await restored.u.loadHistory();
  const s = restored.snap();
  expect(s.updatedAt).toBe(0);
  expect(find(s, 'codex:cached')).toMatchObject({
    status: 'stale',
    staleReason: 'unreachable',
    fetchedAt: original.fetchedAt,
    windows: [{ usedPct: 17 }],
  });
});

test('malformed provider metadata keeps the last good indicator, description and observation time', async () => {
  const t = testUsage({ ready: [] });
  const signal = new AbortController().signal;
  t.f.status = async (url) =>
    Response.json(
      url.includes('google')
        ? [{ severity: 'high', external_desc: 'incident', affected_products: [{ id: 'npdyhgECDJ6tB66MxXyo' }] }]
        : { status: { indicator: 'minor', description: 'first' } },
    );
  await t.u.pollStatus(signal);
  const before = t.snap().status;
  t.clock.now += MIN;
  t.f.status = async (url) =>
    Response.json(
      url.includes('google')
        ? [{ severity: 'high', external_desc: { bad: true }, affected_products: [{ id: 'npdyhgECDJ6tB66MxXyo' }] }]
        : { status: { indicator: url.includes('claude') ? 'major extra-class' : 'none', description: 'x'.repeat(4097) } },
    );
  await t.u.pollStatus(signal);
  expect(t.snap().status).toEqual(before);
  t.f.status = async () =>
    new Response(Buffer.concat([Buffer.from('{"status":{"indicator":"none","description":"'), Buffer.from([0xff]), Buffer.from('"}}')]));
  await t.u.pollStatus(signal);
  expect(t.snap().status).toEqual(before);
});
