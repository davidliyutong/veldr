import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { PriceCache } from '../cache.ts';
import {
  aiCost,
  antigravityTableForModel,
  bundledPricing,
  createCostPricer,
  createPricing,
  disabledCostPricer,
  estimateAiCost,
  estimateAiCostMicros,
  lookupContextWindow,
  lookupModelPrice,
  lookupModelPriceEntry,
  parsePrices,
  PRICE_VERSION,
  PRICING_RULES,
  pricingWith,
  reportPrices,
  selectPriceTier,
  tierCost,
  userPricesSchema,
} from '../index.ts';
import { verifyPricing } from '../signed.ts';

/** Models of OpenAI's and Anthropic's APIs the AI assistant is commonly used with. */
const OPENAI_MODELS = ['gpt-4.1-mini', 'gpt-4.1', 'gpt-5-mini', 'gpt-5', 'o4-mini'];
const ANTHROPIC_MODELS = ['claude-haiku-4-5', 'claude-sonnet-4-5', 'claude-opus-4-6'];

describe('shared pricing table lookup', () => {
  test('matches the base model for dated releases', () => {
    const mini = lookupModelPriceEntry('codex', 'gpt-4.1-mini-2025-04-14');
    expect(mini.key).toBe('gpt-4.1-mini');
    expect(mini.price?.tiers[0]?.input).toBe(0.4);
    expect(mini.price?.tiers[0]?.output).toBe(1.6);

    const haiku = lookupModelPriceEntry('claude', 'claude-haiku-4-5-20251001');
    expect(haiku.key).toBe('claude-haiku-4-5');
    expect(haiku.price?.tiers[0]?.input).toBe(1.0);
    expect(haiku.price?.tiers[0]?.output).toBe(5.0);

    // A recognized date is insufficient where the same family changed rates.
    expect(aiCost('openai', 'gpt-3.5-turbo-0613', 100, 100).costUsdMicros).toBe(350);
    expect(aiCost('openai', 'gpt-3.5-turbo-0125', 100, 100).costUsdMicros).toBe(200);
    expect(aiCost('openai', 'gpt-3.5-turbo-0301', 100, 100).costStatus).toBe('missing_price');
    expect(lookupModelPrice('codex', 'nonexistent-model')).toBeUndefined();
    expect(lookupModelPrice('unknown-provider', 'gpt-5')).toBeUndefined();
  });

  test('prices common OpenAI and Anthropic models non-zero', () => {
    for (const model of OPENAI_MODELS) {
      const micros = estimateAiCostMicros('openai', model, 1000, 500);
      expect(micros).toBeGreaterThan(0);
    }
    for (const model of ANTHROPIC_MODELS) {
      const micros = estimateAiCostMicros('anthropic', model, 1000, 500);
      expect(micros).toBeGreaterThan(0);
    }
  });

  test('computes exact USD micro-dollars and switches tiers for long prompts', () => {
    // gpt-4.1-mini: $0.40 / 1M input, $1.60 / 1M output -> 1000*0.4 + 500*1.6 = 1200 micros ($0.0012).
    expect(estimateAiCostMicros('openai', 'gpt-4.1-mini', 1000, 500)).toBe(1200);

    // gpt-5.4: tier 1 (<=272k): $2.5/M in, $15/M out; tier 2 (>272k): $5/M in, $22.5/M out.
    const price = lookupModelPrice('codex', 'gpt-5.4')!;
    expect(selectPriceTier(price, 100_000).input).toBe(2.5);
    expect(selectPriceTier(price, 300_000).input).toBe(5.0);
    expect(estimateAiCostMicros('openai', 'gpt-5.4', 100_000, 1000)).toBe(265_000);
    expect(estimateAiCostMicros('openai', 'gpt-5.4', 300_000, 1000)).toBe(1_522_500);
  });

  test('routes subscription providers including Antigravity multi-vendor models and zeroes local/empty calls', () => {
    expect(estimateAiCostMicros('sub_claude', 'claude-opus-4-6', 1000, 100)).toBe(7500);
    expect(estimateAiCostMicros('sub_codex', 'gpt-5-mini', 1000, 100)).toBe(450);
    expect(estimateAiCostMicros('sub_kimi', 'kimi-k2.5', 1000, 100)).toBe(900);
    expect(estimateAiCostMicros('sub_grok', 'grok-4.6', 199999, 100)).toBe(400598);
    expect(estimateAiCostMicros('sub_grok', 'grok-4.6', 200000, 100)).toBe(801200);
    expect(estimateAiCostMicros('sub_grok', 'grok-4.7-fast', 199999, 100)).toBe(801196);
    expect(estimateAiCostMicros('sub_grok', 'grok-4.7-fast', 200000, 100)).toBe(1201800);

    expect(antigravityTableForModel('gemini-2.5-pro')).toBe('antigravity');
    expect(antigravityTableForModel('claude-opus-4-6')).toBe('claude');
    expect(antigravityTableForModel('gpt-5-mini')).toBe('codex');
    expect(antigravityTableForModel('grok-4.6')).toBe('grok');
    expect(estimateAiCostMicros('sub_agy', 'gemini-2.5-flash', 1000, 100)).toBe(550);
    expect(estimateAiCostMicros('sub_agy', 'claude-haiku-4-5', 1000, 100)).toBe(1500);
    expect(estimateAiCostMicros('sub_agy', 'gpt-5-mini', 1000, 100)).toBe(450);

    expect(estimateAiCostMicros('local_llama', 'qwen2.5-1.5b-instruct', 1000, 500)).toBe(0);
    expect(estimateAiCostMicros('local_speech', 'sensevoice-int8', 1000, 500)).toBe(0);
    expect(estimateAiCostMicros('openai', '', 1000, 500)).toBe(0);
    expect(estimateAiCostMicros('openai', 'gpt-4.1-mini', 0, 0)).toBe(0);
  });

  test('looks up context windows for recognized model names', () => {
    expect(lookupContextWindow('codex', 'gpt-4.1-mini-2025-04-14')).toBe(1_047_576);
    expect(lookupContextWindow('claude', 'claude-opus-4-6-20260101')).toBe(1_000_000);
    expect(lookupContextWindow('codex', 'unknown')).toBe(0);
  });
});

