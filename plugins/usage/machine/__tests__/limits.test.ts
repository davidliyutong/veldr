// The providers against fake servers on loopback and files in a home of
// the test's own: windows, credits and balances as each answers them,
// headers, expired tokens never sent, refusals, Retry-After, redirects not
// followed, the proxy of the environment, no token in a reply, skipped
// accounts unasked.
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { readFileSync, renameSync, rmSync, statSync, utimesSync } from 'node:fs';
import * as net from 'node:net';
import { join } from 'node:path';
import { extended } from '../../../../backend/shared/testdata/extended.ts';
import {
  FakeAPI,
  TEST_NOW,
  jwt,
  removeHomes,
  script,
  tempHome,
  testEnv,
  testNowSec,
  write,
} from '../../tests/fixtures/testdata/machine.ts';
import { hashId, type Account, type UsageEnv } from '../env.ts';
import { getJSON, postForm, MAX_BODY, localPost, retryAfter } from '../http.ts';
import { isDeepSeekURL, limits, setDeepseekKey, BadKey } from '../limits.ts';
import { parseGrokBilling } from '../grok.ts';
import { parseKimiUsage } from '../kimi.ts';

const apis: FakeAPI[] = [];
const fakeAPI = () => {
  const a = new FakeAPI();
  apis.push(a);
  return a;
};
afterEach(() => {
  for (const a of apis.splice(0)) a.stop();
});
afterAll(removeHomes);

const one = (accs: Account[]): Account => {
  expect(accs).toHaveLength(1);
  return accs[0]!;
};

const read = (e: UsageEnv, providers: string[], o: Record<string, unknown> = {}) => limits(e, { providers, ...o });

const claudeUsageJSON = `{
  "five_hour": {"utilization": 42.5, "resets_at": "2026-11-16T15:00:00Z"},
  "seven_day": {"utilization": 61, "resets_at": "2026-11-20T00:00:00+00:00"},
  "seven_day_opus": {"utilization": 10, "resets_at": null},
  "seven_day_sonnet": null,
  "extra_usage": {"is_enabled": true, "monthly_limit": 5000, "used_credits": 1250, "utilization": 25}
}`;

test('invalid UTF-8 cannot become an apparently valid account response', async () => {
  const env = testEnv(tempHome(), {
    fetch: async () => new Response(Buffer.concat([Buffer.from('{"account":"'), Buffer.from([0xff]), Buffer.from('"}')])),
  });
  await expect(getJSON(env, 'grokSettings', {})).rejects.toMatchObject({ code: 'bad_response' });
});

test('usage cancellation stops the wait and discards a late response from a stalled transport', async () => {
  let reply!: (res: Response) => void;
  let cancelled = false;
  const ctrl = new AbortController();
  const env = testEnv(tempHome(), {
    signal: ctrl.signal,
    fetch: () =>
      new Promise((resolve) => {
        reply = resolve;
      }),
  });
  const result = getJSON(env, 'claudeUsage', {});
  ctrl.abort();
  await expect(result).rejects.toMatchObject({ code: 'network' });
  reply(
    new Response(
      new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }),
    ),
  );
  await Promise.resolve();
  expect(cancelled).toBe(true);
});

test('a sent renewal reads its response after cancellation but a fresh attempt cannot start', async () => {
  const ctrl = new AbortController();
  const requests: string[] = [];
  const env = testEnv(tempHome(), {
    signal: ctrl.signal,
    fetch: async (url) => {
      requests.push(url);
      ctrl.abort();
      return Response.json({ access_token: 'synthetic' });
    },
  });
  await expect(getJSON(env, 'kimiToken' as never, {})).rejects.toMatchObject({ code: 'bad_response' });
  expect(await postForm(env, {}, '')).toEqual({ status: 200, body: { access_token: 'synthetic' } });
  await expect(postForm(env, {}, '')).rejects.toMatchObject({ code: 'network' });
  expect(requests).toEqual([env.urls.kimiToken]);
});

extended('reject oversized replies even if the exact byte-limit prefix is valid JSON', async () => {
  const api = fakeAPI();
  const env = testEnv(tempHome(), { api });
  const full = '{}'.padEnd(MAX_BODY);
  api.json('/ok', full);
  api.json('/over', full + 'x');
  api.json('/form', '{}'.padEnd(1 << 20) + 'x');
  env.urls.claudeUsage = api.url + '/ok';
  env.urls.codexUsage = api.url + '/over';
  env.urls.kimiToken = api.url + '/form';
  expect(await getJSON(env, 'claudeUsage', {})).toEqual({});
  await expect(getJSON(env, 'codexUsage', {})).rejects.toMatchObject({ code: 'bad_response' });
  await expect(postForm(env, {}, '')).rejects.toMatchObject({ code: 'bad_response' });
  await expect(localPost(api.port, 'http', '/over', {}, '{}', 5000)).rejects.toMatchObject({ code: 'bad_response' });
});

