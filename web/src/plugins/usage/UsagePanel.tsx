// The AI usage panel of the right sidebar, laid out as CodexBar: a tile per
// service at the top (its mark, its name and a bar in its color of what is
// left of its tightest window), then the overview (the spend and tokens of
// the local logs at API prices, a chart of the days in the services'
// colors, a row per account) or one service: its accounts with their
// windows (grouped by the model group they count, with the reset, the
// pace marker and how far ahead of an even pace they are), credits and
// balances, incidents of its status page and the machines it was seen on,
// and its own spend.
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../../state/store';
import { setSetting, useSettings } from '../../settings';
import { t } from '../../i18n';
import { codeText } from '../../lib/api';
import { startVisiblePolling, useMinuteClock } from '../../lib/scheduler';
import { usePluginOn } from '../registry';
import {
  type Metric,
  accountCollapseKey,
  costStale,
  fetchCost,
  fetchSnapshot,
  loadCollapsedAccounts,
  refreshNow,
  saveCollapsedAccounts,
  setDeepseekKey,
  setView,
  useUsage,
  type UsageTab,
} from './state';
import {
  accountStaleReason,
  accountUsedPct,
  costOf,
  cycleWindowLabel,
  dailyDetails,
  dayOf,
  duration,
  equivalents,
  estimateAccountValue,
  isMergedAccount,
  mergeProviderAccounts,
  mergedValueText,
  money,
  parseThresholds,
  pastReset,
  previewAccounts,
  providerMachineDiagnostics,
  PROVIDERS,
  providerName,
  rank,
  rankTokens,
  sortAccounts,
  tightestWindow,
  tokenKinds,
  tokens,
  windowSpend,
  modelBreakdown,
  type CostReport,
  type CostRow,
  type MachineProbeDiagnostic,
  type MergedUsageAccount,
  type RankBy,
  type StaleReason,
  type TokenKinds,
  type UsageAccount,
  type UsageSnapshot,
  type UsageWindow,
  type WindowSpend,
  type ModelUsage,
} from './model';
import { OverviewLogo, ProviderLogo, providerColor } from './logos';
import './usage.css';

const clampShown = (used: number, remaining: boolean) =>
  Math.min(100, Math.max(0, Number.isFinite(used) ? (remaining ? 100 - used : used) : 0));

/** Seconds since the epoch, every 30 s (shared visibility-aware clock). */
function useNow(): number {
  return useMinuteClock(true, 30_000) / 1000;
}

/** The services with an account, spend, or active non-missing probe error, in
 * the order of PROVIDERS. */
function shownProviders(accounts: UsageAccount[], cost?: CostReport, snapshot?: UsageSnapshot): string[] {
  const has = new Set([...accounts.map((a) => a.provider), ...(cost?.rows ?? []).map((r) => r.provider)]);
  for (const mv of Object.values(snapshot?.machines ?? {})) {
    if (mv.status !== 'ok' || !mv.providers) continue;
    for (const [p, probe] of Object.entries(mv.providers)) {
      if (probe.status === 'error' || probe.status === 'unauth' || probe.status === 'stale') has.add(p);
    }
  }
  const known = PROVIDERS.filter((p) => has.has(p));
  return [...known, ...[...has].filter((p) => !(PROVIDERS as readonly string[]).includes(p)).sort()];
}

export function UsagePanel() {
  const tab = useUsage((s) => s.tab);
  const snapshot = useUsage((s) => s.snapshot);
  const cost = useUsage((s) => s.cost);
  const deepseekOn = useSettings((s) => s.values['usage.providers.deepseek']?.value !== false);
  // While the panel is open and the page shown the hub asks at
  // usage.refreshOpen (adaptive); a hidden page says nothing, so a
  // forgotten tab does not keep it asking. The cost is read again once it
  // is older than usage.costRefresh, else on demand.
  useEffect(() => {
    const look = () => {
      void fetchSnapshot(true);
      if (costStale()) void fetchCost();
    };
    return startVisiblePolling(60_000, look, { maxBackoffMs: 60_000, immediate: true, runOnShow: true });
  }, []);
  // The user's prices and the providers shown change what the logs cost:
  // the report is read again when they change, not at its next refresh.
  const pricing = useSettings((s) =>
    JSON.stringify(
      Object.entries(s.values)
        .filter(([k]) => k === 'usage.prices' || k.startsWith('usage.providers.'))
        .map(([k, v]) => [k, v?.value]),
    ),
  );
  const pricingSeen = useRef(pricing);
  useEffect(() => {
    if (pricingSeen.current === pricing) return;
    pricingSeen.current = pricing;
    void fetchCost();
  }, [pricing]);
  const now = useNow();
  const accounts = useMemo(() => sortAccounts(snapshot?.accounts ?? [], now, cost), [snapshot, now, cost]);
  const providers = useMemo(() => shownProviders(accounts, cost, snapshot), [accounts, cost, snapshot]);
  // DeepSeek's page has the form for its key, so it opens without one.
  const shown: UsageTab = tab === 'overview' || providers.includes(tab) || (tab === 'deepseek' && deepseekOn) ? tab : 'overview';
  return (
    <div className="usage-panel">
      <Tiles providers={providers} accounts={accounts} cost={cost} shown={shown} now={now} />
      <Meta now={now} />
      {shown === 'overview' ? (
        <>
          <Overview accounts={accounts} cost={cost} now={now} />
          <AiUsageSummary />
        </>
      ) : (
        <Provider key={shown} provider={shown} accounts={accounts.filter((a) => a.provider === shown)} cost={cost} now={now} />
      )}
    </div>
  );
}

/** Concise tooltip explaining how a merged provider's percentage and cycle
 * equivalent API value were computed. */
