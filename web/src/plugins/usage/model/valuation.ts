// Subscription tier weights, retail price lookup, explicit USD credits/balances,
// single-account valuation, headline used percentage, and account sorting.
import {
  isMergedAccount,
  type AccountValueEstimate,
  type CostReport,
  type MergedUsageAccount,
  type UsageAccount,
  type UsageWindow,
} from './types';
import { isExtraCreditWindow, pastReset, primaryWindowsOf, tightestWindow } from './windows';
import { windowSpend } from './cost';

/** Relative subscription quota capacity multipliers by provider and plan tier
 * (baseline paid plan = 1). Reflects actual quota capacity ratios rather than
 * monthly retail subscription prices (e.g. Claude Max 20x is 20x Pro, not 10x). */
const PLAN_WEIGHT: Record<string, [RegExp, number][]> = {
  claude: [
    [/\bmax\b.*\b20x\b|\b20x\b/i, 20],
    [/\bteam\b.*\bpremium\b/i, 5],
    [/\bmax\b.*\b5x\b|\b5x\b|\bmax\b/i, 5],
    [/\benterprise\b/i, 3],
    [/\bteam\b/i, 1.5],
    [/\bpro\b/i, 1],
    [/\bfree\b/i, 0.2],
  ],
  codex: [
    [/\bpro\b/i, 10],
    [/\benterprise\b/i, 3],
    [/\b(team|business)\b/i, 1.5],
    [/\bedu\b/i, 1.25],
    [/\bplus\b/i, 1],
    [/\bgo\b/i, 0.4],
    [/\bfree\b/i, 0.2],
  ],
  grok: [
    [/\bheavy\b/i, 10],
    [/premium\s*\+|premium\s+plus/i, 1.33],
    [/\bsuper\s*grok\b|\bpro\b/i, 1],
    [/\bpremium\b/i, 0.27],
    [/\b(free|basic)\b/i, 0.13],
  ],
  antigravity: [
    [/\bultra\b/i, 12.5],
    [/\benterprise\b/i, 3],
    [/\b(team|business)\b/i, 1.5],
    [/\bpro\b/i, 1],
    [/\b(free|standard|individual)\b/i, 0.2],
  ],
  kimi: [
    [/\bvivace\b/i, 10],
    [/\ballegro\b/i, 5],
    [/\ballegretto\b/i, 2],
    [/\b(moderato|pro|plus)\b/i, 1],
    [/\b(andante|basic)\b/i, 0.5],
    [/\bfree\b/i, 0.2],
  ],
};

/** Monthly subscription retail prices (USD) by provider and plan tier; used
 * only to parse/compare explicit `$N` tiers and as a last-resort scale when
 * blending hybrid subscription + extra USD credits before local logs exist. */
const PLAN_USD: Record<string, [RegExp, number][]> = {
  claude: [
    [/\bmax\b.*\b20x\b|\b20x\b/i, 200],
    [/\bteam\b.*\bpremium\b/i, 150],
    [/\bmax\b.*\b5x\b|\b5x\b|\bmax\b/i, 100],
    [/\benterprise\b/i, 60],
    [/\bteam\b/i, 30],
    [/\bpro\b/i, 20],
    [/\bfree\b/i, 4],
  ],
  codex: [
    [/\bpro\b/i, 200],
    [/\benterprise\b/i, 60],
    [/\b(team|business)\b/i, 30],
    [/\bedu\b/i, 25],
    [/\bplus\b/i, 20],
    [/\bgo\b/i, 8],
    [/\bfree\b/i, 4],
  ],
  grok: [
    [/\bheavy\b/i, 300],
    [/premium\s*\+|premium\s+plus/i, 40],
    [/\bsuper\s*grok\b|\bpro\b/i, 30],
    [/\bpremium\b/i, 8],
    [/\b(free|basic)\b/i, 4],
  ],
  antigravity: [
    [/\bultra\b/i, 250],
    [/\benterprise\b/i, 60],
    [/\b(team|business)\b/i, 30],
    [/\bpro\b/i, 20],
    [/\b(free|standard|individual)\b/i, 4],
  ],
  kimi: [
    [/\bvivace\b/i, 199],
    [/\ballegro\b/i, 99],
    [/\ballegretto\b/i, 39],
    [/\b(moderato|pro|plus)\b/i, 19],
    [/\b(andante|basic)\b/i, 10],
    [/\bfree\b/i, 4],
  ],
};