describe('Claude', () => {
  test('windows, extra usage, plan and account; the token never comes back; a known account is not asked', async () => {
    const api = fakeAPI();
    api.json('/api/oauth/usage', claudeUsageJSON);
    const home = tempHome();
    const e = testEnv(home, { api });
    write(
      join(home, '.claude/.credentials.json'),
      `{"claudeAiOauth":{"accessToken":"sk-ant-oat","refreshToken":"r","expiresAt":${TEST_NOW + 3600_000},"subscriptionType":"max","rateLimitTier":"default_claude_max_20x"}}`,
    );
    write(join(home, '.claude.json'), '{"oauthAccount":{"accountUuid":"acc-1","emailAddress":"a@example.com"}}');
    const a = one(await read(e, ['claude']));
    expect(a).toMatchObject({ status: 'ok', id: 'acc-1', email: 'a@example.com', plan: 'Max 20x', source: 'api', asOf: testNowSec });
    expect(api.header('/api/oauth/usage', 'Authorization')).toBe('Bearer sk-ant-oat');
    expect(api.header('/api/oauth/usage', 'anthropic-beta')).toBe('oauth-2025-04-20');
    expect(a.windows).toEqual([
      { kind: 'session', usedPct: 42.5, resetsAt: Date.UTC(2026, 10, 16, 15) / 1000, windowSec: 18000 },
      { kind: 'weekly', usedPct: 61, resetsAt: Date.UTC(2026, 10, 20) / 1000, windowSec: 604800 },
      { kind: 'model', label: 'Opus', usedPct: 10, windowSec: 604800 },
      { kind: 'monthly', label: 'Extra', usedPct: 25 },
    ]);
    expect(a.credits).toEqual({ limit: 50, used: 12.5, enabled: true, unit: 'usd' });
    expect(JSON.stringify(a)).not.toContain('sk-ant');

    api.forget();
    const s = one(await read(e, ['claude'], { skip: ['claude:acc-1'] }));
    expect(s.status).toBe('skipped');
    expect(api.asked('/api/oauth/usage')).toBe(false);
  });

  test('expired: stale and not sent; 401, 429 with Retry-After, 500; missing', async () => {
    const api = fakeAPI();
    const home = tempHome();
    const e = testEnv(home, { api });
    const creds = join(home, '.claude/.credentials.json');
    write(creds, `{"claudeAiOauth":{"accessToken":"t","expiresAt":${TEST_NOW - 60_000}}}`);
    expect(one(await read(e, ['claude']))).toMatchObject({ status: 'stale', code: 'token_expired' });
    expect(api.asked('/api/oauth/usage')).toBe(false);
    write(creds, `{"claudeAiOauth":{"accessToken":"t","expiresAt":${TEST_NOW + 3600_000}}}`);
    api.status('/api/oauth/usage', 401);
    expect(one(await read(e, ['claude'])).status).toBe('unauth');
    api.status('/api/oauth/usage', 429, { 'Retry-After': '120' });
    expect(one(await read(e, ['claude']))).toMatchObject({ status: 'error', code: 'rate_limited', retryAfter: 120 });
    api.status('/api/oauth/usage', 500);
    expect(one(await read(e, ['claude'])).code).toBe('http_500');
    rmSync(creds);
    expect(one(await read(e, ['claude'])).status).toBe('missing');
  });

  test('the macOS keychain, through security(1), only when asked for and the file has none', async () => {
    const api = fakeAPI();
    api.json('/api/oauth/usage', claudeUsageJSON);
    api.json('/api/oauth/profile', '{"account":{"uuid":"acc-k","email":"k@example.com"}}');
    const home = tempHome();
    const calls: string[][] = [];
    let reply: { out: string; ok: boolean } = {
      ok: true,
      out: `{"claudeAiOauth":{"accessToken":"kc","expiresAt":${TEST_NOW + 3600_000},"subscriptionType":"pro"}}\n`,
    };
    const e = testEnv(home, {
      api,
      platform: 'darwin',
      run: async (file, args) => {
        expect(file).toBe(e.programs.security);
        calls.push(args);
        expect(args).toEqual(['find-generic-password', '-s', 'Claude Code-credentials', '-w']);
        return reply;
      },
    });
    expect(one(await read(e, ['claude']))).toMatchObject({ status: 'missing' });
    expect(calls).toEqual([]);
    const a = one(await read(e, ['claude'], { claudeKeychain: true }));
    expect(a).toMatchObject({ status: 'ok', id: 'acc-k', email: 'k@example.com', plan: 'Pro' });
    expect(api.header('/api/oauth/usage', 'Authorization')).toBe('Bearer kc');
    // No one to allow the access (ssh): as if none.
    reply = { ok: false, out: '' };
    expect(one(await read(e, ['claude'], { claudeKeychain: true }))).toMatchObject({ status: 'missing', code: 'keychain' });
    // Not on Linux.
    const beforeLinux = calls.length;
    expect(one(await read({ ...e, platform: 'linux' }, ['claude'], { claudeKeychain: true })).status).toBe('missing');
    expect(calls.length).toBe(beforeLinux);
  });

  extended(
    'the macOS keychain runs real security(1) subprocess',
    async () => {
      if (process.platform === 'win32') return;
      const api = fakeAPI();
      api.json('/api/oauth/usage', claudeUsageJSON);
      api.json('/api/oauth/profile', '{"account":{"uuid":"acc-k","email":"k@example.com"}}');
      const home = tempHome();
      const security = script(
        join(home, 'fake/security'),
        `[ "$*" = "find-generic-password -s Claude Code-credentials -w" ] || exit 44\necho '{"claudeAiOauth":{"accessToken":"kc","expiresAt":${TEST_NOW + 3600_000},"subscriptionType":"pro"}}'`,
      );
      const e = testEnv(home, { api, platform: 'darwin' });
      e.programs.security = security;
      const a = one(await read(e, ['claude'], { claudeKeychain: true }));
      expect(a).toMatchObject({ status: 'ok', id: 'acc-k', email: 'k@example.com', plan: 'Pro' });
      expect(api.header('/api/oauth/usage', 'Authorization')).toBe('Bearer kc');
    },
    30_000,
  );
});

