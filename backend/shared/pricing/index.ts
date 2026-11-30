// Shared API price-table lookup from spec/pricing/pricing.json (Node-clean,
// usable by both Hub features and machine-side cost scans).
import table from '../../../spec/pricing/pricing.json' with { type: 'json' };

export interface PriceTier {
  inputMax: number | null;
  input: number;
  cached: number;
  output: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
}

export interface ModelPrice {
  source: string;
  tiers: PriceTier[];
}

type Table = Record<string, Record<string, ModelPrice & { contextWindow?: number }>>;
const PROVIDERS = table.providers as unknown as Table;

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

/** Longest matching model prefix in spec/pricing/pricing.json for tableProvider,
 * returning both the matched table key ("" if none) and its price tiers. */
export function lookupModelPriceEntry(tableProvider: string, model: string): { key: string; price?: ModelPrice } {
  let key = '';
  let price: ModelPrice | undefined;
  for (const [k, v] of Object.entries(PROVIDERS[tableProvider] ?? {})) {
    if (model.startsWith(k) && k.length > key.length) [key, price] = [k, v];
  }
  return { key, price };
}

/** Longest matching model prefix in spec/pricing/pricing.json for tableProvider. */
export function lookupModelPrice(tableProvider: string, model: string): ModelPrice | undefined {
  return lookupModelPriceEntry(tableProvider, model).price;
}

/** The tier of a prompt of n tokens: the first whose inputMax is at least n. */
export function selectPriceTier(m: ModelPrice, inputTokens: number): PriceTier {
  return m.tiers.find((t) => t.inputMax === null || t.inputMax === undefined || inputTokens <= t.inputMax) ?? m.tiers[m.tiers.length - 1]!;
}

/** Context window of a model in spec/pricing/pricing.json (longest prefix), or 0. */
export function lookupContextWindow(tableProvider: string, model: string): number {
  let best = '';
  let n = 0;
  for (const [k, v] of Object.entries(PROVIDERS[tableProvider] ?? {})) {
    if (v.contextWindow && v.contextWindow > 0 && model.startsWith(k) && k.length > best.length) [best, n] = [k, v.contextWindow];
  }
  return n;
}

/** The table of a model used in Antigravity: Anthropic's, OpenAI's and
 * xAI's models their own, Gemini's Antigravity's. */
export function antigravityTableForModel(model: string): string {
  if (model.startsWith('claude-')) return 'claude';
  if (model.startsWith('gpt-')) return 'codex';
  if (model.startsWith('grok-')) return 'grok';
  return 'antigravity';
}

/** Estimates API cost in USD micro-dollars (1 USD = 1_000_000 micros) for an AI
 * assistant provider/model call; 0 for local models or unpriced models. */
export function estimateAiCostMicros(provider: string, model: string, inputTokens = 0, outputTokens = 0): number {
  if (!model || (inputTokens <= 0 && outputTokens <= 0)) return 0;
  let tableKey = AI_PROVIDER_TO_TABLE[provider];
  if (!tableKey) return 0;
  if (tableKey === 'antigravity') tableKey = antigravityTableForModel(model);
  const price = lookupModelPrice(tableKey, model);
  if (!price || price.tiers.length === 0) return 0;
  const tier = selectPriceTier(price, inputTokens);
  // Per-million USD × 1e6 micros/USD = exact integer micro-dollars per token.
  const micros = inputTokens * tier.input + outputTokens * tier.output;
  return Number.isFinite(micros) && micros > 0 ? Math.round(micros) : 0;
}
