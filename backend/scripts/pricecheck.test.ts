// The price table's comparison with LiteLLM's (RELEASING.md).
import { reviewQueue } from './price-review.ts';
import { expect, test } from 'bun:test';
import { compare, parse, type PriceTable } from './pricecheck.ts';

const fixture = `{
  "sample_spec": {"litellm_provider": "openai", "mode": "chat"},
  "xai/grok-4.7": {"litellm_provider": "xai", "mode": "chat", "input_cost_per_token": 2e-6, "output_cost_per_token": 6e-6,
    "cache_read_input_token_cost": 5e-7, "input_cost_per_token_above_200k_tokens": 4e-6, "output_cost_per_token_above_200k_tokens": 1.2e-5},
  "xai/grok-4.6": {"litellm_provider": "xai", "mode": "chat", "input_cost_per_token": 2e-6, "output_cost_per_token": 7e-6},
  "xai/grok-5": {"litellm_provider": "xai", "mode": "chat", "input_cost_per_token": 3e-6, "output_cost_per_token": 9e-6},
  "xai/grok-5-image": {"litellm_provider": "xai", "mode": "image_generation", "input_cost_per_token": 1e-6, "output_cost_per_token": 1e-6},
  "claude-opus-5-5-20261001": {"litellm_provider": "anthropic", "mode": "chat", "input_cost_per_token": 4e-6, "output_cost_per_token": 2e-5,
    "cache_read_input_token_cost": 2e-7, "cache_creation_input_token_cost": 5e-6},
  "gpt-5.9-realtime": {"litellm_provider": "openai", "mode": "chat", "input_cost_per_token": 1e-6, "output_cost_per_token": 1e-6},
  "claude-opus-4-20250514": {"litellm_provider": "anthropic", "mode": "chat", "input_cost_per_token": 1.5e-5, "output_cost_per_token": 7.5e-5},
  "claude-opus-4-5": {"litellm_provider": "anthropic", "mode": "chat", "input_cost_per_token": 5e-6, "output_cost_per_token": 2.5e-5},
  "gpt-5.9": {"litellm_provider": "openai", "mode": "chat", "input_cost_per_token": 1e-6, "output_cost_per_token": 1e-6},
  "gpt-5.9-2026-12-01": {"litellm_provider": "openai", "mode": "chat", "input_cost_per_token": 1e-6, "output_cost_per_token": 1e-6},
  "gpt-4o": {"litellm_provider": "openai", "mode": "chat", "input_cost_per_token": 1e-6, "output_cost_per_token": 1e-6},
  "gemini/gemini-4-neon": {"litellm_provider": "gemini", "mode": "chat", "input_cost_per_token": 3e-6, "output_cost_per_token": 1.5e-5, "cache_read_input_token_cost": 1.5e-7},
  "gemini/gemini-4-live": {"litellm_provider": "gemini", "mode": "chat", "input_cost_per_token": 1e-6, "output_cost_per_token": 1e-6},
  "moonshot/kimi-k3.1-pro": {"litellm_provider": "moonshot", "mode": "chat", "input_cost_per_token": 2e-6, "output_cost_per_token": 1e-5, "cache_read_input_token_cost": 2e-7}
}`;

test('compare', () => {
  const ours: PriceTable = {
    grok: {
      'grok-4.7': {
        tiers: [
          { inputMax: 199999, input: 2, cached: 0.5, output: 6 },
          { inputMax: null, input: 4, cached: 1, output: 12 },
        ],
      },
      'grok-4.6': { tiers: [{ inputMax: null, input: 2, cached: 0.5, output: 6 }] },
    },
    claude: {
      // A dated version of LiteLLM's matches; the cache write differs.
      'claude-opus-5-5': { tiers: [{ inputMax: null, input: 4, cached: 0.2, output: 20, cacheWrite: 2 }] },
      'claude-gone': { source: 'https://example.com', tiers: [{ inputMax: null, input: 1, cached: 0, output: 1 }] },
      // Its dated version, not Opus 4.5, which starts with its name.
      'claude-opus-4': { tiers: [{ inputMax: null, input: 15, cached: 0, output: 75 }] },
    },
    antigravity: { 'gemini-4-neon': { tiers: [{ inputMax: null, input: 3, cached: 0.15, output: 15 }] } },
    kimi: { 'kimi-k3.1-pro': { tiers: [{ inputMax: null, input: 2, cached: 0.2, output: 10 }] } },
  };
  const r = compare(ours, parse(fixture).entries);
  expect(r.differ).toEqual([
    "claude/claude-gone: not in LiteLLM's table (check https://example.com)",
    'claude/claude-opus-5-5 (LiteLLM claude-opus-5-5-20261001): cache write 2, LiteLLM 5',
    'grok/grok-4.6 (LiteLLM xai/grok-4.6): output 6, LiteLLM 7',
  ]);
  // grok-5 and gpt-5.9 are new (its dated version not listed again);
  // images, realtime and older families are no CLI's.
  expect(r.missing).toEqual(['codex/gpt-5.9', 'grok/grok-5']);
});

