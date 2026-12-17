// Coding agent session usage parsing, cost/context formatting, and subscription matching.
import { t } from '@host/i18n';
import type { CostReport, UsageAccount, UsageSnapshot } from './types';
import { money, tokensShort } from './format';
import { tightestWindow } from './windows';
import { sortAccounts } from './valuation';

/** What a session of a coding agent used, at API prices
 * (agentproto.SessionUsage; GET /api/m/{id}/p/usage/session). */
export interface SessionUsage {
  priceVersion?: string;
  /** The model of the session's latest request. */
  model?: string;
  input: number;
  cached: number;
  cacheWrite: number;
  /** Includes the reasoning tokens. */
  output: number;
  reasoning: number;
  requests: number;
  cost: number;
  /** Every request's model had a price. */
  priced: boolean;
  /** The tokens of the latest request's context. */
  contextUsed: number;
  /** The model's context window; 0 when it is not known. */
  contextSize: number;
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** A session's usage from the hub's answer: numbers that are not finite
 * and non-negative count 0, a model that is not text is left out;
 * undefined for an answer that is not an object. */
export function sessionUsageOf(v: unknown): SessionUsage | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  return {
    ...(typeof o.priceVersion === 'string' && /^[a-f0-9]{64}$/.test(o.priceVersion) ? { priceVersion: o.priceVersion } : {}),
    model: typeof o.model === 'string' && o.model ? o.model : undefined,
    input: count(o.input),
    cached: count(o.cached),
    cacheWrite: count(o.cacheWrite),
    output: count(o.output),
    reasoning: count(o.reasoning),
    requests: count(o.requests),
    cost: count(o.cost),
    priced: o.priced === true,
    contextUsed: count(o.contextUsed),
    contextSize: count(o.contextSize),
  };
}

/** A session's cost as the spend shows money; unknown when a model of it
 * has no price or model pricing is turned off. */
export function sessionCost(u: SessionUsage): string {
  return u.priced ? money(u.cost) : t('usage.cost.unknown');
}

/** The share of the context window in use, a whole percentage; undefined
 * when the window is not known. */
export function contextPct(u: SessionUsage): number | undefined {
  return u.contextSize > 0 ? Math.round((u.contextUsed / u.contextSize) * 100) : undefined;
}

/** The context in use for the status bar: its share of the window, else
 * the tokens; "" when the session has no context yet. */
export function contextShort(u: SessionUsage): string {
  const pct = contextPct(u);
  if (pct !== undefined) return `${pct}%`;
  return u.contextUsed > 0 ? tokensShort(u.contextUsed) : '';
}

/** The account of provider whose subscription an agent on machine m uses:
 * of those read on m, the one closest to running out of a window. */
export function sessionAccount(
  s: UsageSnapshot | undefined,
  provider: string,
  m: string,
  now = Date.now() / 1000,
  cost?: CostReport,
): UsageAccount | undefined {
  return sortAccounts(
    (s?.accounts ?? []).filter((a) => a.provider === provider && (a.machines ?? []).includes(m)),
    now,
    cost,
  ).find((a) => tightestWindow(a, now));
}
