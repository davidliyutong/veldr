// Cost report aggregations, daily/model breakdowns, rankings, equivalents, and per-window spend.
import { PROVIDERS, SLOT_SEC, type CostReport, type CostRow, type UsageAccount, type UsageWindow } from './types';
import { ANTIGRAVITY_THIRD_PARTY_LABEL, GEMINI_LABEL, antigravityPoolOf, cycleKeyOf, pastReset, type AntigravityPool } from './windows';

/** The local day of a date, YYYY-MM-DD. */
export function dayOf(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** The last n days, oldest first, ending today. */
export function lastDays(n: number, today = new Date()): string[] {
  const out: string[] = [];
  for (let i = n - 1; i >= 0; i--) out.push(dayOf(new Date(today.getFullYear(), today.getMonth(), today.getDate() - i)));
  return out;
}

/** The total cost of the rows of the last n days. */
export function costOf(rows: CostRow[], n: number, today = new Date()): number {
  const from = lastDays(n, today)[0];
  return rows.reduce((s, r) => (r.day >= from ? s + r.cost : s), 0);
}

export function missingPrice(rows: CostRow[], n: number, today = new Date()) {
  const from = lastDays(n, today)[0];
  return rows.some((r) => r.day >= from && !r.priced);
}

export function priceCoverage(rows: CostRow[], n: number, today = new Date()) {
  const from = lastDays(n, today)[0];
  const unpriced = new Set<string>(),
    conflicts = new Set<string>(),
    user = new Set<string>(),
    recorded = new Set<string>();
  for (const row of rows) {
    if (row.day < from) continue;
    const id = row.provider + '/' + row.model;
    if (!row.priced) unpriced.add(id);
    if (!row.priced && row.priceBasis?.includes('prefix-conflict')) conflicts.add(id);
    if (row.priceBasis?.includes('user')) user.add(id);
    if (row.priceBasis?.includes('recorded')) recorded.add(id);
  }
  return { unpriced: [...unpriced].sort(), conflicts: [...conflicts].sort(), user: [...user].sort(), recorded: [...recorded].sort() };
}

/** Cost per day of the last n days. */
export function daily(rows: CostRow[], n: number, today = new Date()): { day: string; cost: number }[] {
  const days = lastDays(n, today);
  const by = new Map(days.map((d) => [d, 0]));
  for (const r of rows) if (by.has(r.day)) by.set(r.day, by.get(r.day)! + r.cost);
  return days.map((day) => ({ day, cost: by.get(day)! }));
}

export const RANK_BY = ['model', 'project', 'machine'] as const;
export type RankBy = (typeof RANK_BY)[number];

/** The cost of the last n days by model, project or machine, most first. */
export function rank(rows: CostRow[], by: RankBy, n: number, today = new Date(), label: (r: CostRow) => string = (r) => r[by] ?? '') {
  return groupedRanks(rows, n, today, label).sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);
}

/** The tokens of a row, all kinds (reasoning is part of the output). */
export function rowTokens(r: CostRow): number {
  return r.input + r.cached + r.cacheWrite + r.output;
}

export interface TokenKinds {
  input: number;
  /** Cache reads. */
  cached: number;
  cacheWrite: number;
  /** Includes the reasoning tokens. */
  output: number;
  /** The part of output spent on reasoning. */
  reasoning: number;
  /** All four kinds. */
  total: number;
  requests: number;
}

const emptyKinds = (): TokenKinds => ({ input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, total: 0, requests: 0 });

function addRow(k: TokenKinds, r: CostRow) {
  k.input += r.input;
  k.cached += r.cached;
  k.cacheWrite += r.cacheWrite;
  k.output += r.output;
  k.reasoning += r.reasoning ?? 0;
  k.total += rowTokens(r);
  k.requests += r.requests;
}

/** The tokens of the rows of the last n days by kind, with the requests;
 * priced or not. */
export function tokenKinds(rows: CostRow[], n: number, today = new Date()): TokenKinds {
  const from = lastDays(n, today)[0];
  const k = emptyKinds();
  for (const r of rows) if (r.day >= from) addRow(k, r);
  return k;
}

export interface DailyProviderBreakdown {
  provider: string;
  cost: number;
  tokens: number;
  requests: number;
  priced: boolean;
}

export interface DailyDetail {
  day: string;
  cost: number;
  priced: boolean;
  kinds: TokenKinds;
  byProvider: DailyProviderBreakdown[];
}

