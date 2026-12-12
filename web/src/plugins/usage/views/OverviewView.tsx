// Overview tab of the AI usage panel: spend/tokens summary, account rows, and AI Assistant usage card.
import { useEffect, useMemo, useState } from 'react';
import { usePersistentState } from '../../../lib/persistentState';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../../../state/store';
import { useSettings } from '../../../settings';
import { t } from '../../../i18n';
import { codeText } from '../../../lib/api';
import { usePluginOn } from '../../registry';
import { fetchCost, setView, useUsage } from '../state';
import {
  accountStaleReason,
  accountUsedPct,
  costOf,
  cycleWindowLabel,
  duration,
  equivalents,
  isMergedAccount,
  mergedValueText,
  money,
  previewAccounts,
  providerName,
  rank,
  rankTokens,
  tightestWindow,
  tokenKinds,
  tokens,
  type CostReport,
  type CostRow,
  type MergedUsageAccount,
  type RankBy,
  type UsageAccount,
  type UsageWindow,
} from '../model';
import { ProviderLogo, providerColor } from '../../../components/AgentIcon';
import {
  AccountStatusBadge,
  Bar,
  KindBreakdown,
  ModelBreakdown,
  clampShown,
  levelPct,
  mergedTooltip,
  Placeholders,
  shownProviders,
  SpendHead,
} from './shared';
import { EmptyState, ErrorState, Segmented, Tooltip } from '../../../ui';
import { openDeepseekKey } from '../DeepseekKey';
import { DailyBars } from './UsageChart';

export function OverviewView({ accounts, cost, now }: { accounts: UsageAccount[]; cost?: CostReport; now: number }) {
  const snapshot = useUsage((s) => s.snapshot);
  const viewOnly = useSettings((s) => s.viewOnly);
  const deepseekOn = useSettings((s) => s.values['usage.providers.deepseek']?.value !== false);
  const noDeepseek = deepseekOn && !viewOnly && !accounts.some((a) => a.provider === 'deepseek');
  const rows = useMemo(() => previewAccounts(accounts, now, cost), [accounts, now, cost]);
  const shared = useMemo(() => new Set(rows.map((a) => a.provider).filter((p, i, all) => all.indexOf(p) !== i)), [rows]);
  return (
    <>
      <Spend />
      {!snapshot && <Placeholders label={t('usage.accounts')} />}
      {snapshot && accounts.length === 0 && <EmptyState>{t('usage.empty')}</EmptyState>}
      {noDeepseek && (
        <button className="link usage-add-key" onClick={() => openDeepseekKey()}>
          {t('usage.deepseek.add')}
        </button>
      )}
      {rows.length > 0 && (
        <section className="usage-section">
          <h4 className="usage-heading">{t('usage.accounts')}</h4>
          <div className="usage-rows">
            {rows.map((a) => (
              <AccountRow key={a.key} account={a} cost={cost} now={now} showEmail={shared.has(a.provider)} />
            ))}
          </div>
        </section>
      )}
      <AiUsageSummary />
    </>
  );
}

/** An account (or merged multi-account summary) in the overview: shows only
 * the merged approximate usage for providers with 2+ accounts; a click opens
 * the provider's detail tab. */
