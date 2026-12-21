// Per-cycle multi-account spend measurement, machine component partitioning, and cycle evaluation.
import { SLOT_SEC, type CostReport, type MergedQuotaSummary, type UsageAccount, type UsageWindow } from './types';
import { ANTIGRAVITY_THIRD_PARTY_LABEL, GEMINI_LABEL, cycleKeyOf, pastReset, type AntigravityPool } from './windows';
import { antigravityRowShare, dayOf, lastDays } from './cost';
import { PROVIDER_BASELINE_USD, clampPct, round2, type ExplicitMoney } from './valuation';

/** Minimum component used fraction (5%) before extrapolating full-cycle API
 * capacity from observed spend, matching single-account windowSpend. */
const MIN_EXTRAPOLATE_FRACTION = 0.05;
/** When plans are known across multiple disjoint machines, a per-tier-unit
 * spend rate below this share of a sibling's rate signals incomplete local
 * logs (e.g. usage on web or an untracked machine). */
const INCOMPLETE_LOG_RATIO = 0.15;

export interface MemberMeta {
  account: UsageAccount;
  explicit: ExplicitMoney;
  subWindows: UsageWindow[];
  allCycleWindows: UsageWindow[];
  tierWeight?: number;
  priorWeight: number;
}

export interface CycleEntry {
  meta: MemberMeta;
  poolKey: string;
  window?: UsageWindow;
  usedPct: number;
}

export interface CycleSpendResult {
  covered: boolean;
  cost: number;
  priced: boolean;
}

export interface CycleEvaluation {
  summary: MergedQuotaSummary;
  /** Subscription-only merged percentage (without hybrid extra USD credits),
   * used to keep per-window status bar buckets consistent with empirical weights. */
  subOnlyUsedPct?: number;
}

/** Deduplicated local API-equivalent spend across the unique machines hosting
 * a connected component of accounts for one sub-quota pool in one cycle.
 * Uses exact 15-minute CostReport.recent slots when covered (partitioned by
 * CostReport.rows model family for Antigravity multi-pool accounts), falling
 * back to daily CostReport.rows for cycles longer than 8 days (e.g. monthly). */
