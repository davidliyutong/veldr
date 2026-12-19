import { createPricing, pricingWith as lookup, type UserPrice } from '../../../plugins/pricing/shared/index.ts';
export const fixturePricing = createPricing({
  grok: {
    'grok-4.20-multi-agent-0309': {
      aliases: [
        'grok-4.20-multi-agent',
        'grok-4.20-multi-agent-beta-0309',
        'grok-4.20-multi-agent-beta-latest',
        'grok-4.20-multi-agent-latest',
      ],
      contextWindow: 1000000,
      tiers: [
        { inputMax: 199999, input: 1.25, cached: 0.2, output: 2.5 },
        { inputMax: null, input: 2.5, cached: 0.4, output: 5.0 },
      ],
    },
    'grok-4.7': {
      aliases: ['grok-4.7-latest'],
      contextWindow: 500000,
      tiers: [
        { inputMax: 199999, input: 2.0, cached: 0.5, output: 6.0 },
        { inputMax: null, input: 4.0, cached: 1.0, output: 12.0 },
      ],
    },
    'grok-4.7-fast': {
      aliases: ['grok-4.7-build-fast'],
      contextWindow: 500000,
      inheritDates: false,
      tiers: [
        { inputMax: 199999, input: 4.0, cached: 1.0, output: 12.0 },
        { inputMax: null, input: 6.0, cached: 1.5, output: 18.0 },
      ],
    },
    'grok-4.6': {
      aliases: ['grok-4.6-latest'],
      contextWindow: 500000,
      tiers: [
        { inputMax: 199999, input: 2.0, cached: 0.5, output: 6.0 },
        { inputMax: null, input: 4.0, cached: 1.0, output: 12.0 },
      ],
    },
  },
  claude: {
    'claude-fable-5-2': {
      contextWindow: 1000000,
      tiers: [{ inputMax: null, input: 8.0, output: 40.0, cached: 0.2, cacheWrite: 10.0, cacheWrite1h: 16.0 }],
    },
    'claude-opus-5-5': {
      contextWindow: 1000000,
      tiers: [{ inputMax: null, input: 4.0, output: 20.0, cached: 0.2, cacheWrite: 5.0, cacheWrite1h: 8.0 }],
    },
    'claude-opus-4-6': {
      aliases: ['claude-opus-4-6-thinking'],
      contextWindow: 1000000,
      tiers: [{ inputMax: null, input: 5.0, output: 25.0, cached: 0.5, cacheWrite: 6.25, cacheWrite1h: 10.0 }],
    },
    'claude-opus-4-5': {
      contextWindow: 200000,
      tiers: [{ inputMax: null, input: 5.0, output: 25.0, cached: 0.5, cacheWrite: 6.25, cacheWrite1h: 10.0 }],
    },
    'claude-opus-4': {
      aliases: ['claude-opus-4-1'],
      contextWindow: 200000,
      tiers: [{ inputMax: null, input: 15.0, output: 75.0, cached: 1.5, cacheWrite: 18.75, cacheWrite1h: 30.0 }],
    },
    'claude-sonnet-5-5': {
      contextWindow: 1000000,
      tiers: [{ inputMax: null, input: 2.0, output: 10.0, cached: 0.1, cacheWrite: 2.5, cacheWrite1h: 4.0 }],
    },
    'claude-sonnet-4-6': {
      contextWindow: 1000000,
      tiers: [{ inputMax: null, input: 3.0, cached: 0.3, output: 15.0, cacheWrite: 3.75, cacheWrite1h: 6.0 }],
    },
    'claude-sonnet-4': {
      aliases: ['claude-sonnet-4-5'],
      contextWindow: 200000,
      tiers: [{ inputMax: null, input: 3.0, output: 15.0, cached: 0.3, cacheWrite: 3.75, cacheWrite1h: 6.0 }],
    },
    'claude-haiku-5-5': {
      contextWindow: 1000000,
      tiers: [
        { inputMax: 100000, input: 0.1, output: 0.5, cached: 0.01, cacheWrite: 0.125, cacheWrite1h: 0.2 },
        { inputMax: null, input: 0.5, output: 2.5, cached: 0.05, cacheWrite: 0.625, cacheWrite1h: 1.0 },
      ],
    },
    'claude-haiku-4-5': {
      contextWindow: 200000,
      tiers: [{ inputMax: null, input: 1.0, output: 5.0, cached: 0.1, cacheWrite: 1.25, cacheWrite1h: 2.0 }],
    },
  },
  codex: {
    'gpt-5': { contextWindow: 400000, tiers: [{ inputMax: null, input: 1.25, cached: 0.125, output: 10.0 }] },
    'gpt-5-mini': { contextWindow: 400000, tiers: [{ inputMax: null, input: 0.25, cached: 0.025, output: 2.0 }] },
    'gpt-6.1-sol': {
      contextWindow: 1050000,
      tiers: [
        { inputMax: 272000, input: 2.0, cached: 0.1, output: 10.0, cacheWrite: 2.5 },
        { inputMax: null, input: 4.0, cached: 0.2, output: 15.0, cacheWrite: 5.0 },
      ],
    },
    'gpt-5.5': {
      contextWindow: 1050000,
      tiers: [
        { inputMax: 272000, input: 5.0, cached: 0.5, output: 30.0 },
        { inputMax: null, input: 10.0, cached: 1.0, output: 45.0 },
      ],
    },
    'gpt-5.3-codex': { contextWindow: 400000, tiers: [{ inputMax: null, input: 1.75, cached: 0.175, output: 14.0 }] },
    'gpt-4.1-mini': { contextWindow: 1047576, tiers: [{ inputMax: null, input: 0.4, cached: 0.1, output: 1.6 }] },
    'gpt-5.4': {
      tiers: [
        { inputMax: 272000, input: 2.5, output: 15, cached: 0.25 },
        { inputMax: null, input: 5, output: 22.5, cached: 0.5 },
      ],
    },
  },
  antigravity: {
    'gemini-4-neon': { contextWindow: 1048576, tiers: [{ inputMax: null, input: 3.0, cached: 0.15, output: 15.0 }] },
    'gemini-4-hydrogen': { contextWindow: 1048576, tiers: [{ inputMax: null, input: 1.5, cached: 0.075, output: 7.5 }] },
    'gemini-3.8-flash': {
      aliases: ['gemini-3.8-flash-n'],
      contextWindow: 1048576,
      tiers: [{ inputMax: null, input: 0.75, cached: 0.075, output: 3.75 }],
    },
    'gemini-3.1-pro': {
      aliases: ['gemini-3.1-pro-preview'],
      contextWindow: 1048576,
      tiers: [
        { inputMax: 200000, input: 2.0, cached: 0.2, output: 12.0 },
        { inputMax: null, input: 4.0, cached: 0.4, output: 18.0 },
      ],
    },
    'gemini-3-pro': {
      contextWindow: 1048576,
      tiers: [
        { inputMax: 200000, input: 2.0, cached: 0.2, output: 12.0 },
        { inputMax: null, input: 4.0, cached: 0.4, output: 18.0 },
      ],
    },
    'gemini-2.5-flash': { contextWindow: 1048576, tiers: [{ inputMax: null, input: 0.3, cached: 0.03, output: 2.5 }] },
  },
  kimi: {
    'kimi-k3.1-pro-highspeed': { contextWindow: 1048576, tiers: [{ inputMax: null, input: 4.0, cached: 0.2, output: 20.0 }] },
    'kimi-k3.1-pro': { contextWindow: 1048576, tiers: [{ inputMax: null, input: 2.0, cached: 0.2, output: 10.0 }] },
    'kimi-k3': { aliases: ['kimi-k3-256k'], contextWindow: 1048576, tiers: [{ inputMax: null, input: 3.0, cached: 0.3, output: 15.0 }] },
    'kimi-k2.7-code': { contextWindow: 262144, tiers: [{ inputMax: null, input: 0.95, cached: 0.19, output: 4.0 }] },
    'kimi-k2.6': { contextWindow: 262144, tiers: [{ inputMax: null, input: 0.95, cached: 0.16, output: 4.0 }] },
    'kimi-k2.5': { contextWindow: 262144, tiers: [{ inputMax: null, input: 0.6, cached: 0.1, output: 3.0 }] },
    'kimi-for-coding': { contextWindow: 262144, tiers: [{ inputMax: null, input: 0.95, cached: 0.19, output: 4.0 }] },
  },
});
export const { lookupModelPriceEntry, lookupModelPrice, lookupContextWindow } = fixturePricing;
export function price(input = 9) {
  return createPricing({
    ...fixturePricing.providers,
    codex: {
      ...fixturePricing.providers.codex,
      'gpt-5.99': { aliases: ['gpt-10', 'gpt-6.99'], tiers: [{ inputMax: null, input, output: 9, cached: 0 }] },
    },
  });
}

export const pricingWith = (provider: string, model: string, own?: Record<string, UserPrice>) =>
  lookup(provider, model, own, fixturePricing);
