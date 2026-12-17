// The spend: GET /api/p/usage/cost asks the connected machines in parallel
// for their logs' cost of the last days, merges their rows and quarters of
// an hour, and serves the report for a minute per range, time zone,
// providers, Codex homes and prices. A machine runs one scan at a time;
// requests for the same range share it, and the scan is bounded by its
// own time limit, not by the request that started it. The hub keeps each
// machine's last reports with their ETags (also in its database), so that
// an unchanged machine answers notModified without its rows, and a
// disabled or offline machine's last report stays in the total until the
// machine is removed.
import type { UserPrice } from '../../pricing/shared/index.ts';
import type { VerifiedPricing } from '../../pricing/shared/signed.ts';
import { createHash } from 'node:crypto';
import { waitForResult } from '../../../backend/shared/lib/wait.ts';
import { Fail } from '../../../backend/kernel/fail.ts';
import { costReport, COST_MS, type CostParams, type CostReport, type CostRow, type CostSlot } from '../protocol.ts';
import type { UsageStore } from './store.ts';

/** How long a report is served again, in ms. */
export const COST_FRESH = 60_000;
/** How many reports (days|tz|…) are kept. */
const COST_KEEP = 4;
/** How many machines' reports are kept. */
const MACHINE_COST_KEEP = 64;
/** How far back the quarters of an hour go: past the start of a week's
 * window, in seconds. */
const RECENT_SPAN = 8 * 86_400;
/** Reporting periods are a product convention independent of price updates. */
export const WEEK_HOURS = 168;
export const MONTH_HOURS = 750;

/** How a machine's scan went. */
export interface MachineCost {
  prefixConflicts?: number;
  priceVersion?: string;
  error?: string;
  files: number;
  retries?: number;
  unpriced?: string[];
  failed?: string[];
  /** True when the host is actively disabled by the user (cached data is
   * kept without emitting read errors). */
  disabled?: boolean;
}

/** GET /api/p/usage/cost. */
export interface Report {
  priceVersion?: string;
  priceRevision?: string;
  generatedAt: number;
  days: number;
  tzOffset: number;
  since: number;
  weekHours: number;
  monthHours: number;
  machines: Record<string, MachineCost>;
  rows: (CostRow & { machine: string })[];
  recentSince: number;
  recent: (CostSlot & { machine: string })[];
}

/** A machine's last report for a cost key, as kept in memory and (with at
 * as an RFC 3339 time) in usage_machine_costs. */
interface Entry {
  machine: string;
  tzOffset: number;
  since: number;
  codexHomes?: string[];
  priceKey?: string;
  etag: string;
  rep: CostReport;
  /** ms */
  at: number;
}

export type EffectivePricing =
  | {
      readonly enabled: false;
      readonly key: 'disabled';
      readonly version: '';
      readonly revision: '';
      readonly own?: undefined;
      readonly selected?: undefined;
    }
  | {
      readonly enabled: true;
      readonly own?: Readonly<Record<string, UserPrice>>;
      readonly key: string;
      readonly selected?: VerifiedPricing;
      readonly version: string;
      readonly revision: string;
    };

/** What the spend uses of the feature. */
export interface SpendDeps {
  cost(m: string, p: CostParams, signal: AbortSignal, selected?: VerifiedPricing): Promise<CostReport>;
  /** The machines connected now. */
  ready(): string[];
  /** Whether a machine is still configured (a removed one's report goes). */
  known(m: string): boolean;
  /** Whether a machine is actively disabled by the user. */
  disabled?(m: string): boolean;
  /** The providers on and the Codex homes. */
  options(): { providers: string[]; codexHomes: string[] };
  /** Effective pricing state and the cache key that tells versions/overrides apart. */
  prices(): EffectivePricing;
  store: UsageStore;
  now(): number;
  /** Ends the scans when the hub stops. */
  life: AbortSignal;
}

// The table version alone cannot identify estimates made with local rates.
export const priceRevision = (key: string) => createHash('sha256').update(key).digest('hex');