function componentCycleSpend(
  cost: CostReport | undefined,
  provider: string,
  poolKey: string,
  entries: CycleEntry[],
  now: number,
): CycleSpendResult {
  if (!cost) return { covered: false, cost: 0, priced: true };
  const machines = new Set<string>();
  for (const e of entries) for (const m of e.meta.account.machines ?? []) machines.add(m);
  if (machines.size === 0) return { covered: false, cost: 0, priced: true };

  const agPool: AntigravityPool | undefined =
    provider === 'antigravity' ? (poolKey === 'third_party' ? 'third_party' : 'gemini') : undefined;

  let totalCost = 0;
  let priced = true;
  let anyMeasurable = false;

  for (const m of machines) {
    const usedHosting = entries.filter((e) => (e.meta.account.machines ?? []).includes(m) && e.usedPct > 0);
    if (usedHosting.length === 0) continue;
    let start = Infinity;
    let maxWindowSec = 0;
    for (const e of usedHosting) {
      const w = e.window;
      if (!w || pastReset(w, now) || !w.resetsAt || !w.windowSec || w.kind === 'model') {
        return { covered: false, cost: 0, priced: true };
      }
      start = Math.min(start, w.resetsAt - w.windowSec);
      maxWindowSec = Math.max(maxWindowSec, w.windowSec);
    }
    const startDay = dayOf(new Date(start * 1000));
    let poolFactor = 1;
    let poolPricedOverride: boolean | undefined;
    if (agPool) {
      const share = antigravityRowShare(cost, new Set([m]), startDay, agPool);
      if (share.hasRows) {
        poolFactor = share.costShare;
        poolPricedOverride = share.priced;
      } else if (agPool === 'third_party') {
        // Without per-model rows, attribute recent slots to third-party only when
        // no Gemini window in the same cycle on the hosting accounts was used.
        const ck = cycleKeyOf(usedHosting[0]!.window!);
        const geminiUsed = usedHosting.some((e) =>
          e.meta.allCycleWindows.some(
            (w) => cycleKeyOf(w) === ck && !pastReset(w, now) && GEMINI_LABEL.test(w.label ?? '') && w.usedPct > 0,
          ),
        );
        if (geminiUsed) poolFactor = 0;
      } else {
        // agPool === 'gemini' without rows: if Gemini is 0% (filtered out above) or
        // only third-party was used, factor stays 1 for used Gemini windows.
        poolFactor = 1;
      }
    }

    if (cost.recent && cost.recentSince !== undefined && start >= cost.recentSince) {
      anyMeasurable = true;
      let machineCost = 0;
      let machinePriced = true;
      for (const s of cost.recent) {
        if (s.provider !== provider || s.machine !== m || s.at + SLOT_SEC / 2 <= start) continue;
        machineCost += s.cost;
        machinePriced = machinePriced && s.priced;
      }
      totalCost += machineCost * poolFactor;
      if (poolFactor > 0) priced = priced && (poolPricedOverride ?? machinePriced);
    } else if (maxWindowSec >= 8 * 86400 && cost.rows && cost.days > 0) {
      const today = new Date(now * 1000);
      const oldestDay = lastDays(cost.days, today)[0];
      if (startDay < oldestDay) return { covered: false, cost: 0, priced: true };
      anyMeasurable = true;
      for (const r of cost.rows) {
        if (r.provider !== provider || r.machine !== m || r.day < startDay) continue;
        if (agPool && (agPool === 'third_party') !== ANTIGRAVITY_THIRD_PARTY_LABEL.test(r.model)) continue;
        totalCost += r.cost;
        priced = priced && r.priced;
      }
    } else {
      return { covered: false, cost: 0, priced: true };
    }
  }
  return { covered: anyMeasurable, cost: totalCost, priced };
}

/** Partitions subscription entries into connected components by shared machines
 * so disjoint accounts measure their own API capacity directly while co-hosted
 * accounts share deduplicated machine logs without double-counting. */
function machineComponents(entries: CycleEntry[]): CycleEntry[][] {
  const n = entries.length;
  const visited = new Uint8Array(n);
  const machineSets = entries.map((e) => new Set(e.meta.account.machines ?? []));
  const sharesMachine = (i: number, j: number) => {
    for (const m of machineSets[i]) if (machineSets[j].has(m)) return true;
    return false;
  };
  const comps: CycleEntry[][] = [];
  for (let i = 0; i < n; i++) {
    if (visited[i]) continue;
    visited[i] = 1;
    const queue = [i];
    const comp: CycleEntry[] = [];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      comp.push(entries[cur]);
      for (let j = 0; j < n; j++) {
        if (!visited[j] && sharesMachine(cur, j)) {
          visited[j] = 1;
          queue.push(j);
        }
      }
    }
    comps.push(comp);
  }
  return comps;
}

/** Evaluates one cycle (a comparable duration bucket such as 5h/7d, or a
 * tightest-window fallback) across all members and sub-quota pools of a provider. */