function AccountRow({
  account: a,
  cost,
  now,
  showEmail = false,
}: {
  account: UsageAccount | MergedUsageAccount;
  cost?: CostReport;
  now: number;
  showEmail?: boolean;
}) {
  const remaining = useUsage((s) => s.remaining);
  const merged = isMergedAccount(a);
  const w = tightestWindow(a, now);
  const usedPct = accountUsedPct(a, now, cost);
  const shown = usedPct !== undefined ? clampShown(usedPct, remaining) : undefined;
  const valText = merged ? mergedValueText(a, remaining) : undefined;
  const cycleText = merged && a.summary.window ? cycleWindowLabel(a.summary.window) : undefined;
  const resetAt = merged ? a.summary.resetsAt : w?.resetsAt;
  const subtitle = merged
    ? [
        cycleText,
        valText ?? (!cycleText && usedPct !== undefined ? t('usage.merged.combined') : undefined),
        resetAt ? t('usage.resetsIn', { in: duration(resetAt - now) }) : undefined,
      ]
        .filter(Boolean)
        .join(' · ')
    : w
      ? `${cycleWindowLabel(w)}${w.resetsAt ? ` · ${t('usage.resetsIn', { in: duration(w.resetsAt - now) })}` : ''}`
      : undefined;
  const staleReason = accountStaleReason(a, now);
  const effectiveStatus: UsageAccount['status'] = a.status === 'ok' && staleReason ? 'stale' : a.status;
  const barWindow: UsageWindow | undefined =
    usedPct !== undefined ? (merged ? { kind: 'session', usedPct } : w ? { ...w, usedPct } : { kind: 'monthly', usedPct }) : undefined;
  return (
    <Tooltip content={merged ? mergedTooltip(a) : undefined}>
      <button
        className={`usage-row level-${usedPct !== undefined ? levelPct(usedPct) : 'none'}`}
        data-account={a.key}
        style={{ '--brand': providerColor(a.provider) } as React.CSSProperties}
        onClick={() => setView({ tab: a.provider })}
      >
        <ProviderLogo provider={a.provider} />
        <span className="usage-row-text">
          <span className="usage-row-title">
            <b>{providerName(a.provider)}</b>
            {merged && <span className="muted">{t('usage.accountCount', { n: a.accountCount })}</span>}
            {!merged && a.email && showEmail && <span className="muted ellipsis">{a.email}</span>}
            {!merged && a.plan && <span className="muted">{a.plan}</span>}
            <AccountStatusBadge a={a} status={effectiveStatus} />
          </span>
          {subtitle && <span className="usage-row-window muted ellipsis">{subtitle}</span>}
        </span>
        {shown !== undefined && barWindow && (
          <span className="usage-row-meter">
            <span className="usage-row-pct">{merged ? `~${Math.round(shown)}%` : `${Math.round(shown)}%`}</span>
            <Bar w={barWindow} remaining={remaining} small label={merged ? t('usage.allAccounts', { n: a.accountCount }) : undefined} />
          </span>
        )}
      </button>
    </Tooltip>
  );
}