export const jsonETag = (prefix: string, v: unknown) =>
  `"${prefix}-${createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16)}"`;

/** The error code of a failed call: the agent's, else failed. */
export const codeOf = (e: unknown) => (e instanceof Fail ? e.code : 'failed');

const sameList = (a: readonly string[] = [], b: readonly string[] = []) => a.length === b.length && a.every((x, i) => x === b[i]);
const sortedKeys = <T>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
const cmp = (a: string | number, b: string | number) => (a < b ? -1 : a > b ? 1 : 0);

/** The day of t (Unix seconds) at tz minutes east of UTC. */
const dayOf = (t: number, tz: number) => new Date((t + tz * 60) * 1000).toISOString().slice(0, 10);

/** r narrowed to params: its days from params' since, its providers. */
function filtered(r: CostReport, params: CostParams): CostReport {
  const want = (p: string) => !params.providers?.length || params.providers.includes(p);
  const since = dayOf(params.since, params.tzOffset ?? 0);
  const rows = r.rows.filter((row) => row.day >= since && want(row.provider));
  const unpriced = [...new Set(rows.filter((row) => !row.priced).map((row) => `${row.provider}/${row.model}`))].sort();
  const recent = (r.recent ?? []).filter((s) => s.at >= (params.recentSince ?? 0) && want(s.provider));
  const failed = (r.failed ?? []).filter((f) => want(f.split(':')[0]!));
  return {
    since: params.since,
    priceVersion: r.priceVersion,
    rows,
    recent: recent.length ? recent : undefined,
    failed: failed.length ? failed : undefined,
    retries: r.retries,
    unpriced: unpriced.length ? unpriced : undefined,
    files: r.files,
    etag: undefined,
    notModified: undefined,
  };
}

export class Spend {
  private readonly d: SpendDeps;
  private readonly cache = new Map<string, { at: number; rep: Report; etag: string }>();
  private readonly entries = new Map<string, Entry>();
  private loaded = false;
  private loading?: Promise<void>;
  private readonly forgottenDuringLoad = new Set<string>();
  // A disabled machine retains its last scan. Removing it ends the lifetime
  // even when the next configured machine reuses the same id.
  private readonly owners = new Map<string, AbortController>();
  private readOnly = false;
  /** Bumped on invalidate()/forget() so an in-flight report() cannot write
   * stale pre-invalidation state back into this.cache after finishing. */
  private epoch = 0;
  /** The scans under way, by machine. */
  readonly flights = new Map<string, { key: string; done: Promise<CostReport> }>();

  constructor(d: SpendDeps) {
    this.d = d;
  }

