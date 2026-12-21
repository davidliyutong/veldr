// Core types and shared constants of the AI usage plugin (plugins/usage).
import { AGENT_KINDS } from '@workspace/client-core/agents';

export type WindowKind = 'session' | 'weekly' | 'monthly' | 'model';

export interface UsagePace {
  expectedPct: number;
  exhaustsAt?: number;
  beforeReset?: boolean;
}

export interface UsageWindow {
  /** Tells an account's windows apart: kind|label, with the length where
   * two share them. */
  id?: string;
  kind: WindowKind;
  label?: string;
  usedPct: number;
  resetsAt?: number;
  windowSec?: number;
  pace?: UsagePace;
}

export interface UsageCredits {
  balance?: number;
  used?: number;
  limit?: number;
  unlimited?: boolean;
  enabled?: boolean;
  unit?: string;
}

export interface UsageBalance {
  currency: string;
  total: number;
  granted?: number;
  toppedUp?: number;
}

export type StaleReason = 'past_reset' | 'unreachable' | 'outdated';

export interface ProviderProbe {
  status: string;
  code?: string;
  source?: string;
}

export interface UsageMachineStatus {
  status: string;
  code?: string;
  at: number;
  providers?: Record<string, ProviderProbe>;
}

export interface MachineProbeDiagnostic {
  machine: string;
  status: string;
  code?: string;
  /** Its CLI could read the account there (agy for Antigravity). */
  cli?: boolean;
}

export interface UsageAccount {
  key: string;
  provider: string;
  id?: string;
  email?: string;
  plan?: string;
  windows: UsageWindow[];
  credits?: UsageCredits;
  balances?: UsageBalance[];
  available?: boolean;
  status: 'ok' | 'stale' | 'unauth' | 'error';
  code?: string;
  source?: string;
  asOf?: number;
  home?: string;
  machines: string[];
  fetchedAt?: number;
  seenAt: number;
  /** True when the account's cached numbers are stale / outdated. */
  stale?: boolean;
  staleReason?: StaleReason;
  /** Machines whose answer was not ok in the poll that last read it,
   * while its numbers come from the best answer. */
  issues?: { machine: string; status: string; code?: string; cli?: boolean }[];
}

export interface StatusPage {
  indicator?: string;
  description?: string;
  url: string;
}

/** An alert the hub fired (once per period of its window): a threshold
 * reached, a window that started over, a pace that runs it out before its
 * reset. */
export interface UsageAlert {
  id: string;
  kind: 'threshold' | 'reset' | 'pace';
  /** The account's key. */
  key: string;
  provider: string;
  email?: string;
  /** The window when the alert fired. */
  window: UsageWindow;
  threshold?: number;
  at: number;
}

export interface UsageSnapshot {
  priceVersion?: string;
  priceRevision?: string;
  offline?: boolean;
  updatedAt: number;
  refresh: string;
  interval: number;
  nextAt?: number;
  polling: boolean;
  accounts: UsageAccount[];
  machines: Record<string, UsageMachineStatus>;
  status: Record<string, StatusPage>;
  /** The alerts fired in the last hour (none while usage.alerts is off). */
  alerts?: UsageAlert[];
}

export interface CostRow {
  priceBasis?: ('exact' | 'dated' | 'alias' | 'user' | 'recorded' | 'missing' | 'prefix-conflict' | 'unknown-provider')[];
  day: string;
  provider: string;
  model: string;
  project?: string;
  machine: string;
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  /** Part of output. */
  reasoning?: number;
  requests: number;
  cost: number;
  priced: boolean;
}

/** A machine's quarter of an hour of a provider's spend (CostReport.recent). */
export interface CostSlot {
  /** The slot's start (Unix seconds). */
  at: number;
  provider: string;
  machine: string;
  tokens: number;
  requests: number;
  cost: number;
  priced: boolean;
}

/** The length of a CostSlot (s). */
export const SLOT_SEC = 900;

export interface CostReport {
  priceVersion?: string;
  priceRevision?: string;
  generatedAt: number;
  days: number;
  weekHours: number;
  monthHours: number;
  /** failed: the logs a machine could not read, provider:code. */
  machines: Record<
    string,
    {
      priceVersion?: string;
      prefixConflicts?: number;
      error?: string;
      files: number;
      unpriced?: string[];
      failed?: string[];
      disabled?: boolean;
    }
  >;
  rows: CostRow[];
  /** The quarters of an hour with spend since recentSince (Unix seconds),
   * for the spend of a subscription's window. */
  recentSince?: number;
  recent?: CostSlot[];
}

/** Which rate-limit window(s) the status bar item shows. */
export type StatusBarWindowMode = 'auto' | '5h' | '7d' | 'both';

/** The default provider the status bar shows when no agent pane is active:
 * auto, or one of STATUS_BAR_PROVIDERS. */
export type StatusBarProvider = string;