/** The overview's spend: the days chosen, all services. */
function Spend() {
  const { cost, costLoading, costError, costDays, metric, snapMachines } = useUsage(
    useShallow((s) => ({
      cost: s.cost,
      costLoading: s.costLoading,
      costError: s.costError,
      costDays: s.costDays,
      metric: s.metric,
      snapMachines: s.snapshot?.machines,
    })),
  );
  const machines = useStore((s) => s.machines);
  const labelOf = (m: string) => machines[m]?.label ?? m;
  const isDisabled = (m: string) => {
    const st = machines[m];
    if (st) return st.status === 'disabled' || st.enabled === false;
    return cost?.machines[m]?.disabled === true || snapMachines?.[m]?.status === 'disabled';
  };
  // What the spending is ranked by is kept for the next visit.
  const [by, setBy] = usePersistentState<RankBy>('usage.rankBy', 'model');
  const today = new Date();
  const isTokens = metric === 'tokens';
  return (
    <section className="usage-card usage-spend">
      <SpendHead
        title={t(isTokens ? 'usage.tokens.title' : 'usage.spend.title', { days: costDays })}
        more={[
          {
            id: 'days',
            kind: 'custom',
            label: t('usage.spend.days'),
            render: () => (
              <Segmented<'7' | '30' | '90'>
                size="sm"
                aria-label={t('usage.spend.days')}
                value={String(costDays) as '7' | '30' | '90'}
                onChange={(d) => setView({ costDays: Number(d) as 7 | 30 | 90 })}
                options={(['7', '30', '90'] as const).map((d) => ({ value: d, label: t('usage.cost.days', { n: Number(d) }) }))}
              />
            ),
          },
        ]}
      />
      {costError && <ErrorState onRetry={() => void fetchCost()}>{t('usage.cost.failed', { error: codeText(costError) })}</ErrorState>}
      {!cost && costLoading && <Placeholders label={t('usage.cost.loading')} />}
      {cost &&
        (() => {
          const rows = cost.rows;
          const total = costOf(rows, costDays, today);
          const kinds = tokenKinds(rows, costDays, today);
          const eq = equivalents(isTokens ? kinds.total : total, costDays, cost.weekHours, cost.monthHours);
          const label = (r: CostRow) => (by === 'machine' ? labelOf(r.machine) : (r[by] ?? ''));
          const ranking = isTokens
            ? rankTokens(rows, by, costDays, today, label).slice(0, 8)
            : rank(rows, by, costDays, today, label)
                .slice(0, 8)
                .map((r) => ({ ...r, unpriced: false }));
          const failed = Object.entries(cost.machines).filter(([m, x]) => x.error && !isDisabled(m));
          const logsFailed = Object.entries(cost.machines).filter(([m, x]) => x.failed?.length && !isDisabled(m));
          const disabledHosts = [...new Set([...Object.keys(machines), ...Object.keys(cost.machines)].filter(isDisabled))].sort((a, b) =>
            labelOf(a).localeCompare(labelOf(b)),
          );
          const unpriced = [...new Set(Object.values(cost.machines).flatMap((m) => m.unpriced ?? []))];
          const main = (r: (typeof ranking)[number]) => (isTokens ? r.tokens : r.cost);
          return (
            <>
              <div className="usage-big">~{isTokens ? tokens(kinds.total) : money(total)}</div>
              <div className="usage-sub muted">
                {isTokens ? (
                  <>
                    {t('usage.tokens.requests', { n: kinds.requests })} ·{' '}
                    {t('usage.tokens.equivalentShort', { week: tokens(Math.round(eq.week)), month: tokens(Math.round(eq.month)) })}
                  </>
                ) : (
                  <>
                    {t('usage.spend.tokens', { tokens: tokens(kinds.total) })} ·{' '}
                    {t('usage.cost.equivalentShort', { week: money(eq.week), month: money(eq.month) })}
                  </>
                )}
              </div>
              {isTokens && <KindBreakdown kinds={kinds} />}
              <DailyBars rows={rows} days={costDays} stacked metric={metric} />
              <div className="ui-flow usage-legend">
                {shownProviders([], cost).map((p) => {
                  const mine = rows.filter((r) => r.provider === p);
                  return (
                    <span key={p} className="usage-legend-item">
                      <i style={{ background: providerColor(p) }} />
                      {providerName(p)} {isTokens ? tokens(tokenKinds(mine, costDays, today).total) : money(costOf(mine, costDays, today))}
                    </span>
                  );
                })}
              </div>
              <div className="usage-card-line">
                <span className="usage-heading">{t('usage.spend.top')}</span>
                <span className="spacer" />
                <Segmented<RankBy>
                  size="sm"
                  aria-label={t('usage.spend.top')}
                  value={by}
                  onChange={setBy}
                  options={(['model', 'project', 'machine'] as const).map((b) => ({ value: b, label: t(`usage.cost.by.${b}`) }))}
                />
              </div>
              {by === 'model' && <ModelBreakdown rows={rows} days={costDays} isTokens={isTokens} />}
              {by !== 'model' && (
                <ol className="usage-rank">
                  {ranking.map((r) => (
                    <li key={r.name}>
                      <span className="ellipsis">{r.name}</span>
                      {r.unpriced && <span className="usage-noprice muted">{t('usage.tokens.noPrice')}</span>}
                      {isTokens ? <span className="muted">{money(r.cost)}</span> : <span className="muted">{tokens(r.tokens)}</span>}
                      <span className="usage-rank-cost">{isTokens ? tokens(r.tokens) : money(r.cost)}</span>
                      <div className="usage-rank-bar" style={{ width: `${main(ranking[0]) ? (main(r) / main(ranking[0])) * 100 : 0}%` }} />
                    </li>
                  ))}
                </ol>
              )}
              {by !== 'model' && ranking.length === 0 && <div className="muted">{t('usage.cost.empty')}</div>}
              <p className="usage-footnote muted">{t('usage.cost.about')}</p>
              {unpriced.length > 0 && (
                <p className="usage-footnote muted">
                  {t('usage.cost.unpriced', { models: unpriced.join(', ') })}{' '}
                  <button className="link" onClick={() => useStore.getState().openSettings({ page: 'usage', row: 'usage.prices' })}>
                    {t('usage.cost.setPrices')}
                  </button>
                </p>
              )}
              {disabledHosts.length > 0 && (
                <p className="usage-footnote muted usage-disabled-note">
                  {t('usage.disabledHosts', { machines: disabledHosts.map(labelOf).join(', ') })}
                </p>
              )}
              {failed.map(([m, x]) => (
                <div key={m} className="callout error">
                  {t('usage.cost.machineFailed', { m: labelOf(m), code: x.error ?? '' })}
                </div>
              ))}
              {logsFailed.map(([m, x]) => (
                <div key={`${m}-logs`} className="callout error">
                  {t('usage.cost.logsFailed', { m: labelOf(m), logs: x.failed!.map(failedLog).join(', ') })}
                </div>
              ))}
            </>
          );
        })()}
    </section>
  );
}

