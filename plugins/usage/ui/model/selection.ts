// Window and account selection for the status bar and focused coding-agent panes.
import {
  SUMMARY_WINDOW_ID,
  isMergedAccount,
  type CostReport,
  type MergedUsageAccount,
  type StatusBarProvider,
  type StatusBarWindowMode,
  type UsageAccount,
  type UsageSnapshot,
  type UsageWindow,
} from './types';
import {
  ANTIGRAVITY_THIRD_PARTY_LABEL,
  antigravityWindowMatches,
  is5hWindow,
  is7dWindow,
  pastReset,
  primaryWindowsOf,
  tightestWindow,
  windowApplies,
} from './windows';
import { accountUsedPct } from './valuation';
import { mergeProviderAccounts, previewAccounts } from './merge';

/** Picks the primary (and for 'both', secondary) active window(s) of an
 * account according to mode and optional model. For merged multi-account
 * summaries in 'auto' mode (when not filtering to a focused agent's model),
 * reports the combined summary so the status bar matches tiles, overview,
 * hover preview and detail summary bar; explicit 5h/7d/both modes and
 * model-filtered agent panes use the weighted per-window buckets. For
 * Antigravity, summary and unmatched lookups stay on the primary Gemini pool
 * rather than third-party Claude/GPT quotas. */
export function pickAccountWindows(
  a: UsageAccount,
  mode: StatusBarWindowMode = 'auto',
  model?: string,
  now = Date.now() / 1000,
  filterByModel = false,
): { primary: UsageWindow; secondary?: UsageWindow; matched: boolean } | undefined {
  if (isMergedAccount(a) && mode === 'auto' && !filterByModel && a.summary.usedPct !== undefined) {
    return {
      primary: {
        id: SUMMARY_WINDOW_ID,
        kind: a.summary.window?.kind ?? 'monthly',
        windowSec: a.summary.window?.windowSec,
        usedPct: a.summary.usedPct,
        resetsAt: a.summary.resetsAt,
      },
      matched: true,
    };
  }
  const primaryActive = primaryWindowsOf(a).filter((w) => !pastReset(w, now));
  const allActive = (a.windows ?? []).filter((w) => !pastReset(w, now));
  let pool: UsageWindow[];
  if (filterByModel && a.provider === 'antigravity') {
    if (model) {
      const exact = allActive.filter((w) => antigravityWindowMatches(w, model));
      if (exact.length > 0) {
        pool = exact;
      } else if (isMergedAccount(a)) {
        const memberMatched = a.members.flatMap((m) =>
          (m.windows ?? []).filter((w) => !pastReset(w, now) && antigravityWindowMatches(w, model)),
        );
        const entitled = memberMatched.filter((w) => w.usedPct < 100);
        const chosen = entitled.length > 0 ? entitled : memberMatched;
        if (chosen.length > 0) {
          pool = chosen;
        } else if (ANTIGRAVITY_THIRD_PARTY_LABEL.test(model)) {
          const third = allActive.filter((w) => ANTIGRAVITY_THIRD_PARTY_LABEL.test(w.label ?? ''));
          pool = third.length ? third : primaryActive;
        } else {
          pool = primaryActive;
        }
      } else if (ANTIGRAVITY_THIRD_PARTY_LABEL.test(model)) {
        const third = allActive.filter((w) => ANTIGRAVITY_THIRD_PARTY_LABEL.test(w.label ?? ''));
        pool = third.length ? third : primaryActive;
      } else {
        pool = primaryActive;
      }
    } else {
      pool = primaryActive;
    }
  } else if (filterByModel) {
    const filtered = allActive.filter((w) => windowApplies(w, model));
    pool = filtered.length ? filtered : allActive;
  } else {
    pool = primaryActive;
  }
  if (!pool.length) {
    // Pure USD-credit accounts (or merged credit-only accounts) without rate-limit windows.
    const usedPct = accountUsedPct(a, now);
    if (usedPct === undefined) return undefined;
    const synthetic: UsageWindow = {
      id: isMergedAccount(a) ? SUMMARY_WINDOW_ID : undefined,
      kind: 'monthly',
      usedPct,
      resetsAt: isMergedAccount(a) ? a.summary.resetsAt : undefined,
    };
    return { primary: synthetic, matched: mode === 'auto' };
  }
  const maxOf = (ws: UsageWindow[]) => ws.reduce<UsageWindow | undefined>((b, w) => (!b || w.usedPct > b.usedPct ? w : b), undefined);
  const tight = maxOf(pool)!;
  if (mode === 'auto') return { primary: tight, matched: true };
  const w5 = maxOf(pool.filter(is5hWindow));
  const w7 = maxOf(pool.filter(is7dWindow));
  if (mode === '5h') return w5 ? { primary: w5, matched: true } : { primary: tight, matched: false };
  if (mode === '7d') return w7 ? { primary: w7, matched: true } : { primary: tight, matched: false };
  if (w5 && w7) return { primary: w5, secondary: w7, matched: true };
  if (w5 || w7) return { primary: (w5 ?? w7)!, matched: true };
  return { primary: tight, matched: false };
}