const providerOrder = new Map<string, number>(PROVIDERS.map((p, i) => [p, i]));

/** Per-day cost, token kinds and provider breakdown for the last n days,
 * oldest first. */
export function dailyDetails(rows: CostRow[], n: number, today = new Date()): DailyDetail[] {
  const days = lastDays(n, today);
  const by = new Map(
    days.map((d) => [d, { cost: 0, priced: true, kinds: emptyKinds(), providers: new Map<string, DailyProviderBreakdown>() }]),
  );
  for (const r of rows) {
    const d = by.get(r.day);
    if (!d) continue;
    d.cost += r.cost;
    d.priced = d.priced && r.priced;
    addRow(d.kinds, r);
    const p = d.providers.get(r.provider) ?? { provider: r.provider, cost: 0, tokens: 0, requests: 0, priced: true };
    p.cost += r.cost;
    p.tokens += rowTokens(r);
    p.requests += r.requests;
    p.priced = p.priced && r.priced;
    d.providers.set(r.provider, p);
  }
  return days.map((day) => {
    const d = by.get(day)!;
    const byProvider = [...d.providers.values()]
      .filter((p) => p.cost > 0 || p.tokens > 0 || p.requests > 0)
      .sort((a, b) => {
        const oa = providerOrder.get(a.provider);
        const ob = providerOrder.get(b.provider);
        if (oa !== undefined && ob !== undefined) return oa - ob;
        if (oa !== undefined) return -1;
        if (ob !== undefined) return 1;
        return a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0;
      });
    return { day, cost: d.cost, priced: d.priced, kinds: d.kinds, byProvider };
  });
}

/** A model's use in the last n days: its tokens by kind, requests and
 * cost. */
export interface ModelUsage extends TokenKinds {
  name: string;
  provider: string;
  cost: number;
  /** A row of it had no price: its tokens count, its cost does not. */
  unpriced: boolean;
}

/** Every model's use in the last n days, by service and model, the most
 * cost first (by tokens). */
export function modelBreakdown(rows: CostRow[], n: number, today = new Date(), by: 'cost' | 'tokens' = 'cost'): ModelUsage[] {
  const from = lastDays(n, today)[0];
  const sums = new Map<string, ModelUsage>();
  for (const r of rows) {
    if (r.day < from) continue;
    const key = `${r.provider}\u0000${r.model}`;
    let e = sums.get(key);
    if (!e) {
      e = { ...emptyKinds(), name: r.model || '–', provider: r.provider, cost: 0, unpriced: false };
      sums.set(key, e);
    }
    addRow(e, r);
    e.cost += r.cost;
    if (!r.priced) e.unpriced = true;
  }
  const list = [...sums.values()];
  return by === 'cost'
    ? list.sort((a, b) => b.cost - a.cost || b.total - a.total)
    : list.sort((a, b) => b.total - a.total || b.cost - a.cost);
}

/** The tokens of the last n days by model, project or machine, most first;
 * `unpriced` marks a name with a row the price table does not know (its
 * tokens count all the same, its cost is 0). */
export function rankTokens(rows: CostRow[], by: RankBy, n: number, today = new Date(), label: (r: CostRow) => string = (r) => r[by] ?? '') {
  return groupedRanks(rows, n, today, label).sort((a, b) => b.tokens - a.tokens || b.cost - a.cost);
}

function groupedRanks(rows: CostRow[], n: number, today: Date, label: (r: CostRow) => string) {
  const from = lastDays(n, today)[0];
  const sums = new Map<string, { name: string; tokens: number; cost: number; unpriced: boolean }>();
  for (const r of rows) {
    if (r.day < from) continue;
    const name = label(r) || '–';
    const e = sums.get(name) ?? { name, tokens: 0, cost: 0, unpriced: false };
    e.tokens += rowTokens(r);
    e.cost += r.cost;
    if (!r.priced) e.unpriced = true;
    sums.set(name, e);
  }
  return [...sums.values()];
}

/** What a measured cost (or token count) comes to in a week and in a month (168 and 750
 * hours, as the ai-usage report counts them). */
export function equivalents(cost: number, days: number, weekHours = 168, monthHours = 750) {
  const hours = days * 24;
  return { week: (cost * weekHours) / hours, month: (cost * monthHours) / hours };
}

/** Computes the fraction of `provider` spend/tokens/requests on `machines`
 * since `startDay` attributable to an Antigravity sub-quota pool ('gemini' vs
 * 'third_party') from `CostReport.rows`. Returns `hasRows: false` when `rows`
 * has no entries for those machines in the range. */
