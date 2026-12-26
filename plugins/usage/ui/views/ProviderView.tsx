// Single-provider tab of the AI usage panel: merged summary, account cards,
// diagnostics and spend; DeepSeek's key is set in the plugin's page of
// Settings (DeepseekKey.tsx), which its tab links to.
import { useMemo } from 'react';
import { useRememberedState } from '@workspace/ui/persistentState';
import { useStore } from '@host/windowState';
import { useSettings } from '@host/settings';
import { t } from '@host/i18n';
import { accountCollapseKey, COLLAPSED_ACCOUNTS_KEY, loadCollapsedAccounts, saveCollapsedAccounts, useUsage } from '../state';
import { openDeepseekKey } from '../DeepseekKey';
import { Tooltip, usePanelShown, useWhenShown } from '@workspace/ui';
import {
  costOf,
  cycleWindowLabel,
  equivalents,
  mergeProviderAccounts,
  mergedValueText,
  spendText,
  missingPrice,
  providerMachineDiagnostics,
  rank,
  rankTokens,
  tokenKinds,
  tokens,
  type CostReport,
  type MergedUsageAccount,
  type UsageAccount,
} from '../model';
import { providerColor } from '@workspace/session-views/components/AgentIcon';
import { Bar, KindBreakdown, ModelBreakdown, SpendHead, Stat, clampShown, levelPct, mergedTooltip, tokensOf } from './shared';
import { AccountCard } from './AccountCard';
import { ProviderDiagnostics } from './ProviderDiagnostics';
import { DailyBars } from './UsageChart';

const usageStore = useUsage;
const windowStore = useStore;
const settingsStore = useSettings;

export function ProviderView({
  provider,
  accounts,
  cost,
  now,
}: {
  provider: string;
  accounts: UsageAccount[];
  cost?: CostReport;
  now: number;
}) {
  const shown = usePanelShown();
  const snapshot = useWhenShown(usageStore, (s) => s.snapshot, shown);
  const machines = useWhenShown(windowStore, (s) => s.machines, shown);
  const merged = mergeProviderAccounts(accounts, provider, now, cost);
  const [collapsedMap, setCollapsedMap] = useRememberedState(COLLAPSED_ACCOUNTS_KEY, loadCollapsedAccounts, saveCollapsedAccounts);
  const toggleAccount = (accountKey: string) => {
    const k = accountCollapseKey(provider, accountKey);
    setCollapsedMap((prev) => ({ ...loadCollapsedAccounts(prev), [k]: !prev[k] }));
  };
  const labelOf = (m: string) => machines[m]?.label ?? m;
  const isDisabled = (m: string) => {
    const st = machines[m];
    if (st) return st.status === 'disabled' || st.enabled === false;
    return snapshot?.machines?.[m]?.status === 'disabled';
  };
  const diagnostics = useMemo(
    () => providerMachineDiagnostics(snapshot, provider, accounts, isDisabled),
    [snapshot, provider, accounts, machines],
  );
  const collapsible = accounts.length > 1;
  return (
    <div className="usage-provider" style={{ '--brand': providerColor(provider) } as React.CSSProperties}>
      {merged && <MergedSummaryBar account={merged} />}
      {accounts.map((a) => {
        const k = accountCollapseKey(provider, a.key);
        return (
          <AccountCard
            key={a.key}
            account={a}
            cost={cost}
            now={now}
            collapsible={collapsible}
            collapsed={collapsible && !!collapsedMap[k]}
            onToggle={() => toggleAccount(a.key)}
          />
        );
      })}
      {diagnostics.length > 0 && <ProviderDiagnostics items={diagnostics} labelOf={labelOf} />}
      <ProviderSpend provider={provider} />
      {provider === 'deepseek' && (
        <button type="button" className="link usage-add-key" onClick={() => openDeepseekKey()}>
          {t('usage.deepseek.manage')}
        </button>
      )}
    </div>
  );
}

/** Single compact summary progress bar shown at the top of a multi-account
 * provider detail tab, showing the combined cycle usage and equivalent API
 * value (or explicit credits) when available. */