test('known zero, absent counts, unknown models and local calls have distinct coverage', () => {
  expect(PRICE_VERSION).toMatch(/^[a-f0-9]{64}$/);
  expect(aiCost('openai', 'gpt-5', 0, 0)).toEqual({ costStatus: 'estimated', costUsdMicros: 0, priceVersion: PRICE_VERSION });
  expect(aiCost('openai', 'gpt-5', 100).costStatus).toBe('missing_tokens');
  expect(aiCost('openai', 'gpt-5-unknown', 100, 200).costStatus).toBe('missing_price');
  expect(aiCost('local_llama', 'local', 100, 200).costStatus).toBe('not_applicable');
});

test('only calendar dates qualify a release for inherited prices', () => {
  for (const suffix of ['0000', '2025', '1331', '20260229', '2026-00-01', '2026-06-31']) {
    expect(lookupModelPrice('codex', 'gpt-5-' + suffix)).toBeUndefined();
  }
  for (const suffix of ['0709', '20240229', '2026-12-01']) {
    expect(lookupModelPriceEntry('codex', 'gpt-5-' + suffix).key).toBe('gpt-5');
  }
});

test('pricing reports why a model did or did not qualify without granting an unverified prefix', () => {
  expect(lookupModelPriceEntry('codex', 'gpt-5').basis).toBe('exact');
  expect(lookupModelPriceEntry('codex', 'gpt-5-20260101').basis).toBe('dated');
  expect(lookupModelPriceEntry('kimi', 'kimi-k3-256k').basis).toBe('alias');
  expect(lookupModelPriceEntry('codex', 'gpt-5.99')).toEqual({ key: '', basis: 'prefix-conflict' });
  expect(lookupModelPriceEntry('codex', 'gpt-10').basis).toBe('missing');
  expect(lookupModelPriceEntry('other', 'gpt-5').basis).toBe('unknown-provider');
});