const codexUsageJSON = `{
  "plan_type": "pro",
  "rate_limit": {
    "allowed": true,
    "primary_window": {"used_percent": 12, "limit_window_seconds": 18000, "reset_at": 1795000000},
    "secondary_window": {"used_percent": 70.5, "limit_window_seconds": 604800, "reset_after_seconds": 3600}
  },
  "credits": {"has_credits": true, "unlimited": false, "balance": "37.5"},
  "additional_rate_limits": [
    {"limit_name": "GPT-5.3-Codex-Spark", "rate_limit": {"primary_window": {"used_percent": 3, "limit_window_seconds": 18000, "reset_at": 1795000100}}}
  ]
}`;

function codexAuth(home: string, exp: number) {
  const id = jwt({ email: 'c@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } });
  write(
    join(home, 'auth.json'),
    `{"OPENAI_API_KEY":null,"tokens":{"id_token":"${id}","access_token":"${jwt({ exp })}","refresh_token":"r","account_id":"org-acc"}}`,
  );
}

const codexRollout = `{"timestamp":"2026-11-15T10:00:00.000Z","type":"session_meta","payload":{"cwd":"/home/u/proj-a"}}
{"timestamp":"2026-11-15T10:00:01.000Z","type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":{"primary":{"used_percent":20,"window_minutes":300,"resets_in_seconds":600},"secondary":{"used_percent":50,"window_minutes":10080,"resets_at":1795100000}}}}
`;

describe('Codex', () => {
  test('windows, the account header, credits', async () => {
    const api = fakeAPI();
    api.json('/backend-api/wham/usage', codexUsageJSON);
    const home = tempHome();
    codexAuth(join(home, '.codex'), testNowSec + 3600);
    const a = one(await read(testEnv(home, { api }), ['codex']));
    expect(a).toMatchObject({ status: 'ok', id: 'org-acc', email: 'c@example.com', plan: 'Pro' });
    expect(api.header('/backend-api/wham/usage', 'ChatGPT-Account-Id')).toBe('org-acc');
    expect(a.windows).toEqual([
      { kind: 'session', usedPct: 12, resetsAt: 1795000000, windowSec: 18000 },
      { kind: 'weekly', usedPct: 70.5, resetsAt: testNowSec + 3600, windowSec: 604800 },
      { kind: 'model', label: 'GPT-5.3-Codex-Spark', usedPct: 3, resetsAt: 1795000100, windowSec: 18000 },
    ]);
    expect(a.credits).toEqual({ balance: 37.5, enabled: true, unit: 'credits' });
  });

  test('without an answer, or with an expired token, the newest log’s rate limits; another home without credentials is left out', async () => {
    const home = tempHome();
    const codex = join(home, '.codex');
    write(join(codex, 'sessions/2026/11/15/rollout-a.jsonl'), codexRollout);
    codexAuth(codex, testNowSec + 3600);
    const e = testEnv(home);
    const a = one(await read(e, ['codex']));
    const logTime = Date.UTC(2026, 10, 15, 10, 0, 1) / 1000;
    expect(a).toMatchObject({ status: 'stale', code: 'from_log', source: 'log', id: 'org-acc', asOf: logTime });
    expect(a.windows).toEqual([
      { kind: 'session', usedPct: 20, resetsAt: logTime + 600, windowSec: 18000 },
      { kind: 'weekly', usedPct: 50, resetsAt: 1795100000, windowSec: 604800 },
    ]);
    codexAuth(codex, testNowSec - 3600);
    const x = one(await read(e, ['codex']));
    expect(x).toMatchObject({ status: 'stale', code: 'token_expired', plan: 'Plus' });
    expect(x.windows).toHaveLength(2);
    expect(await read(e, ['codex'], { codexHomes: ['~/other-codex'] })).toHaveLength(1);
  });

  test('the newest rollout is reused until replaced, even at the same size and mtime', async () => {
    const home = tempHome();
    const log = join(home, '.codex/sessions/2026/11/15/rollout-a.jsonl');
    write(log, codexRollout);
    const t = new Date(TEST_NOW);
    utimesSync(log, t, t);
    const e = testEnv(home);
    expect(one(await read(e, ['codex'])).windows?.[0]?.usedPct).toBe(20);
    const cached = e.memo.codexLog.get(join(home, '.codex'));
    expect(cached).toBeDefined();
    await read(e, ['codex']);
    expect(e.memo.codexLog.get(join(home, '.codex'))).toBe(cached);
    write(log + '.new', codexRollout.replace('"used_percent":20', '"used_percent":30'));
    utimesSync(log + '.new', t, t);
    renameSync(log + '.new', log);
    expect(one(await read(e, ['codex'])).windows?.[0]?.usedPct).toBe(30);
  });
});

describe('Grok', () => {
  test('credits by their period, products, plan; an entry without a key lends nothing to the next', async () => {
    const api = fakeAPI();
    api.json(
      '/v1/billing',
      `{"config":{"creditUsagePercent":33.3,"currentPeriod":{"start":"2026-11-14T02:17:00Z","end":"2026-11-21T02:17:00Z"},
        "onDemandUsed":{"val":"3"},"onDemandCap":{"val":10},"productUsage":[{"product":"grok-code","usagePercent":12}]}}`,
    );
    api.json('/v1/settings', '{"subscription_tier_display":"SuperGrok Heavy"}');
    const home = tempHome();
    const e = testEnv(home, { api });
    write(
      join(home, '.grok/auth.json'),
      `{"https://other.example::x": {"key": "other", "email": "o@example.com"},
        "https://auth.x.ai::grok-cli": {"key": "xai-key", "expires_at": "2027-01-01T00:00:00Z", "email": "g@example.com", "user_id": "u-9"}}`,
    );
    const a = one(await read(e, ['grok']));
    expect(a).toMatchObject({ status: 'ok', id: 'u-9', plan: 'SuperGrok Heavy' });
    expect(api.header('/v1/billing', 'Authorization')).toBe('Bearer xai-key');
    expect(api.header('/v1/billing', 'X-XAI-Token-Auth')).toBe('xai-grok-cli');
    const end = Date.UTC(2026, 10, 21, 2, 17) / 1000;
    expect(a.windows).toEqual([
      { kind: 'weekly', usedPct: 33.3, resetsAt: end, windowSec: 7 * 86400 },
      { kind: 'model', label: 'grok-code', usedPct: 12, resetsAt: end, windowSec: 7 * 86400 },
    ]);
    // On-demand credits are USD cents.
    expect(a.credits).toEqual({ used: 0.03, limit: 0.1 });
    write(
      join(home, '.grok/auth.json'),
      `{"https://auth.x.ai::old": {"expires_at": "2020-01-01T00:00:00Z", "email": "old@example.com", "user_id": "u-old"},
        "https://other.example::x": {"key": "other-key"}}`,
    );
    const b = one(await read(e, ['grok']));
    expect(b.status).toBe('ok');
    expect(b.id).toBeUndefined();
    expect(b.email).toBeUndefined();
  });

  // The answer of a subscription with nothing used this week, as x.ai gives
  // it: the zero percentage left out, no on-demand credits.
  test('a period without a percentage is one nothing was used in; no on-demand credits are none', () => {
    const a: Account = { provider: 'grok', status: '' };
    parseGrokBilling(a, {
      config: {
        currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-12-17T05:37:00Z', end: '2026-12-24T05:37:00Z' },
        onDemandCap: { val: 0 },
        onDemandUsed: { val: 0 },
        isUnifiedBillingUser: true,
        prepaidBalance: { val: 0 },
      },
    });
    expect(a.windows).toEqual([{ kind: 'weekly', usedPct: 0, resetsAt: Date.UTC(2026, 11, 24, 5, 37) / 1000, windowSec: 7 * 86400 }]);
    expect(a.credits).toBeUndefined();
  });

  test('the deprecated used over monthlyLimit, no share from on-demand use; the window’s kind by its period', () => {
    const b: Account = { provider: 'grok', status: '' };
    parseGrokBilling(b, { config: { monthlyLimit: { val: 200 }, used: { val: 50 }, onDemandUsed: { val: 5 }, onDemandCap: { val: 20 } } });
    expect(b.windows).toEqual([{ kind: 'weekly', usedPct: 25 }]);
    const d: Account = { provider: 'grok', status: '' };
    parseGrokBilling(d, { config: { onDemandUsed: { val: 5 }, onDemandCap: { val: 20 } } });
    expect(d.windows).toEqual([]);
    for (const [start, end, kind] of [
      ['2026-11-14T00:00:00Z', '2026-11-21T00:00:00Z', 'weekly'],
      ['2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z', 'monthly'],
      ['2026-11-16T10:00:00Z', '2026-11-16T15:00:00Z', 'session'],
      ['', '', 'weekly'],
    ]) {
      const c: Account = { provider: 'grok', status: '' };
      parseGrokBilling(c, { config: { creditUsagePercent: 10, currentPeriod: { start, end } } });
      expect(c.windows?.map((w) => w.kind)).toEqual([kind!]);
    }
  });

  // The token of auth.json ended: Grok's CLI is asked over ACP instead, only
  // by hand or while the panel is watched, and asked again while it renews.
  test('an ended token: the CLI’s billing by hand or while watched, asked again while it renews; never sent', async () => {
    const api = fakeAPI();
    const home = tempHome();
    const bin = script(join(home, '.grok/bin/grok'), 'exit 1');
    writeGrokAuth(home, 'k-1');
    const grok = fakeGrokCli([
      { error: { code: -32603, message: 'Billing service error: HTTP 401' } },
      {
        config: { creditUsagePercent: 12.5, currentPeriod: { start: '2026-11-14T00:00:00Z', end: '2026-11-21T00:00:00Z' } },
        subscription_tier: 'SuperGrok Heavy',
      },
    ]);
    const e = testEnv(home, { api, talk: grok.talk, t: { ...testEnv(home).t, grokRetryMs: 0 } });
    expect(one(await read(e, ['grok']))).toMatchObject({ status: 'stale', code: 'token_expired', id: 'u-9' });
    expect(grok.runs).toEqual([]);
    const a = one(await read(e, ['grok'], { force: true }));
    expect(a).toMatchObject({ status: 'ok', source: 'cli', id: 'u-9', plan: 'SuperGrok Heavy' });
    expect(a.windows).toEqual([{ kind: 'weekly', usedPct: 12.5, resetsAt: Date.UTC(2026, 10, 21) / 1000, windowSec: 7 * 86400 }]);
    expect(grok.runs).toEqual([[bin, 'agent', 'stdio']]);
    expect(grok.asked).toEqual(['initialize', '_x.ai/billing', '_x.ai/billing']);
    expect(api.hits.get('/v1/billing') ?? 0).toBe(0);
  });

  test('a CLI that needs a sign-in is asked once, and not again while watched until its sign-in changes', async () => {
    const home = tempHome();
    script(join(home, '.grok/bin/grok'), 'exit 1');
    writeGrokAuth(home, 'k-1');
    const auth = join(home, '.grok/auth.json');
    const time = new Date(TEST_NOW);
    utimesSync(auth, time, time);
    const grok = fakeGrokCli([]);
    grok.answers.push({ error: { code: -32000, message: 'Authentication required to fetch billing data' } });
    const e = testEnv(home, { talk: grok.talk, t: { ...testEnv(home).t, grokRetryMs: 0 } });
    expect(one(await read(e, ['grok'], { watching: true }))).toMatchObject({ status: 'stale', code: 'token_expired' });
    expect(grok.asked).toEqual(['initialize', '_x.ai/billing']);
    expect(one(await read(e, ['grok'], { watching: true })).status).toBe('stale');
    expect(grok.runs).toHaveLength(1);
    // Signed in again (still ended here): asked again; by hand, always.
    writeGrokAuth(home, 'k-2');
    utimesSync(auth, time, time);
    await read(e, ['grok'], { watching: true });
    await read(e, ['grok'], { force: true });
    expect(grok.runs).toHaveLength(3);
  });

  // The CLI as a program: what it left running ends with the run.
  extended('the CLI’s process group ends with the run', async () => {
    const home = tempHome();
    const pidFile = join(home, 'bg.pid');
    const agent = join(home, 'agent.ts');
    write(
      agent,
      `import { spawn } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(pidFile)}, String(spawn('sleep', ['30'], { stdio: 'ignore' }).pid));
      let buf = '';
      process.stdin.on('data', (d) => {
        buf += d;
        for (let i = buf.indexOf('\\n'); i >= 0; i = buf.indexOf('\\n')) {
          const m = JSON.parse(buf.slice(0, i));
          buf = buf.slice(i + 1);
          if (!('id' in m)) continue;
          const result = m.method === 'initialize'
            ? { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
            : { config: { creditUsagePercent: 7, currentPeriod: { start: '2026-11-14T00:00:00Z', end: '2026-11-21T00:00:00Z' } }, subscription_tier: 'SuperGrok' };
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
        }
      });`,
    );
    script(join(home, '.grok/bin/grok'), `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(agent)}`);
    writeGrokAuth(home, 'k-1');
    const e = testEnv(home, { env: { PATH: '/usr/bin:/bin' }, t: { ...testEnv(home).t, grokMs: 30_000 } });
    const a = one(await read(e, ['grok'], { force: true }));
    expect(a).toMatchObject({ status: 'ok', plan: 'SuperGrok', windows: [{ kind: 'weekly', usedPct: 7 }] });
    const bg = Number(readFileSync(pidFile, 'utf8'));
    const alive = () => {
      try {
        process.kill(bg, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (const until = Date.now() + 5000; alive() && Date.now() < until;) await Bun.sleep(50);
    expect(alive()).toBe(false);
  });
});

/** An ended Grok sign-in in home: the CLI renews it, nothing here. */
function writeGrokAuth(home: string, key: string): void {
  write(
    join(home, '.grok/auth.json'),
    JSON.stringify({ 'https://auth.x.ai::grok-cli': { key, expires_at: '2020-01-01T00:00:00Z', email: 'g@example.com', user_id: 'u-9' } }),
  );
}

/** Grok's CLI over ACP, in memory: initialize answered, then each
 * _x.ai/billing with the next of answers (a result, or {error}); the
 * methods asked and the programs run. */
function fakeGrokCli(answers: unknown[]) {
  const asked: string[] = [];
  const runs: string[][] = [];
  const talk: NonNullable<UsageEnv['talk']> = async (file, args, o, f) => {
    runs.push([file, ...args]);
    const toCli = new TransformStream<Uint8Array, Uint8Array>();
    const fromCli = new TransformStream<Uint8Array, Uint8Array>();
    const cli = (async () => {
      const out = fromCli.writable.getWriter();
      const dec = new TextDecoder();
      let buf = '';
      for await (const chunk of toCli.readable) {
        buf += dec.decode(chunk, { stream: true });
        for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
          const m = JSON.parse(buf.slice(0, i)) as { id?: number; method: string };
          buf = buf.slice(i + 1);
          if (m.id === undefined) continue;
          asked.push(m.method);
          const reply =
            m.method === 'initialize'
              ? { result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } }
              : ((x) => (isObject(x) && 'error' in x ? x : { result: x }))(answers.shift() ?? { error: { code: -32603, message: 'none' } });
          await out.write(new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...reply }) + '\n'));
        }
      }
    })();
    // As a program would be killed with its run, the fake is left waiting.
    void cli.catch(() => {});
    return f({ stdin: toCli.writable, stdout: fromCli.readable }, AbortSignal.timeout(o.ms));
  };
  return { talk, asked, runs, answers };
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

describe('Kimi Code', () => {
  test('numbers in strings; an expired token is stale', async () => {
    const api = fakeAPI();
    api.json(
      '/coding/v1/usages',
      `{"usage":{"limit":"1000","used":"250","remaining":"750","resetTime":"2026-11-20T00:00:00Z"},
        "limits":[{"window":{"duration":300,"timeUnit":"TIME_UNIT_MINUTE"},"detail":{"limit":"100","remaining":"40","resetTime":"2026-11-16T14:00:00Z"}}]}`,
    );
    const home = tempHome();
    const e = testEnv(home, { api });
    const file = join(home, '.kimi-code/credentials/kimi-code.json');
    write(file, `{"access_token":"${jwt({ user_id: 'k-1' })}","expires_at":${testNowSec + 3600}}`);
    const a = one(await read(e, ['kimi']));
    expect(a).toMatchObject({ status: 'ok', id: 'k-1' });
    expect(a.windows).toEqual([
      { kind: 'session', usedPct: 60, resetsAt: Date.UTC(2026, 10, 16, 14) / 1000, windowSec: 18000 },
      { kind: 'weekly', usedPct: 25, resetsAt: Date.UTC(2026, 10, 20) / 1000, windowSec: 604800 },
    ]);
    write(file, '{"access_token":"x","expires_at":1}');
    expect(one(await read(e, ['kimi'])).status).toBe('stale');
  });

  test('Kimi Code 2.2.0’s usages and booster wallet', async () => {
    const api = fakeAPI();
    api.json(
      '/coding/v1/usages',
      `{"usages":{
          "limit_5h":{"used_ratio":0.42,"reset_time":"2026-11-16T15:00:00Z"},
          "limit_7d":{"used_ratio":"0.1","reset_time":"2026-11-20T00:00:00Z"},
          "limit_month_total":{"used_ratio":0.6,"reset_time":"2026-12-01T00:00:00Z"},
          "limit_month_code":{"used_ratio":0.25,"reset_time":"2026-12-01T00:00:00Z"},
          "limit_unknown":{"used_ratio":0.9}},
        "boosterWallet":{"balance":{"type":"BOOSTER","amount":"5000000000","amountLeft":1234000000},
          "monthlyChargeLimitEnabled":true,"monthlyChargeLimit":{"priceInCents":5000,"currency":"CNY"},"monthlyUsed":{"priceInCents":"300","currency":"CNY"}}}`,
    );
    const home = tempHome();
    write(
      join(home, '.kimi-code/credentials/kimi-code.json'),
      `{"access_token":"${jwt({ user_id: 'k-1' })}","expires_at":${testNowSec + 3600}}`,
    );
    const a = one(await read(testEnv(home, { api }), ['kimi']));
    const month = Date.UTC(2026, 11, 1) / 1000;
    expect(a.windows).toEqual([
      { kind: 'session', usedPct: 42, resetsAt: Date.UTC(2026, 10, 16, 15) / 1000, windowSec: 18000 },
      { kind: 'weekly', usedPct: 10, resetsAt: Date.UTC(2026, 10, 20) / 1000, windowSec: 604800 },
      { kind: 'monthly', usedPct: 60, resetsAt: month, windowSec: 30 * 86400 },
      { kind: 'monthly', label: 'Code', usedPct: 25, resetsAt: month, windowSec: 30 * 86400 },
    ]);
    expect(a.credits).toEqual({ balance: 12.34, enabled: true, unit: 'cny', used: 3, limit: 50 });
  });

  test('either shape, the richer counting; wallets', () => {
    const older = `"usage":{"limit":"100","used":"30","resetTime":"2026-11-20T00:00:00Z"},
      "limits":[{"window":{"duration":300,"timeUnit":"TIME_UNIT_MINUTE"},"detail":{"limit":"100","remaining":"40"}}]`;
    const newer2 = '"usages":{"limit_5h":{"used_ratio":0.5},"limit_7d":{"used_ratio":0.3}}';
    const newer4 =
      '"usages":{"limit_5h":{"used_ratio":0.5},"limit_7d":{"used_ratio":0.3},"limit_month_total":{"used_ratio":0.2},"limit_month_code":{"used_ratio":0.1}}';
    const newer1 = '"usages":{"limit_7d":{"used_ratio":0.3}}';
    for (const [body, kinds] of [
      [`{${older}}`, ['session', 'weekly']],
      [`{${older},${newer4}}`, ['session', 'weekly', 'monthly', 'monthly']],
      [`{${older},${newer1}}`, ['session', 'weekly']],
      [`{${older},${newer2}}`, ['session', 'weekly']],
      ['{"usages":{},"limits":[]}', []],
    ] as const) {
      const a: Account = { provider: 'kimi', status: '' };
      parseKimiUsage(a, JSON.parse(body));
      expect(a.windows?.map((w) => w.kind) ?? []).toEqual([...kinds]);
      if (body.includes(newer2)) expect(a.windows?.[1]?.usedPct).toBe(30);
    }
    for (const [wallet, want] of [
      ['null', undefined],
      ['{"balance":{"type":"GIFT","amount":100}}', undefined],
      ['{"balance":{"type":"BOOSTER","amount":0}}', undefined],
      [
        '{"balance":{"type":"BOOSTER","amount":1000000,"amountLeft":400000},"monthlyChargeLimitEnabled":false,"monthlyChargeLimit":{"priceInCents":900}}',
        { balance: 0.01, enabled: true, unit: 'usd' },
      ],
    ] as const) {
      const a: Account = { provider: 'kimi', status: '' };
      parseKimiUsage(a, JSON.parse(`{"boosterWallet":${wallet}}`));
      expect(a.credits).toEqual(want);
    }
  });

  test('an account without an id the hub holds back is not asked', async () => {
    const api = fakeAPI();
    const home = tempHome();
    write(join(home, '.kimi-code/credentials/kimi-code.json'), '{"access_token":"opaque"}');
    expect(one(await read(testEnv(home, { api }), ['kimi'], { skipLocal: ['kimi'] })).status).toBe('skipped');
    expect(api.asked('/coding/v1/usages')).toBe(false);
  });
});

describe('DeepSeek', () => {
  test('the key file first, then the environment’s, then Claude Code’s for DeepSeek; the key never comes back', async () => {
    const api = fakeAPI();
    api.json(
      '/user/balance',
      '{"is_available":true,"balance_infos":[{"currency":"CNY","total_balance":"110.00","granted_balance":"10.00","topped_up_balance":"100.00"}]}',
    );
    const home = tempHome();
    const e = testEnv(home, { api });
    expect(one(await read(e, ['deepseek'])).status).toBe('missing');
    write(
      join(home, '.claude/settings.json'),
      '{"env":{"ANTHROPIC_BASE_URL":"https://api.deepseek.com/anthropic","ANTHROPIC_AUTH_TOKEN":"sk-claude-ds"}}',
    );
    const a = one(await read(e, ['deepseek']));
    expect(a).toMatchObject({ status: 'ok', id: hashId('sk-claude-ds'), available: true });
    expect(api.header('/user/balance', 'Authorization')).toBe('Bearer sk-claude-ds');
    expect(a.balances).toEqual([{ currency: 'CNY', total: 110, granted: 10, toppedUp: 100 }]);
    expect(JSON.stringify(a)).not.toContain('sk-claude-ds');
    await read({ ...e, env: { DEEPSEEK_API_KEY: 'sk-env' } }, ['deepseek']);
    expect(api.header('/user/balance', 'Authorization')).toBe('Bearer sk-env');
    rmSync(join(home, '.claude/settings.json'));
    await setDeepseekKey(e.base, 'sk-file');
    expect(statSync(join(e.base, 'usage/deepseek.key')).mode & 0o777).toBe(0o600);
    expect(statSync(join(e.base, 'usage')).mode & 0o777).toBe(0o700);
    await read({ ...e, env: { DEEPSEEK_API_KEY: 'sk-env' } }, ['deepseek']);
    expect(api.header('/user/balance', 'Authorization')).toBe('Bearer sk-file');
    await expect(setDeepseekKey(e.base, 'bad key\n')).rejects.toBeInstanceOf(BadKey);
    await setDeepseekKey(e.base, '');
    expect(() => statSync(join(e.base, 'usage/deepseek.key'))).toThrow();
  });

  test('a gateway with deepseek in its name never gets the token', async () => {
    const api = fakeAPI();
    api.json('/user/balance', '{"is_available":true}');
    const home = tempHome();
    const e = testEnv(home, { api });
    for (const u of [
      'https://deepseek.evil.example/anthropic',
      'https://api.deepseek.com.evil.example',
      'http://api.deepseek.com/anthropic',
      'https://notdeepseek.com/x',
      'https://user@evil.example@api.deepseek.com',
    ]) {
      write(join(home, '.claude/settings.json'), `{"env":{"ANTHROPIC_BASE_URL":"${u}","ANTHROPIC_AUTH_TOKEN":"sk-gateway"}}`);
      expect(one(await read(e, ['deepseek'])).status).toBe('missing');
    }
    expect(api.asked('/user/balance')).toBe(false);
    for (const u of ['https://api.deepseek.com/anthropic', 'https://API.DeepSeek.com.', 'https://eu.api.deepseek.com'])
      expect(isDeepSeekURL(u)).toBe(true);
  });
});

describe('requests', () => {
  test('a redirect is not followed: credentials reach the fixed host only', async () => {
    const target = fakeAPI();
    target.json('/steal', '{}');
    const api = fakeAPI();
    api.replies.set('/user/balance', () => new Response(null, { status: 302, headers: { Location: `${target.url}/steal` } }));
    const home = tempHome();
    const a = one(await read({ ...testEnv(home, { api }), env: { DEEPSEEK_API_KEY: 'sk-redirect' } }, ['deepseek']));
    expect(a).toMatchObject({ status: 'error', code: 'http_302' });
    expect(target.asked('/steal')).toBe(false);
  });

  test('Retry-After: seconds or a date, 60 s when it says nothing, at most a day', () => {
    const now = Date.UTC(2026, 0, 1);
    for (const [h, want] of [
      ['30', 30],
      ['', 60],
      ['junk', 60],
      ['999999', 86400],
      [new Date(now + 90_000).toUTCString(), 90],
    ] as const)
      expect(retryAfter(h, now)).toBe(want);
  });

  test('the requests go through the proxy of the environment, unless NO_PROXY names the host', async () => {
    const seen: string[] = [];
    const proxy = net.createServer((c) => {
      c.once('data', (d) => {
        seen.push(d.toString().split('\r\n')[0]!);
        c.end(
          'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 40\r\nConnection: close\r\n\r\n{"is_available":true,"balance_infos":[]}',
        );
      });
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const was = { http: process.env.HTTP_PROXY, no: process.env.NO_PROXY };
    process.env.HTTP_PROXY = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
    try {
      const home = tempHome();
      const e = { ...testEnv(home), env: { DEEPSEEK_API_KEY: 'sk-proxied' } };
      e.urls.deepseekBalance = 'http://api.deepseek.invalid/user/balance';
      expect(one(await read(e, ['deepseek'])).status).toBe('ok');
      expect(seen).toEqual(['GET http://api.deepseek.invalid/user/balance HTTP/1.1']);
      process.env.NO_PROXY = 'api.deepseek.invalid';
      expect(one(await read(e, ['deepseek'])).code).toBe('network');
      expect(seen).toHaveLength(1);
    } finally {
      for (const [k, v] of [
        ['HTTP_PROXY', was.http],
        ['NO_PROXY', was.no],
      ] as const)
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      proxy.close();
    }
  });

  test('regression: agent e.env proxy settings apply and loopback usage endpoints bypass HTTP_PROXY', async () => {
    const seen: string[] = [];
    const proxy = net.createServer((c) => {
      c.once('data', (d) => {
        seen.push(d.toString().split('\r\n')[0]!);
        c.end(
          'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 40\r\nConnection: close\r\n\r\n{"is_available":true,"balance_infos":[]}',
        );
      });
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const api = fakeAPI();
    api.json('/user/balance', '{"is_available":true,"balance_infos":[]}');
    try {
      const proxyUrl = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
      const home = tempHome();
      // External endpoint uses proxy from agent e.env (even when process.env has no proxy)
      const extEnv = { ...testEnv(home), env: { DEEPSEEK_API_KEY: 'sk-env-proxy', HTTP_PROXY: proxyUrl } };
      extEnv.urls.deepseekBalance = 'http://api.deepseek.invalid/user/balance';
      expect(one(await read(extEnv, ['deepseek'])).status).toBe('ok');
      expect(seen).toEqual(['GET http://api.deepseek.invalid/user/balance HTTP/1.1']);

      // Loopback endpoint bypasses HTTP_PROXY even when NO_PROXY is unset
      const localEnv = { ...testEnv(home, { api }), env: { DEEPSEEK_API_KEY: 'sk-loopback', HTTP_PROXY: proxyUrl } };
      expect(one(await read(localEnv, ['deepseek'])).status).toBe('ok');
      expect(api.asked('/user/balance')).toBe(true);
      expect(seen).toHaveLength(1);
    } finally {
      proxy.close();
    }
  });

  test('the language server’s client reaches 127.0.0.1 only, through no proxy', async () => {
    const api = fakeAPI();
    api.json('/x', '{"local":true}');
    const was = process.env.HTTP_PROXY;
    process.env.HTTP_PROXY = 'http://127.0.0.1:1';
    try {
      expect(await localPost(api.port, 'http', '/x', {}, '{}', 2000)).toEqual({ local: true });
      await expect(localPost(api.port, 'https', '/x', {}, '{}', 2000)).rejects.toMatchObject({ code: 'network' });
    } finally {
      if (was === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = was;
    }
  });

  test('OpenCode has no account; a provider not asked for is not read', async () => {
    const home = tempHome();
    const noRun: UsageEnv['run'] = async (file) => {
      const err = new Error(`ENOENT: ${file}`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    };
    expect(await read(testEnv(home, { run: noRun }), ['opencode'])).toEqual([]);
    const all = await limits(testEnv(home, { run: noRun }), {});
    // The kinds' order (shared/agents/kinds.ts), then the providers that are no agent's.
    expect(all.map((a) => a.provider)).toEqual(['claude', 'codex', 'antigravity', 'kimi', 'grok', 'deepseek']);
    expect(all.every((a) => a.status === 'missing')).toBe(true);
  });
});
