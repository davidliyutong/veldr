// Multi-account merging and preview account list construction.
import type { CostReport, MergedUsageAccount, StaleReason, UsageAccount, UsageWindow } from './types';
import {
  GEMINI_LABEL,
  accountStaleReason,
  cycleKeyOf,
  cycleSampleWindow,
  isAccountStale,
  isUnentitledAntigravityWindow,
  pastReset,
  primaryWindowsOf,
  subQuotaPoolOf,
  type CycleKey,
} from './windows';
import { clampPct, estimatePlanWeight, explicitMoneyOf, sortAccounts, subWindowsOf } from './valuation';
import { evaluateCycle, type CycleEntry, type CycleEvaluation, type MemberMeta } from './cycle';

const statusPriority: Record<UsageAccount['status'], number> = { ok: 0, stale: 1, error: 2, unauth: 3 };

/** Merges 2+ accounts of a provider into one aggregated summary. Accounts are
 * combined over comparable cycles (5h / 7d / 30d) using true quota tier
 * multipliers and, when `cost` provides local API-priced logs, empirical
 * current-cycle equivalent API capacity and used spend (deduplicated per
 * machine). Returns undefined when fewer than 2 accounts are present. */
export function mergeProviderAccounts(
  accounts: UsageAccount[],
  provider: string,
  now = Date.now() / 1000,
  cost?: CostReport,
): MergedUsageAccount | undefined {
  const matching = accounts.filter((a) => a.provider === provider);
  if (matching.length < 2) return undefined;
  const members = sortAccounts(matching, now, cost);

  const metas: MemberMeta[] = members.map((account) => {
    const explicit = explicitMoneyOf(account);
    const hasExplicitCap = (explicit.capacityUsd ?? 0) > 0;
    const subWindows = subWindowsOf(account, hasExplicitCap);
    const hasGemini = account.provider === 'antigravity' && (account.windows ?? []).some((w) => GEMINI_LABEL.test(w.label ?? ''));
    const allCycleWindows = (account.windows ?? []).filter(
      (w) => cycleKeyOf(w) !== undefined && !isUnentitledAntigravityWindow(account.provider, hasGemini, w),
    );
    const tierWeight = subWindows.length > 0 || allCycleWindows.length > 0 ? estimatePlanWeight(account.provider, account.plan) : undefined;
    return { account, explicit, subWindows, allCycleWindows, tierWeight, priorWeight: tierWeight ?? 1 };
  });

  const subMetas = metas.filter((m) => m.subWindows.length > 0 || m.allCycleWindows.length > 0);
  const hasKnownTier = subMetas.some((m) => m.tierWeight !== undefined);
  const hasLongerCycle = subMetas.some((m) => m.allCycleWindows.some((w) => cycleKeyOf(w) === '7d' || cycleKeyOf(w) === '30d'));

  // Evaluate comparable standard cycles (5h, 7d, 30d) shared by all subscription
  // accounts so we compare apples to apples instead of mixing 5h with 7d.
  const cycleResults = new Map<CycleKey, CycleEvaluation>();
  if (subMetas.length > 0) {
    const order: CycleKey[] = ['7d', '5h', '30d'];
    for (const ck of order) {
      const perMemberAll = subMetas.map((m) => m.allCycleWindows.filter((w) => cycleKeyOf(w) === ck));
      if (!perMemberAll.every((ws) => ws.length > 0)) continue;
      const anyActive = perMemberAll.some((ws) => ws.some((w) => !pastReset(w, now)));
      if (!anyActive) continue;
      let sample: UsageWindow | undefined;
      const poolEntries: CycleEntry[] = [];
      const primaryEntries: CycleEntry[] = [];

      subMetas.forEach((m, i) => {
        const wsAll = perMemberAll[i];
        // Build one CycleEntry per distinct sub-quota pool on this member in cycle ck.
        const byMemberPool = new Map<string, UsageWindow[]>();
        for (const w of wsAll) {
          const pk = subQuotaPoolOf(provider, w);
          const list = byMemberPool.get(pk);
          if (list) list.push(w);
          else byMemberPool.set(pk, [w]);
        }
        for (const [pk, pws] of byMemberPool) {
          const active = pws.filter((w) => !pastReset(w, now));
          if (active.length > 0) {
            const tight = active.reduce((b, w) => (w.usedPct > b.usedPct ? w : b));
            if (!sample) sample = tight;
            poolEntries.push({ meta: m, poolKey: pk, window: tight, usedPct: clampPct(tight.usedPct) });
          } else {
            if (!sample) sample = pws[0];
            poolEntries.push({ meta: m, poolKey: pk, usedPct: 0 });
          }
        }

        // Primary fallback entry per member for tier/equal weighting when no logs exist.
        const wsPrimary = m.subWindows.filter((w) => cycleKeyOf(w) === ck);
        const candPrimary = wsPrimary.length > 0 ? wsPrimary : wsAll;
        const activePrimary = candPrimary.filter((w) => !pastReset(w, now));
        if (activePrimary.length > 0) {
          const tight = activePrimary.reduce((b, w) => (w.usedPct > b.usedPct ? w : b));
          primaryEntries.push({ meta: m, poolKey: subQuotaPoolOf(provider, tight), window: tight, usedPct: clampPct(tight.usedPct) });
        } else {
          primaryEntries.push({ meta: m, poolKey: '', usedPct: 0 });
        }
      });

      const anyAt100 = poolEntries.some((e) => e.usedPct >= 100);
      const includeExplicit = ck !== '5h' || !hasLongerCycle || anyAt100;
      cycleResults.set(
        ck,
        evaluateCycle(
          provider,
          metas,
          poolEntries,
          primaryEntries,
          hasKnownTier,
          cycleSampleWindow(ck, sample!),
          includeExplicit,
          cost,
          now,
        ),
      );
    }
  }

  // Pick the tightest comparable cycle; when accounts do not share a common
  // standard cycle (e.g. Antigravity LS model-only windows or mixed LS/CLI),
  // fall back to each account's tightest primary window.
  let chosen: CycleEvaluation;
  if (cycleResults.size > 0) {
    let best: CycleEvaluation | undefined;
    for (const ev of cycleResults.values()) {
      if (!best || (ev.summary.usedPct ?? -1) > (best.summary.usedPct ?? -1)) best = ev;
    }
    chosen = best!;
  } else {
    const anyActiveSub = subMetas.some((m) => m.subWindows.some((w) => !pastReset(w, now)));
    const entries: CycleEntry[] = [];
    for (const m of subMetas) {
      const active = m.subWindows.filter((w) => !pastReset(w, now));
      if (active.length > 0) {
        const tight = active.reduce((b, w) => (w.usedPct > b.usedPct ? w : b));
        entries.push({ meta: m, poolKey: subQuotaPoolOf(provider, tight), window: tight, usedPct: clampPct(tight.usedPct) });
      } else if (anyActiveSub) {
        entries.push({ meta: m, poolKey: '', usedPct: 0 });
      }
    }
    chosen = evaluateCycle(provider, metas, entries, entries, hasKnownTier, undefined, true, cost, now);
  }

  // Per-window buckets weighted by each account's subscription tier weight (or
  // empirical cycle weight when all subscription accounts share a single bucket
  // in that cycle) for status bar 5h / 7d / model-specific views.
  const buckets = new Map<string, { sample: UsageWindow; items: { w: UsageWindow; weight: number }[] }>();
  metas.forEach((m) => {
    const weight = hasKnownTier ? m.priorWeight : 1;
    for (const w of primaryWindowsOf(m.account)) {
      const k = `${w.kind}\0${w.label ?? ''}\0${w.windowSec ?? 0}`;
      const b = buckets.get(k);
      if (b) b.items.push({ w, weight });
      else buckets.set(k, { sample: w, items: [{ w, weight }] });
    }
  });

  const cycleBucketCounts = new Map<CycleKey, number>();
  for (const { sample } of buckets.values()) {
    const ck = cycleKeyOf(sample);
    if (ck) cycleBucketCounts.set(ck, (cycleBucketCounts.get(ck) ?? 0) + 1);
  }

  const windows: UsageWindow[] = [];
  for (const { sample, items } of buckets.values()) {
    const active = items.filter(({ w }) => !pastReset(w, now));
    const totalW = items.reduce((s, x) => s + x.weight, 0);
    if (active.length > 0) {
      const ck = cycleKeyOf(sample);
      const cyclePct =
        ck && cycleBucketCounts.get(ck) === 1 && items.length === subMetas.length ? cycleResults.get(ck)?.subOnlyUsedPct : undefined;
      // Past-reset entries have replenished (0% used) while active entries carry current usage.
      const weightedUsed = items.reduce((sum, { w, weight }) => sum + weight * (pastReset(w, now) ? 0 : w.usedPct), 0);
      const usedPct = cyclePct !== undefined ? cyclePct : totalW > 0 ? clampPct(weightedUsed / totalW) : 0;
      const usedActive = active.filter(({ w }) => w.usedPct > 0 && w.resetsAt);
      const resetPool = usedActive.length ? usedActive : active.filter(({ w }) => w.resetsAt);
      const resetsAt = resetPool.length ? Math.min(...resetPool.map(({ w }) => w.resetsAt!)) : undefined;
      windows.push({
        id: sample.id,
        kind: sample.kind,
        label: sample.label,
        usedPct,
        resetsAt,
        windowSec: sample.windowSec,
      });
    } else {
      const weightedUsed = items.reduce((sum, { w, weight }) => sum + weight * w.usedPct, 0);
      const usedPct = totalW > 0 ? clampPct(weightedUsed / totalW) : 0;
      const resets = items.map(({ w }) => w.resetsAt).filter((r): r is number => !!r);
      windows.push({
        id: sample.id,
        kind: sample.kind,
        label: sample.label,
        usedPct,
        resetsAt: resets.length ? Math.max(...resets) : undefined,
        windowSec: sample.windowSec,
      });
    }
  }

  const rawStatus = members.reduce<UsageAccount['status']>(
    (best, a) => (statusPriority[a.status] < statusPriority[best] ? a.status : best),
    members[0].status,
  );
  const allStale = members.every((a) => isAccountStale(a, now));
  const status: UsageAccount['status'] = rawStatus === 'ok' && allStale ? 'stale' : rawStatus;
  const staleReasons = allStale ? [...new Set(members.map((a) => accountStaleReason(a, now)).filter((r): r is StaleReason => !!r))] : [];
  const machines = [...new Set(members.flatMap((a) => a.machines ?? []))].sort();
  const fetchedAt = members.reduce((m, a) => Math.max(m, a.fetchedAt ?? 0), 0) || undefined;
  const seenAt = members.reduce((m, a) => Math.max(m, a.seenAt), 0);

  return {
    key: `${provider}:merged`,
    provider,
    status,
    ...(allStale ? { stale: true } : {}),
    ...(staleReasons.length === 1 ? { staleReason: staleReasons[0] } : {}),
    windows,
    machines,
    fetchedAt,
    seenAt,
    accountCount: members.length,
    members,
    summary: chosen.summary,
  };
}

/** Preview account list: replaces 2+ accounts of ANY provider with their
 * merged summary so tiles, overview, status bar and hover previews reflect
 * combined capacity across all accounts of each provider. */
export function previewAccounts(
  accounts: UsageAccount[],
  now = Date.now() / 1000,
  cost?: CostReport,
): (UsageAccount | MergedUsageAccount)[] {
  const byProvider = new Map<string, UsageAccount[]>();
  for (const a of accounts) {
    const list = byProvider.get(a.provider);
    if (list) list.push(a);
    else byProvider.set(a.provider, [a]);
  }
  const out: (UsageAccount | MergedUsageAccount)[] = [];
  for (const [provider, list] of byProvider) {
    const merged = list.length >= 2 ? mergeProviderAccounts(list, provider, now, cost) : undefined;
    if (merged) out.push(merged);
    else out.push(...list);
  }
  return sortAccounts(out, now, cost);
}
