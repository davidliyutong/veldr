// Shared view helpers and small UI primitives for the AI usage panel.
import { useState } from 'react';
import { useSettings } from '@host/settings';
import { t } from '@host/i18n';
import { setView, useUsage } from '../state';
import {
  PROVIDERS,
  cycleWindowLabel,
  modelBreakdown,
  money,
  spendText,
  parseThresholds,
  tokenKinds,
  tokens,
  type CostReport,
  type CostRow,
  type MergedUsageAccount,
  type ModelUsage,
  type TokenKinds,
  type UsageAccount,
  type UsageSnapshot,
  type UsageWindow,
} from '../model';
import { ProviderLogo } from '@workspace/session-views/components/AgentIcon';
import {
  ActionBar,
  List,
  Segmented,
  StatusBadge,
  Tooltip,
  Truncate,
  usePanelShown,
  useWhenShown,
  type ActionBarItem,
  type Status,
} from '@workspace/ui';

const NONE: readonly never[] = [];
const usageStore = useUsage;

/** What a first load shows before the numbers come: the kit's placeholder
 * rows, not a spinner, holding the place of what comes (52, loading). */
export function Placeholders({ label }: { label: string }) {
  return (
    <List<never>
      className="usage-placeholders"
      label={label}
      items={NONE}
      loading
      getKey={() => ''}
      textValue={() => ''}
      renderRow={() => null}
    />
  );
}

export const clampShown = (used: number, remaining: boolean) =>
  Math.min(100, Math.max(0, Number.isFinite(used) ? (remaining ? 100 - used : used) : 0));

/** The services with an account, spend, or active non-missing probe error, in
 * the order of PROVIDERS. */
export function shownProviders(accounts: UsageAccount[], cost?: CostReport, snapshot?: UsageSnapshot): string[] {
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

/** Concise tooltip explaining how a merged provider's percentage and cycle
 * equivalent API value were computed. */
export function mergedTooltip(a: MergedUsageAccount): string {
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

/** Human-readable reason for a machine/provider issue or probe diagnostic. */
export function issueReason(i: { status: string; code?: string }): string {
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

/** A used percentage's level: over the first threshold, out, or fine. */
export function levelPct(
  usedPct: number,
  thresholds: unknown = useSettings.getState().values['usage.thresholds']?.value,
): 'out' | 'warn' | 'ok' {
  const th = parseThresholds(thresholds)[0] ?? 80;
  return usedPct >= 100 ? 'out' : usedPct >= th ? 'warn' : 'ok';
}

/** A window's level: over the first threshold, out, or fine. */
export function level(w: UsageWindow, thresholds?: unknown): 'out' | 'warn' | 'ok' {
  return levelPct(w.usedPct, thresholds);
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
      aria-label={label ?? cycleWindowLabel(w)}
    >
      <div className="usage-bar-fill" style={{ width: `${shown}%` }} />
      {!small && <div className="usage-bar-ticks" />}
      {pace !== undefined && !small && (
        <Tooltip content={t('usage.paceMarker')}>
          <div className="usage-pace" style={{ left: `${pace}%` }} />
        </Tooltip>
      )}
    </div>
  );
}

/** The tokens of the rows of the last n days. */
export function tokensOf(rows: CostRow[], n: number, today = new Date()): number {
  return tokenKinds(rows, n, today).total;
}

export const KINDS = ['input', 'cached', 'cacheWrite', 'output'] as const;
export type Kind = (typeof KINDS)[number];

export const kindColor = (k: Kind) => `var(--usage-kind-${k})`;

/** The spend / tokens switch, shared by the overview and the services. */
export function MetricSwitch() {
  const shown = usePanelShown();
  const metric = useWhenShown(usageStore, (s) => s.metric, shown);
  return (
    <Segmented<'spend' | 'tokens'>
      size="sm"
      aria-label={t('usage.metric')}
      value={metric}
      onChange={(m) => setView({ metric: m })}
      options={(['spend', 'tokens'] as const).map((m) => ({ value: m, label: t(`usage.metric.${m}`) }))}
    />
  );
}

/** A spend card's head, one line however narrow the panel: its title, cut
 * first, then the spend / tokens switch and the card's other switches
 * (more), which fold into "⋯" (the kit's ActionBar), the card's own last. */
export function SpendHead({ title, more = [] }: { title: string; more?: ActionBarItem[] }) {
  const items: ActionBarItem[] = [
    { id: 'metric', kind: 'custom', label: t('usage.metric'), priority: 1, render: () => <MetricSwitch /> },
    ...more,
  ];
  return (
    <div className="usage-card-line">
      <Truncate className="usage-heading" text={title} />
      <span className="spacer" />
      <ActionBar label={title} items={items} />
    </div>
  );
}

/** An account's state as the UI reads it: a sign-in to renew waits for the
 * user, a failure failed; numbers that are only old (the service or the
 * machines did not answer) are shown with when they were read. */
export function accountStatus(a: Pick<UsageAccount, 'status' | 'code'>): Status {
  if (a.status === 'error') return 'error';
  if (a.status === 'unauth' || a.code === 'token_expired' || a.code === 'auth_failed') return 'attention';
  return a.status === 'ok' ? 'ready' : 'unavailable';
}

/** An account's state beside its name (none while it is fine). */
export function AccountStatusBadge({ a, status }: { a: Pick<UsageAccount, 'code'>; status: UsageAccount['status'] }) {
  if (status === 'ok') return null;
  return (
    <StatusBadge status={accountStatus({ status, code: a.code })} data-account-status={status}>
      {t(`usage.status.${status}` as 'usage.status.stale')}
    </StatusBadge>
  );
}

/** The kinds of tokens as a thin stacked bar of their shares. */
export function KindBar({ kinds }: { kinds: TokenKinds }) {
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
export function KindBreakdown({ kinds }: { kinds: TokenKinds }) {
  return (
    <>
      <KindBar kinds={kinds} />
      <div className="ui-flow usage-legend usage-kind-legend">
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
        <span className="muted">{isTokens ? spendText(m.cost, m.unpriced) : tokens(m.total)}</span>
        <b className="usage-rank-cost">{isTokens ? tokens(m.total) : spendText(m.cost, m.unpriced)}</b>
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
export function ModelBreakdown({ rows, days, isTokens }: { rows: CostRow[]; days: number; isTokens: boolean }) {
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

export function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="usage-stat">
      <div className="muted">{label}</div>
      <div className="usage-stat-value">{value}</div>
    </div>
  );
}
