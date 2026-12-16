// Shared API price-table lookup from spec/pricing/pricing.json (Node-clean,
// usable by both Hub features and machine-side cost scans).
import { createHash } from 'node:crypto';
import { z } from 'zod';
import table from '../../../spec/pricing/pricing.json' with { type: 'json' };

export type PriceBasis = 'exact' | 'dated' | 'alias' | 'missing' | 'prefix-conflict' | 'unknown-provider';

// Publications can name rate aliases, never register providers, change
// billing units or supply matching logic.
export const PRICING_RULES = 4;
const modelId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.:_/@-]{0,199}$/);
const rate = z.number().min(0).max(10000);
const tier = z.strictObject({
  inputMax: z.int().positive().nullable(),
  input: rate,
  cached: rate,
  output: rate,
  cacheWrite: rate.optional(),
  cacheWrite1h: rate.optional(),
});
const price = z.strictObject({
  aliases: z.array(modelId).min(1).optional(),
  // Some families changed prices between dated releases. Require an
  // explicit record in that case, including for dated variants of aliases.
  inheritDates: z.literal(false).optional(),
  source: z
    .string()
    .max(1024)
    .refine((raw) => {
      try {
        const url = new URL(raw);
        return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && !/\s/.test(raw);
      } catch {
        return false;
      }
    }),
  contextWindow: z.int().positive().optional(),
  tiers: z
    .array(tier)
    .min(1)
    .max(16)
    .refine((rows) =>
      rows.every(({ inputMax }, i) =>
        i === rows.length - 1 ? inputMax === null : inputMax !== null && inputMax > (rows[i - 1]?.inputMax ?? 0),
      ),
    ),
});
const models = z.record(modelId, price).refine((m) => Object.keys(m).length > 0);
const providerSchema = z.strictObject({ grok: models, claude: models, codex: models, antigravity: models, kimi: models });
export type PriceTier = z.output<typeof tier>;
export type ModelPrice = z.output<typeof price>;
type Table = Record<string, Record<string, ModelPrice>>;

const AI_PROVIDER_TO_TABLE: Record<string, string> = {
  openai: 'codex',
  anthropic: 'claude',
  gemini: 'antigravity',
  kimi: 'kimi',
  grok: 'grok',
  sub_claude: 'claude',
  sub_codex: 'codex',
  sub_agy: 'antigravity',
  sub_kimi: 'kimi',
  sub_grok: 'grok',
};

// A numeric suffix is a release date only when its calendar day exists.
// MMDD tags intentionally allow leap day in the absence of a year.
export function releaseBase(model: string): string {
  const suffix = /-(?:(\d{4})-(\d{2})-(\d{2})|(\d{4})?(\d{2})(\d{2}))$/.exec(model);
  if (!suffix) return model;
  const year = Number(suffix[1] ?? suffix[4] ?? 2000),
    month = Number(suffix[2] ?? suffix[5]),
    day = Number(suffix[3] ?? suffix[6]);
  const d = new Date(Date.UTC(year, month - 1, day));
  return year >= 2000 && d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? model.slice(0, suffix.index) : model;
}

/** Compile the same names once per provider for usage, AI and review.
 * An explicit dated price takes precedence over its family's rate. */
export function priceIndex(rows: Readonly<Record<string, Pick<ModelPrice, 'aliases' | 'inheritDates'>>>) {
  const aliases = new Map<string, string>();
  const lengths = new Set<number>();
  for (const [name, price] of Object.entries(rows)) {
    lengths.add(name.length);
    for (const alias of price.aliases ?? []) {
      if (Object.hasOwn(rows, alias) || aliases.has(alias)) throw new Error('Ambiguous price alias');
      aliases.set(alias, name);
      lengths.add(alias.length);
    }
  }
  const keys = [...lengths].sort((a, b) => a - b);
  function match(model: string) {
    if (Object.hasOwn(rows, model)) return { key: model, basis: 'exact' as const };
    const base = releaseBase(model);
    const explicit = aliases.get(model);
    if (explicit) return { key: explicit, basis: 'alias' as const };
    if (Object.hasOwn(rows, base) && rows[base]!.inheritDates !== false) return { key: base, basis: 'dated' as const };
    const alias = aliases.get(base);
    if (alias && rows[alias]!.inheritDates !== false) return { key: alias, basis: 'alias' as const };
  }
  // Prefixes explain an unknown model. They never grant a price.
  function* prefixes(model: string) {
    for (const length of keys) {
      if (length >= model.length) break;
      const prefix = model.slice(0, length);
      if (Object.hasOwn(rows, prefix) || aliases.has(prefix)) yield aliases.get(prefix) ?? prefix;
    }
  }
  return { match, prefixes };
}