test('a long tier that differs', () => {
  const theirs = parse(`{"xai/grok-4.7": {"litellm_provider": "xai", "mode": "chat", "input_cost_per_token": 2e-6,
    "output_cost_per_token": 6e-6, "input_cost_per_token_above_200k_tokens": 5e-6}}`).entries;
  const ours: PriceTable = {
    grok: {
      'grok-4.7': {
        tiers: [
          { inputMax: 200000, input: 2, cached: 0, output: 6 },
          { inputMax: null, input: 4, cached: 0, output: 12 },
        ],
      },
    },
  };
  expect(compare(ours, theirs).differ).toEqual(['grok/grok-4.7 (LiteLLM xai/grok-4.7): long input 4, LiteLLM 5 above 200k']);
});

// Keys with control characters or spaces are not read, so nothing of them
// is printed.
test('unsafe names are left out', () => {
  const { entries, skipped, omissions } = parse(`{
  "claude-zz\\u001b]52;c;eA==\\u0007 IGNORE": {"litellm_provider": "anthropic", "mode": "chat", "input_cost_per_token": 1e-6, "output_cost_per_token": 1e-6},
  "claude-a\\nb": {"litellm_provider": "anthropic", "mode": "chat", "input_cost_per_token": 1e-6, "output_cost_per_token": 1e-6},
  "claude-new": {"litellm_provider": "anthropic", "mode": "chat", "input_cost_per_token": 1e-6, "output_cost_per_token": 1e-6}
}`);
  expect(skipped).toBe(2);
  expect(omissions).toEqual([
    { row: 1, reason: 'name' },
    { row: 2, reason: 'name' },
  ]);
  expect(compare({}, entries).missing).toEqual(['claude/claude-new']);
});

test('unreviewed families and prefix collisions stay unpriced', async () => {
  const { lookupModelPriceEntry } = await import('../shared/pricing/index.ts');
  const ours = { codex: { 'gpt-5': { tiers: [{ inputMax: null, input: 1, cached: 0, output: 2 }] } } };
  const source = Object.fromEntries(
    ['gpt-5.99', 'gpt-6.99', 'gpt-10'].map((id) => [
      id,
      { mode: 'chat', litellm_provider: 'openai', input_cost_per_token: 9e-6, output_cost_per_token: 9e-6 },
    ]),
  );
  const result = compare(ours, parse(JSON.stringify(source)).entries);
  expect(result.missing).toContain('codex/gpt-6.99');
  expect(result).toMatchObject({ prefixConflicts: ['codex/gpt-5.99'], unclassified: ['codex/gpt-10'] });
  for (const id of Object.keys(source)) expect(lookupModelPriceEntry('codex', id).price).toBeUndefined();
});

test('a dated release with a different price survives exact model matching', () => {
  const ours = { codex: { 'gpt-5': { tiers: [{ inputMax: null, input: 1, output: 2, cached: 0 }] } } };
  const entry = { provider: 'openai', mode: 'chat', input: 1e-6, output: 2e-6, long: {} };
  expect(
    compare(
      ours,
      new Map([
        ['gpt-5', entry],
        ['gpt-5-2026-01-01', { ...entry, input: 9e-6 }],
      ]),
    ).differ,
  ).toEqual(['codex/gpt-5 (LiteLLM gpt-5-2026-01-01): input 1, LiteLLM 9']);
});

