// Shared API price-table lookup, user price overrides, and cost calculation
// from plugins/pricing/data/pricing.json (Node-clean, usable by Hub features
// and machine-side cost scans).
import { createHash } from 'node:crypto';
import { z } from '../../../backend/shared/vendor/zod.ts';
import table from '../data/pricing.json' with { type: 'json' };
import { MAX_PRICES, MAX_RATE, PRICE_MODEL, priceFields, validRate } from './contract.ts';

export { MAX_PRICES, MAX_RATE, PRICE_MODEL, priceFields, validRate };

export type PriceBasis = 'exact' | 'dated' | 'alias' | 'missing' | 'prefix-conflict' | 'unknown-provider';
export type ExtendedPriceBasis = PriceBasis | 'user' | 'recorded';

// Publications can name rate aliases, never register providers, change
// billing units or supply matching logic.
export const PRICING_RULES = 4;
const modelId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.:_/@-]{0,199}$/);
const rate = z.number().min(0).max(MAX_RATE);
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

export const userPriceSchema = z.strictObject({
  inputMax: z.null(),
  input: rate,
  cached: rate,
  output: rate,
  cacheWrite: rate.optional(),
});
export type UserPrice = z.output<typeof userPriceSchema>;
export const userPricesSchema = z
  .record(z.string().regex(PRICE_MODEL), userPriceSchema)
  .refine((entries) => Object.keys(entries).length <= MAX_PRICES);

/** Reads pricing.prices: one model per line, "<model> <input> <cached>
 * <output> [<cache write>]", the model a prefix of the names it prices.
 * Throws with why a list is refused. */
export function parsePrices(lines: readonly string[]): Record<string, UserPrice> {
  if (lines.length > MAX_PRICES) throw new Error(`at most ${MAX_PRICES} prices`);
  const out: Record<string, UserPrice> = {};
  for (const l of lines) {
    const f = priceFields(l);
    if (f.length === 0) continue;
    if (f.length < 4 || f.length > 5 || !PRICE_MODEL.test(f[0]!))
      throw new Error(`${JSON.stringify(l)}: a price is: model input cached output [cache write], in USD per million tokens`);
    const rates = f.slice(1);
    if (!rates.every(validRate)) throw new Error(`${JSON.stringify(l)}: prices are numbers from 0 to ${MAX_RATE}`);
    const n = rates.map(Number);
    if (Object.hasOwn(out, f[0]!)) throw new Error(`a model has two prices: ${f[0]}`);
    out[f[0]!] = { inputMax: null, input: n[0]!, cached: n[1]!, output: n[2]!, ...(n.length === 4 ? { cacheWrite: n[3]! } : {}) };
  }
  return out;
}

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

/** The tables of the providers whose APIs serve models the table prices,
 * for OpenCode's steps (by the provider that served them): their steps
 * cost what the CLIs' logs would, also signed in with a subscription,
 * which OpenCode records as free. */
