import { commandWindow } from '@workspace/ui/window';
// @state usage-snapshots | Window, identity and price revision | identity change, refresh or reconnect | read current snapshots again | drop estimates and validators together | Hub usage and cost reports
// @state-input price-sessions | Usage reports label which pricing version was applied
// @state-input window-access | Identity changes invalidate loaded usage reports
// The AI usage plugin's state in the page: the hub's snapshot (GET
// /api/p/usage, then its /ws messages), the cost report, the panel's view
// options (kept per browser), the alerts the snapshots carry, each shown
// once per browser, and the numbers of the coding agents' sessions the
// status bar showed (session.ts).
import { create } from 'zustand';
import { t } from '@host/i18n';
import { useAccess } from '@host/access';
import { pricingEvidence } from '@host/pricingEvidence';
import { restoreBooleanMap, restoreRecord } from '@workspace/ui/persistentState';
import { dispatchNotification } from '@host/notify';
import { settingValue } from '@host/settings';
import { storage } from '@workspace/client-core/brand';
import { ApiError, ClientCode, apiFailure, codeText, failureCode, jsonBody, jsonInit } from '@host/http';
import type { PluginContext } from '@host/services';
import { onReconnect } from '@host/reconnect';
import { alertText, type CostReport, type SessionUsage, type UsageAlert, type UsageSnapshot } from './model';

/** The panel shows the overview or one service (its id). */
export type UsageTab = string;

export type Metric = 'spend' | 'tokens';

/** Why the hub has no numbers of a session: no transcript yet
 * (not_found), its provider turned off (provider_off), an agent whose
 * sessions are not priced (bad_request). */
export type SessionCode = 'not_found' | 'provider_off' | 'bad_request';

/** What the page knows of a coding agent's session. */
export type SessionEntry = { at: number } & ({ usage: SessionUsage; code?: never } | { code: SessionCode; status?: string; usage?: never });

// The last report remains usable during a refresh and after a failed read.
type CostRequest = { kind: 'idle' } | { kind: 'loading'; controller: AbortController } | { kind: 'failed'; code: string };
interface UsageState {
  priceEpoch: number;
  snapshot?: UsageSnapshot;
  cost?: CostReport;
  costRequest: CostRequest;
  /** Show what is left instead of what is used. */
  remaining: boolean;
  /** The spend section shows money or tokens. */
  metric: Metric;
  tab: UsageTab;
  costDays: 7 | 30 | 90;
  /** Sessions by sessionKey (machine, agent kind, session id). */
  sessions: Record<string, SessionEntry>;
}

const VIEW = 'usage.view';

type View = Partial<Pick<UsageState, 'remaining' | 'metric' | 'tab' | 'costDays'>>;

const view = restoreRecord(storage.read(VIEW));

export const useUsage = create<UsageState>(() => ({
  priceEpoch: 0,
  costRequest: { kind: 'idle' },
  remaining: view.remaining === true,
  metric: view.metric === 'tokens' ? 'tokens' : 'spend',
  tab: typeof view.tab === 'string' ? view.tab : 'overview',
  costDays: view.costDays === 7 || view.costDays === 90 ? view.costDays : 30,
  sessions: {},
}));

/** Changes the panel's view options and keeps them. */
export function setView(v: View) {
  useUsage.setState(v);
  const s = useUsage.getState();
  storage.write(VIEW, { remaining: s.remaining, metric: s.metric, tab: s.tab, costDays: s.costDays });
}

/** Collapsed/expanded account cards in provider detail views, persisted per
 * browser via the brand-namespaced storage wrapper. */
export const COLLAPSED_ACCOUNTS_KEY = 'usage.collapsedAccounts';

/** Stable key per provider + account for persisted collapse state. */
export function accountCollapseKey(provider: string, accountKey: string): string {
  return accountKey.startsWith(`${provider}:`) ? accountKey : `${provider}:${accountKey}`;
}

export const loadCollapsedAccounts = (fallback?: Record<string, boolean>) =>
  restoreBooleanMap(storage.read(COLLAPSED_ACCOUNTS_KEY, fallback));
export const saveCollapsedAccounts = (map: Record<string, boolean>) => storage.write(COLLAPSED_ACCOUNTS_KEY, map);

/** The alerts shown in this browser, by id, with when they fired. */
const SHOWN = 'usage.alerts';

/** How long the hub keeps an alert in its snapshot. */
const ALERT_KEEP = 3600;

/** A page in the background waits this long before it takes an alert, so
 * that a page in front shows it. */
const BACKGROUND_DELAY = 1500;

let lifetime: AbortSignal | undefined;
let alertDelivery: AbortController | undefined;
let snapshotRead: AbortController | undefined;
let baseline: { snapshot: UsageSnapshot; etag?: string } | undefined;
let costValidator: { report: CostReport; tz: number; etag: string } | undefined;

function discardCost() {
  const { costRequest } = useUsage.getState();
  if (costRequest.kind === 'loading') costRequest.controller.abort();
  costValidator = undefined;
  return { cost: undefined, costRequest: { kind: 'idle' } as const };
}

