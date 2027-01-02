// The AI usage panel (docs/features/29-ai-usage.md): a tile per service at
// the top (its mark, its name and a bar in its color of what is left of its
// tightest window), the overview's first, in a grid of as many columns as
// the panel's width holds; then the overview (the spend and tokens of the
// local logs at API prices, a chart of the days in the services' colors, a
// row per account) or one service: its accounts with their windows
// (grouped by the model group they count, with the reset, the pace marker
// and how far ahead of an even pace they are), credits and balances,
// incidents of its status page and the machines it was seen on, and its own
// spend. Refresh is the header's; how often the hub reads, and DeepSeek's
// key, are in the plugin's page of Settings, so the panel only shows the
// numbers. Before the first numbers come, placeholder rows hold their place.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { RefreshCw, Settings } from 'lucide-react';
import { useSettings } from '@host/settings';
import { useStore } from '@host/windowState';
import { t } from '@host/i18n';
import { codeText } from '@host/http';
import { usePluginActivation } from '@host/registry';
import { OverviewLogo, ProviderLogo, providerColor } from '@workspace/session-views/components/AgentIcon';
import {
  ErrorState,
  NoticeBar,
  Segmented,
  Spinner,
  TabPanel,
  Tooltip,
  useContextMenuTrigger,
  usePanelHeader,
  usePanelShown,
  useWhenShown,
  useWheelStep,
  openMenu,
  type MenuEntry,
} from '@workspace/ui';
import { startVisiblePolling, useMinuteClock } from '@workspace/ui/scheduler';
import { useAccess } from '@host/access';
import { useWork } from '@host/workOwner';
import { usageActive, costStale, fetchCost, fetchSnapshot, refreshNow, setView, useUsage, type UsageTab } from './state';
import { USAGE_REFRESH_KEY, usageVisibility, usageWork } from './work';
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
import { OverviewView } from './views/OverviewView';
import { ProviderView } from './views/ProviderView';
import { shownProviders } from './views/shared';
import './usage.css';

export { groupWindows } from './views/AccountCard';
export { Bar, tokensOf } from './views/shared';

/** Seconds since the epoch, every 30 s (shared visibility-aware clock). */
function useNow(active: boolean): number {
  return useMinuteClock(active, 30_000) / 1000;
}

const usageStore = useUsage;
const settingsStore = useSettings;

/** A refresh asked for here: whether it runs, says when it is done (the time
 * read changed) and what failed. Errors settled while the keepMounted panel is
 * hidden or unmounted surface as a toast via usageWork. */
function useRefresh(panelShown: boolean) {
  const snapshot = useWhenShown(usageStore, (s) => s.snapshot, panelShown);
  const work = useWork(usageWork, USAGE_REFRESH_KEY, { visibility: usageVisibility, shown: panelShown });
  const [clearedId, setClearedId] = useState<number>();
  const busy = work?.kind === 'running';
  const error = work?.kind === 'failed' ? work.error : undefined;
  const doneAt = work?.kind === 'done' && work.value?.kind === 'refresh' ? work.value.at : undefined;
  const doneId = work?.kind === 'done' ? work.id : undefined;
  const refreshed =
    doneAt !== undefined &&
    doneId !== clearedId &&
    !!snapshot?.updatedAt &&
    snapshot.updatedAt * 1000 >= doneAt &&
    !snapshot.polling &&
    !busy;
  useEffect(() => {
    if (!refreshed || doneId === undefined) return;
    const id = setTimeout(() => setClearedId(doneId), 4000);
    return () => clearTimeout(id);
  }, [refreshed, doneId]);
  const refresh = () =>
    usageWork.run(USAGE_REFRESH_KEY, async () => {
      const startedAt = Date.now() - 1000;
      const err = await refreshNow();
      void fetchCost();
      if (err) throw new Error(t('usage.refreshFailed', { error: codeText(err) }));
      return { kind: 'refresh' as const, at: startedAt };
    });
  return { refresh, refreshed, error, polling: !!snapshot?.polling || busy };
}

/** What is left of a service's tightest window (or of its accounts
 * together), 0–100, if it has one. */
function leftPct(entry: UsageAccount | MergedUsageAccount | undefined, now: number, cost?: CostReport): number | undefined {
  const used = entry ? accountUsedPct(entry, now, cost) : undefined;
  return used !== undefined ? Math.max(0, Math.min(100, 100 - used)) : undefined;
}

/** A service's tile's tooltip: what is left of its tightest window, or the
 * merged availability across its accounts. */