function MergedSummaryBar({ account: a }: { account: MergedUsageAccount }) {
  const panelShown = usePanelShown();
  const remaining = useWhenShown(usageStore, (s) => s.remaining, panelShown);
  const thresholds = useWhenShown(settingsStore, (s) => s.values['usage.thresholds']?.value, panelShown);
  const usedPct = a.summary.usedPct;
  const shown = usedPct !== undefined ? clampShown(usedPct, remaining) : undefined;
  const lvl = usedPct !== undefined ? levelPct(usedPct, thresholds) : 'ok';
  const valText = mergedValueText(a, remaining);
  const cycleText = a.summary.window ? cycleWindowLabel(a.summary.window) : undefined;
  const detailText = [cycleText, valText].filter(Boolean).join(' · ');
  const label = t('usage.allAccounts', { n: a.accountCount });
  return (
    <Tooltip content={mergedTooltip(a)}>
      <div className={`usage-summary-bar level-${lvl}`} data-merged-summary={a.provider}>
        <div className="usage-summary-head">
          <span className="usage-summary-label ellipsis">{label}</span>
          {detailText && <span className="usage-summary-val muted ellipsis">{detailText}</span>}
          <span className="spacer" />
          {shown !== undefined && (
            <b className="usage-pct">{t(remaining ? 'usage.merged.pctLeft' : 'usage.merged.pctUsed', { pct: Math.round(shown) })}</b>
          )}
        </div>
        {usedPct !== undefined && <Bar w={{ kind: 'session', usedPct }} remaining={remaining} label={label} />}
      </div>
    </Tooltip>
  );
}

/** A service's own spend: today, 30 days, tokens, its chart and model. */
function ProviderSpend({ provider }: { provider: string }) {
  const shown = usePanelShown();
  const cost = useWhenShown(usageStore, (s) => s.cost, shown);
  const metric = useWhenShown(usageStore, (s) => s.metric, shown);
  if (!cost) return null;
  const rows = cost.rows.filter((r) => r.provider === provider);
  if (!rows.length) return null;
  const today = new Date();
  const isTokens = metric === 'tokens';
  const top = (isTokens ? rankTokens(rows, 'model', 30, today) : rank(rows, 'model', 30, today))[0];
  const kinds = tokenKinds(rows, 30, today);
  const eq = equivalents(kinds.total, 30, cost.weekHours, cost.monthHours);
  return (
    <section className="usage-card usage-spend">
      <SpendHead title={t(isTokens ? 'usage.tokens.title' : 'usage.spend.title', { days: 30 })} />
      {isTokens ? (
        <>
          <div className="usage-stats">
            <Stat label={t('usage.spend.tokensToday')} value={tokens(tokensOf(rows, 1, today))} />
            <Stat label={t('usage.spend.tokens30')} value={tokens(kinds.total)} />
          </div>
          <div className="usage-sub muted">
            {t('usage.tokens.requests', { n: kinds.requests })} ·{' '}
            {t('usage.tokens.equivalentShort', { week: tokens(Math.round(eq.week)), month: tokens(Math.round(eq.month)) })}
          </div>
          <KindBreakdown kinds={kinds} />
        </>
      ) : (
        <div className="usage-stats">
          <Stat label={t('usage.cost.today')} value={spendText(costOf(rows, 1, today), missingPrice(rows, 1, today))} />
          <Stat label={t('usage.cost.days', { n: 30 })} value={spendText(costOf(rows, 30, today), missingPrice(rows, 30, today))} />
          <Stat label={t('usage.spend.tokensToday')} value={tokens(tokensOf(rows, 1, today))} />
          <Stat label={t('usage.spend.tokens30')} value={tokens(tokensOf(rows, 30, today))} />
        </div>
      )}
      <DailyBars rows={rows} days={30} metric={metric} />
      {top && <div className="usage-sub muted">{t('usage.spend.topModel', { model: top.name })}</div>}
      <div className="usage-card-line">
        <span className="usage-heading">{t('usage.model.title')}</span>
      </div>
      <ModelBreakdown rows={rows} days={30} isTokens={isTokens} />
      <p className="usage-footnote muted">{t('usage.cost.about')}</p>
    </section>
  );
}