  /** The report of the last days (the user's: tz minutes east of UTC) and
   * its ETag. A request that gives up (signal) gets what arrived by then,
   * which is not served to others. */
  async report(days: number, tz: number, signal: AbortSignal): Promise<{ rep: Report; etag: string }> {
    await this.load();
    const ep = this.epoch;
    const prices = this.d.prices();
    const o = this.d.options();
    const key = [days, tz, [...o.providers].sort().join(','), [...o.codexHomes].sort().join('\0'), prices.key].join('|');
    const now = this.d.now();
    const hit = this.cache.get(key);
    if (hit && now - hit.at < COST_FRESH) return hit;
    const ready = this.d.ready();
    const targets = ready.map((m) => {
      const owner = this.owners.get(m) ?? new AbortController();
      this.owners.set(m, owner);
      return { m, lifetime: owner.signal };
    });
    // From the start of the user's day days-1 days ago.
    const localDay = Math.floor((now / 1000 + tz * 60) / 86_400);
    const since = (localDay - (days - 1)) * 86_400 - tz * 60;
    let recentSince = Math.floor(now / 1000) - RECENT_SPAN;
    recentSince -= recentSince % 86_400;
    const params: CostParams = {
      since,
      tzOffset: tz || undefined,
      codexHomes: o.codexHomes.length ? o.codexHomes : undefined,
      providers: o.providers.length ? o.providers : undefined,
      ...(prices.enabled ? { prices: prices.own ? { ...prices.own } : undefined } : { pricingDisabled: true }),
      recentSince,
    };
    const rep: Report = {
      ...(prices.enabled ? { priceVersion: prices.version, priceRevision: prices.revision } : {}),
      generatedAt: Math.floor(now / 1000),
      days,
      tzOffset: tz,
      since,
      weekHours: WEEK_HOURS,
      monthHours: MONTH_HOURS,
      machines: {},
      rows: [],
      recentSince,
      recent: [],
    };
    const isDisabled = (m: string) => this.d.disabled?.(m) === true;
    const add = (m: string, r: CostReport, disabled = false) => {
      rep.machines[m] = disabled
        ? { files: r.files, retries: r.retries, unpriced: r.unpriced, disabled: true }
        : { files: r.files, retries: r.retries, unpriced: r.unpriced, failed: r.failed };
      if (r.priceVersion) rep.machines[m]!.priceVersion = r.priceVersion;
      // Count once per provider/model on this node across projects and days.
      // A legacy response without provenance cannot prove a zero count.
      if (!disabled && !params.pricingDisabled && !r.failed?.length && r.rows.length && r.rows.every((row) => row.priceBasis?.length))
        rep.machines[m]!.prefixConflicts = new Set(
          r.rows.filter((row) => !row.priced && row.priceBasis?.includes('prefix-conflict')).map((row) => row.provider + '/' + row.model),
        ).size;
      for (const row of r.rows) rep.rows.push({ ...row, machine: m });
      for (const s of r.recent ?? []) rep.recent.push({ ...s, machine: m });
    };
    // A machine can be forgotten after its own scan completed while
    // another machine is still running. Assemble only after all settle.
    const selected = prices.enabled ? prices.selected : undefined;
    const scans = await Promise.allSettled(
      targets.map(({ m, lifetime }) => this.machine(m, key, params, prices.key, signal, lifetime, selected)),
    );
    for (const [i, result] of scans.entries()) {
      const { m, lifetime } = targets[i]!;
      if (lifetime.aborted) continue;
      if (result.status === 'fulfilled') add(m, result.value, isDisabled(m));
      else if (isDisabled(m)) {
        const r = this.cached(m, key, params, prices.key);
        if (r) add(m, r, true);
        else rep.machines[m] = { files: 0, disabled: true };
      } else {
        rep.machines[m] = { error: codeOf(result.reason), files: 0 };
      }
    }
    // The last reports of the machines not connected (disabled, offline),
    // without asking them.
    const others = [...new Set([...this.entries.values()].map((e) => e.machine))]
      .filter((m) => m && !ready.includes(m) && this.d.known(m))
      .sort();
    for (const m of others) {
      const r = this.cached(m, key, params, prices.key);
      if (r) add(m, r, isDisabled(m));
    }
    rep.machines = sortedKeys(rep.machines);
    rep.rows.sort(
      (a, b) =>
        cmp(a.machine, b.machine) ||
        cmp(a.day, b.day) ||
        cmp(a.provider, b.provider) ||
        cmp(a.model, b.model) ||
        cmp(a.project ?? '', b.project ?? ''),
    );
    rep.recent.sort((a, b) => cmp(a.machine, b.machine) || a.at - b.at || cmp(a.provider, b.provider));
    const out = { rep, etag: jsonETag('c', { ...rep, generatedAt: 0 }) };
    if (signal.aborted || this.epoch !== ep) return out;
    // Fresh from when the scans ended, however long they took.
    this.cache.set(key, { at: this.d.now(), ...out });
    while (this.cache.size > COST_KEEP) {
      const oldest = [...this.cache].reduce((a, b) => (b[1].at < a[1].at ? b : a))[0];
      this.cache.delete(oldest);
    }
    return out;
  }