export function usageActive() {
  return !lifetime?.aborted;
}

/** Takes a snapshot of the hub and shows the alerts it carries that this
 * browser has not shown. */
export function applySnapshot(s: UsageSnapshot, etag?: string) {
  if (!usageActive() || !s || !Array.isArray(s.accounts)) return;
  const old = useUsage.getState();
  const prev = old.snapshot;
  // Poll timestamps order reports only within one connection. A new
  // offline hub can load cached accounts without ever polling.
  if (prev && baseline?.snapshot === prev && s.updatedAt < prev.updatedAt) return;
  baseline = { snapshot: s, etag };
  snapshotRead?.abort();
  snapshotRead = undefined;
  // Older hubs report the table version alone. Never compare the digest
  // of effective prices with the public version of a table, and treat
  // toggling pricing on or off as a price change.
  const differs = (prior?: UsageSnapshot | CostReport) => {
    if (!prior) return false;
    if (s.priceRevision && prior.priceRevision) return s.priceRevision !== prior.priceRevision;
    if (s.priceVersion && prior.priceVersion) return s.priceVersion !== prior.priceVersion;
    return !!(s.priceRevision || s.priceVersion) !== !!(prior.priceRevision || prior.priceVersion);
  };
  const firstPrice = s.priceRevision ? !prev?.priceRevision : !!s.priceVersion && !prev?.priceVersion;
  if (differs(prev) || differs(old.cost)) {
    useUsage.setState({ snapshot: s, priceEpoch: old.priceEpoch + 1, sessions: {}, ...discardCost() });
    if (old.cost || old.costRequest.kind === 'loading') void fetchCost();
  } else if (firstPrice) {
    // A status bar read may precede the first snapshot.
    useUsage.setState({ snapshot: s, priceEpoch: old.priceEpoch + 1, sessions: {} });
  } else useUsage.setState({ snapshot: s });
  if (useUsage.getState().snapshot === s) showAlerts(s.alerts);
}

function cancelAlerts() {
  alertDelivery?.abort();
  alertDelivery = undefined;
}

/** Keep one place in the browser's queue. A newer snapshot can withdraw
 * alerts or add more while this page waits for the foreground page. */
function showAlerts(list?: UsageAlert[]) {
  if (!Array.isArray(list) || !list.length) return cancelAlerts();
  if (alertDelivery) return;
  const owner = (alertDelivery = new AbortController());
  const { signal } = owner;
  const take = () => {
    if (alertDelivery !== owner) return;
    alertDelivery = undefined;
    const current = useUsage.getState().snapshot?.alerts;
    if (!usageActive() || !Array.isArray(current)) return;

    const since = Date.now() / 1000 - ALERT_KEEP;
    const shown = new Map(
      Object.entries(restoreRecord(storage.read(SHOWN))).filter(([, at]) => typeof at === 'number' && Number.isFinite(at) && at >= since),
    );
    const fresh: UsageAlert[] = [];
    for (const a of current) {
      if (!a?.id || !Number.isFinite(a.at) || a.at < since || shown.has(a.id)) continue;
      shown.set(a.id, a.at);
      fresh.push(a);
    }
    storage.write(SHOWN, Object.fromEntries(shown));
    for (const a of fresh) notify(alertText(a), a.id);
  };
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks?.request) return take();
  const front = typeof commandWindow()?.document !== 'undefined' && commandWindow()?.document.visibilityState === 'visible';
  const timer = setTimeout(
    () => {
      if (!signal.aborted) void locks.request('usage-alerts', { signal }, take).catch(take);
    },
    front ? 0 : BACKGROUND_DELAY,
  );
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
}

function notify(text: string, tag: string) {
  void dispatchNotification({
    title: text,
    tag: `usage|${tag}`,
    target: { kind: 'panel', panel: 'usage' },
    urgency: 'normal',
    visibleToast: text,
    visibleToastKind: 'warning',
    toastFallback: true,
  });
}

// Reports and validators retire together when the caller changes.
function clearReports() {
  cancelAlerts();
  snapshotRead?.abort();
  snapshotRead = undefined;
  baseline = undefined;
  useUsage.setState({ snapshot: undefined, sessions: {}, ...discardCost() });
}

/** Fetches the snapshot; watch tells the hub the panel is open. Sends
 * If-None-Match when a snapshot is already loaded so unchanged watch
 * heartbeats return 304 Not Modified. */
export async function fetchSnapshot(watch = false): Promise<void> {
  if (!usageActive()) return;
  snapshotRead?.abort();
  const read = new AbortController();
  snapshotRead = read;
  try {
    const headers: Record<string, string> = {};
    if (baseline?.etag && baseline.snapshot === useUsage.getState().snapshot) headers['If-None-Match'] = baseline.etag;
    const r = await fetch(`/api/p/usage${watch ? '?watch=1' : ''}`, { headers, signal: read.signal });
    if (!r.ok || read.signal.aborted) return;
    const result = (await r.json()) as UsageSnapshot;
    if (read.signal.aborted) return;
    snapshotRead = undefined;
    applySnapshot(result, r.headers?.get('ETag') ?? undefined);
  } catch {
    /* the hub is unreachable: the next message brings it */
  } finally {
    if (snapshotRead === read) snapshotRead = undefined;
  }
}

