// Account card, grouped rate-limit window rows, credits/balances, and status hints.
import { AlertTriangle, ChevronDown, ChevronRight } from 'lucide-react';
import { useStore } from '@host/windowState';
import { useSettings } from '@host/settings';
import { t } from '@host/i18n';
import { useUsage } from '../state';
import {
  accountStaleReason,
  accountUsedPct,
  cycleWindowLabel,
  duration,
  estimateAccountValue,
  money,
  pastReset,
  providerName,
  spendText,
  tokens,
  windowSpend,
  type CostReport,
  type StaleReason,
  type UsageAccount,
  type UsageWindow,
  type WindowSpend,
} from '../model';
import { ProviderLogo } from '@workspace/session-views/components/AgentIcon';
import { AccountStatusBadge, Bar, accountStatus, clampShown, issueReason, level, levelPct } from './shared';
import { Tooltip, usePanelShown, useWhenShown, type Status } from '@workspace/ui';

const usageStore = useUsage;
const windowStore = useStore;
const settingsStore = useSettings;

/** The look of the note that says what an account's state means. */
const HINT_TONE: Partial<Record<Status, string>> = { attention: 'warning', error: 'error' };
import { Unavailable } from './Unavailable';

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

/** What a window has cost so far at API prices, and the whole window at
 * that rate (model.ts windowSpend). */
function WindowSpendLine({ spend: s }: { spend: WindowSpend }) {
  const cost = spendText(s.cost, !s.priced);
  return (
    <div className="usage-window-spend muted" data-spend>
      {t('usage.window.spent', { cost, tokens: tokens(s.tokens) })}
      {s.full && ` · ${t('usage.window.full', { cost: spendText(s.full.cost, !s.priced), tokens: tokens(Math.round(s.full.tokens)) })}`}
    </div>
  );
}

function WindowRow({ account, w, grouped, now }: { account: UsageAccount; w: UsageWindow; grouped: boolean; now: number }) {
  const panelShown = usePanelShown();
  const remaining = useWhenShown(usageStore, (s) => s.remaining, panelShown);
  const cost = useWhenShown(usageStore, (s) => s.cost, panelShown);
  const spend = windowSpend(cost, account, w, now);
  const thresholds = useWhenShown(settingsStore, (s) => s.values['usage.thresholds']?.value, panelShown);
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
    <div className={`usage-window level-${past ? 'past' : level(w, thresholds)}`} data-window={w.kind}>
      <div className="usage-window-head">
        <span className="usage-window-name ellipsis">
          {cycleWindowLabel(w, grouped)}{' '}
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

export function AccountCard({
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
  const shown = usePanelShown();
  const machines = useWhenShown(windowStore, (s) => s.machines, shown);
  const snapMachines = useWhenShown(usageStore, (s) => s.snapshot?.machines, shown);
  const remaining = useWhenShown(usageStore, (s) => s.remaining, shown);
  const incident = useWhenShown(usageStore, (s) => s.snapshot?.status[a.provider], shown);
  const thresholds = useWhenShown(settingsStore, (s) => s.values['usage.thresholds']?.value, shown);
  const labelOf = (m: string) => machines[m]?.label ?? m;
  const isDisabled = (m: string) => {
    const st = machines[m];
    if (st) return st.status === 'disabled' || st.enabled === false;
    return snapMachines?.[m]?.status === 'disabled';
  };
  const allDisabled = a.machines.length > 0 && a.machines.every(isDisabled);
  const bad = incident?.indicator && incident.indicator !== 'none';
  const groups = groupWindows(a.windows ?? []);
  // Machines where its source is not there (an app not open) are said
  // apart from those where reading it failed: a fact, not a problem.
  const activeIssues = (a.issues ?? []).filter((i) => !isDisabled(i.machine) && i.code !== 'not_running');
  const unavailable = (a.issues ?? []).filter((i) => !isDisabled(i.machine) && i.code === 'not_running');
  const disabledIssueMachines = [...new Set((a.issues ?? []).filter((i) => isDisabled(i.machine)).map((i) => i.machine))];
  const headlineUsed = accountUsedPct(a, now, cost);
  const headlineShown = headlineUsed !== undefined ? clampShown(headlineUsed, remaining) : undefined;
  const headlineLevel = headlineUsed !== undefined ? levelPct(headlineUsed, thresholds) : 'none';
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
                <AccountStatusBadge a={a} status={effectiveStatus} />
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
              <AccountStatusBadge a={a} status={effectiveStatus} />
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
                <Tooltip content={incident.description}>
                  <a className={`usage-incident ${incident.indicator}`} href={incident.url} target="_blank" rel="noreferrer">
                    <AlertTriangle />
                    {incident.description || t('usage.incident')}
                  </a>
                </Tooltip>
              )}
              {effectiveStatus !== 'ok' && allDisabled && (
                <p className="usage-footnote muted usage-disabled-note">
                  {t('usage.account.disabledHosts', { machines: a.machines.map(labelOf).join(', ') })}
                </p>
              )}
              {effectiveStatus !== 'ok' && !allDisabled && (
                <div className={`callout ${HINT_TONE[accountStatus({ status: effectiveStatus, code: a.code })] ?? ''}`} data-hint="">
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
          {unavailable.length > 0 && <Unavailable account={a} issues={unavailable} labelOf={labelOf} />}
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