function tileHint(p: string, entry: UsageAccount | MergedUsageAccount | undefined, now: number, cost?: CostReport): string {
  const left = leftPct(entry, now, cost);
  if (entry && isMergedAccount(entry)) {
    const parts = [providerName(p), t('usage.accountCount', { n: entry.accountCount })];
    if (left !== undefined) parts.push(t('usage.merged.pctLeft', { pct: Math.round(left) }));
    const val = mergedValueText(entry, true);
    if (val) parts.push(val);
    return parts.join(' · ');
  }
  return left !== undefined ? `${providerName(p)} · ${t('usage.pctLeft', { pct: Math.round(left) })}` : providerName(p);
}

export function UsagePanel() {
  const panelShown = usePanelShown();
  const tab = useWhenShown(usageStore, (s) => s.tab, panelShown);
  const snapshot = useWhenShown(usageStore, (s) => s.snapshot, panelShown);
  const cost = useWhenShown(usageStore, (s) => s.cost, panelShown);
  const access = useAccess();
  // While the panel is open and the page shown the hub asks at
  // usage.refreshOpen (adaptive); a hidden page or hidden kept panel says
  // nothing, so a forgotten tab or closed panel does not keep it asking.
  useEffect(() => {
    if (!panelShown || !usageActive()) return;
    const look = () => {
      void fetchSnapshot(true);
      if (costStale()) void fetchCost();
    };
    return startVisiblePolling(60_000, look, { maxBackoffMs: 60_000, immediate: true, runOnShow: true });
  }, [access, panelShown]);
  // Refresh on rate changes to pick up newly priced records (deferred while hidden).
  const pricingActivation = usePluginActivation('pricing');
  const own = useWhenShown(settingsStore, (s) => JSON.stringify(s.values['pricing.prices']?.value), panelShown);
  const pricing = useWhenShown(
    settingsStore,
    (s) =>
      JSON.stringify(
        Object.entries(s.values)
          .filter(([k]) => k.startsWith('usage.providers.'))
          .map(([k, v]) => [k, v?.value]),
      ),
    panelShown,
  );
  const pricingDirtyRef = useRef(false);
  const pricingSeen = useRef({ pricing, own, pricingActivation });
  useEffect(() => {
    const previous = pricingSeen.current;
    const changed =
      previous.pricing !== pricing ||
      previous.pricingActivation !== pricingActivation ||
      (!snapshot?.priceRevision && previous.own !== own);
    pricingSeen.current = { pricing, own, pricingActivation };
    if (!panelShown) {
      if (changed) pricingDirtyRef.current = true;
      return;
    }
    if (changed || pricingDirtyRef.current) {
      pricingDirtyRef.current = false;
      void fetchCost();
    }
  }, [panelShown, pricing, own, pricingActivation, snapshot?.priceRevision]);
  const now = useNow(panelShown);
  const accounts = useMemo(() => sortAccounts(snapshot?.accounts ?? [], now, cost), [snapshot, now, cost]);
  const providers = useMemo(() => shownProviders(accounts, cost, snapshot), [accounts, cost, snapshot]);
  const byProvider = useMemo(() => {
    const map = new Map<string, UsageAccount | MergedUsageAccount>();
    for (const entry of previewAccounts(accounts, now, cost)) map.set(entry.provider, entry);
    return map;
  }, [accounts, now, cost]);
  const shown: UsageTab = tab === 'overview' || providers.includes(tab) ? tab : 'overview';
  const { refresh, refreshed, error, polling } = useRefresh(panelShown);

  const refreshReason = snapshot?.offline ? { text: t('usage.hubOffline') } : polling ? ('running' as const) : undefined;
  /** The panel's menu (its "⋯" and its empty space): read now, its settings. */
  const menu = (): MenuEntry[] => [
    {
      label: t('usage.refresh'),
      icon: <RefreshCw />,
      disabledReason: refreshReason,
      disabled: !!refreshReason,
      run: () => void refresh(),
    },
    { label: t('usage.openSettings'), icon: <Settings />, run: () => useStore.getState().openSettings({ page: 'usage' }) },
  ];
  usePanelHeader({
    actions: [
      {
        id: 'usage.refresh',
        label: t('usage.refresh'),
        icon: polling ? <Spinner /> : RefreshCw,
        busy: polling,
        disabledReason: refreshReason,
        priority: 10,
        onPress: () => void refresh(),
      },
    ],
    menu,
  });
  // The panel's menu on its space too: a right click, Shift+F10 or a long
  // press anywhere in it (nothing in it has a menu of its own).
  const blank = useContextMenuTrigger<HTMLDivElement>((at) => openMenu(at, menu()));
  return (
    <div className="usage-panel" {...blank}>
      <Tiles providers={providers} byProvider={byProvider} cost={cost} shown={shown} now={now} />
      <Meta now={now} refreshed={refreshed} />
      {snapshot?.offline ? (
        <NoticeBar tone="neutral" text={t('usage.hubOffline')} />
      ) : (
        error && <ErrorState onRetry={() => void refresh()}>{error}</ErrorState>
      )}
      <TabPanel idBase={TILES_ID} value={shown}>
        {shown === 'overview' ? (
          <OverviewView accounts={accounts} cost={cost} now={now} />
        ) : (
          <ProviderView key={shown} provider={shown} accounts={accounts.filter((a) => a.provider === shown)} cost={cost} now={now} />
        )}
      </TabPanel>
    </div>
  );
}