function mergedTooltip(a: MergedUsageAccount): string {
  const { summary, accountCount } = a;
  if (summary.weighting === 'api' && summary.capacityUsd !== undefined && summary.availableUsd !== undefined) {
    return t('usage.merged.tooltipApi', {
      used: money(summary.usedUsd ?? 0),
      total: money(summary.capacityUsd),
      avail: money(summary.availableUsd),
      n: accountCount,
    });
  }
  if (summary.weighting === 'explicit' && summary.capacityUsd !== undefined && summary.availableUsd !== undefined) {
    return t('usage.merged.tooltipExplicit', {
      avail: money(summary.availableUsd),
      total: money(summary.capacityUsd),
      n: accountCount,
    });
  }
  if (summary.weighting === 'tier') {
    return t('usage.merged.tooltipTier', { n: accountCount });
  }
  return t('usage.merged.tooltipEqual', { n: accountCount });
}

/** The tiles: the overview and each service, its bar what is left of its
 * tightest window (or the merged availability across accounts when a provider
 * has 2+ accounts). */
function Tiles({
  providers,
  accounts,
  cost,
  shown,
  now,
}: {
  providers: string[];
  accounts: UsageAccount[];
  cost?: CostReport;
  shown: UsageTab;
  now: number;
}) {
  const byProvider = useMemo(() => {
    const map = new Map<string, UsageAccount | MergedUsageAccount>();
    for (const entry of previewAccounts(accounts, now, cost)) map.set(entry.provider, entry);
    return map;
  }, [accounts, now, cost]);
  return (
    <div className="usage-tiles" role="tablist" aria-label={t('usage.title')}>
      <button
        role="tab"
        aria-selected={shown === 'overview'}
        className={`usage-tile ${shown === 'overview' ? 'on' : ''}`}
        onClick={() => setView({ tab: 'overview' })}
      >
        <OverviewLogo />
        <span className="usage-tile-name">{t('usage.overview')}</span>
        <span className="usage-tile-meter" />
      </button>
      {providers.map((p) => {
        const entry = byProvider.get(p);
        const used = entry ? accountUsedPct(entry, now, cost) : undefined;
        const l = used !== undefined ? Math.max(0, Math.min(100, 100 - used)) : undefined;
        let title = providerName(p);
        if (entry && isMergedAccount(entry)) {
          const parts = [providerName(p), t('usage.accountCount', { n: entry.accountCount })];
          if (l !== undefined) parts.push(t('usage.merged.pctLeft', { pct: Math.round(l) }));
          const val = mergedValueText(entry, true);
          if (val) parts.push(val);
          title = parts.join(' · ');
        } else if (l !== undefined) {
          title = `${providerName(p)} · ${t('usage.pctLeft', { pct: Math.round(l) })}`;
        }
        return (
          <button
            key={p}
            role="tab"
            aria-selected={shown === p}
            className={`usage-tile ${shown === p ? 'on' : ''}`}
            data-provider={p}
            style={{ '--brand': providerColor(p) } as React.CSSProperties}
            title={title}
            onClick={() => setView({ tab: p })}
          >
            <ProviderLogo provider={p} />
            <span className="usage-tile-name ellipsis">{providerName(p)}</span>
            <span className="usage-tile-meter">{l !== undefined && <i style={{ width: `${Math.max(2, l)}%` }} />}</span>
          </button>
        );
      })}
    </div>
  );
}

/** The refresh modes of usage.refresh, as the settings list them. */
const REFRESH_MODES = ['adaptive', 'manual', '1', '2', '5', '15', '30', '60'] as const;

/** When the numbers were read, the used/left switch, how often to read
 * (usage.refresh) and Refresh. */
function Meta({ now }: { now: number }) {
  const snapshot = useUsage((s) => s.snapshot);
  const remaining = useUsage((s) => s.remaining);
  const viewOnly = useSettings((s) => s.viewOnly);
  const mode = useSettings((s) => String(s.values['usage.refresh']?.value ?? snapshot?.refresh ?? 'adaptive'));
  const [error, setError] = useState<string>();
  const refresh = async () => {
    setError(undefined);
    const err = await refreshNow();
    if (err) setError(t('usage.refreshFailed', { error: codeText(err) }));
    void fetchCost();
  };
  return (
    <>
      <div className="usage-meta">
        <span className="ellipsis">
          {snapshot?.updatedAt ? t('usage.updated', { ago: duration(now - snapshot.updatedAt) }) : t('usage.never')}
          {snapshot?.nextAt ? ` · ${t('usage.next', { in: duration(snapshot.nextAt - now) })}` : ''}
          {snapshot?.refresh === 'manual' ? ` · ${t('usage.manual')}` : ''}
        </span>
        <span className="spacer" />
        <div className="segmented sm" role="radiogroup" aria-label={t('usage.showRemaining')}>
          {([false, true] as const).map((r) => (
            <button
              key={String(r)}
              role="radio"
              aria-checked={remaining === r}
              className={remaining === r ? 'on' : ''}
              onClick={() => setView({ remaining: r })}
            >
              {t(r ? 'usage.showRemaining' : 'usage.showUsed')}
            </button>
          ))}
        </div>
        <select
          className="usage-interval"
          title={t('usage.interval')}
          aria-label={t('usage.interval')}
          value={mode}
          disabled={viewOnly}
          onChange={(e) => {
            void setSetting('usage.refresh', e.target.value).then((err) => err && setError(err));
          }}
        >
          {REFRESH_MODES.map((m) => (
            <option key={m} value={m}>
              {t(`settings.usage.refresh.${m}` as 'settings.usage.refresh.manual')}
            </option>
          ))}
        </select>
        <button
          className="icon sm usage-refresh"
          title={t('usage.refresh')}
          aria-label={t('usage.refresh')}
          disabled={viewOnly || snapshot?.polling}
          onClick={() => void refresh()}
        >
          <RefreshCw className={snapshot?.polling ? 'spin' : ''} />
        </button>
      </div>
      {error && <div className="callout error">{error}</div>}
    </>
  );
}

// ---- overview ----

