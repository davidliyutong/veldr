// @state usage-scheduler | Usage activation and machine connection | refresh, connection or provider change | resume from the last good observations | cancel retired reads and discard superseded replies | Subscription limits and public status
// @state-input usage-history | Read the database baseline before replacing retained observations
// @state-input machine-list | A departed machine cannot publish to its replacement
// @state-input plugin-activation | Retiring usage ends queued consent and in-flight reads
import { Fail } from '../../../backend/plugin-api/errors.ts';
import { mapLimit, Pending, waitForResult, Wake } from '../../../backend/plugin-api/async.ts';
import { publicMetadata, STATUS_URLS, type FetchLike } from '../../../backend/plugin-api/network.ts';
import { responseText } from '../../../backend/plugin-api/network.ts';
import type { ActivePricing, PricingReader } from '../../pricing/hub/contract.ts';
import type { Logger } from '../../../backend/plugin-api/log.ts';
import type { Store as Settings } from '../../../backend/plugin-api/settings.ts';
import { ALERT_KEEP, fireAlerts, thresholds, type Alert } from './alerts.ts';
import { codeOf, jsonETag, Spend, type SpendDeps } from './cost.ts';
import { History, removeLocations, pace, windowIDs, type Issue, type Kept, type WindowView } from './history.ts';
import type { Account, LimitsParams, Window } from '../protocol.ts';
import { PROVIDERS, REFRESH_MODES } from './settings.ts';
import { keptJSON, type UsageStore } from './store.ts';

/** How long a panel's GET ?watch=1 counts as open. */
const WATCH_FOR = 3 * 60_000;
/** Accounts no machine reported for this long are forgotten (seconds). */
const FORGET_AFTER = 7 * 86_400;
/** Minimum age (seconds) after which an account without a fresh poll is
 * considered outdated / stale in the snapshot. */
export const STALE_AFTER = 2 * 3600;
/** Max remote machines polled concurrently after the primary/local machine
 * seeds skip IDs. */
export const POLL_CONCURRENCY = 4;
/** How often the status pages are read. */
const STATUS_EVERY = 10 * 60_000;
/** Maximum delay for Node/Bun `setTimeout` (signed 32-bit ms). */
const MAX_TIMEOUT_MS = 0x7fff_ffff;
/** The least time between polls a manual refresh makes: requests sooner
 * wait for it and share that poll. */
export const MIN_REFRESH_GAP = 30_000;

/** The adaptive mode's cadences, in ms. */
export interface Cadence {
  open: number;
  working: number;
  idle: number;
}

export const DEFAULT_CADENCE: Cadence = { open: 5 * 60_000, working: 10 * 60_000, idle: 30 * 60_000 };

/** How often the scheduler polls in mode (ms; 0: never by itself). */
export function interval(mode: string, watching: boolean, working: boolean, c: Cadence): number {
  if (mode === 'manual') return 0;
  if (mode === 'adaptive' || mode === '') return Math.min(c.idle, working ? c.working : Infinity, watching ? c.open : Infinity);
  const n = /^\d+$/.test(mode) ? Number(mode) : 0;
  return n > 0 ? n * 60_000 : 30 * 60_000;
}

/** Per-provider outcome of a machine's last limits poll. */
export interface ProviderProbe {
  status: string;
  code?: string;
  source?: string;
}

/** Why an account's cached numbers are marked stale in the snapshot. */
export type StaleReason = 'past_reset' | 'unreachable' | 'outdated';

/** How the last poll of a machine went: ok, error, offline or disabled. */
export interface MachineView {
  status: string;
  code?: string;
  at: number;
  providers?: Record<string, ProviderProbe>;
}

/** A provider's status page: indicator none, minor, major, critical or
 * maintenance (absent for a page only linked). */
export interface StatusPage {
  indicator?: string;
  description?: string;
  url: string;
  at?: number;
}

/** What GET /api/p/usage and the /ws messages carry. */
export interface Snapshot {
  priceVersion?: string;
  priceRevision?: string;
  offline?: boolean;
  updatedAt: number;
  refresh: string;
  interval: number;
  nextAt?: number;
  polling: boolean;
  accounts: object[];
  machines: Record<string, MachineView>;
  status: Record<string, StatusPage>;
  alerts?: Alert[];
}

/** Status pages: Statuspage's summaries, Google's incident feed for
 * Antigravity; the others are links. */
const STATUS_PAGES: Record<string, string> = {
  claude: 'https://status.claude.com',
  codex: 'https://status.openai.com',
  antigravity: 'https://www.google.com/appsstatus/dashboard/',
  grok: 'https://status.x.ai',
  deepseek: 'https://status.deepseek.com',
};
/** Antigravity's id in Google's incident feed. */
const ANTIGRAVITY_PRODUCT = 'npdyhgECDJ6tB66MxXyo';

interface GoogleIncident {
  end?: string;
  severity?: string;
  external_desc?: string;
  affected_products?: { id?: string }[];
}

function validDescription(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === 'string' && value.length <= 4096);
}

/** Antigravity's state: its open incidents of Google's feed. */
function googleStatus(incidents: GoogleIncident[]): Omit<StatusPage, 'url'> | undefined {
  if (incidents.length > 8192) return;
  const sp: Omit<StatusPage, 'url'> = { indicator: 'none' };
  for (const i of incidents) {
    if (!i || typeof i !== 'object' || Array.isArray(i) || (i.end != null && typeof i.end !== 'string')) return;
    if (i.end) continue;
    const products = i.affected_products;
    if (products === undefined) continue;
    if (!Array.isArray(products) || products.length > 1024 || products.some((p) => typeof p?.id !== 'string')) return;
    if (!products.some((p) => p.id === ANTIGRAVITY_PRODUCT)) continue;
    if (typeof i.severity !== 'string' || !validDescription(i.external_desc)) return;
    if (sp.indicator !== 'major')
      [sp.indicator, sp.description] = [i.severity === 'high' ? 'major' : 'minor', i.external_desc || undefined];
  }
  return sp;
}