const OPENCODE_TABLES: Record<string, string> = {
  anthropic: 'claude',
  openai: 'codex',
  xai: 'grok',
  google: 'antigravity',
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
  for (const [name, p] of Object.entries(rows)) {
    lengths.add(name.length);
    for (const alias of p.aliases ?? []) {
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

export interface AiCostResult {
  readonly costStatus: CostStatus;
  readonly costUsdMicros: number;
  readonly priceVersion: string;
}

export function createPricing(input: unknown) {
  const parsed = providerSchema.parse(input);
  const providers: Table = {};
  for (const [id, providerModels] of Object.entries(parsed)) {
    const rows: Table[string] = Object.create(null);
    for (const model of Object.keys(providerModels).sort()) {
      const entry = providerModels[model]!;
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
    if (match) return { ...match, price: providers[provider]![match.key] };
    return { key: '', basis: index.prefixes(model).next().done ? 'missing' : 'prefix-conflict' };
  }
  function lookupModelPrice(provider: string, model: string) {
    return lookupModelPriceEntry(provider, model).price;
  }
  // Sharing a rate does not establish an alias's context capacity.
  function lookupContextWindow(provider: string, model: string) {
    const match = indexes.get(provider)?.match(model);
    return !match || match.basis === 'alias' ? 0 : (providers[provider]![match.key]!.contextWindow ?? 0);
  }
  function aiCost(
    provider: string,
    model: string,
    inputTokens?: number,
    outputTokens?: number,
    own?: Readonly<Record<string, PriceTier>>,
  ): AiCostResult {
    return estimateAiCost(snapshot, own, provider, model, inputTokens, outputTokens);
  }

  const snapshot = Object.freeze({ version, digest, providers, lookupModelPriceEntry, lookupModelPrice, lookupContextWindow, aiCost });
  return snapshot;
}
export type PricingSnapshot = ReturnType<typeof createPricing>;
export const bundledPricing = createPricing(table.providers);
export const { version: PRICE_VERSION, lookupModelPriceEntry, lookupModelPrice, lookupContextWindow, aiCost } = bundledPricing;

/** Overlay the user's prices (own, by model name prefix, for every provider):
 * one of the same name as the table's entry replaces it, and the longest prefix
 * of the two lists wins, so a price the user gives for a model the table does
 * not know applies before a release adds it. */
export function pricingWith(
  provider: string,
  model: string,
  own?: Readonly<Record<string, PriceTier>>,
  snapshot: PricingSnapshot = bundledPricing,
): { key: string; price?: ModelPrice; basis: PriceBasis | 'user' } {
  const match = snapshot.lookupModelPriceEntry(provider, model);
  let { key, price } = match;
  let basis: PriceBasis | 'user' = match.basis;
  for (const [k, t] of Object.entries(own ?? {})) {
    if (model.startsWith(k) && (k === model || k.length > key.length || k === key))
      [key, price, basis] = [k, { source: 'pricing.prices', tiers: [t] }, 'user'];
  }
  return { key, price, basis };
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Canonical cache key and revision hash for a snapshot + optional user overrides. */
export function pricingKey(
  snapshot: PricingSnapshot,
  own?: Readonly<Record<string, PriceTier>>,
): { readonly key: string; readonly revision: string } {
  const keys = own ? Object.keys(own).sort() : [];
  const ownTag = keys.length ? `"own-${sha256Hex(JSON.stringify(Object.fromEntries(keys.map((k) => [k, own![k]!])))).slice(0, 16)}"` : '';
  const key = snapshot.version + ownTag;
  return { key, revision: sha256Hex(key) };
}

/** Prices an AI Assistant request against snapshot (undefined when pricing is
 * disabled) and optional user overrides. When a user override matches, records
 * customRevision (or the canonical pricingKey revision) so custom rate changes
 * stay distinct from bundled/signed versions and from each other. */
export function estimateAiCost(
  snapshot: PricingSnapshot | undefined,
  own: Readonly<Record<string, PriceTier>> | undefined,
  provider: string,
  model: string,
  inputTokens?: number,
  outputTokens?: number,
  customRevision?: string,
): AiCostResult {
  if (!provider || provider === 'local_llama' || provider === 'local_speech') {
    return { costStatus: 'not_applicable', costUsdMicros: 0, priceVersion: '' };
  }
  if (inputTokens == null || outputTokens == null || ![inputTokens, outputTokens].every((n) => Number.isSafeInteger(n) && n >= 0)) {
    return { costStatus: 'missing_tokens', costUsdMicros: 0, priceVersion: '' };
  }
  if (!snapshot) {
    return { costStatus: 'missing_price', costUsdMicros: 0, priceVersion: '' };
  }
  const result = (costStatus: CostStatus, costUsdMicros = 0, priceVersion = snapshot.version): AiCostResult => ({
    costStatus,
    costUsdMicros,
    priceVersion,
  });
  if (!model) return result('missing_price');
  const mapped = Object.hasOwn(AI_PROVIDER_TO_TABLE, provider) ? AI_PROVIDER_TO_TABLE[provider] : undefined;
  const resolvedTable = mapped === 'antigravity' ? antigravityTableForModel(model) : (mapped ?? '');
  const matched = own ? pricingWith(resolvedTable, model, own, snapshot) : snapshot.lookupModelPriceEntry(resolvedTable, model);
  if (!matched.price?.tiers.length) return result('missing_price');
  const selectedTier = selectPriceTier(matched.price, inputTokens);
  const micros = inputTokens * selectedTier.input + outputTokens * selectedTier.output;
  if (!Number.isSafeInteger(Math.round(micros)) || micros < 0) return result('missing_price');
  const version = matched.basis === 'user' ? customRevision || pricingKey(snapshot, own).revision : snapshot.version;
  return result(selectedTier.input === 0 && selectedTier.output === 0 ? 'free' : 'estimated', Math.round(micros), version);
}

/** Numeric subtotal for callers that do not present price coverage. */
export function estimateAiCostMicros(provider: string, model: string, inputTokens = 0, outputTokens = 0) {
  return aiCost(provider, model, inputTokens, outputTokens).costUsdMicros;
}

/** The price of tokens at t, in USD: input, cache reads, cache writes of 5
 * minutes and of an hour, output. */
export function tierCost(t: PriceTier, input: number, cached: number, cw5: number, cw1: number, output: number): number {
  const w5 = t.cacheWrite ?? t.input;
  const w1 = t.cacheWrite1h ?? 2 * t.input;
  return (input * t.input + cached * t.cached + cw5 * w5 + cw1 * w1 + output * t.output) / 1e6;
}

export interface CostTokenRecord {
  readonly model: string;
  readonly vendor?: string;
  readonly input: number;
  readonly cached: number;
  readonly cacheWrite: number;
  readonly cacheWrite1h: number;
  readonly output: number;
  readonly promptTokens?: number;
  readonly recordedCost?: number;
  readonly hasRecordedCost?: boolean;
}

export interface CostQuote {
  readonly label: string;
  readonly cost: number;
  readonly priced: boolean;
  readonly basis: ExtendedPriceBasis;
}

export interface CostPricer {
  readonly version: string;
  contextWindow(provider: string, model: string, vendor?: string): number;
  quote(provider: string, record: CostTokenRecord): CostQuote;
}

function priceTable(provider: string, model: string, vendor = '') {
  if (provider === 'opencode') return OPENCODE_TABLES[vendor] ?? '';
  return provider === 'antigravity' ? antigravityTableForModel(model) : provider;
}

/** One lookup cache per report, including session details. Never keep a
 * resolved override across changes to the selected snapshot or settings. */
export function createCostPricer(own?: Readonly<Record<string, PriceTier>>, snapshot: PricingSnapshot = bundledPricing): CostPricer {
  const prices = new Map<string, ReturnType<typeof pricingWith>>();
  return {
    version: snapshot.version,
    contextWindow(provider: string, model: string, vendor = '') {
      return snapshot.lookupContextWindow(priceTable(provider, model, vendor), model);
    },
    quote(provider: string, r: CostTokenRecord): CostQuote {
      const tableKey = priceTable(provider, r.model, r.vendor);
      const cacheKey = tableKey + '\0' + r.model;
      let resolved = prices.get(cacheKey);
      if (!resolved) {
        resolved = provider === 'pi' ? { key: r.model, basis: 'missing' } : pricingWith(tableKey, r.model, own, snapshot);
        prices.set(cacheKey, resolved);
      }
      if (resolved.price) {
        const prompt = r.promptTokens || r.input + r.cached + r.cacheWrite + r.cacheWrite1h;
        const selectedTier = selectPriceTier(resolved.price, prompt);
        return {
          label: resolved.key,
          cost: tierCost(selectedTier, r.input, r.cached, r.cacheWrite, r.cacheWrite1h, r.output),
          priced: true,
          basis: resolved.basis,
        };
      }
      const recordedCost = r.recordedCost ?? 0;
      const recorded = recordedCost > 0 || r.hasRecordedCost === true;
      return {
        label: r.model,
        cost: recorded ? recordedCost : 0,
        priced: recorded,
        basis: recorded ? 'recorded' : resolved.basis,
      };
    },
  };
}

/** Alias for createCostPricer kept for report-scoped callers. */
export const reportPrices = createCostPricer;

/** Pricer used when the pricing plugin is disabled: reports zero context window
 * and unpriced zero cost for every record. */
export function disabledCostPricer(): CostPricer {
  return {
    version: '',
    contextWindow() {
      return 0;
    },
    quote(_provider: string, r: CostTokenRecord): CostQuote {
      return { label: r.model, cost: 0, priced: false, basis: 'missing' };
    },
  };
}