/** The tightest window that counts what the coding agent in the focused
 * pane does: of its service's accounts read on its machine (any of the
 * service's when none was), those of its model among the windows of
 * models (falling back to primary windows when the service reports model
 * windows only); merges 2+ accounts of any provider. */
export function tightestFor(
  s: UsageSnapshot | undefined,
  provider: string,
  m: string,
  model?: string,
  now = Date.now() / 1000,
  cost?: CostReport,
): { account: UsageAccount; window: UsageWindow } | undefined {
  const all = (s?.accounts ?? []).filter((a) => a.provider === provider);
  const here = all.filter((a) => (a.machines ?? []).includes(m));
  const raw = here.length ? here : all;
  const merged = mergeProviderAccounts(raw, provider, now, cost);
  const pool = merged ? [merged] : raw;
  let best: { account: UsageAccount; window: UsageWindow } | undefined;
  for (const a of pool) {
    const picked = pickAccountWindows(a, 'auto', model, now, true);
    if (!picked) continue;
    if (!best || picked.primary.usedPct > best.window.usedPct) best = { account: a, window: picked.primary };
  }
  return best;
}

/** Resolves what the status bar displays given the optional focused agent,
 * configured default provider, and window display mode. */
export function statusBarSelection(
  s: UsageSnapshot | undefined,
  opts: {
    agent?: { provider: string; m: string; model?: string };
    defaultProvider?: StatusBarProvider;
    windowMode?: StatusBarWindowMode;
    machineId?: string;
    now?: number;
    cost?: CostReport;
  } = {},
): { account: UsageAccount | MergedUsageAccount; primary: UsageWindow; secondary?: UsageWindow; showLogo: boolean } | undefined {
  const now = opts.now ?? Date.now() / 1000;
  const mode = opts.windowMode ?? 'auto';
  const pickFrom = (list: (UsageAccount | MergedUsageAccount)[], model?: string, filterByModel = false) => {
    let bestMatched:
      { account: UsageAccount | MergedUsageAccount; primary: UsageWindow; secondary?: UsageWindow; score: number } | undefined;
    let bestAny: { account: UsageAccount | MergedUsageAccount; primary: UsageWindow; secondary?: UsageWindow; score: number } | undefined;
    for (const a of list) {
      const p = pickAccountWindows(a, mode, model, now, filterByModel);
      if (!p) continue;
      const score = Math.max(p.primary.usedPct, p.secondary?.usedPct ?? -1);
      const cand = { account: a, primary: p.primary, secondary: p.secondary, score };
      if (!bestAny || cand.score > bestAny.score) bestAny = cand;
      if (p.matched && (!bestMatched || cand.score > bestMatched.score)) bestMatched = cand;
    }
    return bestMatched ?? bestAny;
  };
  const poolFor = (provider: string, machine?: string) => {
    const all = (s?.accounts ?? []).filter((a) => a.provider === provider);
    const here = machine ? all.filter((a) => (a.machines ?? []).includes(machine)) : [];
    const raw = here.length ? here : all;
    const merged = mergeProviderAccounts(raw, provider, now, opts.cost);
    return merged ? [merged] : raw;
  };
  if (opts.agent) {
    const hit = pickFrom(poolFor(opts.agent.provider, opts.agent.m), opts.agent.model, true);
    if (hit) return { account: hit.account, primary: hit.primary, secondary: hit.secondary, showLogo: true };
  }
  if (opts.defaultProvider && opts.defaultProvider !== 'auto') {
    const hit = pickFrom(poolFor(opts.defaultProvider, opts.machineId));
    if (hit) return { account: hit.account, primary: hit.primary, secondary: hit.secondary, showLogo: true };
  }
  const hit = pickFrom(previewAccounts(s?.accounts ?? [], now, opts.cost));
  return hit ? { account: hit.account, primary: hit.primary, secondary: hit.secondary, showLogo: false } : undefined;
}

/** The tightest window of all accounts (merging multi-account providers
 * using their cycle-consistent summary), for the status bar. */
export function tightest(
  s: UsageSnapshot | undefined,
  now = Date.now() / 1000,
  cost?: CostReport,
): { account: UsageAccount; window: UsageWindow } | undefined {
  for (const a of previewAccounts(s?.accounts ?? [], now, cost)) {
    if (isMergedAccount(a) && a.summary.usedPct !== undefined) {
      return {
        account: a,
        window: {
          id: SUMMARY_WINDOW_ID,
          kind: a.summary.window?.kind ?? 'monthly',
          windowSec: a.summary.window?.windowSec,
          usedPct: a.summary.usedPct,
          resetsAt: a.summary.resetsAt,
        },
      };
    }
    const w = tightestWindow(a, now);
    if (w) return { account: a, window: w };
    const pct = accountUsedPct(a, now);
    if (pct !== undefined) {
      return { account: a, window: { kind: 'monthly', usedPct: pct } };
    }
  }
  return undefined;
}