function statusObservation(provider: string, value: unknown): Omit<StatusPage, 'url'> | undefined {
  if (provider === 'antigravity') return Array.isArray(value) ? googleStatus(value) : undefined;
  const status = (value as { status?: { indicator?: unknown; description?: unknown } } | null)?.status;
  if (typeof status?.indicator !== 'string' || !['none', 'minor', 'major', 'critical', 'maintenance'].includes(status.indicator)) return;
  if (validDescription(status.description)) return { indicator: status.indicator, description: status.description || undefined };
}

/** An account's key: provider:id, else per machine (and Codex home). */
const keyOf = (a: Account, machine: string) => (a.id ? `${a.provider}:${a.id}` : `${a.provider}:@${machine}${a.home ? `:${a.home}` : ''}`);
/** The skipLocal entry of an account without an id. */
const localSkip = (a: Account) => (a.home ? `${a.provider}:${a.home}` : a.provider);
const hasNumbers = (a: Account) => !!a.windows?.length || !!a.credits || !!a.balances?.length;

/** Orders a poll's answers for one account, the best first: numbers from
 * the provider, numbers from elsewhere (a log), an expired sign-in, a
 * failed request, a refused sign-in. */
function rank(a: Account): number {
  if (a.status === 'ok') return 0;
  if (hasNumbers(a)) return 1;
  return a.status === 'stale' ? 2 : a.status === 'error' ? 3 : 4;
}

/** Summarizes a machine's limits response per provider so failures on one
 * machine remain visible even when another machine succeeded. Plain missing
 * responses (no code: provider not installed/signed in) are omitted. */
function summarizeProviders(accounts: readonly Account[]): Record<string, ProviderProbe> | undefined {
  const byProvider = new Map<string, Account[]>();
  for (const a of accounts) {
    const list = byProvider.get(a.provider);
    if (list) list.push(a);
    else byProvider.set(a.provider, [a]);
  }
  const severity = (s: string) => (s === 'error' ? 3 : s === 'unauth' ? 2 : s === 'stale' ? 1 : 0);
  const out: Record<string, ProviderProbe> = {};
  for (const [provider, list] of byProvider) {
    const ok = list.find((a) => a.status === 'ok');
    if (ok) {
      out[provider] = ok.source ? { status: 'ok', source: ok.source } : { status: 'ok' };
      continue;
    }
    if (list.some((a) => a.status === 'skipped')) {
      out[provider] = { status: 'ok' };
      continue;
    }
    let best: Account | undefined;
    for (const a of list) {
      if (!best || severity(a.status) > severity(best.status)) best = a;
    }
    if (!best || (best.status === 'missing' && !best.code)) continue;
    out[provider] = {
      status: best.status,
      ...(best.code ? { code: best.code } : {}),
      ...(best.source ? { source: best.source } : {}),
    };
  }
  return Object.keys(out).length ? out : undefined;
}