/** A log a machine could not read (provider:code): the service and why. */
function failedLog(f: string): string {
  const [provider, code] = f.split(':');
  return `${providerName(provider)} (${code ?? ''})`;
}

/** Compact 30-day Hub AI Assistant usage summary shown in Overview while
 * plugins.ai.enabled is on (fetches /api/p/ai/usage directly, zero import from plugins/ai). */
function AiUsageSummary() {
  const aiOn = usePluginOn('ai');
  const [summary, setSummary] = useState<{ requests: number; tokens: number; costUsdMicros: number; cacheHits: number }>();
  useEffect(() => {
    if (!aiOn) {
      setSummary(undefined);
      return;
    }
    const ac = new AbortController();
    void fetch('/api/p/ai/usage?range=30d', { signal: ac.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then(
        (
          j: {
            totals?: { requests?: number; inputTokens?: number; outputTokens?: number; costUsdMicros?: number; cacheHits?: number };
          } | null,
        ) => {
          const tot = j?.totals;
          if (!tot || !tot.requests) return;
          setSummary({
            requests: tot.requests,
            tokens: (tot.inputTokens ?? 0) + (tot.outputTokens ?? 0),
            costUsdMicros: tot.costUsdMicros ?? 0,
            cacheHits: tot.cacheHits ?? 0,
          });
        },
      )
      .catch(() => undefined);
    return () => ac.abort();
  }, [aiOn]);
  if (!aiOn || !summary) return null;
  return (
    <section className="usage-card" data-ai-usage-summary="">
      <div className="usage-card-line">
        <span className="usage-heading">{t('ai.usage.panelTitle')}</span>
        <span className="spacer" />
        <button type="button" className="link" onClick={() => useStore.getState().openSettings({ page: 'ai' })}>
          {t('ai.usage.openSettings')}
        </button>
      </div>
      <div className="usage-card-line small">
        <span>
          {t('ai.usage.requests')}: <b>{summary.requests}</b>
        </span>
        <span className="spacer" />
        <span>
          {t('ai.usage.tokens')}: <b>{tokens(summary.tokens)}</b>
        </span>
        <span className="spacer" />
        <span>
          {t('ai.usage.cost')}: <b>{money(summary.costUsdMicros / 1_000_000)}</b>
        </span>
      </div>
    </section>
  );
}