/** The tier of a prompt of n tokens: the first whose inputMax is at least n. */
export function selectPriceTier(m: ModelPrice, inputTokens: number): PriceTier {
  return m.tiers.find((t) => t.inputMax === null || inputTokens <= t.inputMax) ?? m.tiers[m.tiers.length - 1]!;
}

/** The table of a model used in Antigravity: Anthropic's, OpenAI's and
 * xAI's models their own, Gemini's Antigravity's. */
export function antigravityTableForModel(model: string): string {
  if (model.startsWith('claude-')) return 'claude';
  if (model.startsWith('gpt-')) return 'codex';
  if (model.startsWith('grok-')) return 'grok';
  return 'antigravity';
}

export type CostStatus = 'estimated' | 'free' | 'not_applicable' | 'missing_price' | 'missing_tokens' | 'legacy';

export function createPricing(input: unknown) {
  const parsed = providerSchema.parse(input);
  const providers: Table = {};
  for (const [id, models] of Object.entries(parsed)) {
    const rows: Table[string] = Object.create(null);
    for (const model of Object.keys(models).sort()) {
      const entry = models[model];
      for (const t of entry.tiers) Object.freeze(t);
      Object.freeze(entry.tiers);
      if (entry.aliases) Object.freeze(entry.aliases.sort());
      rows[model] = Object.freeze(entry);
    }
    providers[id] = Object.freeze(rows);
  }
  Object.freeze(providers);
  const digest = createHash('sha256').update(JSON.stringify(providers)).digest('hex');
  const version = createHash('sha256')
    .update(JSON.stringify({ rules: PRICING_RULES, digest, ai: AI_PROVIDER_TO_TABLE }))
    .digest('hex');
  const indexes = new Map(Object.entries(providers).map(([id, rows]) => [id, priceIndex(rows)]));
  function lookupModelPriceEntry(provider: string, model: string): { key: string; price?: ModelPrice; basis: PriceBasis } {
    const index = indexes.get(provider);
    if (!index) return { key: '', basis: 'unknown-provider' };
    const match = index.match(model);
    if (match) return { ...match, price: providers[provider][match.key] };
    return { key: '', basis: index.prefixes(model).next().done ? 'missing' : 'prefix-conflict' };
  }
  function lookupModelPrice(provider: string, model: string) {
    return lookupModelPriceEntry(provider, model).price;
  }
  // Sharing a rate does not establish an alias's context capacity.
  function lookupContextWindow(provider: string, model: string) {
    const match = indexes.get(provider)?.match(model);
    return !match || match.basis === 'alias' ? 0 : (providers[provider][match.key].contextWindow ?? 0);
  }
  function aiCost(provider: string, model: string, inputTokens?: number, outputTokens?: number) {
    const result = (costStatus: CostStatus, costUsdMicros = 0) => ({
      costStatus,
      costUsdMicros,
      priceVersion: costStatus === 'not_applicable' ? '' : version,
    });
    if (!provider || provider === 'local_llama' || provider === 'local_speech') return result('not_applicable');
    if (inputTokens == null || outputTokens == null || ![inputTokens, outputTokens].every((n) => Number.isSafeInteger(n) && n >= 0))
      return result('missing_tokens');
    const key = Object.hasOwn(AI_PROVIDER_TO_TABLE, provider) ? AI_PROVIDER_TO_TABLE[provider] : undefined;
    const price = key && model ? lookupModelPrice(key === 'antigravity' ? antigravityTableForModel(model) : key, model) : undefined;
    if (!price?.tiers.length) return result('missing_price');
    const tier = selectPriceTier(price, inputTokens);
    const micros = inputTokens * tier.input + outputTokens * tier.output;
    if (!Number.isSafeInteger(Math.round(micros)) || micros < 0) return result('missing_price');
    return result(tier.input === 0 && tier.output === 0 ? 'free' : 'estimated', Math.round(micros));
  }

  return Object.freeze({ version, digest, providers, lookupModelPriceEntry, lookupModelPrice, lookupContextWindow, aiCost });
}
export type PricingSnapshot = ReturnType<typeof createPricing>;
export const bundledPricing = createPricing(table.providers);
export const { version: PRICE_VERSION, lookupModelPriceEntry, lookupModelPrice, lookupContextWindow, aiCost } = bundledPricing;

/** Numeric subtotal for callers that do not present price coverage. */
export function estimateAiCostMicros(provider: string, model: string, inputTokens = 0, outputTokens = 0) {
  return aiCost(provider, model, inputTokens, outputTokens).costUsdMicros;
}
