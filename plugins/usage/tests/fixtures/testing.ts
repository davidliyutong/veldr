import { fixturePricing } from '../../../../backend/shared/testdata/pricing.ts';
// Helpers of the feature's tests, never used by the product: a scheduler
// over machines whose agents answer what a test gives them, at a clock of
// the test's, with its settings and database in a temporary directory.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { Settings } from '../../../../backend/kernel/config/settings/index.ts';
import { quoteAiCost, type ActivePricing, type PricingService } from '../../../pricing/hub/index.ts';
import { parsePrices, pricingKey, type UserPrice } from '../../../pricing/shared/index.ts';
import type { PricingSnapshot } from '../../../pricing/shared/index.ts';
import { account, costReport, window, type Account, type CostParams, type CostReport, type LimitsParams } from '../../protocol.ts';
import { settings } from '../../hub/settings.ts';
import { hubDBFile, Store } from '../../hub/store.ts';
import { Usage, type Snapshot, type UsageDeps } from '../../hub/usage.ts';

const dirs: string[] = [];

/** A new temporary directory, removed by removeTempDirs. */
export function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'tu-'));
  dirs.push(d);
  return d;
}

export function removeTempDirs(): void {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
/** The tests' clock starts here (Unix seconds). */
export const T0 = 1_800_000_000;

/** An account as an agent's answer decodes. */
export const acc = (a: Record<string, unknown>): Account => account.parse(a);
export const win = (kind: string, usedPct: number, resetsAt = 0, windowSec = 0, label = '') =>
  window.parse({ kind, label, usedPct, resetsAt, windowSec });
export const report = (r: Record<string, unknown>): CostReport => costReport.parse(r);

/** What the machines' agents answer. */
export interface Fakes {
  limits: (m: string, p: LimitsParams) => Account[] | Promise<Account[]>;
  cost: (m: string, p: CostParams, signal: AbortSignal) => CostReport | Promise<CostReport>;
  status: NonNullable<UsageDeps['status']>;
}

/** An account of the snapshot. */
export interface View {
  key: string;
  provider: string;
  status: string;
  code?: string;
  plan?: string;
  machines: string[];
  fetchedAt?: number;
  stale?: boolean;
  staleReason?: string;
  issues?: { machine: string; status: string; code?: string }[];
  windows: { id: string; usedPct: number; pace?: { expectedPct: number; exhaustsAt?: number; beforeReset?: boolean } }[];
}

export const find = (s: { accounts: View[] }, key: string) => s.accounts.find((a) => a.key === key);

/** A mutable PricingService stub for unit tests (enabled/disabled, custom
 * lines, or a normalized snapshot). */
export function fakePricing(
  initial: { enabled?: boolean; own?: Record<string, UserPrice>; selected?: PricingSnapshot } = {},
): PricingService & {
  state: { enabled: boolean; own?: Record<string, UserPrice>; selected?: PricingSnapshot };
  setLines(lines: readonly string[]): void;
  notify(): void;
} {
  const listeners = new Set<() => void>();
  const state = {
    enabled: initial.enabled ?? true,
    own: initial.own,
    selected: initial.selected,
  };
  const notify = () => {
    for (const fn of [...listeners]) fn();
  };
  const active = (): ActivePricing => {
    if (!state.enabled) return { enabled: false, key: 'disabled', version: '', revision: '' };
    const snapshot = state.selected ?? fixturePricing;
    const { key, revision } = pricingKey(snapshot, state.own);
    return {
      enabled: true,
      snapshot,

      ...(state.own ? { own: state.own } : {}),
      key,
      version: snapshot.version,
      revision,
    };
  };
  return {
    state,
    setLines(lines: readonly string[]) {
      const parsed = parsePrices(lines);
      state.own = Object.keys(parsed).length ? parsed : undefined;
      notify();
    },
    notify,
    scope: () => '00000000-0000-4000-8000-000000000001',
    enabled: () => state.enabled,
    active,
    aiCost: (provider, model, inputTokens, outputTokens) => quoteAiCost(active(), provider, model, inputTokens, outputTokens),
    onChanged(fn: () => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

/** A scheduler of the machines ready (env.ready) whose agents answer with
 * f, its settings file in dir, at a clock that starts at T0. */
export function testUsage(
  o: {
    offline?: boolean;
    pricing?: PricingService;
    ready?: string[];
    disabled?: string[];
    dir?: string;
    known?: string[];
    now?: number;
  } = {},
) {
  const dir = o.dir ?? tempDir();
  const st = new Settings(join(dir, 'settings-dev.json'), { modules: [settings] });
  const clock = { now: o.now ?? T0 * 1000 };
  const sent: Snapshot[] = [];
  const f: Fakes = {
    limits: () => [],
    cost: () => report({}),
    status: () => Promise.reject(new Error('no status pages in tests')),
  };
  const env = { ready: o.ready ?? ['local'], disabled: o.disabled ?? [] };
  const u = new Usage({
    settings: st,
    pricing: o.pricing ?? fakePricing(),
    limits: async (m, p) => f.limits(m, p),
    cost: async (m, p, signal, snapshot) => ({ priceVersion: snapshot?.version, ...(await f.cost(m, p, signal)) }),
    ready: () => env.ready,
    known: (m) => (o.known ?? env.ready).includes(m),
    disabled: (m) => env.disabled.includes(m),
    enabled: () => true,
    offline: o.offline,
    broadcast: (s) => void sent.push(s),
    log: discard,
    store: new Store(hubDBFile(st.path), discard),
    now: () => clock.now,
    status: (url, init) => f.status(url, init),
  });
  const signal = new AbortController().signal;
  return {
    u,
    st,
    f,
    env,
    clock,
    sent,
    dir,
    sec: () => Math.floor(clock.now / 1000),
    poll: () => u.poll(signal),
    snap: () => u.snapshot() as Snapshot & { accounts: View[] },
    report: (days: number, tz: number, s = signal) => u.spend.report(days, tz, s),
  };
}
