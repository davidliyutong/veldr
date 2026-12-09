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
import { RefreshCw } from 'lucide-react';
import { setSetting, useSettings } from '../../settings';
import { t } from '../../i18n';
import { codeText } from '../../lib/api';
import { ErrorState, PanelActions, Segmented, Select, Spinner } from '../../ui';
import { startVisiblePolling, useMinuteClock } from '../../lib/scheduler';
import { costStale, fetchCost, fetchSnapshot, refreshNow, setView, useUsage, type UsageTab } from './state';
import {
  accountUsedPct,
  duration,
  isMergedAccount,
  mergedValueText,
  previewAccounts,
  providerName,
  sortAccounts,
  type CostReport,
  type MergedUsageAccount,
  type UsageAccount,
} from './model';
import { OverviewLogo, ProviderLogo, providerColor } from '../../components/AgentIcon';
import { OverviewView } from './views/OverviewView';
import { ProviderView } from './views/ProviderView';
import { shownProviders } from './views/shared';
import './usage.css';

export { groupWindows } from './views/AccountCard';
export { Bar, tokensOf } from './views/shared';

/** Seconds since the epoch, every 30 s (shared visibility-aware clock). */
function useNow(): number {
  return useMinuteClock(true, 30_000) / 1000;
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
        <OverviewView accounts={accounts} cost={cost} now={now} />
      ) : (
        <ProviderView key={shown} provider={shown} accounts={accounts.filter((a) => a.provider === shown)} cost={cost} now={now} />
      )}
    </div>
  );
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
 * (usage.refresh); Refresh in the panel's header. */
function Meta({ now }: { now: number }) {
  const snapshot = useUsage((s) => s.snapshot);
  const remaining = useUsage((s) => s.remaining);
  const viewOnly = useSettings((s) => s.viewOnly);
  const mode = useSettings((s) => String(s.values['usage.refresh']?.value ?? snapshot?.refresh ?? 'adaptive'));
  const [error, setError] = useState<string>();
  // A refresh asked here says when it is done (the time read changed).
  const [asked, setAsked] = useState<number>();
  const refreshed = asked !== undefined && !!snapshot?.updatedAt && snapshot.updatedAt * 1000 >= asked && !snapshot.polling;
  useEffect(() => {
    if (!refreshed) return;
    const id = setTimeout(() => setAsked(undefined), 4000);
    return () => clearTimeout(id);
  }, [refreshed]);
  const refresh = async () => {
    setError(undefined);
    setAsked(Date.now() - 1000);
    const err = await refreshNow();
    if (err) {
      setAsked(undefined);
      setError(t('usage.refreshFailed', { error: codeText(err) }));
    }
    void fetchCost();
  };
  return (
    <>
      <div className="usage-meta">
        <span className="ellipsis">
          {snapshot?.updatedAt ? t('usage.updated', { ago: duration(now - snapshot.updatedAt) }) : t('usage.never')}
          {snapshot?.nextAt ? ` · ${t('usage.next', { in: duration(snapshot.nextAt - now) })}` : ''}
          {snapshot?.refresh === 'manual' ? ` · ${t('usage.manual')}` : ''}
          {refreshed ? ` · ${t('usage.refreshed')}` : ''}
        </span>
        <span className="spacer" />
        <Segmented<'used' | 'left'>
          size="sm"
          options={[
            { value: 'used', label: t('usage.showUsed') },
            { value: 'left', label: t('usage.showRemaining') },
          ]}
          value={remaining ? 'left' : 'used'}
          aria-label={t('usage.showRemaining')}
          onChange={(v) => setView({ remaining: v === 'left' })}
        />
        <Select
          className="usage-interval"
          items={REFRESH_MODES.map((m) => ({ value: m, label: t(`settings.usage.refresh.${m}` as 'settings.usage.refresh.manual') }))}
          value={mode}
          disabled={viewOnly}
          aria-label={t('usage.interval')}
          onChange={(v) => void setSetting('usage.refresh', v).then((err) => err && setError(err))}
        />
      </div>
      <PanelActions>
        <button
          className="icon"
          data-action="refresh"
          title={t('usage.refresh')}
          aria-label={t('usage.refresh')}
          aria-busy={!!snapshot?.polling}
          disabled={viewOnly || snapshot?.polling}
          onClick={() => void refresh()}
        >
          {snapshot?.polling ? <Spinner /> : <RefreshCw />}
        </button>
      </PanelActions>
      {error && <ErrorState onRetry={() => void refresh()}>{error}</ErrorState>}
    </>
  );
}