function Overview({ accounts, cost, now }: { accounts: UsageAccount[]; cost?: CostReport; now: number }) {
  const snapshot = useUsage((s) => s.snapshot);
  const viewOnly = useSettings((s) => s.viewOnly);
  const deepseekOn = useSettings((s) => s.values['usage.providers.deepseek']?.value !== false);
  const noDeepseek = deepseekOn && !viewOnly && !accounts.some((a) => a.provider === 'deepseek');
  const rows = useMemo(() => previewAccounts(accounts, now, cost), [accounts, now, cost]);
  const shared = useMemo(() => new Set(rows.map((a) => a.provider).filter((p, i, all) => all.indexOf(p) !== i)), [rows]);
  return (
    <>
      <Spend />
      {snapshot && accounts.length === 0 && <div className="empty-note">{t('usage.empty')}</div>}
      {noDeepseek && (
        <button className="link usage-add-key" onClick={() => setView({ tab: 'deepseek' })}>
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
  const cycleText = merged && a.summary.window ? windowLabel(a.summary.window) : undefined;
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
      ? `${windowLabel(w)}${w.resetsAt ? ` · ${t('usage.resetsIn', { in: duration(w.resetsAt - now) })}` : ''}`
      : undefined;
  const staleReason = accountStaleReason(a, now);
  const effectiveStatus: UsageAccount['status'] = a.status === 'ok' && staleReason ? 'stale' : a.status;
  const barWindow: UsageWindow | undefined =
    usedPct !== undefined ? (merged ? { kind: 'session', usedPct } : w ? { ...w, usedPct } : { kind: 'monthly', usedPct }) : undefined;
  return (
    <button
      className={`usage-row level-${usedPct !== undefined ? levelPct(usedPct) : 'none'}`}
      data-account={a.key}
      style={{ '--brand': providerColor(a.provider) } as React.CSSProperties}
      title={merged ? mergedTooltip(a) : undefined}
      onClick={() => setView({ tab: a.provider })}
    >
      <ProviderLogo provider={a.provider} />
      <span className="usage-row-text">
        <span className="usage-row-title">
          <b>{providerName(a.provider)}</b>
          {merged && <span className="muted">{t('usage.accountCount', { n: a.accountCount })}</span>}
          {!merged && a.email && showEmail && <span className="muted ellipsis">{a.email}</span>}
          {!merged && a.plan && <span className="muted">{a.plan}</span>}
          {effectiveStatus !== 'ok' && (
            <span className={`tag usage-status ${effectiveStatus}`}>{t(`usage.status.${effectiveStatus}` as 'usage.status.stale')}</span>
          )}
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
  );
}

// ---- a service ----

function Provider({ provider, accounts, cost, now }: { provider: string; accounts: UsageAccount[]; cost?: CostReport; now: number }) {
  const viewOnly = useSettings((s) => s.viewOnly);
  const snapshot = useUsage((s) => s.snapshot);
  const machines = useStore((s) => s.machines);
  const merged = mergeProviderAccounts(accounts, provider, now, cost);
  const [collapsedMap, setCollapsedMap] = useState<Record<string, boolean>>(() => loadCollapsedAccounts());
  const toggleAccount = (accountKey: string) => {
    const k = accountCollapseKey(provider, accountKey);
    setCollapsedMap((prev) => {
      const next = { ...loadCollapsedAccounts(), [k]: !prev[k] };
      saveCollapsedAccounts(next);
      return next;
    });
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
      {provider === 'deepseek' && !viewOnly && <DeepseekKey />}
    </div>
  );
}

/** Concise per-machine probe diagnostics shown in a provider tab so users can
 * tell immediately why a machine did not report (e.g. not_running, no_ports,
 * no_answer, auth_failed, http_error, offline). */
function ProviderDiagnostics({ items, labelOf }: { items: MachineProbeDiagnostic[]; labelOf: (m: string) => string }) {
  return (
    <section className="usage-card usage-diagnostics" data-diagnostics>
      <div className="usage-heading">{t('usage.diagnostics.title')}</div>
      <div className="usage-diagnostics-list">
        {items.map((d) => {
          const severity = d.status === 'error' || d.status === 'unauth' ? 'error' : 'warning';
          return (
            <div key={`${d.machine}|${d.status}|${d.code ?? ''}`} className={`usage-diag-row ${severity}`} data-machine={d.machine}>
              <AlertTriangle />
              <div className="usage-diag-body">
                <div className="usage-diag-head">
                  <b className="ellipsis">{labelOf(d.machine)}</b>
                  <span className={`tag usage-diag-code ${severity}`}>{d.code ?? d.status}</span>
                </div>
                <div className="usage-diag-reason muted">{issueReason(d)}</div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** Single compact summary progress bar shown at the top of a multi-account
 * provider detail tab, showing the combined cycle usage and equivalent API
 * value (or explicit credits) when available. */
function MergedSummaryBar({ account: a }: { account: MergedUsageAccount }) {
  const remaining = useUsage((s) => s.remaining);
  useSettings((s) => s.values['usage.thresholds']);
  const usedPct = a.summary.usedPct;
  const shown = usedPct !== undefined ? clampShown(usedPct, remaining) : undefined;
  const lvl = usedPct !== undefined ? levelPct(usedPct) : 'ok';
  const valText = mergedValueText(a, remaining);
  const cycleText = a.summary.window ? windowLabel(a.summary.window) : undefined;
  const detailText = [cycleText, valText].filter(Boolean).join(' · ');
  const label = t('usage.allAccounts', { n: a.accountCount });
  return (
    <div className={`usage-summary-bar level-${lvl}`} data-merged-summary={a.provider} title={mergedTooltip(a)}>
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
  );
}

function AccountCard({
  account: a,
  cost,
  now,
  collapsible = false,
  collapsed = false,
  onToggle,
}: {
  account: UsageAccount;
  cost?: CostReport;
  now: number;
  collapsible?: boolean;
  collapsed?: boolean;
  onToggle?: () => void;
}) {
  const machines = useStore((s) => s.machines);
  const snapMachines = useUsage((s) => s.snapshot?.machines);
  const remaining = useUsage((s) => s.remaining);
  const incident = useUsage((s) => s.snapshot?.status[a.provider]);
  useSettings((s) => s.values['usage.thresholds']);
  const labelOf = (m: string) => machines[m]?.label ?? m;
  const isDisabled = (m: string) => {
    const st = machines[m];
    if (st) return st.status === 'disabled' || st.enabled === false;
    return snapMachines?.[m]?.status === 'disabled';
  };
  const allDisabled = a.machines.length > 0 && a.machines.every(isDisabled);
  const bad = incident?.indicator && incident.indicator !== 'none';
  const groups = groupWindows(a.windows ?? []);
  const activeIssues = (a.issues ?? []).filter((i) => !isDisabled(i.machine));
  const disabledIssueMachines = [...new Set((a.issues ?? []).filter((i) => isDisabled(i.machine)).map((i) => i.machine))];
  const headlineUsed = accountUsedPct(a, now, cost);
  const headlineShown = headlineUsed !== undefined ? clampShown(headlineUsed, remaining) : undefined;
  const headlineLevel = headlineUsed !== undefined ? levelPct(headlineUsed) : 'none';
  const balanceAvail = headlineUsed === undefined ? estimateAccountValue(a, now, { cost }).availableUsd : undefined;
  const accountLabel = a.email || (a.home ? `${providerName(a.provider)} (${a.home})` : providerName(a.provider));
  const staleReason = accountStaleReason(a, now);
  const effectiveStatus: UsageAccount['status'] = a.status === 'ok' && staleReason ? 'stale' : a.status;
  const updatedText = a.fetchedAt
    ? effectiveStatus !== 'ok'
      ? a.asOf && a.asOf !== a.fetchedAt
        ? `${t('usage.updated', { ago: duration(now - a.fetchedAt) })} · ${t('usage.asOf', { ago: duration(now - a.asOf) })}`
        : t('usage.asOf', { ago: duration(now - a.fetchedAt) })
      : t('usage.updated', { ago: duration(now - a.fetchedAt) })
    : '';
  return (
    <section
      className={`usage-card${collapsible ? ' collapsible' : ''}${collapsed ? ' collapsed' : ''}${effectiveStatus === 'stale' ? ' is-stale' : ''}`}
      data-account={a.key}
    >
      {collapsible ? (
        <header className="usage-card-head collapsible">
          <button
            type="button"
            className="usage-card-toggle"
            aria-expanded={!collapsed}
            aria-label={t(collapsed ? 'usage.account.expand' : 'usage.account.collapse', { name: accountLabel })}
            onClick={onToggle}
          >
            {collapsed ? <ChevronRight className="usage-card-chevron" /> : <ChevronDown className="usage-card-chevron" />}
            <ProviderLogo provider={a.provider} className={collapsed ? undefined : 'lg'} />
            <div className="usage-card-title">
              <div className="usage-card-line">
                <b className="usage-account-name ellipsis">{accountLabel}</b>
                {a.plan && <span className="usage-plan muted">{a.plan}</span>}
                {effectiveStatus !== 'ok' && (
                  <span className={`tag usage-status ${effectiveStatus}`}>
                    {t(`usage.status.${effectiveStatus}` as 'usage.status.stale')}
                  </span>
                )}
                <span className="spacer" />
                {headlineShown !== undefined ? (
                  <b className={`usage-card-pct level-${headlineLevel}`}>
                    {t(remaining ? 'usage.pctLeft' : 'usage.pctUsed', { pct: Math.round(headlineShown) })}
                  </b>
                ) : balanceAvail !== undefined ? (
                  <span className="usage-card-pct muted">{money(balanceAvail)}</span>
                ) : null}
              </div>
              {!collapsed && updatedText && (
                <div className="usage-card-line muted">
                  <span>{updatedText}</span>
                </div>
              )}
            </div>
          </button>
        </header>
      ) : (
        <header className="usage-card-head">
          <ProviderLogo provider={a.provider} className="lg" />
          <div className="usage-card-title">
            <div className="usage-card-line">
              <b className="usage-provider-name">{providerName(a.provider)}</b>
              {effectiveStatus !== 'ok' && (
                <span className={`tag usage-status ${effectiveStatus}`}>
                  {t(`usage.status.${effectiveStatus}` as 'usage.status.stale')}
                </span>
              )}
              <span className="spacer" />
              {a.email && <span className="usage-email ellipsis">{a.email}</span>}
            </div>
            <div className="usage-card-line muted">
              <span>{updatedText}</span>
              <span className="spacer" />
              {a.plan && <span className="usage-plan">{a.plan}</span>}
            </div>
          </div>
        </header>
      )}
      {!collapsed && (
        <>
          {(bad || effectiveStatus !== 'ok') && (
            <div className="usage-notes">
              {bad && (
                <a
                  className={`usage-incident ${incident.indicator}`}
                  href={incident.url}
                  target="_blank"
                  rel="noreferrer"
                  title={incident.description}
                >
                  <AlertTriangle />
                  {incident.description || t('usage.incident')}
                </a>
              )}
              {effectiveStatus !== 'ok' && allDisabled && (
                <p className="usage-footnote muted usage-disabled-note">
                  {t('usage.account.disabledHosts', { machines: a.machines.map(labelOf).join(', ') })}
                </p>
              )}
              {effectiveStatus !== 'ok' && !allDisabled && (
                <div className={`callout ${effectiveStatus === 'stale' ? 'warning' : 'error'} usage-hint`}>
                  <span>
                    <b>{t(`usage.status.${effectiveStatus}` as 'usage.status.stale')}</b> · {hint(a, staleReason)}
                  </span>
                </div>
              )}
            </div>
          )}
          {groups.map((g) => (
            <div key={g.label ?? ''} className="usage-group">
              {g.label && <div className="usage-group-label">{g.label}</div>}
              {g.windows.map((w) => (
                <WindowRow key={w.id ?? `${w.kind}|${w.label ?? ''}`} account={a} w={w} grouped={!!g.label} now={now} />
              ))}
            </div>
          ))}
          <Money account={a} />
          {a.machines.length > 0 && (
            <div className="usage-machines muted">{t('usage.seenOn', { machines: a.machines.map(labelOf).join(', ') })}</div>
          )}
          {issueGroups(activeIssues).map(([reason, ms]) => (
            <div key={reason} className="usage-issues">
              <AlertTriangle />
              <span>{t('usage.issues', { machines: ms.map(labelOf).join(', '), reason })}</span>
            </div>
          ))}
          {!allDisabled && disabledIssueMachines.length > 0 && (
            <p className="usage-footnote muted usage-disabled-note">
              {t('usage.issues.disabled', { machines: disabledIssueMachines.map(labelOf).join(', ') })}
            </p>
          )}
        </>
      )}
    </section>
  );
}

/** Windows by the group of models they count (a labelled session or weekly
 * window, as Antigravity's), the unlabelled first; in a group, the
 * session before the week and the month. */
export function groupWindows(windows: UsageWindow[]): { label?: string; windows: UsageWindow[] }[] {
  const order = { session: 0, weekly: 1, monthly: 2, model: 3 };
  const groups = new Map<string, UsageWindow[]>();
  for (const w of windows) {
    const key = w.kind === 'model' ? '\u0000models' : (w.label ?? '');
    groups.set(key, [...(groups.get(key) ?? []), w]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : 0))
    .map(([key, ws]) => ({
      label: key === '' ? undefined : key === '\u0000models' ? t('usage.kind.models') : key,
      windows: ws.sort((x, y) => order[x.kind] - order[y.kind]),
    }));
}

const windowLabel = cycleWindowLabel;

/** Human-readable reason for a machine/provider issue or probe diagnostic. */
function issueReason(i: { status: string; code?: string }): string {
  if (i.code === 'not_running') return t('usage.issue.antigravityClosed');
  if (i.code === 'no_ports') return t('usage.issue.noPorts');
  if (i.code === 'no_answer') return t('usage.issue.noAnswer');
  if (i.code === 'auth_failed') return t('usage.issue.authFailed');
  if (i.code === 'http_error') return t('usage.issue.httpError');
  if (i.code === 'agy_failed') return t('usage.issue.agyFailed');
  if (i.code === 'offline' || i.status === 'offline') return t('usage.issue.offline');
  if (i.status === 'stale') return t('usage.issue.expired');
  if (i.status === 'unauth') return t('usage.issue.unauth');
  return i.code ? t('usage.issue.errorCode', { code: i.code }) : t('usage.issue.error');
}

/** The machines that could not read an account, by why. */
function issueGroups(issues: NonNullable<UsageAccount['issues']>): [string, string[]][] {
  const by = new Map<string, string[]>();
  for (const i of issues) {
    const reason = issueReason(i);
    by.set(reason, [...(by.get(reason) ?? []), i.machine]);
  }
  return [...by.entries()];
}

/** What to do about an account that is not ok. */
function hint(a: UsageAccount, staleReason?: StaleReason): string {
  if (a.code === 'token_expired' && a.provider === 'kimi') return t('usage.hint.kimiExpired');
  if (a.code === 'lock_busy') return t('usage.hint.kimiBusy');
  if (a.code === 'token_expired') return t('usage.hint.expired', { cli: providerName(a.provider) });
  if (a.code === 'from_log') return t('usage.hint.fromLog');
  if (a.code === 'no_ports') return t('usage.hint.noPorts');
  if (a.code === 'no_answer') return t('usage.hint.noAnswer');
  if (a.code === 'auth_failed') return t('usage.hint.authFailed');
  if (a.code === 'http_error') return t('usage.hint.httpError');
  if (a.code === 'agy_failed') return t('usage.hint.agyFailed');
  if (a.status === 'unauth') return t('usage.hint.unauth', { cli: providerName(a.provider) });
  if (a.code === 'rate_limited') return t('usage.hint.rateLimited');
  if (staleReason === 'past_reset') return t('usage.hint.stalePastReset');
  if (staleReason === 'unreachable') return t('usage.hint.staleUnreachable');
  if (staleReason === 'outdated') return t('usage.hint.staleOutdated');
  return t('usage.hint.error', { code: a.code ?? a.status });
}

/** A used percentage's level: over the first threshold, out, or fine. */
function levelPct(usedPct: number): 'out' | 'warn' | 'ok' {
  const th = parseThresholds(useSettings.getState().values['usage.thresholds']?.value)[0] ?? 80;
  return usedPct >= 100 ? 'out' : usedPct >= th ? 'warn' : 'ok';
}

/** A window's level: over the first threshold, out, or fine. */
function level(w: UsageWindow): 'out' | 'warn' | 'ok' {
  return levelPct(w.usedPct);
}

/** What a window has cost so far at API prices, and the whole window at
 * that rate (model.ts windowSpend). */
function WindowSpendLine({ spend: s }: { spend: WindowSpend }) {
  const cost = `${s.priced ? '' : '≥'}${money(s.cost)}`;
  return (
    <div className="usage-window-spend muted" data-spend>
      {t('usage.window.spent', { cost, tokens: tokens(s.tokens) })}
      {s.full && ` · ${t('usage.window.full', { cost: money(s.full.cost), tokens: tokens(Math.round(s.full.tokens)) })}`}
    </div>
  );
}

function WindowRow({ account, w, grouped, now }: { account: UsageAccount; w: UsageWindow; grouped: boolean; now: number }) {
  const remaining = useUsage((s) => s.remaining);
  const cost = useUsage((s) => s.cost);
  const spend = windowSpend(cost, account, w, now);
  useSettings((s) => s.values['usage.thresholds']);
  const shown = clampShown(w.usedPct, remaining);
  const ahead = w.pace ? Math.round(w.usedPct - w.pace.expectedPct) : 0;
  // Past its reset the numbers are of the period before: said so, not
  // counted as a warning.
  const past = pastReset(w, now);
  const notes = past
    ? [t('usage.pastReset')]
    : [
        ahead >= 5 && w.usedPct < 100 ? t('usage.ahead', { pct: ahead }) : '',
        w.pace?.beforeReset && w.pace.exhaustsAt && w.usedPct < 100
          ? t('usage.runsOutShort', { in: duration(w.pace.exhaustsAt - now) })
          : '',
      ].filter(Boolean);
  return (
    <div className={`usage-window level-${past ? 'past' : level(w)}`} data-window={w.kind}>
      <div className="usage-window-head">
        <span className="usage-window-name ellipsis">
          {windowLabel(w, grouped)}{' '}
          <b className="usage-pct">{t(remaining ? 'usage.pctLeft' : 'usage.pctUsed', { pct: Math.round(shown) })}</b>
        </span>
        <span className="spacer" />
        {w.resetsAt && !past ? <span className="usage-reset">{t('usage.resetsIn', { in: duration(w.resetsAt - now) })}</span> : null}
      </div>
      <Bar w={w} remaining={remaining} />
      {notes.length > 0 && <div className={`usage-window-note ${w.pace?.beforeReset ? 'warn' : ''}`}>{notes.join(' · ')}</div>}
      {spend && spend.requests > 0 && <WindowSpendLine spend={spend} />}
    </div>
  );
}

/** A window's bar in its service's color (the warning and error colors over
 * the threshold and out), with quarter marks and the even pace's mark. */
export function Bar({ w, remaining, small, label }: { w: UsageWindow; remaining: boolean; small?: boolean; label?: string }) {
  const shown = Math.min(100, Math.max(0, remaining ? 100 - w.usedPct : w.usedPct));
  // The even pace's mark, once the window is under way.
  const pace =
    w.pace && w.pace.expectedPct >= 2 ? Math.min(100, Math.max(0, remaining ? 100 - w.pace.expectedPct : w.pace.expectedPct)) : undefined;
  return (
    <div
      className={`usage-bar ${small ? 'small' : ''}`}
      role="meter"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(shown)}
      aria-label={label ?? windowLabel(w)}
    >
      <div className="usage-bar-fill" style={{ width: `${shown}%` }} />
      {!small && <div className="usage-bar-ticks" />}
      {pace !== undefined && !small && <div className="usage-pace" title={t('usage.paceMarker')} style={{ left: `${pace}%` }} />}
    </div>
  );
}

function Money({ account: a }: { account: UsageAccount }) {
  const c = a.credits;
  const parts: string[] = [];
  if (c) {
    // Dollars, another currency by its code (Kimi's wallet), or credits.
    const unit = (v: number) =>
      c.unit === 'usd'
        ? money(v)
        : /^[a-z]{3}$/.test(c.unit ?? '')
          ? `${v.toFixed(2)} ${c.unit!.toUpperCase()}`
          : v.toFixed(2).replace(/\.00$/, '');
    if (c.unlimited) parts.push(t('usage.credits.unlimited'));
    else if (c.balance !== undefined) parts.push(t('usage.credits.balance', { v: unit(c.balance) }));
    if (c.used !== undefined && c.limit !== undefined) parts.push(t('usage.credits.usedOf', { used: unit(c.used), limit: unit(c.limit) }));
    if (c.enabled === false) parts.push(t('usage.credits.off'));
  }
  for (const b of a.balances ?? []) parts.push(t('usage.balance', { v: b.total.toFixed(2), currency: b.currency }));
  if (a.available === false) parts.push(t('usage.unavailable'));
  if (!parts.length) return null;
  return <div className="usage-money">{parts.join(' · ')}</div>;
}

// ---- spend ----

const KINDS = ['input', 'cached', 'cacheWrite', 'output'] as const;
type Kind = (typeof KINDS)[number];

const kindColor = (k: Kind) => `var(--usage-kind-${k})`;

/** The spend / tokens switch, shared by the overview and the services. */
function MetricSwitch() {
  const metric = useUsage((s) => s.metric);
  return (
    <div className="segmented sm" role="group" aria-label={t('usage.metric')}>
      {(['spend', 'tokens'] as const).map((m) => (
        <button key={m} aria-pressed={metric === m} className={metric === m ? 'on' : ''} onClick={() => setView({ metric: m })}>
          {t(`usage.metric.${m}`)}
        </button>
      ))}
    </div>
  );
}

/** The kinds of tokens as a thin stacked bar of their shares. */
function KindBar({ kinds }: { kinds: TokenKinds }) {
  return (
    <div className="usage-kinds" role="img" aria-label={t('usage.tokens.kinds')}>
      {KINDS.map((k) =>
        kinds[k] > 0 ? <i key={k} style={{ background: kindColor(k), width: `${(kinds[k] / kinds.total) * 100}%` }} /> : null,
      )}
    </div>
  );
}

/** The kinds of tokens as a thin stacked bar of their shares, and a legend
 * with each one's count (the output says how much of it was reasoning). */
function KindBreakdown({ kinds }: { kinds: TokenKinds }) {
  return (
    <>
      <KindBar kinds={kinds} />
      <div className="usage-legend usage-kind-legend">
        {KINDS.map((k) => (
          <span key={k} className="usage-legend-item">
            <i style={{ background: kindColor(k) }} />
            {t(`usage.tokens.${k}`)} {tokens(kinds[k])}
            {k === 'output' && kinds.reasoning > 0 && ` (${t('usage.tokens.reasoning')} ${tokens(kinds.reasoning)})`}
          </span>
        ))}
      </div>
    </>
  );
}

/** Models a breakdown lists until asked for all. */
const MODEL_ROWS = 8;

/** A model's line of the breakdown. */
function ModelLine({ m, logo, isTokens }: { m: ModelUsage; logo: boolean; isTokens: boolean }) {
  return (
    <li data-model={m.name}>
      <div className="usage-model-line">
        {logo && <ProviderLogo provider={m.provider} />}
        <span className="ellipsis usage-model-name">{m.name}</span>
        {m.unpriced && <span className="usage-noprice muted">{t('usage.tokens.noPrice')}</span>}
        <span className="spacer" />
        <span className="muted">{isTokens ? money(m.cost) : tokens(m.total)}</span>
        <b className="usage-rank-cost">{isTokens ? tokens(m.total) : money(m.cost)}</b>
      </div>
      <KindBar kinds={m} />
      <div className="usage-model-kinds muted">
        {t('usage.model.kinds', {
          input: tokens(m.input),
          cached: tokens(m.cached),
          cacheWrite: tokens(m.cacheWrite),
          output: tokens(m.output),
          requests: m.requests,
        })}
      </div>
    </li>
  );
}

/** Every model's use in the last days: its cost and tokens, a bar of its
 * kinds of tokens and their counts with its requests; the first
 * MODEL_ROWS, the rest on asking. */
function ModelBreakdown({ rows, days, isTokens }: { rows: CostRow[]; days: number; isTokens: boolean }) {
  const [all, setAll] = useState(false);
  const list = modelBreakdown(rows, days, new Date(), isTokens ? 'tokens' : 'cost');
  if (!list.length) return <div className="muted">{t('usage.cost.empty')}</div>;
  const logo = new Set(list.map((m) => m.provider)).size > 1;
  return (
    <>
      <ol className="usage-models">
        {(all ? list : list.slice(0, MODEL_ROWS)).map((m) => (
          <ModelLine key={`${m.provider}\u0000${m.name}`} m={m} logo={logo} isTokens={isTokens} />
        ))}
      </ol>
      {list.length > MODEL_ROWS && (
        <button className="link usage-models-more" onClick={() => setAll(!all)}>
          {all ? t('usage.model.fewer') : t('usage.model.all', { n: list.length })}
        </button>
      )}
    </>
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
  const [by, setBy] = useState<RankBy>('model');
  const today = new Date();
  const isTokens = metric === 'tokens';
  return (
    <section className="usage-card usage-spend">
      <div className="usage-card-line">
        <span className="usage-heading">{t(isTokens ? 'usage.tokens.title' : 'usage.spend.title', { days: costDays })}</span>
        <span className="spacer" />
        <MetricSwitch />
        <div className="segmented sm" role="radiogroup" aria-label={t('usage.spend.days')}>
          {([7, 30, 90] as const).map((d) => (
            <button
              key={d}
              role="radio"
              aria-checked={costDays === d}
              className={costDays === d ? 'on' : ''}
              onClick={() => setView({ costDays: d })}
            >
              {t('usage.cost.days', { n: d })}
            </button>
          ))}
        </div>
      </div>
      {costError && <div className="callout error">{t('usage.cost.failed', { error: codeText(costError) })}</div>}
      {!cost && costLoading && <div className="muted usage-loading">{t('usage.cost.loading')}</div>}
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
              <div className="usage-legend">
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
                <div className="segmented sm" role="radiogroup" aria-label={t('usage.spend.top')}>
                  {(['model', 'project', 'machine'] as const).map((b) => (
                    <button key={b} role="radio" aria-checked={by === b} className={by === b ? 'on' : ''} onClick={() => setBy(b)}>
                      {t(`usage.cost.by.${b}`)}
                    </button>
                  ))}
                </div>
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

/** A service's own spend: today, 30 days, tokens, its chart and model. */
function ProviderSpend({ provider }: { provider: string }) {
  const cost = useUsage((s) => s.cost);
  const metric = useUsage((s) => s.metric);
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
      <div className="usage-card-line">
        <span className="usage-heading">{t(isTokens ? 'usage.tokens.title' : 'usage.spend.title', { days: 30 })}</span>
        <span className="spacer" />
        <MetricSwitch />
      </div>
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
          <Stat label={t('usage.cost.today')} value={money(costOf(rows, 1, today))} />
          <Stat label={t('usage.cost.days', { n: 30 })} value={money(costOf(rows, 30, today))} />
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

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="usage-stat">
      <div className="muted">{label}</div>
      <div className="usage-stat-value">{value}</div>
    </div>
  );
}

/** The tokens of the rows of the last n days. */
export function tokensOf(rows: CostRow[], n: number, today = new Date()): number {
  return tokenKinds(rows, n, today).total;
}

/** Horizontal position of the bar chart tooltip, clamped to the chart box. */
function tipPosition(idx: number, count: number): React.CSSProperties {
  const pct = ((idx + 0.5) / count) * 100;
  if (pct <= 28) return { left: 0 };
  if (pct >= 72) return { right: 0 };
  return { left: `${pct}%`, transform: 'translateX(-50%)' };
}

/** The cost or the tokens per day as bars (plain SVG): the cost in the
 * service's color, or, with `stacked`, in the services' colors; the tokens
 * stacked by service with `stacked`, else by kind. Hovering shows an
 * immediate custom tooltip with the day's breakdown. */
function DailyBars({ rows, days, stacked, metric = 'spend' }: { rows: CostRow[]; days: number; stacked?: boolean; metric?: Metric }) {
  const W = 300;
  const H = 72;
  const isTokens = metric === 'tokens';
  const todayKey = dayOf(new Date());
  const [hoverIdx, setHoverIdx] = useState<number>();

  const chart = useMemo(() => {
    const today = new Date();
    const details = dailyDetails(rows, days, today);
    const providers = stacked ? shownProviders([], { rows } as CostReport) : [];
    type Layer = { key: string; color: string; values: number[] };
    let layers: Layer[];
    if (stacked) {
      layers = providers.map((p) => ({
        key: p,
        color: providerColor(p),
        values: details.map((d) => {
          const bp = d.byProvider.find((x) => x.provider === p);
          return isTokens ? (bp?.tokens ?? 0) : (bp?.cost ?? 0);
        }),
      }));
    } else if (!isTokens) {
      layers = [{ key: 'cost', color: 'var(--brand)', values: details.map((d) => d.cost) }];
    } else {
      layers = KINDS.map((k) => ({ key: k, color: kindColor(k), values: details.map((d) => d.kinds[k]) }));
    }
    const totals = details.map((d) => (isTokens ? d.kinds.total : d.cost));
    const max = Math.max(...totals, isTokens ? 1 : 0.01);
    const bw = W / totals.length;
    return { details, layers, totals, max, bw };
  }, [rows, days, stacked, isTokens, todayKey]);

  const activeIdx = hoverIdx !== undefined && hoverIdx >= 0 && hoverIdx < chart.details.length ? hoverIdx : undefined;
  const hovered = activeIdx !== undefined ? chart.details[activeIdx] : undefined;
  const emptyDay = hovered ? hovered.cost === 0 && hovered.kinds.total === 0 && hovered.kinds.requests === 0 : false;

  return (
    <div className="usage-daily-box" onMouseLeave={() => setHoverIdx(undefined)}>
      <span className="usage-daily-max muted">{isTokens ? tokens(chart.max) : money(chart.max)}</span>
      <svg
        className="usage-daily"
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={t(isTokens ? 'usage.tokens.daily' : 'usage.cost.daily')}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          if (rect.width <= 0) return;
          const idx = Math.min(
            chart.details.length - 1,
            Math.max(0, Math.floor(((e.clientX - rect.left) / rect.width) * chart.details.length)),
          );
          if (idx !== hoverIdx) setHoverIdx(idx);
        }}
      >
        <line x1={0} x2={W} y1={H - 0.5} y2={H - 0.5} className="usage-daily-axis" />
        {activeIdx !== undefined && <rect className="usage-daily-hover" x={activeIdx * chart.bw} y={0} width={chart.bw} height={H} />}
        {chart.details.map((d, i) => {
          let y = H;
          return (
            <g key={d.day} data-day={d.day} onMouseEnter={() => setHoverIdx(i)}>
              {chart.layers.map((l) => {
                const h = (l.values[i] / chart.max) * (H - 2);
                y -= h;
                return h > 0 ? (
                  <rect key={l.key} x={i * chart.bw + chart.bw * 0.15} y={y} width={chart.bw * 0.7} height={h} fill={l.color} />
                ) : null;
              })}
            </g>
          );
        })}
      </svg>
      {hovered && activeIdx !== undefined && (
        <div className="usage-daily-tooltip" data-float="" role="tooltip" style={tipPosition(activeIdx, chart.details.length)}>
          <div className="usage-daily-tip-head">
            <span className="usage-daily-tip-date">{hovered.day}</span>
            <span className="usage-daily-tip-total">{isTokens ? tokens(hovered.kinds.total) : money(hovered.cost)}</span>
          </div>
          {emptyDay ? (
            <div className="usage-daily-tip-sub muted">{t('usage.daily.empty')}</div>
          ) : (
            <>
              <div className="usage-daily-tip-sub muted">
                {isTokens ? money(hovered.cost) : t('usage.spend.tokens', { tokens: tokens(hovered.kinds.total) })}
                {hovered.kinds.requests > 0 ? ` · ${t('usage.tokens.requests', { n: hovered.kinds.requests })}` : ''}
              </div>
              {stacked && hovered.byProvider.length > 0 && (
                <div className="usage-daily-tip-list">
                  {hovered.byProvider.map((p) => (
                    <div key={p.provider} className="usage-daily-tip-row">
                      <i style={{ background: providerColor(p.provider) }} />
                      <span>{providerName(p.provider)}</span>
                      <span className="spacer" />
                      <span className="usage-daily-tip-val">
                        {isTokens ? tokens(p.tokens) : money(p.cost)}
                        <span className="muted"> · {isTokens ? money(p.cost) : tokens(p.tokens)}</span>
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {hovered.kinds.total > 0 && (
                <div className="usage-daily-tip-kinds">
                  {KINDS.map((k) =>
                    hovered.kinds[k] > 0 ? (
                      <div key={k} className="usage-daily-tip-row">
                        <i style={{ background: kindColor(k) }} />
                        <span>{t(`usage.tokens.${k}`)}</span>
                        <span className="spacer" />
                        <span className="usage-daily-tip-val">
                          {tokens(hovered.kinds[k])}
                          {k === 'output' && hovered.kinds.reasoning > 0 && (
                            <span className="muted">
                              {' '}
                              ({t('usage.tokens.reasoning')} {tokens(hovered.kinds.reasoning)})
                            </span>
                          )}
                        </span>
                      </div>
                    ) : null,
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** The DeepSeek key file of a machine (written there, never shown). */
function DeepseekKey() {
  // Strings only: useShallow compares the items, and new objects would differ every time.
  const ids = useStore(useShallow((s) => s.order.filter((id) => s.machines[id]?.status === 'ready')));
  const names = useStore(useShallow((s) => ids.map((id) => s.machines[id]?.label ?? id)));
  const machines = ids.map((id, i) => ({ id, label: names[i] }));
  const [m, setM] = useState('');
  const [key, setKey] = useState('');
  const [msg, setMsg] = useState<string>();
  if (!machines.length) return null;
  const target = m || machines[0].id;
  const save = async (value: string) => {
    setMsg(undefined);
    const err = await setDeepseekKey(target, value);
    setMsg(err ? t('usage.deepseek.failed', { error: codeText(err) }) : value ? t('usage.deepseek.saved') : t('usage.deepseek.removed'));
    if (!err) setKey('');
  };
  return (
    <section className="usage-card usage-deepseek">
      <div className="usage-heading">{t('usage.deepseek.title')}</div>
      <p className="usage-footnote muted">{t('usage.deepseek.about')}</p>
      <div className="usage-deepseek-form">
        <select value={target} onChange={(e) => setM(e.target.value)} aria-label={t('usage.deepseek.machine')}>
          {machines.map((x) => (
            <option key={x.id} value={x.id}>
              {x.label}
            </option>
          ))}
        </select>
        <input
          className="input"
          type="password"
          autoComplete="off"
          value={key}
          placeholder={t('usage.deepseek.placeholder')}
          aria-label={t('usage.deepseek.placeholder')}
          onChange={(e) => setKey(e.target.value)}
        />
        <button className="primary" disabled={!key.trim()} onClick={() => void save(key.trim())}>
          {t('usage.deepseek.save')}
        </button>
        <button onClick={() => void save('')}>{t('usage.deepseek.remove')}</button>
      </div>
      {msg && <p className="usage-footnote">{msg}</p>}
    </section>
  );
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