/** Reads Antigravity with agy on machine m once, in the next poll (the
 * user confirmed what agy does to its sign-in); the error code, if any. */
export async function agyReadNow(m: string): Promise<string | undefined> {
  try {
    const r = await fetch(`/api/m/${encodeURIComponent(m)}/p/usage/agy-read`, { method: 'POST' });
    const body = await jsonBody(r);
    if (!r.ok) return codeText(failureCode(r, body ?? {}));
    return r.status === 202 && body?.queued === true ? undefined : t('usage.agy.unconfirmed');
  } catch {
    return t('usage.agy.unconfirmed');
  }
}

/** Asks the hub to poll now; an error code when it refuses. */
export async function refreshNow(): Promise<string | undefined> {
  try {
    const r = await fetch('/api/p/usage/refresh', { method: 'POST' });
    if (r.ok) return undefined;
    return failureCode(r, await jsonBody(r));
  } catch {
    return ClientCode.Network;
  }
}

/** How long a cost report is shown before the open panel reads it again
 * (usage.costRefresh, minutes), in seconds. */
function costFresh(): number {
  const m = Number(settingValue('usage.costRefresh'));
  return (Number.isFinite(m) && m >= 1 ? m : 15) * 60;
}

/** Whether the cost report is missing or older than usage.costRefresh. */
export function costStale(now = Date.now() / 1000): boolean {
  const s = useUsage.getState();
  return s.costRequest.kind !== 'loading' && (!s.cost || now - s.cost.generatedAt > costFresh());
}

/** Fetches the cost of the last 90 days (the user's days). Sends
 * If-None-Match so unchanged reports return 304 Not Modified without
 * re-transferring 90 days of rows. Supersedes any earlier in-flight fetch. */
export async function fetchCost(): Promise<void> {
  if (!usageActive()) return;
  const { cost: cur, costRequest } = useUsage.getState();
  if (costRequest.kind === 'loading') costRequest.controller.abort();
  const controller = new AbortController();
  const { signal } = controller;
  const observer = pricingEvidence.capture();
  const tz = -new Date().getTimezoneOffset();
  const validator = costValidator?.tz === tz && costValidator.report === cur ? costValidator : undefined;
  useUsage.setState({ costRequest: { kind: 'loading', controller } });
  try {
    const headers = validator ? { 'If-None-Match': validator.etag } : undefined;
    const r = await fetch(`/api/p/usage/cost?days=90&tz=${tz}`, { headers, signal });
    if (signal.aborted) return;
    let cost: CostReport;
    let etag: string | undefined;
    if (r.status === 304 && validator) {
      cost = { ...validator.report, generatedAt: Math.floor(Date.now() / 1000) };
      etag = validator.etag;
    } else {
      if (!r.ok) throw apiFailure(r, await jsonBody(r));
      cost = (await r.json()) as CostReport;
      etag = r.headers?.get('ETag') ?? undefined;
    }
    if (signal.aborted) return;
    costValidator = etag ? { report: cost, tz, etag } : undefined;
    observer.costs(cost);
    if (!signal.aborted) useUsage.setState({ cost, costRequest: { kind: 'idle' } });
  } catch (e) {
    if (!signal.aborted) useUsage.setState({ costRequest: { kind: 'failed', code: e instanceof ApiError ? e.code : ClientCode.Network } });
  }
}

/** Whether machine m has a saved DeepSeek key file; undefined on error or older hub. */
export async function getDeepseekKeyStatus(m: string, signal?: AbortSignal): Promise<boolean | undefined> {
  try {
    const r = await fetch(`/api/m/${encodeURIComponent(m)}/p/usage/deepseek-key`, { cache: 'no-store', signal });
    if (!r.ok) return undefined;
    const body = (await jsonBody(r)) as { saved?: unknown } | undefined;
    return typeof body?.saved === 'boolean' ? body.saved : undefined;
  } catch {
    return undefined;
  }
}

/** Writes the DeepSeek key file on machine m ("" removes it); an error
 * code when it fails. */
export async function setDeepseekKey(m: string, key: string): Promise<string | undefined> {
  try {
    const r = await fetch(`/api/m/${encodeURIComponent(m)}/p/usage/deepseek-key`, jsonInit('PUT', { key }));
    if (r.ok) return undefined;
    return failureCode(r, await jsonBody(r));
  } catch {
    return ClientCode.Network;
  }
}

export function bindReports(ctx: PluginContext) {
  lifetime = ctx.signal;
  ctx.onDeactivate(clearReports);
  ctx.onDeactivate(useAccess.subscribe(clearReports));
  ctx.onDeactivate(
    onReconnect(() => {
      cancelAlerts();
      const st = useUsage.getState();
      baseline = undefined;
      if (st.snapshot || snapshotRead) void fetchSnapshot();
      if (st.costRequest.kind === 'loading' || (st.cost && costStale())) void fetchCost();
    }),
  );
}
