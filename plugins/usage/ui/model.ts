// The AI usage plugin's data (plugins/usage) and what the panel and
// the status bar compute from it: the tightest window, durations, the text
// of the hub's alerts, the cost report's totals and rankings, and what a
// coding agent's session used.
export {
  PROVIDERS,
  STATUS_BAR_PROVIDERS,
  SLOT_SEC,
  SUMMARY_WINDOW_ID,
  isMergedAccount,
  type AccountValueEstimate,
  type CostReport,
  type CostRow,
  type CostSlot,
  type MachineProbeDiagnostic,
  type MergedQuotaSummary,
  type MergedUsageAccount,
  type ProviderProbe,
  type StaleReason,
  type StatusBarProvider,
  type StatusBarWindowMode,
  type StatusPage,
  type UsageAccount,
  type UsageAlert,
  type UsageBalance,
  type UsageCredits,
  type UsageMachineStatus,
  type UsagePace,
  type UsageSnapshot,
  type UsageWindow,
  type WindowKind,
} from './model/types';

export {
  accountStaleReason,
  is5hWindow,
  is7dWindow,
  isAccountStale,
  pastReset,
  primaryWindowsOf,
  providerMachineDiagnostics,
  tightestWindow,
  windowApplies,
} from './model/windows';

export { accountUsedPct, estimateAccountValue, estimatePlanUsd, estimatePlanWeight, sortAccounts } from './model/valuation';

export { mergeProviderAccounts, previewAccounts } from './model/merge';

export { pickAccountWindows, statusBarSelection, tightest, tightestFor } from './model/selection';

export {
  alertText,
  cycleWindowLabel,
  duration,
  mergedValueText,
  money,
  spendText,
  parseThresholds,
  providerName,
  shortModel,
  tokens,
  tokensShort,
  windowName,
} from './model/format';

export {
  costOf,
  missingPrice,
  priceCoverage,
  daily,
  dailyDetails,
  dayOf,
  equivalents,
  lastDays,
  modelBreakdown,
  rank,
  rankTokens,
  rowTokens,
  tokenKinds,
  windowSpend,
  type DailyDetail,
  type DailyProviderBreakdown,
  type ModelUsage,
  RANK_BY,
  type RankBy,
  type TokenKinds,
  type WindowSpend,
} from './model/cost';

export { contextPct, contextShort, sessionAccount, sessionCost, sessionUsageOf, type SessionUsage } from './model/session';
