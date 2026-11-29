import { describe, expect, test } from 'bun:test';

/** Models of OpenAI's and Anthropic's APIs the AI assistant is commonly used with. */
const OPENAI_MODELS = ['gpt-4.1-mini', 'gpt-4.1', 'gpt-5-mini', 'gpt-5', 'o4-mini'];
const ANTHROPIC_MODELS = ['claude-haiku-4-5', 'claude-sonnet-4-5', 'claude-opus-4-6'];
import {
  antigravityTableForModel,
  estimateAiCostMicros,
  lookupContextWindow,
  lookupModelPrice,
  lookupModelPriceEntry,
  selectPriceTier,
} from './index.ts';

describe('shared pricing table lookup', () => {
  test('matches longest model prefix for versioned model names', () => {
    const mini = lookupModelPriceEntry('codex', 'gpt-4.1-mini-2025-04-14');
    expect(mini.key).toBe('gpt-4.1-mini');
    expect(mini.price?.tiers[0]?.input).toBe(0.4);
    expect(mini.price?.tiers[0]?.output).toBe(1.6);

    const haiku = lookupModelPriceEntry('claude', 'claude-haiku-4-5-20251001');
    expect(haiku.key).toBe('claude-haiku-4-5');
    expect(haiku.price?.tiers[0]?.input).toBe(1.0);
    expect(haiku.price?.tiers[0]?.output).toBe(5.0);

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
    expect(estimateAiCostMicros('sub_grok', 'grok-4.6', 1000, 100)).toBe(2600);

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

  test('looks up context windows by longest prefix', () => {
    expect(lookupContextWindow('codex', 'gpt-4.1-mini-2025-04-14')).toBe(1_047_576);
    expect(lookupContextWindow('claude', 'claude-opus-4-6-20260101')).toBe(1_000_000);
    expect(lookupContextWindow('codex', 'unknown')).toBe(0);
  });
});