export function evaluateCycle(
  provider: string,
  metas: MemberMeta[],
  poolEntries: CycleEntry[],
  primaryEntries: CycleEntry[],
  hasKnownTier: boolean,
  sampleWindow: UsageWindow | undefined,
  includeExplicitCredits: boolean,
  cost: CostReport | undefined,
  now: number,
): CycleEvaluation {
  let explicitCap = 0;
  let explicitAvail = 0;
  let explicitUsed = 0;
  let hasPrepaid = false;
  let prepaidAvail = 0;
  if (includeExplicitCredits) {
    for (const m of metas) {
      if ((m.explicit.capacityUsd ?? 0) > 0) {
        explicitCap += m.explicit.capacityUsd!;
        explicitAvail += m.explicit.availableUsd!;
        explicitUsed += m.explicit.usedUsd!;
      }
      if (m.explicit.prepaidUsd !== undefined) {
        hasPrepaid = true;
        prepaidAvail += m.explicit.prepaidUsd;
      }
    }
  }

  // Case 1: Pure explicit USD credits / prepaid balances (no subscription windows).
  if (poolEntries.length === 0 && primaryEntries.length === 0) {
    if (explicitCap > 0) {
      const totalCap = explicitCap + Math.max(0, prepaidAvail);
      const totalAvail = explicitAvail + Math.max(0, prepaidAvail);
      const totalUsed = Math.max(0, totalCap - totalAvail);
      const usedPct = clampPct((totalUsed / totalCap) * 100);
      return {
        summary: {
          usedPct,
          remainingPct: clampPct(100 - usedPct),
          capacityUsd: round2(totalCap),
          availableUsd: round2(totalAvail),
          usedUsd: round2(totalUsed),
          weighting: 'explicit',
        },
      };
    }
    return {
      summary: {
        availableUsd: hasPrepaid ? round2(prepaidAvail) : undefined,
        weighting: hasPrepaid ? 'explicit' : 'equal',
      },
    };
  }

  // Group candidate sub-quota entries by sub-quota pool (e.g. 'gemini' vs
  // 'third_party' on Antigravity; '' on single-pool providers) and partition
  // each pool by shared machines so logs are never double-counted.
  const byPool = new Map<string, CycleEntry[]>();
  for (const e of poolEntries) {
    const list = byPool.get(e.poolKey);
    if (list) list.push(e);
    else byPool.set(e.poolKey, [e]);
  }
  const multiPool = byPool.size > 1;

  interface EvaluatedComp {
    poolKey: string;
    entries: CycleEntry[];
    totalWeight: number;
    usedWeight: number;
    usedFraction: number;
    spend: CycleSpendResult;
    subSpend: number;
    reliable: boolean;
    obsCap?: number;
    obsUnit?: number;
    allKnownPlan: boolean;
  }

  const poolComps = new Map<string, EvaluatedComp[]>();
  for (const [poolKey, entries] of byPool) {
    // For multi-pool providers (e.g. Antigravity Gemini vs Claude/GPT), exclude
    // untouched 0%-used sub-quota entries so co-hosted sibling accounts never
    // impute capacity for an unused pool or spuriously link disjoint machines.
    const compInput = multiPool ? entries.filter((e) => e.usedPct > 0) : entries;
    const comps: EvaluatedComp[] = machineComponents(compInput).map((compEntries) => {
      const totalWeight = compEntries.reduce((s, e) => s + e.meta.priorWeight, 0);
      const usedWeight = compEntries.reduce((s, e) => s + e.meta.priorWeight * (e.usedPct / 100), 0);
      const activeWeight = compEntries.reduce((s, e) => s + (e.usedPct > 0 ? e.meta.priorWeight : 0), 0);
      const usedFraction = totalWeight > 0 ? usedWeight / totalWeight : 0;
      const activeFraction = activeWeight > 0 ? usedWeight / activeWeight : 0;
      const spend = componentCycleSpend(cost, provider, poolKey, compEntries, now);
      const extraOverlap = includeExplicitCredits
        ? compEntries.reduce((s, e) => s + (e.usedPct >= 100 ? (e.meta.explicit.usedUsd ?? 0) : 0), 0)
        : 0;
      const subSpend = spend.covered ? Math.max(0, spend.cost - extraOverlap) : 0;
      const reliable = spend.covered && subSpend > 0 && activeFraction >= MIN_EXTRAPOLATE_FRACTION;
      const obsCap = reliable && usedFraction > 0 ? subSpend / usedFraction : undefined;
      const obsUnit = reliable && usedWeight > 0 ? subSpend / usedWeight : undefined;
      const allKnownPlan = compEntries.every((e) => e.meta.tierWeight !== undefined);
      return {
        poolKey,
        entries: compEntries,
        totalWeight,
        usedWeight,
        usedFraction,
        spend,
        subSpend,
        reliable,
        obsCap,
        obsUnit,
        allKnownPlan,
      };
    });

    // Incomplete-log guard within the same sub-quota pool across known-tier hosts.
    if (hasKnownTier) {
      const knownReliable = comps.filter((c) => c.reliable && c.allKnownPlan && c.obsUnit !== undefined);
      if (knownReliable.length >= 2) {
        const maxUnit = Math.max(...knownReliable.map((c) => c.obsUnit!));
        for (const c of knownReliable) {
          if (c.obsUnit! < INCOMPLETE_LOG_RATIO * maxUnit) c.reliable = false;
        }
      }
    }
    poolComps.set(poolKey, comps);
  }

  const allReliable = [...poolComps.values()].flat().filter((c) => c.reliable && c.obsCap !== undefined);

  // Branch A: At least one sub-quota has a measured full-cycle API value (full-cycle capacity)!
  // Sum only the sub-quotas with expected full-cycle value estimates (and for
  // single-pool providers, standby/off-host accounts not already valued via another
  // sub-quota), never fabricating capacity for untouched sub-quotas!
  if (allReliable.length > 0) {
    const valuedAccounts = new Set<string>();
    const contributedWindows: UsageWindow[] = [];
    for (const c of allReliable) {
      for (const e of c.entries) {
        if (e.usedPct > 0 || !multiPool) valuedAccounts.add(e.meta.account.key);
        if (e.window && e.usedPct > 0) contributedWindows.push(e.window);
      }
    }

    let subCap = 0;
    let subUsed = 0;
    let subAvail = 0;
    let allPriced = true;

    for (const [, comps] of poolComps) {
      const relInPool = comps.filter((c) => c.reliable && c.obsCap !== undefined);
      const pooledUsedW = relInPool.reduce((s, c) => s + c.usedWeight, 0);
      const pooledSpend = relInPool.reduce((s, c) => s + c.subSpend, 0);
      const pooledUnit = pooledUsedW > 0 ? pooledSpend / pooledUsedW : 0;

      for (const c of comps) {
        if (c.reliable && c.obsCap !== undefined) {
          // If this component sits on a single machine or shared machines within one
          // pool: for multi-pool providers (e.g. Antigravity), exclude 0%-used sibling
          // sub-quotas only when they are on disjoint components; within a reliable
          // component, obsCap already reflects active subSpend / usedFraction (and on
          // a single-account component, usedFraction === e.usedPct / 100, so obsCap is
          // literally the sub-quota's own `windowSpend.full.cost`).
          subCap += c.obsCap;
          subUsed += c.subSpend;
          subAvail += Math.max(0, c.obsCap - c.subSpend);
          allPriced = allPriced && c.spend.priced;
        } else if (pooledUnit > 0) {
          // Only calibrate unvalued entries within the SAME pool when the account does
          // not already have another valued sub-quota, and either the sub-quota itself
          // is actively used (e.g. off-host / <5%) or this is a single-pool provider
          // with known plan tiers (standby account). Untouched sub-quotas in multi-pool
          // setups are never imputed.
          const eligible = c.entries.filter(
            (e) => !valuedAccounts.has(e.meta.account.key) && (e.usedPct > 0 || (!multiPool && hasKnownTier)),
          );
          if (eligible.length > 0) {
            const eligWeight = eligible.reduce((s, e) => s + e.meta.priorWeight, 0);
            const eligUsedW = eligible.reduce((s, e) => s + e.meta.priorWeight * (e.usedPct / 100), 0);
            const cap = eligWeight * pooledUnit;
            const used = eligUsedW * pooledUnit;
            subCap += cap;
            subUsed += used;
            subAvail += Math.max(0, cap - used);
            for (const e of eligible) {
              valuedAccounts.add(e.meta.account.key);
              if (e.window && e.usedPct > 0) contributedWindows.push(e.window);
            }
          }
        }
      }
    }

    const activeResets = (contributedWindows.length > 0 ? contributedWindows : primaryEntries.map((e) => e.window)).filter(
      (w): w is UsageWindow => !!w && !pastReset(w, now) && !!w.resetsAt,
    );
    const resetsAt = activeResets.length ? Math.min(...activeResets.map((w) => w.resetsAt!)) : undefined;

    const subOnlyUsedPct = subCap > 0 ? clampPct((subUsed / subCap) * 100) : 0;
    const totalCap = subCap + explicitCap + Math.max(0, prepaidAvail);
    const totalAvail = subAvail + explicitAvail + Math.max(0, prepaidAvail);
    const totalUsed = Math.max(0, totalCap - totalAvail);
    const usedPct = totalCap > 0 ? clampPct((totalUsed / totalCap) * 100) : subOnlyUsedPct;
    return {
      subOnlyUsedPct,
      summary: {
        usedPct,
        remainingPct: clampPct(100 - usedPct),
        capacityUsd: round2(totalCap),
        availableUsd: round2(totalAvail),
        usedUsd: round2(totalUsed),
        weighting: 'api',
        window: sampleWindow,
        priced: allPriced,
        resetsAt,
      },
    };
  }

  // Branch B: No reliable empirical cycle spend yet — weight primary entries by
  // true quota tier multipliers (or equal weight) without fabricating monthly
  // subscription retail fees as current-cycle equivalent API capacity.
  const fallbackEntries = primaryEntries.length > 0 ? primaryEntries : poolEntries;
  const activeResets = fallbackEntries.map((e) => e.window).filter((w): w is UsageWindow => !!w && !pastReset(w, now) && !!w.resetsAt);
  const usedResets = activeResets.filter((w) => w.usedPct > 0);
  const resetSource = usedResets.length ? usedResets : activeResets;
  const resetsAt = resetSource.length ? Math.min(...resetSource.map((w) => w.resetsAt!)) : undefined;

  const totalW = fallbackEntries.reduce((s, e) => s + e.meta.priorWeight, 0);
  const usedW = fallbackEntries.reduce((s, e) => s + e.meta.priorWeight * e.usedPct, 0);
  const subOnlyUsedPct = totalW > 0 ? clampPct(usedW / totalW) : 0;
  const allComps = [...poolComps.values()].flat();
  const observedSubSpend = allComps.reduce((s, c) => s + (c.spend.covered ? c.subSpend : 0), 0);
  const observedPriced = allComps.every((c) => !c.spend.covered || c.spend.priced);

  let usedPct = subOnlyUsedPct;
  if (explicitCap > 0) {
    const baseUsd = PROVIDER_BASELINE_USD[provider.toLowerCase()] ?? 20;
    const subBlendCap = totalW * baseUsd;
    const blendCap = subBlendCap + explicitCap + Math.max(0, prepaidAvail);
    const blendAvail = subBlendCap * (1 - subOnlyUsedPct / 100) + explicitAvail + Math.max(0, prepaidAvail);
    usedPct = clampPct(((blendCap - blendAvail) / blendCap) * 100);
  }
  const spentSoFar = observedSubSpend + explicitUsed;
  return {
    subOnlyUsedPct,
    summary: {
      usedPct,
      remainingPct: clampPct(100 - usedPct),
      usedUsd: spentSoFar > 0 ? round2(spentSoFar) : undefined,
      weighting: hasKnownTier ? 'tier' : explicitCap > 0 ? 'explicit' : 'equal',
      window: sampleWindow,
      priced: observedSubSpend > 0 ? observedPriced : undefined,
      resetsAt,
    },
  };
}