/** Monetary-value and tier-weight estimate of one account's quota capacity and
 * remaining availability. Subscription capacity is expressed in USD only when
 * backed by observed local API-priced logs or explicit USD credits/balances. */
export interface AccountValueEstimate {
  /** Total estimated capacity in USD for the current cycle (observed API-priced
   * cycle capacity + enabled USD extra usage, or explicit credit limit);
   * undefined when neither empirical API spend nor explicit USD limits exist. */
  capacityUsd?: number;
  /** Relative subscription tier multiplier (baseline paid plan = 1), or
   * undefined when the account has no subscription windows or unknown plan. */
  tierWeight?: number;
  /** Estimated available / remaining value in USD (also set for balance-only
   * accounts such as DeepSeek). */
  availableUsd?: number;
  /** Estimated used value in USD (capacityUsd - availableUsd when bounded, or
   * observed cycle API spend so far when below the 5% extrapolation floor). */
  usedUsd?: number;
  /** Effective used percentage (0..100) of this account; undefined when the
   * account has neither active/replenished windows nor bounded credits. */
  usedPct?: number;
  /** How capacity was determined. */
  basis: 'api' | 'explicit' | 'hybrid' | 'tier' | 'unknown';
}

/** Combined approximate usage across 2+ accounts of one provider. Percentages
 * and current-cycle equivalent API amounts are computed over comparable window
 * cycles using deduplicated local API-priced logs, true quota tier multipliers,
 * and explicit USD credits/balances. */
export interface MergedQuotaSummary {
  /** Overall merged used percentage (0..100); undefined when no member has
   * measurable quota or bounded credits. */
  usedPct?: number;
  /** Overall merged remaining percentage (100 - usedPct). */
  remainingPct?: number;
  /** Estimated remaining value in USD for the summarized cycle (or prepaid
   * balances). Only set when backed by observed API logs or explicit money. */
  availableUsd?: number;
  /** Estimated total equivalent API capacity in USD for the summarized cycle
   * (or explicit bounded credit limit). */
  capacityUsd?: number;
  /** Estimated used equivalent API value in USD for the summarized cycle (or
   * observed spend so far / explicit used credits). */
  usedUsd?: number;
  /** How accounts were weighted:
   *  - 'api': calibrated from observed current-cycle equivalent API spend
   *  - 'explicit': weighted by explicit USD credit limits / balances
   *  - 'tier': weighted by subscription quota tier multipliers (e.g. 1x vs 20x)
   *  - 'equal': equal-weight fallback when neither tier nor monetary data exists */
  weighting: 'api' | 'explicit' | 'tier' | 'equal';
  /** Representative cycle window summarized (e.g. 5h session, 7d weekly, 30d
   * monthly) when all subscription accounts share that cycle. */
  window?: UsageWindow;
  /** Whether every log entry counted in the API-value estimate was priced. */
  priced?: boolean;
  /** Earliest upcoming reset among active primary windows in the summarized cycle. */
  resetsAt?: number;
}

/** A synthesized multi-account summary for any provider with 2+ accounts
 * that aggregates quotas while keeping every member for per-account views. */
export interface MergedUsageAccount extends UsageAccount {
  accountCount: number;
  members: UsageAccount[];
  summary: MergedQuotaSummary;
}

export function isMergedAccount(a: UsageAccount): a is MergedUsageAccount {
  return 'accountCount' in a && typeof (a as MergedUsageAccount).accountCount === 'number' && (a as MergedUsageAccount).accountCount > 1;
}

/** Providers that are no coding agent's: DeepSeek's API balance
 * (plugins/usage/shared/providers.ts OTHER_PROVIDERS). */
export const OTHER_PROVIDERS: readonly string[] = ['deepseek'];

const agentProviders = AGENT_KINDS.filter((k) => k.usageProvider);

/** The providers whose subscriptions' rate limits are read (a kind's
 * usageLimits), in the order of the kinds. */
export const LIMITS_PROVIDERS: readonly string[] = agentProviders.filter((k) => k.usageLimits).map((k) => k.usageProvider!);

/** In the hub's order (plugins/usage/shared/providers.ts PROVIDERS): the
 * agents' whose rate limits are read, those that are no agent's, then the
 * agents' with spend only (OpenCode). */
export const PROVIDERS: readonly string[] = [
  ...LIMITS_PROVIDERS,
  ...OTHER_PROVIDERS,
  ...agentProviders.filter((k) => !k.usageLimits).map((k) => k.usageProvider!),
];

/** The status bar's choices of a provider (the setting usage.statusBarProvider). */
export const STATUS_BAR_PROVIDERS: readonly StatusBarProvider[] = ['auto', ...LIMITS_PROVIDERS];

/** Whether a window is a synthesized combined multi-account summary entry. */
export const SUMMARY_WINDOW_ID = '__merged_summary__';