describe('user prices parsing, overrides, and cost calculation', () => {
  test('parsePrices parses valid lines and rejects malformed or duplicate entries', () => {
    const parsed = parsePrices(['grok-5 3 0.75 9', '  kimi-k9 1 0.1 2 1.25  ', '']);
    expect(parsed).toEqual({
      'grok-5': { inputMax: null, input: 3, cached: 0.75, output: 9 },
      'kimi-k9': { inputMax: null, input: 1, cached: 0.1, output: 2, cacheWrite: 1.25 },
    });
    expect(userPricesSchema.parse(parsed)).toEqual(parsed);

    expect(() => parsePrices(['bad model 1 1 1'])).toThrow();
    expect(() => parsePrices(['m 1 1'])).toThrow();
    expect(() => parsePrices(['m 1 1 1 1 1'])).toThrow();
    expect(() => parsePrices(['m -1 1 1'])).toThrow();
    expect(() => parsePrices(['m 10001 1 1'])).toThrow();
    expect(() => parsePrices(['m 1 1 1', 'm 2 2 2'])).toThrow(/two prices/);
    expect(() => parsePrices(Array.from({ length: 51 }, (_, i) => `m${i} 1 1 1`))).toThrow(/at most 50/);
  });

  test('pricingWith applies longest matching user prefix and overrides exact table entries', () => {
    const own = parsePrices(['gpt-5 9 1 18', 'gpt-5-custom 4 0.5 8', 'free-model 0 0 0']);
    const exact = pricingWith('codex', 'gpt-5', own);
    expect(exact.basis).toBe('user');
    expect(exact.key).toBe('gpt-5');
    expect(exact.price?.source).toBe('pricing.prices');
    expect(exact.price?.tiers[0]?.input).toBe(9);

    const longest = pricingWith('codex', 'gpt-5-custom-v2', own);
    expect(longest.basis).toBe('user');
    expect(longest.key).toBe('gpt-5-custom');
    expect(longest.price?.tiers[0]?.input).toBe(4);

    // Built-in dated exact match longer than shorter user prefix wins over shorter user prefix
    const ownShort = parsePrices(['gpt-4 10 1 20']);
    const builtInLonger = pricingWith('codex', 'gpt-4.1-mini', ownShort);
    expect(builtInLonger.basis).toBe('exact');
    expect(builtInLonger.key).toBe('gpt-4.1-mini');

    // estimateAiCost uses custom overrides and reports 'free' for zero rates
    const customQuote = estimateAiCost(bundledPricing, own, 'openai', 'gpt-5-custom-v2', 1000, 500);
    expect(customQuote).toMatchObject({
      costStatus: 'estimated',
      costUsdMicros: 8000,
    });
    expect(customQuote.priceVersion).toMatch(/^[a-f0-9]{64}$/);
    expect(customQuote.priceVersion).not.toBe(PRICE_VERSION);

    const freeQuote = estimateAiCost(bundledPricing, own, 'custom-provider', 'free-model', 1000, 500);
    expect(freeQuote).toMatchObject({
      costStatus: 'free',
      costUsdMicros: 0,
      priceVersion: customQuote.priceVersion,
    });

    // Changing a custom rate produces a distinct priceVersion so daily rows do not merge across rate edits
    const updatedOwn = parsePrices(['gpt-5 9 1 18', 'gpt-5-custom 6 0.5 12', 'free-model 0 0 0']);
    const updatedQuote = estimateAiCost(bundledPricing, updatedOwn, 'openai', 'gpt-5-custom-v2', 1000, 500);
    expect(updatedQuote.costUsdMicros).toBe(12000);
    expect(updatedQuote.priceVersion).toMatch(/^[a-f0-9]{64}$/);
    expect(updatedQuote.priceVersion).not.toBe(customQuote.priceVersion);
    expect(updatedQuote.priceVersion).not.toBe(PRICE_VERSION);

    // Table-matched models keep snapshot.version even when unrelated custom overrides exist
    const tableMatched = estimateAiCost(bundledPricing, ownShort, 'openai', 'gpt-4.1-mini', 1000, 500);
    expect(tableMatched).toEqual({
      costStatus: 'estimated',
      costUsdMicros: 1200,
      priceVersion: PRICE_VERSION,
    });
  });

  test('tierCost computes input, cached, 5m and 1h cache writes, and output in USD', () => {
    const t = { inputMax: null, input: 3, cached: 0.3, output: 15, cacheWrite: 3.75, cacheWrite1h: 6 };
    expect(tierCost(t, 1_000_000, 1_000_000, 1_000_000, 1_000_000, 1_000_000)).toBeCloseTo(28.05, 10);

    // Defaults when cacheWrite / cacheWrite1h omitted: w5 = input, w1 = 2 * input
    const fallback = { inputMax: null, input: 2, cached: 0.5, output: 10 };
    expect(tierCost(fallback, 1_000_000, 0, 1_000_000, 1_000_000, 0)).toBeCloseTo(8, 10);
  });

  test('createCostPricer handles table lookup, OpenCode vendor mapping, Pi recorded-only, and user overrides', () => {
    const own = parsePrices(['my-model 2 0.2 8']);
    const pricer = createCostPricer(own);
    expect(reportPrices).toBe(createCostPricer);
    expect(pricer.version).toBe(PRICE_VERSION);

    // OpenCode vendor mapping
    expect(pricer.contextWindow('opencode', 'claude-opus-4-6', 'anthropic')).toBe(1_000_000);
    const oc = pricer.quote('opencode', {
      model: 'claude-haiku-4-5',
      vendor: 'anthropic',
      input: 1_000_000,
      cached: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      output: 1_000_000,
      recordedCost: 0,
      hasRecordedCost: true,
    });
    expect(oc.priced).toBe(true);
    expect(oc.basis).toBe('exact');
    expect(oc.cost).toBeCloseTo(6, 10);

    // Pi uses only recorded cost, ignoring price tables
    const piRecorded = pricer.quote('pi', {
      model: 'gpt-5',
      input: 1_000_000,
      cached: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      output: 1_000_000,
      recordedCost: 0.42,
      hasRecordedCost: true,
    });
    expect(piRecorded).toEqual({ label: 'gpt-5', cost: 0.42, priced: true, basis: 'recorded' });

    const piZero = pricer.quote('pi', {
      model: 'gpt-5',
      input: 1000,
      cached: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      output: 1000,
      recordedCost: 0,
      hasRecordedCost: true,
    });
    expect(piZero).toEqual({ label: 'gpt-5', cost: 0, priced: true, basis: 'recorded' });

    const piMissing = pricer.quote('pi', {
      model: 'gpt-5',
      input: 1000,
      cached: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      output: 1000,
    });
    expect(piMissing).toEqual({ label: 'gpt-5', cost: 0, priced: false, basis: 'missing' });

    // User override applied
    const custom = pricer.quote('codex', {
      model: 'my-model-v1',
      input: 1_000_000,
      cached: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      output: 500_000,
    });
    expect(custom).toEqual({ label: 'my-model', cost: 6, priced: true, basis: 'user' });
  });

  test('disabledCostPricer returns 0 contextWindow and missing zero quote', () => {
    const pricer = disabledCostPricer();
    expect(pricer.version).toBe('');
    expect(pricer.contextWindow('codex', 'gpt-5')).toBe(0);
    expect(
      pricer.quote('codex', {
        model: 'gpt-5',
        input: 1000,
        cached: 0,
        cacheWrite: 0,
        cacheWrite1h: 0,
        output: 500,
        recordedCost: 1.5,
        hasRecordedCost: true,
      }),
    ).toEqual({ label: 'gpt-5', cost: 0, priced: false, basis: 'missing' });
  });
});