/** Baseline paid plan monthly price (USD) per provider. */
export const PROVIDER_BASELINE_USD: Record<string, number> = {
  claude: 20,
  codex: 20,
  grok: 30,
  antigravity: 20,
  kimi: 19,
};

/** Approximate FX rates to normalize non-USD credit/balance currencies onto
 * a common USD scale when combining accounts. */
const CURRENCY_TO_USD: Record<string, number> = {
  usd: 1,
  usdt: 1,
  cny: 1 / 7.2,
  rmb: 1 / 7.2,
  eur: 1.08,
  gbp: 1.27,
  jpy: 1 / 155,
};

export const round2 = (v: number) => Math.round(v * 100) / 100;
export const clampPct = (v: number) => (Number.isFinite(v) ? round2(Math.min(100, Math.max(0, v))) : 0);
const finiteNonNeg = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

/** Estimates the relative quota capacity multiplier of a subscription plan
 * tier (baseline paid tier = 1), or undefined when absent/unrecognized. */
export function estimatePlanWeight(provider: string, plan?: string): number | undefined {
  if (!plan) return undefined;
  const norm = plan.trim().toLowerCase().replace(/[_-]+/g, ' ');
  if (!norm) return undefined;
  const rules = PLAN_WEIGHT[provider.toLowerCase()];
  if (rules) {
    for (const [re, w] of rules) if (re.test(norm)) return w;
  }
  const mult = /\b(\d+(?:\.\d+)?)\s*x\b/i.exec(norm);
  if (mult) {
    const n = Number(mult[1]);
    if (Number.isFinite(n) && n > 0) return Math.max(0.01, round2(n));
  }
  const explicit = /\$\s*(\d+(?:\.\d+)?)/.exec(norm);
  if (explicit) {
    const n = Number(explicit[1]);
    const base = PROVIDER_BASELINE_USD[provider.toLowerCase()] ?? 20;
    if (Number.isFinite(n) && n > 0) return Math.max(0.01, round2(n / base));
  }
  return undefined;
}

/** Estimates the monthly retail USD price of a subscription plan tier, or
 * undefined when the plan is absent or unrecognized. */
