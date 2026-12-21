import { isDeepStrictEqual } from 'node:util';
import { createPricing, type ModelPrice, type PriceTier } from '../shared/index.ts';
import { aliases } from './aliases.ts';

const families = {
  xai: ['grok', /^grok-/],
  anthropic: ['claude', /^claude-/],
  openai: ['codex', /^(gpt-|o\d)/],
  gemini: ['antigravity', /^gemini-/],
  moonshot: ['kimi', /^kimi-/],
} as const;
const fields = {
  input_cost_per_token: 'input',
  output_cost_per_token: 'output',
  cache_read_input_token_cost: 'cached',
  cache_creation_input_token_cost: 'cacheWrite',
  cache_creation_input_token_cost_above_1hr: 'cacheWrite1h',
} as const;
const exactDates = new Set(['grok-4.7-fast', 'gpt-3.5-turbo', 'gemini-3-flash-preview']);
const excluded = /(audio|realtime|image|tts|transcribe|search|chat-latest|-instant|live|embed|robotics|computer|customtools|-exp)/;
function convert(row: Record<string, unknown>): ModelPrice {
  const changes = new Map<number, Partial<PriceTier>>();
  for (const [name, value] of Object.entries(row)) {
    const match = /^(.+)_above_(\d+)k_tokens$/.exec(name);
    const key = match?.[1] ?? name;
    if (!Object.hasOwn(fields, key)) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('Invalid rate');
    const threshold = match ? Number(match[2]) * 1000 : 0;
    if (match && !(threshold > 0)) throw new Error('Invalid tier');
    const delta = changes.get(threshold) ?? {};
    delta[fields[key as keyof typeof fields]] = Number((value * 1e6).toPrecision(15));
    changes.set(threshold, delta);
  }
  const tiers: PriceTier[] = [];
  const rates: Partial<PriceTier> = {};
  for (const [threshold, delta] of [...changes].sort(([a], [b]) => a - b)) {
    if (!tiers.length && threshold !== 0) throw new Error('Missing base tier');
    if (tiers.length) tiers[tiers.length - 1]!.inputMax = threshold;
    Object.assign(rates, delta);
    if (rates.input === undefined || rates.output === undefined) throw new Error('Missing base rate');
    tiers.push({ ...rates, inputMax: null, input: rates.input, output: rates.output, cached: rates.cached ?? rates.input });
  }
  const limit = row.max_input_tokens;
  return { tiers, ...(typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0 ? { contextWindow: limit } : {}) };
}

export function liteLLMPricing(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid price table');
  const tables: Record<string, Record<string, ModelPrice>> = {};
  for (const [key, entry] of Object.entries(raw)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,199}$/.test(key) || !entry || typeof entry !== 'object') continue;
    const provider = entry.litellm_provider;
    if (typeof provider !== 'string' || !Object.hasOwn(families, provider)) continue;
    const [family, accept] = families[provider as keyof typeof families];
    const model = key.slice(key.lastIndexOf('/') + 1);
    if (!accept.test(model) || excluded.test(model) || !['chat', 'responses'].includes(entry.mode)) continue;
    const rows = (tables[family] ??= {});
    const price = convert(entry);
    const prior = rows[model];
    if (prior && !isDeepStrictEqual(prior, price)) throw new Error('Conflicting model prices');
    rows[model] = price;
  }
  for (const rows of Object.values(tables))
    for (const [model, price] of Object.entries(rows)) {
      const names = aliases[model]?.filter((name) => !rows[name]);
      if (names?.length) price.aliases = names;
      if (exactDates.has(model)) price.inheritDates = false;
    }
  return createPricing(tables);
}