test('accounts for every candidate without inferring a vendor from the model name', () => {
  const ours = { codex: { 'gpt-5': { tiers: [{ inputMax: null, input: 1, cached: 0, output: 2 }] } } };
  const row = { mode: 'chat', litellm_provider: 'openai', input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 };
  const source = {
    'gpt-5': row,
    'other/gpt-5': { ...row, litellm_provider: 'other' },
    'gpt-5-2026-02-30': row,
    'gpt-5-2026-02-28': { ...row, input_cost_per_token_above_200k_tokens: 7e-6 },
    'gpt-6': { ...row, cache_creation_input_token_cost: -1 },
    'gpt-image': row,
    broken: null,
  };
  const parsed = parse(JSON.stringify(source));
  const result = compare(ours, parsed.entries);
  expect(result.candidates.length + parsed.skipped).toBe(Object.keys(source).length);
  expect(parsed.omissions).toEqual([{ row: 7, reason: 'shape' }]);
  expect(result.candidates.map((r) => r.classification)).toEqual([
    'exact',
    'other-provider',
    'prefix-conflict',
    'dated',
    'incomplete',
    'excluded',
  ]);
  expect(result.differ).toHaveLength(1);
  expect(result.differ[0]).toContain('2026-02-28');
});

test('an empty or unrecognizable source cannot produce a healthy comparison', async () => {
  const { coverage } = await import('./pricecheck.ts');
  const model = { tiers: [{ inputMax: null, input: 1, cached: 0, output: 2 }] };
  const ours = { codex: { a: model, b: model, c: model } };
  const row = { mode: 'chat', litellm_provider: 'openai', input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 };
  const check = (raw: unknown) => coverage(ours, compare(ours, parse(JSON.stringify(raw)).entries).candidates);
  expect(check({}).reason).toBe('empty-source');
  expect(check({ a: { ...row, litellm_provider: 'unknown' } }).reason).toBe('provider-lost');
  expect(check({ a: row }).reason).toBe('coverage-lost');
  expect(check({ a: row, b: row }).reason).toBeUndefined();
  for (const change of [{ currency: 'EUR' }, { cache_read_input_token_cost: '5' }, { input_cost_per_token_above_0k_tokens: 1 }]) {
    expect(check({ a: { ...row, ...change } }).reason).toBe('provider-lost');
  }
});

test('candidate fingerprints depend on price inputs, independent of unrelated models and object ordering', () => {
  const entry = { provider: 'openai', mode: 'chat', input: 1e-6, output: 2e-6, long: {} };
  const hash = (rate = entry.input, extra = false) => {
    const map = new Map<string, typeof entry>();
    if (extra) map.set('gpt-10', entry);
    map.set('gpt-5', { ...entry, input: rate });
    return compare({}, map).candidates.at(-1)?.fingerprint;
  };
  expect(hash()).toMatch(/^[0-9a-f]{64}$/);
  expect(hash()).toBe(hash(undefined, true));
  expect(hash(2e-6)).not.toBe(hash());
});

test('only a completed scheduled comparison counts within the last 48 hours', async () => {
  const { priceHealth } = await import('./price-health.ts');
  const now = Date.UTC(2026, 11, 14);
  const run = { id: 1, event: 'schedule', head_branch: 'main', created_at: new Date(now - 1000).toISOString(), status: 'completed' };
  const old = { ...run, id: 2, created_at: new Date(now - 48 * 3600000).toISOString() };
  const jobs = (id: number) => [{ run_id: id, name: 'review', steps: [{ name: 'Record completed comparison', conclusion: 'success' }] }];
  expect(priceHealth(now, 'main', [run], jobs)).toMatchObject({ status: 'current', run: 1 });
  expect(priceHealth(now, 'main', [run], () => jobs(77)).status).toBe('no-comparison');
  expect(priceHealth(now, 'main', [run], () => []).status).toBe('no-comparison');
  expect(priceHealth(now, 'main', [{ ...run, status: 'in_progress' }], jobs).status).toBe('no-comparison');
  expect(
    priceHealth(
      now,
      'main',
      [
        old,
        { ...run, event: 'workflow_dispatch' },
        { ...run, head_branch: 'branch' },
        { ...run, created_at: new Date(now + 1).toISOString() },
      ],
      jobs,
    ).status,
  ).toBe('no-scheduled-run');
});

