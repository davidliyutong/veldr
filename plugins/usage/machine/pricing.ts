// The API prices the cost scan and a session's read apply: the table of
// spec/pricing/pricing.json (shared via #shared/pricing/index.ts by provider
// and model identifier, with long-prompt tiers and cache-write prices),
// and the user's own (usage.prices), which the hub sends with each scan.
import {
  antigravityTableForModel,
  bundledPricing,
  selectPriceTier,
  type ModelPrice,
  type PriceTier as Tier,
  type PriceBasis,
} from '../../../backend/shared/pricing/index.ts';
import { LOG, type Rec } from './parsers.ts';

/** Overlay the user's prices (own, by model name prefix, for
 * every provider): one of the same name as the table's entry replaces it,
 * and the longest prefix of the two lists wins, so a price the user gives
 * for a model the table does not know applies before a release adds it. */
export function pricingWith(
  provider: string,
  model: string,
  own?: Record<string, Tier>,
  snapshot = bundledPricing,
): { key: string; price?: ModelPrice; basis: PriceBasis | 'user' } {
  const match = snapshot.lookupModelPriceEntry(provider, model);
  let { key, price } = match;
  let basis: PriceBasis | 'user' = match.basis;
  for (const [k, t] of Object.entries(own ?? {})) {
    if (model.startsWith(k) && (k === model || k.length > key.length || k === key))
      [key, price, basis] = [k, { source: 'usage.prices', tiers: [t] }, 'user'];
  }
  return { key, price, basis };
}

/** The price of tokens at t, in USD: input, cache reads, cache writes of 5
 * minutes and of an hour, output. */
export function tierCost(t: Tier, input: number, cached: number, cw5: number, cw1: number, output: number): number {
  const w5 = t.cacheWrite ?? t.input;
  const w1 = t.cacheWrite1h ?? 2 * t.input;
  return (input * t.input + cached * t.cached + cw5 * w5 + cw1 * w1 + output * t.output) / 1e6;
}

/** The tables of the providers whose APIs serve models the table prices,
 * for OpenCode's steps (by the provider that served them): their steps
 * cost what the CLIs' logs would, also signed in with a subscription,
 * which OpenCode records as free. */
const OPENCODE_TABLES: Record<string, string> = { anthropic: 'claude', openai: 'codex', xai: 'grok', google: 'antigravity' };

function priceTable(provider: string, model: string, vendor: string) {
  if (provider === 'opencode') return OPENCODE_TABLES[vendor] ?? '';
  return provider === 'antigravity' ? antigravityTableForModel(model) : provider;
}

/** One lookup cache per report, including session details. Never keep a
 * resolved override across changes to the selected snapshot or settings. */
export function reportPrices(own?: Record<string, Tier>, snapshot = bundledPricing) {
  const prices = new Map<string, ReturnType<typeof pricingWith>>();
  return {
    version: snapshot.version,
    contextWindow(provider: string, model: string, vendor: string) {
      return snapshot.lookupContextWindow(priceTable(provider, model, vendor), model);
    },
    quote(provider: string, r: Rec) {
      const table = priceTable(provider, r.m, r.v);
      const key = table + '\0' + r.m;
      let resolved = prices.get(key);
      if (!resolved) {
        resolved = provider === LOG.pi ? { key: r.m, basis: 'missing' } : pricingWith(table, r.m, own, snapshot);
        prices.set(key, resolved);
      }
      if (resolved.price) {
        const tier = selectPriceTier(resolved.price, r.x || r.i + r.c + r.w + r.h);
        return { label: resolved.key, cost: tierCost(tier, r.i, r.c, r.w, r.h, r.o), priced: true, basis: resolved.basis };
      }
      const recorded = r.p > 0 || r.recorded === true;
      return { label: r.m, cost: recorded ? r.p : 0, priced: recorded, basis: recorded ? ('recorded' as const) : resolved.basis };
    },
  };
}