  /** Machine m's report for key: a scan of the same key under way is
   * shared, one of another is waited for. With a report of its own for
   * key, the machine is asked with its ETag and may answer notModified. */
  private async machine(
    m: string,
    key: string,
    params: CostParams,
    priceKey: string,
    signal: AbortSignal,
    lifetime: AbortSignal,
    selected?: VerifiedPricing,
  ): Promise<CostReport> {
    const waiting = AbortSignal.any([signal, lifetime, this.d.life]);
    for (;;) {
      waiting.throwIfAborted();
      let flight = this.flights.get(m);
      if (!flight) {
        // Register the scan before invoking code that might synchronously
        // remove the machine or start a second request.
        const done = Promise.resolve()
          .then(() => this.scan(m, key, params, priceKey, lifetime, selected))
          .finally(() => {
            if (this.flights.get(m)?.done === done) this.flights.delete(m);
          });
        flight = { key, done };
        this.flights.set(m, flight);
      }
      // The first reader can leave just like a later reader. The scan
      // has its own deadline and can still populate another reader's report.
      if (flight.key === key) return waitForResult(flight.done, waiting);
      await waitForResult(
        flight.done.catch(() => undefined),
        waiting,
      );
    }
  }

  private async scan(
    m: string,
    key: string,
    params: CostParams,
    priceKey: string,
    lifetime: AbortSignal,
    selected?: VerifiedPricing,
  ): Promise<CostReport> {
    const signal = AbortSignal.any([AbortSignal.timeout(COST_MS), this.d.life, lifetime]);
    signal.throwIfAborted();
    const mcKey = `${m}|${key}`;
    const prev = this.entries.get(mcKey);
    const req = { ...params, ifNoneMatch: prev?.etag || undefined };
    const got = await waitForResult(this.d.cost(m, req, signal, selected), signal);
    signal.throwIfAborted();
    const rep = got.notModified && prev ? prev.rep : got;
    if (params.pricingDisabled) {
      if (rep.priceVersion || rep.rows.some((r) => r.priced || r.cost) || rep.recent?.some((s) => s.priced || s.cost)) {
        rep.rows = rep.rows.map((row) => ({ ...row, priceBasis: undefined, cost: 0, priced: false }));
        rep.recent = rep.recent?.map((slot) => ({ ...slot, cost: 0, priced: false }));
        rep.unpriced = rep.rows.length ? [...new Set(rep.rows.map((row) => row.provider + '/' + row.model))].sort() : undefined;
        rep.priceVersion = undefined;
      }
    } else if (selected && rep.priceVersion !== selected.snapshot.version) {
      rep.rows = rep.rows.map((row) => ({ ...row, priceBasis: undefined, cost: 0, priced: false }));
      rep.recent = rep.recent?.map((slot) => ({ ...slot, cost: 0, priced: false }));
      rep.unpriced = [...new Set(rep.rows.map((row) => row.provider + '/' + row.model))].sort();
      rep.etag = undefined;
    }
    const entry: Entry = {
      machine: m,
      tzOffset: params.tzOffset ?? 0,
      since: params.since,
      codexHomes: params.codexHomes,
      priceKey: priceKey || undefined,
      etag: rep.etag ?? '',
      rep,
      at: this.d.now(),
    };
    this.entries.set(mcKey, entry);
    const evicted: string[] = [];
    while (this.entries.size > MACHINE_COST_KEEP) {
      const k = this.evictable();
      this.entries.delete(k);
      evicted.push(k);
    }
    if ((!got.notModified || !prev) && !this.readOnly) await this.d.store.saveMachineCost(mcKey, m, entryJSON(entry), evicted);
    return rep;
  }

  /** The oldest entry, of a machine with several if there is one: a
   * disabled machine's only report is kept. */
  private evictable(): string {
    const count = new Map<string, number>();
    for (const e of this.entries.values()) count.set(e.machine, (count.get(e.machine) ?? 0) + 1);
    const oldest = (multi: boolean) =>
      [...this.entries]
        .filter(([, e]) => !multi || count.get(e.machine)! > 1)
        .reduce<[string, Entry] | undefined>((a, b) => (!a || b[1].at < a[1].at ? b : a), undefined)?.[0];
    return oldest(true) ?? oldest(false)!;
  }