export function estimatePlanUsd(provider: string, plan?: string): number | undefined {
  if (!plan) return undefined;
  const norm = plan.trim().toLowerCase().replace(/[_-]+/g, ' ');
  if (!norm) return undefined;
  const rules = PLAN_USD[provider.toLowerCase()];
  if (rules) {
    for (const [re, usd] of rules) if (re.test(norm)) return usd;
  }
  const explicit = /\$\s*(\d+(?:\.\d+)?)/.exec(norm);
  if (explicit) {
    const n = Number(explicit[1]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return undefined;
}

export interface ExplicitMoney {
  /** Bounded USD credit capacity (e.g. limit or balance + used). */
  capacityUsd?: number;
  /** Remaining USD value of bounded credits. */
  availableUsd?: number;
  /** Used USD value of bounded credits. */
  usedUsd?: number;
  /** Remaining USD of unbounded prepaid balances/wallets (no limit/used). */
  prepaidUsd?: number;
}

/** Extracts explicit dollar balances/limits from an account's credits and
 * prepaid balances. Non-monetary units (e.g. abstract "credits"), disabled
 * extra usage, and unlimited credits are excluded from bounded USD totals. */
export function explicitMoneyOf(a: UsageAccount): ExplicitMoney {
  const out: ExplicitMoney = {};
  const c = a.credits;
  if (c && c.enabled !== false && !c.unlimited) {
    const fx = CURRENCY_TO_USD[(c.unit ?? 'usd').toLowerCase()];
    if (fx !== undefined) {
      const limit = finiteNonNeg(c.limit);
      const used = finiteNonNeg(c.used);
      const balance = finiteNonNeg(c.balance);
      if (limit !== undefined && limit > 0) {
        const cap = limit * fx;
        if (used !== undefined) {
          const u = Math.min(cap, used * fx);
          out.capacityUsd = cap;
          out.usedUsd = u;
          out.availableUsd = Math.max(0, cap - u);
        } else if (balance !== undefined) {
          const av = Math.min(cap, balance * fx);
          out.capacityUsd = cap;
          out.availableUsd = av;
          out.usedUsd = Math.max(0, cap - av);
        }
      } else if (balance !== undefined) {
        if (used !== undefined && balance + used > 0) {
          const av = balance * fx;
          const u = used * fx;
          out.capacityUsd = av + u;
          out.availableUsd = av;
          out.usedUsd = u;
        } else if (balance > 0) {
          out.prepaidUsd = (out.prepaidUsd ?? 0) + balance * fx;
        }
      }
    }
  }
  if (a.balances?.length) {
    let bal = 0;
    let found = false;
    for (const b of a.balances) {
      const fx = CURRENCY_TO_USD[b.currency.toLowerCase()];
      const total = finiteNonNeg(b.total);
      if (fx === undefined || total === undefined) continue;
      found = true;
      bal += (a.available === false ? 0 : total) * fx;
    }
    if (found) out.prepaidUsd = (out.prepaidUsd ?? 0) + bal;
  }
  return out;
}

/** Subscription windows of an account's primary quota pool (excluding
 * Antigravity third-party Claude/GPT windows when Gemini windows exist, and
 * excluding synthetic Extra credit windows when explicit USD limits apply). */
export function subWindowsOf(a: UsageAccount, hasExplicitCreditCap: boolean): UsageWindow[] {
  const ws = primaryWindowsOf(a);
  if (!hasExplicitCreditCap) return ws;
  const filtered = ws.filter((w) => !isExtraCreditWindow(w));
  return filtered.length ? filtered : [];
}

/** Estimates one account's current-cycle equivalent API capacity (when `cost`
 * has observed spend for its tightest primary window), explicit USD credits /
 * balances, tier weight, and effective used percentage. */
export function estimateAccountValue(
  a: UsageAccount,
  now = Date.now() / 1000,
  opts: { treatAllPastResetAsReplenished?: boolean; cost?: CostReport } = {},
): AccountValueEstimate {
  const moneyInfo = explicitMoneyOf(a);
  const hasExplicitCap = (moneyInfo.capacityUsd ?? 0) > 0;
  const subWindows = subWindowsOf(a, hasExplicitCap);
  const activeSub = subWindows.filter((w) => !pastReset(w, now));
  let tightSub: UsageWindow | undefined;
  let subUsedPct: number | undefined;
  if (activeSub.length > 0) {
    for (const w of activeSub) if (!tightSub || w.usedPct > tightSub.usedPct) tightSub = w;
    subUsedPct = clampPct(tightSub!.usedPct);
  } else if (subWindows.length > 0 && opts.treatAllPastResetAsReplenished) {
    subUsedPct = 0;
  }
  const tierWeight = subUsedPct !== undefined ? estimatePlanWeight(a.provider, a.plan) : undefined;

  // Empirical current-cycle API capacity from local logs for the tightest window.
  let apiCapUsd: number | undefined;
  let apiUsedUsd: number | undefined;
  let apiAvailUsd: number | undefined;
  if (opts.cost && tightSub) {
    const sp = windowSpend(opts.cost, a, tightSub, now);
    if (sp && sp.cost > 0) {
      const extraOverlap = subUsedPct !== undefined && subUsedPct >= 100 ? (moneyInfo.usedUsd ?? 0) : 0;
      const subCost = Math.max(0, sp.cost - extraOverlap);
      if (subCost > 0) {
        apiUsedUsd = subCost;
        if (tightSub.usedPct >= 5) {
          apiCapUsd = (subCost * 100) / tightSub.usedPct;
          apiAvailUsd = Math.max(0, apiCapUsd - subCost);
        }
      }
    }
  }

  let capacityUsd = 0;
  let availableUsd = 0;
  let hasCap = false;
  let hasAvail = false;

  if (apiCapUsd !== undefined && apiCapUsd > 0 && apiAvailUsd !== undefined) {
    capacityUsd += apiCapUsd;
    availableUsd += apiAvailUsd;
    hasCap = true;
    hasAvail = true;
  }

  if (hasExplicitCap) {
    capacityUsd += moneyInfo.capacityUsd!;
    availableUsd += moneyInfo.availableUsd!;
    hasCap = true;
    hasAvail = true;
  }

  if (moneyInfo.prepaidUsd !== undefined) {
    if (hasCap) {
      if (moneyInfo.prepaidUsd > 0) {
        capacityUsd += moneyInfo.prepaidUsd;
        availableUsd += moneyInfo.prepaidUsd;
      }
    } else if (subUsedPct === undefined) {
      availableUsd += moneyInfo.prepaidUsd;
      hasAvail = true;
    }
  }

  // Case 1: Pure explicit USD credits (no subscription windows) OR subscription
  // backed by empirical current-cycle API capacity.
  if (hasCap && capacityUsd > 0 && (subUsedPct === undefined || apiCapUsd !== undefined)) {
    const usedUsd = Math.max(0, capacityUsd - availableUsd);
    const usedPct = clampPct((usedUsd / capacityUsd) * 100);
    const basis: AccountValueEstimate['basis'] =
      apiCapUsd !== undefined && hasExplicitCap ? 'hybrid' : apiCapUsd !== undefined ? 'api' : 'explicit';
    return {
      capacityUsd: round2(capacityUsd),
      tierWeight,
      availableUsd: round2(availableUsd),
      usedUsd: round2(usedUsd),
      usedPct,
      basis,
    };
  }

  // Case 2: Subscription windows without observed empirical API capacity yet.
  if (subUsedPct !== undefined) {
    // If bounded USD extra credits exist alongside subscription windows, blend
    // them into usedPct using the provider's baseline scale without fabricating
    // a monthly retail fee as current-cycle API dollar capacity.
    let usedPct = subUsedPct;
    if (hasExplicitCap) {
      const baseUsd = PROVIDER_BASELINE_USD[a.provider.toLowerCase()] ?? 20;
      const subBlendCap = (tierWeight ?? 1) * baseUsd;
      const blendCap = subBlendCap + moneyInfo.capacityUsd! + Math.max(0, moneyInfo.prepaidUsd ?? 0);
      const blendAvail = subBlendCap * (1 - subUsedPct / 100) + moneyInfo.availableUsd! + Math.max(0, moneyInfo.prepaidUsd ?? 0);
      usedPct = clampPct(((blendCap - blendAvail) / blendCap) * 100);
    }
    const spentSoFar = (apiUsedUsd ?? 0) + (moneyInfo.usedUsd ?? 0);
    return {
      tierWeight,
      usedUsd: spentSoFar > 0 ? round2(spentSoFar) : undefined,
      usedPct,
      basis: hasExplicitCap ? 'hybrid' : tierWeight !== undefined ? 'tier' : 'unknown',
    };
  }

  return {
    availableUsd: hasAvail ? round2(availableUsd) : undefined,
    basis: hasAvail ? 'explicit' : 'unknown',
  };
}

/** Headline used percentage (0..100) for an account or merged provider
 * summary: uses the merged summary when merged, blended value when bounded USD
 * credits exist, else the tightest primary active window. */
export function accountUsedPct(a: UsageAccount | MergedUsageAccount, now = Date.now() / 1000, cost?: CostReport): number | undefined {
  if (isMergedAccount(a)) return a.summary.usedPct;
  if ((explicitMoneyOf(a).capacityUsd ?? 0) > 0) return estimateAccountValue(a, now, { cost }).usedPct;
  const w = tightestWindow(a, now);
  if (w) return w.usedPct;
  return estimateAccountValue(a, now, { cost }).usedPct;
}

/** Accounts, the tightest first; those without measurable usage last. */
export function sortAccounts<T extends UsageAccount>(list: T[], now = Date.now() / 1000, cost?: CostReport): T[] {
  return [...list].sort((a, b) => {
    const wa = accountUsedPct(a, now, cost) ?? -1;
    const wb = accountUsedPct(b, now, cost) ?? -1;
    if (wa !== wb) return wb - wa;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
}