/** What ties a tile to the view it shows (TabPanel). */
const TILES_ID = 'usage';

/** The tiles in a grid's row: how many columns it has now (the tiles on the
 * first's line). */
function columns(tiles: readonly HTMLElement[]): number {
  const top = tiles[0]?.offsetTop;
  const n = tiles.findIndex((el) => el.offsetTop !== top);
  return n < 0 ? tiles.length : n;
}

/** The tiles, the panel's tabs (in its body, not its header): the overview,
 * then each service with its bar of what is left of its tightest window
 * (or the merged availability across its accounts when it has several),
 * its tooltip saying so. They flow in a grid of as many columns as the
 * panel's width holds, a row more as services come, never one crowded
 * line. The arrows choose the tile beside (←/→, Home, End) or in the row
 * above or below (↑/↓); the wheel steps through them while the pointer
 * rests on them. */
function Tiles({
  providers,
  byProvider,
  cost,
  shown,
  now,
}: {
  providers: string[];
  byProvider: ReadonlyMap<string, UsageAccount | MergedUsageAccount>;
  cost?: CostReport;
  shown: UsageTab;
  now: number;
}) {
  const values: UsageTab[] = ['overview', ...providers];
  const refs = useRef(new Map<string, HTMLButtonElement>());
  const wheel = useWheelStep<UsageTab, HTMLDivElement>({
    options: values.map((value) => ({ value })),
    value: shown,
    onChange: (v) => setView({ tab: v }),
  });
  // The arrows choose a tile and give it the keyboard once it is drawn.
  const focusTile = useRef<string | undefined>(undefined);
  useEffect(() => {
    const v = focusTile.current;
    focusTile.current = undefined;
    if (v !== undefined) refs.current.get(v)?.focus();
  });
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const at = Math.max(0, values.indexOf(shown));
    const n = values.length;
    let next: number | undefined;
    if (e.key === 'ArrowRight') next = (at + 1) % n;
    else if (e.key === 'ArrowLeft') next = (at - 1 + n) % n;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = n - 1;
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const cols = columns(values.flatMap((v) => refs.current.get(v) ?? []));
      const i = at + (e.key === 'ArrowDown' ? cols : -cols);
      next = i >= 0 && i < n ? i : at;
    } else return;
    e.preventDefault();
    const v = values[next]!;
    if (v === shown) refs.current.get(v)?.focus();
    else {
      focusTile.current = v;
      setView({ tab: v });
    }
  };
  const tile = (value: UsageTab, name: string, mark: ReactNode, left: number | undefined, hint?: string, brand?: string) => {
    const on = value === shown;
    return (
      <Tooltip key={value} content={hint}>
        <button
          ref={(el) => {
            if (el) refs.current.set(value, el);
            else refs.current.delete(value);
          }}
          type="button"
          role="tab"
          id={`${TILES_ID}-tab-${value}`}
          aria-controls={`${TILES_ID}-panel-${value}`}
          aria-selected={on}
          tabIndex={on ? 0 : -1}
          className={on ? 'usage-tile on' : 'usage-tile'}
          data-value={value}
          data-provider={brand ? value : undefined}
          style={brand ? ({ '--brand': brand } as CSSProperties) : undefined}
          onClick={() => setView({ tab: value })}
        >
          {mark}
          <span className="usage-tile-name ellipsis">{name}</span>
          <span className="usage-tile-meter" aria-hidden>
            {left !== undefined && <i style={{ width: `${Math.max(2, left)}%` }} />}
          </span>
        </button>
      </Tooltip>
    );
  };
  return (
    <div ref={wheel} className="usage-tiles" role="tablist" aria-label={t('usage.title')} onKeyDown={onKeyDown}>
      {tile('overview', t('usage.overview'), <OverviewLogo />, undefined)}
      {providers.map((p) => {
        const entry = byProvider.get(p);
        return tile(
          p,
          providerName(p),
          <ProviderLogo provider={p} />,
          leftPct(entry, now, cost),
          tileHint(p, entry, now, cost),
          providerColor(p),
        );
      })}
    </div>
  );
}

/** When the numbers were read and the used/left switch. */
function Meta({ now, refreshed }: { now: number; refreshed: boolean }) {
  const panelShown = usePanelShown();
  const snapshot = useWhenShown(usageStore, (s) => s.snapshot, panelShown);
  const remaining = useWhenShown(usageStore, (s) => s.remaining, panelShown);
  return (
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
    </div>
  );
}
