// The AI usage plugin's data (plugins/usage) and what the panel and
// the status bar compute from it: the tightest window, durations, the text
// of the hub's alerts, the cost report's totals and rankings, and what a
// coding agent's session used.
export {
  PROVIDERS,
  STATUS_BAR_PROVIDERS,
  SUMMARY_WINDOW_ID,
  isMergedAccount,
  type CostReport,
  type CostRow,
  type CostSlot,
  type MachineProbeDiagnostic,
  type MergedUsageAccount,
  type StaleReason,
  type StatusBarProvider,
  type StatusBarWindowMode,
  type UsageAccount,
  type UsageAlert,
  type UsageSnapshot,
  type UsageWindow,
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

export { accountUsedPct, estimateAccountValue, estimatePlanWeight, sortAccounts } from './model/valuation';

export { mergeProviderAccounts, previewAccounts } from './model/merge';

export { pickAccountWindows, statusBarSelection, tightestFor } from './model/selection';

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
  dailyDetails,
  dayOf,
  equivalents,
  modelBreakdown,
  rank,
  rankTokens,
  tokenKinds,
  windowSpend,
  type ModelUsage,
  RANK_BY,
  type RankBy,
  type TokenKinds,
  type WindowSpend,
} from './model/cost';

export { contextPct, contextShort, sessionAccount, sessionCost, sessionUsageOf, type SessionUsage } from './model/session';