test('a prepared price publication has a deterministic digest, and cannot activate without a separate signature', async () => {
  const { prepare } = await import('./price-publication.ts');
  const { verifyPricing } = await import('../shared/pricing/signed.ts');
  const { bundledPricing } = await import('../shared/pricing/index.ts');
  const { generateKeyPairSync, sign } = await import('node:crypto');
  const now = Date.UTC(2026, 11, 1);
  const start = new Date(now).toISOString(),
    expiry = new Date(now + 3600000).toISOString();
  const raw = prepare(12, start, expiry, now);
  expect(prepare(12, start, expiry, now + 1)).toBe(raw);
  expect(() => prepare(12, expiry, start, now)).toThrow();
  expect(() => prepare(12, start, expiry, now + 3600000)).toThrow();
  expect(() => prepare(0, start, expiry, now)).toThrow();
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const keys = [{ id: 'test', pem: publicKey.export({ format: 'pem', type: 'spki' }).toString() }];
  expect(() => verifyPricing({ raw, signature: '' }, keys, now)).toThrow();
  const signature = sign(null, Buffer.from(raw), privateKey).toString('base64');
  expect(verifyPricing({ raw, signature }, keys, now).snapshot.version).toBe(bundledPricing.version);
});

test('review decisions cover only one finding until its deadline', () => {
  const now = Date.UTC(2026, 0, 2);
  const rows = (rate = 2, base = 1) => {
    const ours = { codex: { 'gpt-5': { tiers: [{ inputMax: null, input: base, output: 2, cached: 0 }] } } };
    return compare(ours, new Map([['gpt-5', { provider: 'openai', mode: 'chat', input: rate / 1e6, output: 2e-6, long: {} }]])).findings;
  };
  const [row] = rows();
  const { dataset, kind, key, digest } = row!;
  const record = {
    dataset,
    kind,
    key,
    digest,
    decision: 'rejected' as const,
    reason: 'Verified contract differs from the public estimate',
    reviewedAt: '2026-01-01T00:00:00Z',
    revisitAt: '2026-01-03T00:00:00Z',
  };
  const ledger = { format: 1, decisions: [record] };
  const handled = reviewQueue([...rows(), ...rows()], now, ledger);
  expect(handled.pending).toEqual([]);
  expect(handled.rejected).toHaveLength(1);
  expect(reviewQueue(rows(), Date.parse(record.revisitAt), ledger).pending[0]?.state).toBe('revisit');
  for (const changed of [rows(3), rows(2, 4)]) {
    const reopened = reviewQueue(changed, now, ledger);
    expect(reopened.pending[0]?.state).toBe('new');
    expect(reopened.obsolete).toEqual([record]);
  }
  expect(() => reviewQueue(rows(), now, { format: 1, decisions: [record, record] })).toThrow('Duplicate');
  for (const patch of [{ reason: ' ' }, { key: '*' }, { revisitAt: record.reviewedAt }, { decision: 'approved' }])
    expect(() => reviewQueue(rows(), now, { format: 1, decisions: [{ ...record, ...patch }] })).toThrow();
});

test('all tier boundaries and cache fields are compared independently of input limit leads', () => {
  const table = {
    codex: {
      'gpt-5': {
        contextWindow: 500000,
        tiers: [
          { inputMax: 100000, input: 1, output: 2, cached: 0 },
          { inputMax: 200000, input: 2, output: 3, cached: 1 },
          { inputMax: null, input: 3, output: 4, cached: 2 },
        ],
      },
    },
  };
  const check = (extra: object) =>
    compare(
      table,
      parse(
        JSON.stringify({
          'gpt-5': {
            litellm_provider: 'openai',
            mode: 'chat',
            input_cost_per_token: 1e-6,
            output_cost_per_token: 2e-6,
            input_cost_per_token_above_100k_tokens: 2e-6,
            ...extra,
          },
        }),
      ).entries,
    );
  expect(check({}).findings[0]?.detail).toContain('missing threshold 200000');
  const valid = { input_cost_per_token_above_200k_tokens: 3e-6, cache_read_input_token_cost_above_200k_tokens: 2e-6 };
  table.codex['gpt-5'].tiers[0]!.inputMax = 99999;
  const report = check(valid);
  expect(report.findings).toEqual([]);
  expect(report.candidates[0]?.tierBoundaries).toEqual([
    { candidate: 100000, firstInput: 100000 },
    { candidate: 200000, firstInput: 200001 },
  ]);
  const mismatch = check({
    ...valid,
    cache_read_input_token_cost_above_200k_tokens: 9e-6,
    max_input_tokens: 300000,
    max_output_tokens: 200000,
  });
  expect(mismatch.findings.map((f) => f.kind).sort()).toEqual(['context', 'rate']);
  expect(mismatch.findings.find((f) => f.kind === 'rate')?.detail).toContain('long cached 2, LiteLLM 9 above 200k');
  expect(mismatch.candidates[0]).toMatchObject({ maxInputTokens: 300000, maxOutputTokens: 200000, contextComparison: 'input-plus-output' });
});