const sorted = <T>(m: Map<string, T>): Record<string, T> => Object.fromEntries([...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

interface OneTimeRead {
  machine: string;
  current(): boolean;
}

type Dispatch = { kind: 'queued'; consent?: OneTimeRead } | { kind: 'started'; owner: AbortController };
type StatusPoll = { kind: 'running'; at: number; owner: AbortController } | { kind: 'done'; at: number };
type HistoryLoad = { kind: 'unread' } | { kind: 'loading'; done: Promise<void> } | { kind: 'ready' };

export interface UsageDeps {
  offline?: boolean;
  pricing: PricingReader;
  settings: Pick<Settings, 'bool' | 'string' | 'number' | 'get'> & Partial<Pick<Settings, 'onChange'>>;
  limits(m: string, p: LimitsParams, signal: AbortSignal): Promise<Account[]>;
  cost: SpendDeps['cost'];
  /** The machines connected now, the local one first. */
  ready(): string[];
  /** Whether a machine is configured. */
  known(m: string): boolean;
  /** Whether a machine is actively disabled by the user. */
  disabled?(m: string): boolean;
  broadcast(s: Snapshot): void;
  log: Logger;
  store: UsageStore;
  now?: () => number;
  /** Tests replace the transport, leaving the status feed policy in force. */
  status?: FetchLike;
  /** Optional upper bound on scheduler sleep duration (tests). */
  tickMs?: number;
}

export class Usage {
  private readonly d: UsageDeps;
  readonly now: () => number;
  readonly spend: Spend;
  readonly history = new History();
  readonly accounts = new Map<string, Kept>();
  private readonly machines = new Map<string, MachineView>();
  private status = new Map<string, StatusPage>();
  /** The alerts fired in the last ALERT_KEEP. */
  private recent: Alert[] = [];
  /** ms; 0: never. */
  private updatedAt = 0;
  lastPoll = 0;
  private statusPoll?: StatusPoll;
  private lastWatch = 0;
  /** machine|terminal of the coding agents working. */
  readonly working = new Set<string>();
  // A manual refresh can be queued during another poll. Each takes its
  // own one-shot consents, including the ordinary refresh's empty set.
  private manual?: Map<string, OneTimeRead>;
  private active?: Map<string, Dispatch>;

  get polling(): boolean {
    return this.active !== undefined;
  }

  private retireMachine(id: string, removed = false) {
    this.manual?.delete(id);
    const dispatch = this.active?.get(id);
    if (!dispatch) return;
    // A machine reconnecting before dispatch can still answer an ordinary
    // poll. Its replacement cannot inherit one-time consent or a prior reply.
    if (!removed && dispatch.kind === 'queued') this.active?.set(id, { kind: 'queued' });
    else this.active?.delete(id);
    if (dispatch.kind === 'started') dispatch.owner.abort();
  }

  private retirePoll() {
    if (!this.active) return;
    const retired = [...this.active.values()];
    this.active.clear();
    for (const dispatch of retired) if (dispatch.kind === 'started') dispatch.owner.abort();
  }

  /** The machines connected, and those that connected since the last
   * poll, asked on their own immediately. */
  private readonly readyNow = new Set<string>();
  private readonly joined = new Set<string>();
  private readonly scheduler = new Wake();
  private readonly life = new AbortController();
  private readonly tasks = new Pending();
  private historyLoad: HistoryLoad = { kind: 'unread' };
  // A worker can request another merge between a removal and its save.
  private removed = new Set<string>();

  constructor(d: UsageDeps) {
    this.d = d;
    this.now = d.now ?? Date.now;
    this.spend = new Spend({
      cost: d.cost,
      ready: d.ready,
      known: d.known,
      disabled: d.disabled,
      options: () => this.options(),
      prices: () => this.prices(),
      pricingScope: () => d.pricing.scope(),
      store: d.store,
      now: this.now,
      life: this.life.signal,
    });
  }

  private sec(): number {
    return Math.floor(this.now() / 1000);
  }

  /** The providers on (["none"] for none), the Codex homes, and the
   * options of the machines' reads. */
  options(): { providers: string[]; codexHomes: string[]; claudeKeychain: boolean; kimiRefresh: boolean; antigravityCli: boolean } {
    const st = this.d.settings;
    const providers = PROVIDERS.filter((p) => st.bool(`usage.providers.${p}`));
    const homes = st.get('usage.codexHomes');
    return {
      providers: providers.length ? providers : ['none'],
      codexHomes: Array.isArray(homes) ? homes : [],
      claudeKeychain: st.bool('usage.claudeKeychain'),
      kimiRefresh: st.bool('usage.kimiRefresh'),
      antigravityCli: st.bool('usage.antigravityCli'),
    };
  }

  /** The active model pricing state from PricingService. */
  prices(): ActivePricing {
    return this.d.pricing.active();
  }

  private mode(): string {
    const m = this.d.settings.string('usage.refresh');
    return (REFRESH_MODES as readonly string[]).includes(m) ? m : 'adaptive';
  }

  private cadence(): Cadence {
    const min = (key: string, d: number) => {
      const n = this.d.settings.number(key);
      return n >= 1 ? Math.trunc(n) * 60_000 : d;
    };
    return {
      open: min('usage.refreshOpen', DEFAULT_CADENCE.open),
      working: min('usage.refreshWorking', DEFAULT_CADENCE.working),
      idle: min('usage.refreshIdle', DEFAULT_CADENCE.idle),
    };
  }

  private alertsOn(): boolean {
    return this.d.settings.bool('usage.alerts');
  }

  private isWatching(now = this.now()): boolean {
    return this.lastWatch > 0 && now - this.lastWatch < WATCH_FOR;
  }

  interval(now = this.now()): number {
    if (this.d.offline) return 0;
    return interval(this.mode(), this.isWatching(now), this.working.size > 0, this.cadence());
  }

  /** The open panel's GET ?watch=1. */
  watch(): void {
    this.lastWatch = this.now();
    this.scheduler.wake();
  }

  /** Notifies the scheduler that usage or plugin settings changed so it
   * recomputes its sleep deadline and pushes updated visibility/cadence to open pages. */
  settingsChanged(): void {
    this.spend.invalidate();
    if (this.updatedAt > 0) this.broadcast();
    this.scheduler.wake();
  }

  private pollAt(now: number): number {
    const gap = this.manual ? MIN_REFRESH_GAP : this.interval(now) || Infinity;
    if (!this.lastPoll && Number.isFinite(gap)) return 0;
    return this.lastPoll + gap;
  }

  due(): boolean {
    if (this.d.offline || this.life.signal.aborted || this.polling || !this.d.ready().length) return false;
    const now = this.now();
    return now >= this.pollAt(now);
  }

  /** Manual mode checks public status only on startup or explicit demand. */
  private statusAt(demand = false): number {
    if (!this.statusPoll) return 0;
    if (!demand && this.mode() === 'manual') return Infinity;
    return this.options().providers.some((p) => Object.hasOwn(STATUS_URLS, p)) ? this.statusPoll.at + STATUS_EVERY : Infinity;
  }

  nextWakeMs(now = this.now()): number | null {
    if (this.d.offline || this.life.signal.aborted) return null;
    let at = this.statusAt();
    if (!this.polling && this.d.ready().length) {
      if (this.joined.size && this.mode() !== 'manual') return 0;
      at = Math.min(at, this.pollAt(now));
    }
    return Number.isFinite(at) ? Math.max(0, at - now) : null;
  }

  refresh(agy?: OneTimeRead): number {
    if (this.d.offline || this.life.signal.aborted) throw new Fail('offline', 400);
    this.manual ??= new Map();
    if (agy) this.manual.set(agy.machine, agy);
    this.scheduler.wake();
    const now = this.now();
    return this.polling ? now + MIN_REFRESH_GAP : Math.max(now, this.pollAt(now));
  }

  /** A machine's state: one that connected wakes the scheduler immediately
   * (asked alone if after the first poll); one that went away takes its
   * agents along. */
  onMachine(st: { id: string; status: string }): void {
    if (st.status === 'ready') {
      const wasReady = this.readyNow.has(st.id);
      this.readyNow.add(st.id);
      if (!wasReady) {
        if ((this.lastPoll > 0 || this.polling) && !this.active?.has(st.id)) this.joined.add(st.id);
        this.scheduler.wake();
      }
      return;
    }
    this.retireMachine(st.id);
    this.readyNow.delete(st.id);
    this.joined.delete(st.id);
    this.dropAgents(st.id);
    if (st.status === 'disabled') {
      this.machines.set(st.id, { status: 'disabled', at: this.sec() });
      for (const a of this.accounts.values()) {
        if (!a.issues) continue;
        const left = a.issues.filter((i) => i.machine !== st.id);
        a.issues = left.length ? left : undefined;
      }
      this.spend.invalidate();
      if (this.updatedAt > 0) this.broadcast();
    }
  }

  /** An agent event: which coding agents work (the adaptive cadence). */
  onAgent(ev: { m: string; data: unknown }): void {
    const d = ev.data as { terminal?: unknown; agent_status?: unknown } | null;
    if (typeof d?.terminal !== 'string' || !d.terminal) return;
    const k = `${ev.m}|${d.terminal}`;
    const wasWorking = this.working.size > 0;
    if (d.agent_status === 'working') this.working.add(k);
    else this.working.delete(k);
    if (wasWorking !== this.working.size > 0) this.scheduler.wake();
  }

  private dropAgents(m: string): void {
    for (const k of this.working) if (k.startsWith(`${m}|`)) this.working.delete(k);
  }

  /** Drops what is kept of a removed machine (its last spend too). */
  async forget(m: string): Promise<void> {
    const costs = this.spend.forget(m);
    let saved: Promise<void> | undefined;
    let touched = this.machines.delete(m);
    this.retireMachine(m, true);
    this.readyNow.delete(m);
    this.joined.delete(m);
    this.dropAgents(m);
    for (const [k, a] of this.accounts) {
      if (!removeLocations(a, (id) => id === m)) continue;
      touched = true;
      if (!a.machines.length) this.accounts.delete(k);
    }
    if (this.d.store.file && (touched || this.historyLoad.kind !== 'ready')) {
      this.removed = new Set(this.removed).add(m);
      saved = this.save();
      this.track(saved);
    }
    if (touched) this.broadcast();
    await Promise.all([costs, saved]);
  }

  /** Runs the scheduler until signal ends. */
  async run(signal: AbortSignal): Promise<void> {
    const stop = () => this.life.abort();
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    const offSettings = this.d.settings.onChange?.((changes) => {
      if (!changes.some((c) => c.key.startsWith('usage.'))) return;
      const providers = changes.some((c) => c.key.startsWith('usage.providers.'));
      if (changes.some((c) => c.key === 'usage.providers.antigravity')) this.manual?.clear();
      if (
        providers ||
        changes.some((c) => ['usage.claudeKeychain', 'usage.antigravityCli', 'usage.kimiRefresh', 'usage.codexHomes'].includes(c.key))
      )
        this.retirePoll();
      if (providers) {
        if (this.statusPoll?.kind === 'running') this.statusPoll.owner.abort();
        const on = this.options().providers;
        for (const p of this.status.keys()) if (!on.includes(p)) this.status.delete(p);
      }
      this.settingsChanged();
    });
    try {
      if (this.d.store.file) await this.loadHistory();
      if (signal.aborted) return;
      for (const m of this.d.ready()) this.readyNow.add(m);
      while (!signal.aborted) {
        this.scheduler.clear();
        if (!this.d.offline) {
          const now = this.now();
          if (now >= this.statusAt(!!this.manual || this.isWatching(now))) this.track(this.pollStatus(signal));
          await this.pollDue(signal);
        }
        const wait = Math.min(this.nextWakeMs() ?? Infinity, this.d.tickMs ?? Infinity);
        await this.scheduler.until(Number.isFinite(wait) ? Math.min(wait, MAX_TIMEOUT_MS) : Infinity, signal, { unref: true });
      }
    } finally {
      signal.removeEventListener('abort', stop);
      offSettings?.();
      stop();
      this.manual = undefined;
      this.retirePoll();
      await Promise.all([this.tasks.idle(), this.spend.idle()]);
    }
  }

  private track(p: Promise<void>): void {
    this.tasks.track(p.catch((e: unknown) => this.d.log(`usage: ${(e as Error).message}`)));
  }

  /** Polls every machine when that is due, else the machines that
   * connected since the last poll. */
  async pollDue(signal: AbortSignal): Promise<void> {
    if (this.due()) return this.poll(signal);
    if (signal.aborted || this.polling || this.joined.size === 0 || this.mode() === 'manual') return;
    const ms = this.d.ready().filter((m) => this.joined.has(m));
    this.joined.clear();
    if (ms.length > 0) await this.poll(signal, ms);
  }

  /** Asks machines in turn: every connected one, or only those that joined
   * since the last poll, which skip the accounts read within the cadence
   * and leave the cadence as it was. */
  async poll(signal: AbortSignal, only?: string[]): Promise<void> {
    if (this.polling || this.d.offline || signal.aborted || this.life.signal.aborted) return;
    const ready = only ?? this.d.ready();
    if (!ready.length) return;
    const joined = only !== undefined;
    let now = this.now();
    const watching = this.isWatching(now);
    const showStart = this.updatedAt === 0 || !!this.manual || watching;
    const manual = joined ? undefined : this.manual;
    const force = !!manual;
    const active = new Map<string, Dispatch>(ready.map((id) => [id, { kind: 'queued', consent: manual?.get(id) }]));
    this.active = active;
    if (!joined) {
      this.manual = undefined;
      this.joined.clear();
    }
    const stop = AbortSignal.any([signal, this.life.signal]);
    try {
      const iv = this.interval();
      // Accounts a provider asked to wait for (Retry-After) are skipped
      // until then: by id on every machine, those without an id on theirs.
      // Machines that joined skip the accounts read within the cadence too.
      const skip = new Set<string>();
      const local = new Map<string, string[]>();
      for (const [k, a] of this.accounts) {
        const recent = joined && !!a.account.id && a.account.status === 'ok' && now - a.fetchedAt * 1000 < iv;
        if (!(a.notBefore > now) && !recent) continue;
        if (a.account.id) {
          skip.add(k);
          continue;
        }
        for (const m of ready) if (k === keyOf(a.account, m)) local.set(m, [...(local.get(m) ?? []), localSkip(a.account)]);
      }
      // An account known on several of the machines asked is read on one of
      // them: where it was last read well, else the first that had no issue
      // with it (else the first); the others skip it. A machine skipped
      // proves nothing about its issue, which the next ok answer elsewhere
      // clears: hence where it was last read, not the first without an
      // issue. One whose machine signed in to another account since is read
      // where it is next poll, when that machine is no longer its.
      const reads = new Map<string, Set<string>>();
      const askable = new Set(ready.filter((m) => !this.d.disabled?.(m)));
      for (const [k, a] of this.accounts) {
        if (!a.account.id || skip.has(k)) continue;
        const on = a.machines.filter((m) => askable.has(m));
        if (on.length < 2) continue;
        const troubled = new Set((a.issues ?? []).map((i) => i.machine));
        const well = (m: string | undefined) => m !== undefined && on.includes(m) && !troubled.has(m);
        const reader = (well(a.readOn) ? a.readOn : on.find(well)) ?? on[0]!;
        for (const m of on) if (m !== reader) reads.set(m, new Set([...(reads.get(m) ?? []), k]));
      }
      if (showStart) this.broadcast();

      const o = this.options();
      // Only query macOS Keychain for Claude Code credentials or invoke agy
      // when the user is actively watching Usage or requested a manual
      // refresh, so unattended startup/background polls never trigger a
      // Keychain authorization dialog or spawn agy.
      const allowClaudeKeychain = o.claudeKeychain && (watching || force);
      const claudeKeychainDeferred = o.claudeKeychain && !allowClaudeKeychain;
      const allowAntigravityCli = o.antigravityCli && (watching || force);
      type MachineOutcome =
        { kind: 'disabled'; at: number } | { kind: 'error'; code: string; at: number } | { kind: 'ok'; at: number; accounts: Account[] };

      const pollOne = async (m: string): Promise<MachineOutcome | undefined> => {
        const queued = active.get(m);
        if (queued?.kind !== 'queued' || stop.aborted) return;
        if (this.d.disabled?.(m)) return { kind: 'disabled', at: this.sec() };
        const owner = new AbortController();
        active.set(m, { kind: 'started', owner });
        const request = AbortSignal.any([stop, owner.signal]);
        // An agy read the user asked of this machine reads its Antigravity
        // account whatever reads it elsewhere.
        const consented = !!queued.consent?.current();
        const others = [...(reads.get(m) ?? [])].filter((k) => !(consented && k.startsWith('antigravity:')));
        const skips = [...new Set([...skip, ...others])];
        const params: LimitsParams = {
          providers: o.providers,
          codexHomes: o.codexHomes.length ? o.codexHomes : undefined,
          claudeKeychain: allowClaudeKeychain || undefined,
          skip: skips.length ? skips : undefined,
          skipLocal: local.get(m),
          kimiRefresh: o.kimiRefresh || undefined,
          antigravityCli: allowAntigravityCli || consented || undefined,
          watching: watching || undefined,
          ...(force ? { force: true } : {}),
        };
        let accounts: Account[];
        try {
          accounts = await waitForResult(this.d.limits(m, params, request), request);
        } catch (e) {
          if (request.aborted) return;
          return this.d.disabled?.(m) ? { kind: 'disabled', at: this.sec() } : { kind: 'error', code: codeOf(e), at: this.sec() };
        }
        if (request.aborted) return;
        if (this.d.disabled?.(m)) return { kind: 'disabled', at: this.sec() };
        for (const a of accounts) {
          if (a.id && (a.status === 'ok' || (a.retryAfter ?? 0) > 0)) skip.add(keyOf(a, m));
        }
        return { kind: 'ok', at: this.sec(), accounts };
      };

      // Poll the first enabled machine (local when present) first so its
      // account IDs populate skip, then poll remaining machines with bounded
      // concurrency so a slow or unreachable SSH host never stalls the rest.
      const primary = ready.find((m) => !this.d.disabled?.(m));
      const first = primary === undefined ? undefined : await pollOne(primary);
      const outcomes = await mapLimit(ready, POLL_CONCURRENCY, async (m) => (m === primary ? first : pollOne(m)));
      if (stop.aborted) return;

      const seen = new Map<string, string[]>();
      const results = new Map<string, MachineView>();
      // Providers definitively reported by each machine that answered ok:
      // any non-error account, or a missing status that is not a transient
      // absence (not_running / keychain). Used to evict switched-out accounts.
      const reportedProviders = new Map<string, Set<string>>();
      // fresh: the answers with something to show; named: every answer
      // that names its account (an id), skipped ones too.
      const fresh: [string, Account][] = [];
      const named: [string, Account][] = [];
      // Machines where a provider's program is not running (not_running):
      // its accounts there keep their last numbers and say why.
      const notRunning: [string, string, boolean][] = [];
      // Unnamed non-ok provider failures on machines that already host a named
      // account of that provider: attached as issues rather than spawning a
      // duplicate empty provider:@machine card.
      const unnamedIssues: [string, Account][] = [];
      for (let idx = 0; idx < ready.length; idx++) {
        const m = ready[idx]!;
        const outcome = outcomes[idx];
        if (!outcome || !active.has(m)) continue;
        if (outcome.kind === 'disabled') {
          results.set(m, { status: 'disabled', at: outcome.at });
          continue;
        }
        if (outcome.kind === 'error') {
          results.set(m, { status: 'error', code: outcome.code, at: outcome.at });
          continue;
        }
        const providers = summarizeProviders(outcome.accounts);
        results.set(m, { status: 'ok', at: outcome.at, ...(providers ? { providers } : {}) });
        const provs = new Set<string>();
        const ambiguous = new Set<string>();
        for (const a of outcome.accounts) {
          if (a.status === 'missing') {
            if (a.code === 'not_running') notRunning.push([m, a.provider, !!a.cli]);
            else if (a.code !== 'keychain' && !(a.provider === 'claude' && claudeKeychainDeferred && !a.code)) provs.add(a.provider);
            continue;
          }
          if (a.status === 'error' || (!a.id && (a.status === 'stale' || a.status === 'unauth' || a.status === 'skipped'))) {
            ambiguous.add(a.provider);
          } else {
            provs.add(a.provider);
          }
          if (
            !a.id &&
            !a.home &&
            !hasNumbers(a) &&
            !(a.retryAfter ?? 0) &&
            (a.status === 'error' || a.status === 'stale' || a.status === 'unauth') &&
            [...this.accounts.values()].some((ex) => !!ex.account.id && ex.account.provider === a.provider && ex.machines.includes(m))
          ) {
            unnamedIssues.push([m, a]);
            continue;
          }
          const k = keyOf(a, m);
          seen.set(k, [...(seen.get(k) ?? []), m]);
          if (a.id) named.push([m, a]);
          if (a.status === 'skipped') continue;
          fresh.push([m, a]);
        }
        for (const p of ambiguous) provs.delete(p);
        reportedProviders.set(m, provs);
      }

      if (!results.size) return;
      now = this.now();
      const nowSec = Math.floor(now / 1000);
      // Per account the best answer of this poll counts, whatever the
      // order the machines answered in; machines whose answer was not ok
      // are the account's issues (unless the machine is actively disabled).
      const best = new Map<string, [string, Account]>();
      const issues = new Map<string, Issue[]>();
      for (const [m, a] of fresh) {
        const k = keyOf(a, m);
        if (a.status !== 'ok' && !this.d.disabled?.(m))
          issues.set(k, [...(issues.get(k) ?? []), { machine: m, status: a.status, code: a.code }]);
        const b = best.get(k);
        if (!b || rank(a) < rank(b[1])) best.set(k, [m, a]);
      }
      const read = new Set<string>();
      const prev = new Map<string, Window[]>();
      for (const [k, [m, a]] of best) {
        const cur = this.accounts.get(k);
        if (cur) prev.set(k, cur.account.windows ?? []);
        this.merge(k, a, now);
        const kept = this.accounts.get(k)!;
        kept.issues = issues.get(k);
        if (a.status === 'ok') kept.readOn = m;
        read.add(k);
      }
      const upsertIssue = (a: Kept, issue: Issue) => {
        a.issues = [...(a.issues ?? []).filter((i) => i.machine !== issue.machine), issue];
      };
      for (const [m, provider, cli] of notRunning)
        for (const [k, a] of this.accounts) {
          if (read.has(k) || a.account.provider !== provider || !a.machines.includes(m)) continue;
          upsertIssue(a, { machine: m, status: 'missing', code: 'not_running', ...(cli ? { cli: true } : {}) });
        }
      for (const [m, ua] of unnamedIssues)
        for (const [k, a] of this.accounts) {
          if (a.account.provider !== ua.provider || !a.machines.includes(m)) continue;
          if (a.account.id && seen.get(k)?.includes(m)) continue;
          if (!this.d.disabled?.(m)) upsertIssue(a, { machine: m, status: ua.status, code: ua.code });
        }
      // An account seen lists the machines that saw it, and keeps those it
      // was seen on that did not answer this poll (or were not asked).
      for (const [k, ms] of seen) {
        const a = this.accounts.get(k);
        if (!a) continue;
        for (const m of a.machines) if (results.get(m)?.status !== 'ok' && !ms.includes(m)) ms.push(m);
        a.machines = ms;
        a.seenAt = nowSec;
        if (!read.has(k) && a.issues) {
          const left = a.issues.filter((i) => !ms.includes(i.machine) || results.get(i.machine)?.status !== 'ok');
          a.issues = left.length ? left : undefined;
        }
      }
      // A machine that names an account it reported without an id before
      // replaces that account at once, also when it was told to skip it.
      for (const [m, a] of named) {
        const stand = keyOf({ ...a, id: undefined }, m);
        if (!seen.has(stand)) this.accounts.delete(stand);
      }
      // A machine that answered ok and definitively reported a provider no
      // longer hosts any other account of that provider: remove it from
      // stale accounts immediately so account switches take effect at once.
      for (const [k, a] of this.accounts) {
        const changed = removeLocations(a, (m) => !!reportedProviders.get(m)?.has(a.account.provider) && !seen.get(k)?.includes(m));
        if (changed && !a.machines.length) this.accounts.delete(k);
      }
      // Surface machine-level RPC errors on accounts hosted on those machines
      // so a failing machine B is not masked when machine A succeeded.
      for (const a of this.accounts.values()) {
        for (const m of a.machines) {
          if (this.d.disabled?.(m)) continue;
          const res = results.get(m);
          if (res?.status === 'error') upsertIssue(a, { machine: m, status: 'error', code: res.code });
        }
      }
      for (const [k, a] of this.accounts) if (nowSec - a.seenAt > FORGET_AFTER) this.accounts.delete(k);
      for (const [m, v] of results) this.machines.set(m, v);
      if (!joined)
        for (const [m, v] of this.machines)
          if (!ready.includes(m)) this.machines.set(m, { status: this.d.disabled?.(m) ? 'disabled' : 'offline', at: v.at });
      this.history.record(this.accounts, read, nowSec);
      if (this.alertsOn()) {
        const ths = thresholds(this.listSetting('usage.thresholds'));
        this.recent.push(...fireAlerts(this.accounts, read, prev, this.history, ths, nowSec));
        this.recent = this.recent.filter((a) => nowSec - a.at <= ALERT_KEEP && this.accounts.has(a.key));
      }
      this.updatedAt = now;
      if (!joined) this.lastPoll = now;
      await this.save();
    } finally {
      this.active = undefined;
      if (!stop.aborted) this.broadcast();
    }
  }

  private listSetting(key: string): string[] {
    const v = this.d.settings.get(key);
    return Array.isArray(v) ? v : [];
  }

  /** Takes a machine's answer for an account: numbers when it has them,
   * else the last good numbers stay with the new status and code. */
  private merge(key: string, a: Account, now: number): void {
    let cur = this.accounts.get(key);
    if (!cur) this.accounts.set(key, (cur = { key, account: a, machines: [], fetchedAt: 0, seenAt: 0, notBefore: 0 }));
    if ((a.retryAfter ?? 0) > 0) cur.notBefore = now + a.retryAfter! * 1000;
    if (a.status === 'ok' || (hasNumbers(a) && (cur.fetchedAt === 0 || (a.asOf ?? 0) >= cur.fetchedAt))) {
      cur.account = a;
      cur.fetchedAt = a.asOf || Math.floor(now / 1000);
      return;
    }
    // Keep the numbers; take the identity and the status.
    const old = cur.account;
    cur.account = {
      ...a,
      windows: old.windows,
      credits: old.credits,
      balances: old.balances,
      available: old.available,
      email: a.email || old.email,
      plan: a.plan || old.plan,
      source: old.source,
      asOf: old.asOf,
    };
  }

  /** Computes why a kept account's numbers are stale at now (Unix seconds),
   * or undefined when fresh. */
  private staleReasonOf(a: Kept, now: number, staleAfter: number): StaleReason | undefined {
    const ws = a.account.windows ?? [];
    if (ws.some((w) => (w.resetsAt ?? 0) > 0 && w.resetsAt! <= now && (a.fetchedAt === 0 || a.fetchedAt < w.resetsAt!))) {
      return 'past_reset';
    }
    if (a.account.status !== 'ok') return undefined;
    if (this.d.offline) return 'unreachable';
    const enabledMachines = a.machines.filter((m) => !this.d.disabled?.(m) && this.machines.get(m)?.status !== 'disabled');
    if (this.updatedAt > 0 && enabledMachines.length > 0) {
      const issueMachines = new Set((a.issues ?? []).map((i) => i.machine));
      const allUnreachable = enabledMachines.every((m) => {
        const mv = this.machines.get(m);
        return mv?.status === 'offline' || mv?.status === 'error' || issueMachines.has(m);
      });
      if (allUnreachable) return 'unreachable';
    }
    if (a.fetchedAt > 0 && now - a.fetchedAt >= staleAfter) return 'outdated';
    return undefined;
  }

  /** The current state for the pages: the accounts of the providers on. */
  snapshot(): Snapshot {
    const on = this.options().providers;
    const ms = this.now();
    const now = Math.floor(ms / 1000);
    const iv = this.interval(ms);
    const staleAfter = Math.max(STALE_AFTER, iv > 0 ? Math.ceil((iv / 1000) * 2) : STALE_AFTER);
    const at = this.pollAt(ms);
    const nextAt = Number.isFinite(at) ? Math.floor(at / 1000) : undefined;
    const order = (p: string) => (PROVIDERS as readonly string[]).indexOf(p);
    const accounts = [...this.accounts.values()]
      .filter((a) => on.includes(a.account.provider))
      .sort((a, b) => order(a.account.provider) - order(b.account.provider) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map((a) => {
        const ws = a.account.windows ?? [];
        const ids = windowIDs(ws);
        const windows: WindowView[] = ws.map((w, i) => ({
          ...w,
          id: ids[i]!,
          pace: pace(w, this.history.first(a.key, ids[i]!, w, now), now),
        }));
        const staleReason = this.staleReasonOf(a, now, staleAfter);
        const base = keptJSON(a);
        const isStale = a.account.status === 'stale' || staleReason !== undefined;
        return {
          ...base,
          status: a.account.status === 'ok' && staleReason ? 'stale' : base.status,
          ...(isStale ? { stale: true } : {}),
          ...(staleReason ? { staleReason } : {}),
          windows,
        };
      });
    const machines = new Map<string, MachineView>();
    for (const [m, v] of this.machines) {
      if (!v.providers) {
        machines.set(m, v);
        continue;
      }
      const filtered = Object.fromEntries(Object.entries(v.providers).filter(([p]) => on.includes(p)));
      machines.set(m, Object.keys(filtered).length ? { ...v, providers: filtered } : { status: v.status, code: v.code, at: v.at });
    }
    const alerts = this.alertsOn()
      ? this.recent.filter((a) => now - a.at <= ALERT_KEEP && on.includes(a.provider) && this.accounts.has(a.key))
      : [];
    const prices = this.prices();
    return {
      offline: this.d.offline || undefined,
      ...(prices.enabled ? { priceVersion: prices.version, priceRevision: prices.revision } : {}),
      updatedAt: this.updatedAt ? Math.floor(this.updatedAt / 1000) : 0,
      refresh: this.mode(),
      interval: Math.floor(iv / 1000),
      nextAt: nextAt || undefined,
      polling: this.polling,
      accounts,
      machines: sorted(machines),
      status: sorted(this.status),
      alerts: alerts.length ? alerts : undefined,
    };
  }

  broadcast(): void {
    if (!this.life.signal.aborted) this.d.broadcast(this.snapshot());
  }

  /** The last good observation survives an unusable answer. Providers
   * without a feed expose just their public link. */
  private async statusOf(provider: string, url: string, signal: AbortSignal): Promise<StatusPage> {
    if (!Object.hasOwn(STATUS_URLS, provider)) return { url };
    try {
      const [bytes] = await publicMetadata(
        { purpose: 'provider-status', provider },
        { offline: this.d.offline, signal, fetch: this.d.status },
      );
      const value: unknown = JSON.parse(responseText(bytes!));
      const observation = statusObservation(provider, value);
      if (observation) return { ...observation, url, at: this.sec() };
    } catch {
      // No new observation.
    }
    return this.status.get(provider) ?? { url };
  }

  async pollStatus(signal: AbortSignal): Promise<void> {
    if (this.d.offline || signal.aborted || this.life.signal.aborted) return;
    const previous = this.statusPoll;
    const poll: StatusPoll = { kind: 'running', at: this.now(), owner: new AbortController() };
    this.statusPoll = poll;
    if (previous?.kind === 'running') previous.owner.abort();
    const stop = AbortSignal.any([signal, poll.owner.signal, this.life.signal]);
    const on = this.options().providers;
    const pages = await Promise.all(
      Object.entries(STATUS_PAGES)
        .filter(([provider]) => on.includes(provider))
        .map(async ([provider, url]) => [provider, await this.statusOf(provider, url, stop)] as const),
    );
    if (this.statusPoll !== poll) return;
    this.statusPoll = { kind: 'done', at: poll.at };
    if (stop.aborted) return;
    const visible = this.options().providers;
    this.status = new Map(pages.filter(([provider]) => visible.includes(provider)));
    this.broadcast();
  }

  /** The snapshot's ETag: of its poll-driven state, without the drift of
   * the paces from second to second, so the open panel's heartbeat gets
   * 304 between polls. */
  static etag(s: Snapshot): string {
    const accounts = s.accounts.map((a) => {
      const v = a as { windows: WindowView[] };
      return { ...v, windows: v.windows.map((w) => (w.pace ? { ...w, pace: { beforeReset: w.pace.beforeReset } } : w)) };
    });
    return jsonETag('u', { ...s, accounts });
  }

  /** Reads the history once. A failed read leaves the previous rows protected
   * until a later read succeeds, including across a worker restart. */
  async loadHistory(): Promise<void> {
    const source = this.historyLoad;
    if (source.kind === 'ready' || this.life.signal.aborted) return;
    if (source.kind === 'loading') return source.done;
    if (!this.d.store.file) {
      this.historyLoad = { kind: 'ready' };
      return;
    }
    // Publish the shared read before invoking a synchronous store.
    const done = Promise.resolve().then(async () => {
      const { signal } = this.life;
      try {
        if (signal.aborted) return;
        const result = await waitForResult(Promise.resolve(this.d.store.readHistory()), signal);
        if (!result || signal.aborted) return;
        const now = this.sec();
        this.history.merge(result.stored.history);
        this.history.prune(now);
        for (const a of result.stored.accounts) {
          if (!a.key || now - a.seenAt > FORGET_AFTER || this.accounts.has(a.key)) continue;
          if (this.removed.size && removeLocations(a, (id) => this.removed.has(id)) && !a.machines.length) continue;
          this.accounts.set(a.key, a);
        }
        this.historyLoad = { kind: 'ready' };
      } catch (error) {
        if (!signal.aborted) this.d.log(`usage: ${(error as Error).message}`);
      } finally {
        if (this.historyLoad.kind === 'loading') this.historyLoad = source;
      }
    });
    this.historyLoad = { kind: 'loading', done };
    return done;
  }

  async save(): Promise<void> {
    if (!this.d.store.file) return;
    // A worker that lost the original snapshot can request one fresh merge.
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.loadHistory();
      const source = this.historyLoad;
      if (source.kind !== 'ready' || this.life.signal.aborted) return;
      const removed = this.removed;
      const result = await this.d.store.writeHistory(this.history, this.accounts.values());
      if (result === 'saved' && this.removed === removed) removed.clear();
      if (result !== 'reload') return;
      if (this.historyLoad === source) this.historyLoad = { kind: 'unread' };
    }
  }
}