export function antigravityRowShare(
  cost: CostReport,
  machines: ReadonlySet<string>,
  startDay: string,
  pool: AntigravityPool,
): { hasRows: boolean; costShare: number; tokenShare: number; reqShare: number; priced: boolean } {
  let totalCost = 0;
  let totalTokens = 0;
  let totalReqs = 0;
  let poolCost = 0;
  let poolTokens = 0;
  let poolReqs = 0;
  let poolPriced = true;
  let anyRow = false;
  for (const r of cost.rows ?? []) {
    if (r.provider !== 'antigravity' || !machines.has(r.machine) || r.day < startDay) continue;
    anyRow = true;
    const tok = rowTokens(r);
    totalCost += r.cost;
    totalTokens += tok;
    totalReqs += r.requests;
    const isThirdParty = ANTIGRAVITY_THIRD_PARTY_LABEL.test(r.model);
    if ((pool === 'third_party') === isThirdParty) {
      poolCost += r.cost;
      poolTokens += tok;
      poolReqs += r.requests;
      poolPriced = poolPriced && r.priced;
    }
  }
  if (!anyRow) return { hasRows: false, costShare: 0, tokenShare: 0, reqShare: 0, priced: true };
  const costShare = totalCost > 0 ? poolCost / totalCost : totalTokens > 0 ? poolTokens / totalTokens : 0;
  const tokenShare = totalTokens > 0 ? poolTokens / totalTokens : costShare;
  const reqShare = totalReqs > 0 ? poolReqs / totalReqs : costShare;
  return { hasRows: true, costShare, tokenShare, reqShare, priced: poolPriced };
}

/** What a window of an account has cost so far at API prices. */
export interface WindowSpend {
  cost: number;
  tokens: number;
  requests: number;
  /** Every request had a price. */
  priced: boolean;
  /** The whole window at the rate its share was used: the spend over the
   * share; only from 5% used on. */
  full?: { cost: number; tokens: number };
}

/** The spend of a window: the quarters of an hour of the account's
 * machines' logs of its service since the window started (its reset less
 * its length; a quarter counts when most of it is in the window).
 * Undefined for a window without a start or past its reset, for a model's
 * window (the logs' spend is of every model), and when the report's
 * quarters do not reach back to its start. A machine where several
 * accounts of the service were used counts for each. */
export function windowSpend(
  rep: CostReport | undefined,
  a: UsageAccount,
  w: UsageWindow,
  now = Date.now() / 1000,
): WindowSpend | undefined {
  if (!rep?.recent || rep.recentSince === undefined || !w.resetsAt || !w.windowSec || w.kind === 'model' || pastReset(w, now)) {
    return undefined;
  }
  const start = w.resetsAt - w.windowSec;
  if (start < rep.recentSince) return undefined;
  const machines = new Set(a.machines ?? []);
  const out: WindowSpend = { cost: 0, tokens: 0, requests: 0, priced: true };
  for (const s of rep.recent) {
    if (s.provider !== a.provider || !machines.has(s.machine) || s.at + SLOT_SEC / 2 <= start) continue;
    out.cost += s.cost;
    out.tokens += s.tokens;
    out.requests += s.requests;
    out.priced = out.priced && s.priced;
  }
  const agPool = a.provider === 'antigravity' ? antigravityPoolOf(w.label) : undefined;
  if (agPool) {
    const startDay = dayOf(new Date(start * 1000));
    const share = antigravityRowShare(rep, machines, startDay, agPool);
    if (share.hasRows) {
      out.cost *= share.costShare;
      out.tokens = Math.round(out.tokens * share.tokenShare);
      out.requests = Math.round(out.requests * share.reqShare);
      out.priced = share.priced;
    } else if (agPool === 'third_party') {
      const ck = cycleKeyOf(w);
      const geminiUsed = (a.windows ?? []).some(
        (x) => cycleKeyOf(x) === ck && !pastReset(x, now) && GEMINI_LABEL.test(x.label ?? '') && x.usedPct > 0,
      );
      if (geminiUsed) {
        out.cost = 0;
        out.tokens = 0;
        out.requests = 0;
      }
    }
  }
  if (w.usedPct >= 5 && out.cost > 0) out.full = { cost: (out.cost * 100) / w.usedPct, tokens: (out.tokens * 100) / w.usedPct };
  return out;
}