  /** Machine m's kept report for key, or its best match narrowed to
   * params. */
  private cached(m: string, key: string, params: CostParams, priceKey: string): CostReport | undefined {
    const exact = this.entries.get(`${m}|${key}`);
    if (exact) return exact.rep;
    let best: Entry | undefined;
    let bestScore = -1;
    for (const e of this.entries.values()) {
      if (e.machine !== m) continue;
      const score =
        (e.tzOffset === (params.tzOffset ?? 0) ? 8 : 0) +
        (e.since <= params.since ? 4 : 0) +
        ((e.priceKey ?? '') === priceKey ? 2 : 0) +
        (sameList(e.codexHomes, params.codexHomes) ? 1 : 0);
      if (!best || score > bestScore || (score === bestScore && (e.at > best.at || (e.at === best.at && e.since < best.since)))) {
        best = e;
        bestScore = score;
      }
    }
    if (!best) return;
    const report = filtered(best.rep, params);
    if (params.pricingDisabled || (best.priceKey ?? '') !== priceKey) {
      // Only aggregates remain offline. Retain activity without attributing
      // yesterday's prices to the new snapshot, the user's overrides, or disabled pricing.
      report.rows = report.rows.map((row) => ({ ...row, priceBasis: undefined, cost: 0, priced: false }));
      report.recent = report.recent?.map((slot) => ({ ...slot, cost: 0, priced: false }));
      report.unpriced = report.rows.length ? [...new Set(report.rows.map((row) => row.provider + '/' + row.model))].sort() : undefined;
      if (params.pricingDisabled) report.priceVersion = undefined;
    }
    return report;
  }

  /** Reads the kept reports once (newer ones of memory stay). */
  private async load(): Promise<void> {
    if (this.loaded || !this.d.store.file) {
      this.loaded = true;
      return;
    }
    this.loading ??= Promise.resolve(this.d.store.readMachineCosts())
      .then((r) => {
        if (!r) return;
        for (const [k, raw] of r.entries) {
          const e = entryOf(raw);
          const cur = this.entries.get(k);
          if (e && !this.forgottenDuringLoad.has(e.machine) && this.d.known(e.machine) && (!cur || e.at > cur.at)) this.entries.set(k, e);
        }
        this.readOnly = !r.writable;
        this.loaded = true;
      })
      .finally(() => {
        this.loading = undefined;
        this.forgottenDuringLoad.clear();
      });
    await this.loading;
  }

  /** Invalidates cached assembled reports (e.g. when a host is disabled). */
  invalidate(): void {
    this.epoch++;
    this.cache.clear();
  }

  /** Drops what is kept of a removed machine. */
  forget(m: string): void {
    for (const [k, e] of this.entries) if (e.machine === m) this.entries.delete(k);
    this.invalidate();
    if (this.loading) this.forgottenDuringLoad.add(m);
    const owner = this.owners.get(m);
    this.owners.delete(m);
    this.flights.delete(m);
    if (!this.readOnly) void this.d.store.deleteMachineCosts(m);
    owner?.abort();
  }
}

const entryJSON = (e: Entry) => ({ ...e, at: new Date(e.at).toISOString() });

function entryOf(raw: unknown): Entry | undefined {
  const o = raw as Partial<Record<keyof Entry, unknown>> | null;
  if (!o || typeof o.machine !== 'string' || !o.machine) return undefined;
  const rep = costReport.safeParse(o.rep);
  const at = typeof o.at === 'string' ? Date.parse(o.at) : NaN;
  if (!rep.success || Number.isNaN(at)) return undefined;
  const list = (v: unknown) => (Array.isArray(v) && v.every((x) => typeof x === 'string') && v.length ? v : undefined);
  return {
    machine: o.machine,
    tzOffset: typeof o.tzOffset === 'number' ? o.tzOffset : 0,
    since: typeof o.since === 'number' ? o.since : 0,
    codexHomes: list(o.codexHomes),
    priceKey: typeof o.priceKey === 'string' && o.priceKey ? o.priceKey : undefined,
    etag: typeof o.etag === 'string' ? o.etag : '',
    rep: rep.data,
    at,
  };
}
