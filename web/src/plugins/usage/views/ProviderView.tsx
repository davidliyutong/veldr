// Single-provider tab of the AI usage panel: merged summary, account cards, diagnostics, spend, and DeepSeek key form.
import { confirmDialog } from '../../../dialog';
import { useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../../../state/store';
import { useSettings } from '../../../settings';
import { t } from '../../../i18n';
import { codeText } from '../../../lib/api';
import { accountCollapseKey, getDeepseekKeyStatus, loadCollapsedAccounts, saveCollapsedAccounts, setDeepseekKey, useUsage } from '../state';
import {
  costOf,
  cycleWindowLabel,
  equivalents,
  mergeProviderAccounts,
  mergedValueText,
  money,
  providerMachineDiagnostics,
  rank,
  rankTokens,
  tokenKinds,
  tokens,
  type CostReport,
  type MergedUsageAccount,
  type UsageAccount,
} from '../model';
import { providerColor } from '../../../components/AgentIcon';
import { Bar, KindBreakdown, MetricSwitch, ModelBreakdown, Stat, clampShown, levelPct, mergedTooltip, tokensOf } from './shared';
import { AccountCard } from './AccountCard';
import { ProviderDiagnostics } from './ProviderDiagnostics';
import { DailyBars } from './UsageChart';
import { Select, StatusBadge } from '../../../ui';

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
  const cycleText = a.summary.window ? cycleWindowLabel(a.summary.window) : undefined;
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

/** The DeepSeek key file of a machine (written there, never shown). */
function DeepseekKey() {
  // Strings only: useShallow compares the items, and new objects would differ every time.
  const ids = useStore(useShallow((s) => s.order.filter((id) => s.machines[id]?.status === 'ready')));
  const names = useStore(useShallow((s) => ids.map((id) => s.machines[id]?.label ?? id)));
  const machines = ids.map((id, i) => ({ id, label: names[i] }));
  const [m, setM] = useState('');
  const [key, setKey] = useState('');
  const [msg, setMsg] = useState<string>();
  const [saved, setSaved] = useState<boolean>();
  const target = m || machines[0]?.id || '';
  useEffect(() => {
    if (!target) {
      setSaved(undefined);
      return;
    }
    const ac = new AbortController();
    let live = true;
    setSaved(undefined);
    void getDeepseekKeyStatus(target, ac.signal).then((s) => {
      if (live) setSaved(s);
    });
    return () => {
      live = false;
      ac.abort();
    };
  }, [target]);
  if (!machines.length) return null;
  const save = async (value: string) => {
    setMsg(undefined);
    const err = await setDeepseekKey(target, value);
    setMsg(err ? t('usage.deepseek.failed', { error: codeText(err) }) : value ? t('usage.deepseek.saved') : t('usage.deepseek.removed'));
    if (!err) {
      setKey('');
      setSaved(Boolean(value));
    }
  };
  return (
    <section className="usage-card" data-deepseek="">
      <div className="usage-card-line">
        <span className="usage-heading">{t('usage.deepseek.title')}</span>
        {saved !== undefined && (
          <StatusBadge status={saved ? 'ready' : 'off'} data-deepseek-status={saved ? 'saved' : 'none'}>
            {t(saved ? 'usage.deepseek.statusSaved' : 'usage.deepseek.statusNotSet')}
          </StatusBadge>
        )}
      </div>
      <p className="usage-footnote muted">{t('usage.deepseek.about')}</p>
      <div className="usage-deepseek-form">
        <Select
          items={machines.map((x) => ({ value: x.id, label: x.label }))}
          value={target}
          onChange={setM}
          aria-label={t('usage.deepseek.machine')}
        />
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
        <button
          data-deepseek-remove=""
          disabled={saved === false}
          onClick={async () => {
            // The key file goes from the machine: asked first, naming it.
            const machine = machines.find((x) => x.id === target)?.label ?? target;
            const ok = await confirmDialog({
              title: t('usage.deepseek.removeTitle'),
              message: t('usage.deepseek.removeConfirm', { machine }),
              confirm: t('usage.deepseek.remove'),
              danger: true,
            });
            if (ok) void save('');
          }}
        >
          {t('usage.deepseek.remove')}
        </button>
      </div>
      {msg && <p className="usage-footnote">{msg}</p>}
    </section>
  );
}