describe('PriceCache', () => {
  test('isolates verified publications per session, evicts old revisions, and fails on missing revision', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const keys = [{ id: 'test', pem: publicKey.export({ format: 'pem', type: 'spki' }).toString() }];
    const now = Date.UTC(2026, 11, 1);
    const makePub = (sequence: number, input: number) => {
      const providers = structuredClone(bundledPricing.providers);
      providers.codex['gpt-5.99'] = {
        source: 'https://example.org/evidence',
        tiers: [{ inputMax: null, input, output: 9, cached: 0 }],
      };
      const raw = JSON.stringify({
        format: 'pricing.v1',
        unit: 'million-tokens',
        currency: 'USD',
        sequence,
        minRules: PRICING_RULES,
        maxRules: PRICING_RULES,
        verifiedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 3600_000).toISOString(),
        sha256: createPricing(providers).digest,
        providers,
      });
      return { raw, signature: sign(null, Buffer.from(raw), privateKey).toString('base64') };
    };

    const cache = new PriceCache(keys);
    const s1 = {};
    const s2 = {};
    const pub1 = makePub(1, 5);
    const pub2 = makePub(2, 6);
    const pub3 = makePub(3, 7);
    const rev1 = verifyPricing(pub1, keys, now).info.revision;
    const rev2 = verifyPricing(pub2, keys, now).info.revision;
    const rev3 = verifyPricing(pub3, keys, now).info.revision;

    expect(cache.select(s1)).toBeUndefined();
    expect(cache.offer(s1, rev1, now)).toBe(false);
    expect(() => cache.offer(s1, rev2, now, pub1)).toThrow();
    expect(cache.offer(s1, rev1, now, pub1)).toBe(true);
    expect(cache.offer(s1, rev1, now)).toBe(true);
    expect(cache.select(s1, rev1)?.lookupModelPrice('codex', 'gpt-5.99')?.tiers[0]?.input).toBe(5);
    // Unrelated session cannot see s1's cache
    expect(() => cache.select(s2, rev1)).toThrow();
    // Adding 2 more revisions evicts rev1 (keeps at most 2)
    expect(cache.offer(s1, rev2, now, pub2)).toBe(true);
    expect(cache.offer(s1, rev3, now, pub3)).toBe(true);
    expect(() => cache.select(s1, rev1)).toThrow();
    expect(cache.select(s1, rev2)?.lookupModelPrice('codex', 'gpt-5.99')?.tiers[0]?.input).toBe(6);
    expect(cache.select(s1, rev3)?.lookupModelPrice('codex', 'gpt-5.99')?.tiers[0]?.input).toBe(7);
  });
});
