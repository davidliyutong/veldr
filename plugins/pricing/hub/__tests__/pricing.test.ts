import { active, unpriced } from '../contract.ts';
import { extended } from '../../../../backend/shared/testdata/extended.ts';
import { afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { catalogModules } from '../../../../backend/kernel/config/registry.ts';
import { Settings } from '../../../../backend/kernel/config/settings/index.ts';
import { createHub } from '../../../../backend/kernel/hub.ts';
import { Guard } from '../../../../backend/kernel/http/guard.ts';
import {
  waitFor,
  checkGuarded,
  localSpec,
  memoryAudit,
  running,
  TEST_HOST,
  TEST_ORIGIN,
  testMachines,
  testPeer,
  type TestHub,
} from '../../../../backend/kernel/testing.ts';
import { pricingPlugin, type PricingOptions } from '../index.ts';
import { PricingStore } from '../store.ts';
import { PriceUpdates } from '../updates.ts';
import { liteLLMPricing } from '../litellm.ts';
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function makePricingHub(
  o: {
    pricing?: PricingOptions;
    settings?: Record<string, string | boolean | string[]>;
  } = {},
) {
  const settingsPath = join(tempDir('pricing-hub-'), 'settings.json');
  const pricing = pricingPlugin({ offline: false, ...o.pricing });
  const features = [pricing];
  const catalog = catalogModules(features);
  const settingsStore = new Settings(settingsPath, { catalog });
  settingsStore.load();
  for (const [k, v] of Object.entries(o.settings ?? {})) {
    settingsStore.set(k, '', v);
  }
  const audit = memoryAudit();
  const machines = testMachines([localSpec()]);
  const hub = createHub({
    guard: new Guard(),
    audit: audit.audit,
    logger: discard,
    machines,
    settings: settingsStore,
    catalog: features,
  });
  await hub.ready;
  const stop = running(hub);
  cleanups.push(stop);

  const req = (path: string, init: RequestInit = {}) =>
    hub.fetch(new Request(`${TEST_ORIGIN}${path}`, { ...init, headers: { Origin: TEST_ORIGIN, ...init.headers } }), testPeer());

  const testHub: TestHub = {
    hub,
    settings: settingsStore,
    audit,
    request: (method, path, r = {}) => {
      const host = r.host ?? TEST_HOST;
      const headers = new Headers(r.headers);
      headers.set('Host', host);
      if (r.origin !== undefined) headers.set('Origin', r.origin);
      const body = r.body !== undefined ? (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)) : undefined;
      if (body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
      return hub.fetch(new Request(`https://${host}${path}`, { method, headers, body }), testPeer(r));
    },
  };

  const prices = hub.plugins.optional(active);
  return { pricing: { active: () => prices.current()?.active() ?? unpriced() }, settingsStore, settingsPath, audit, hub, req, testHub };
}

function table(date: string) {
  const row = (litellm_provider: string, input = 1) => ({
    mode: 'chat',
    litellm_provider,
    input_cost_per_token: input / 1e6,
    output_cost_per_token: (input * 5) / 1e6,
    cache_read_input_token_cost: input / 1e7,
    max_input_tokens: 200000,
  });
  const data: Record<string, Record<string, unknown>> = {
    'grok-5': row('xai'),
    'claude-x': { ...row('anthropic'), cache_creation_input_token_cost_above_1hr: 2e-6 },
    'gpt-5': { ...row('openai'), input_cost_per_token_above_272k_tokens: 2e-6 },
    'kimi-k3': row('moonshot'),
  };
  for (const n of [6, 7, 8]) data['gemini/gemini-3.' + n + '-flash'] = row('gemini', date >= '2027-01-01' ? 1.5 : 0.75);
  for (const name of ['carbon', 'neon', 'hydrogen'])
    data['gemini/gemini-4-' + name] = { ...row('gemini', 4), ...(date >= '2027-01-12' ? { cache_creation_input_token_cost: 5e-6 } : {}) };
  return data;
}
test('LiteLLM tiers, aliases and price changes use the downloaded data', () => {
  const first = liteLLMPricing(table('2026-12-31')),
    second = liteLLMPricing(table('2027-01-01')),
    third = liteLLMPricing(table('2027-01-12'));
  for (const n of [6, 7, 8]) {
    const id = 'gemini-3.' + n + '-flash';
    expect(first.lookupModelPrice('antigravity', id)?.tiers[0]).toMatchObject({ input: 0.75, cached: 0.075, output: 3.75 });
    expect(second.lookupModelPrice('antigravity', id)?.tiers[0]).toMatchObject({ input: 1.5, cached: 0.15, output: 7.5 });
  }
  for (const name of ['carbon', 'neon', 'hydrogen']) {
    const id = 'gemini-4-' + name;
    expect(second.lookupModelPrice('antigravity', id)?.tiers[0]?.cacheWrite).toBeUndefined();
    expect(third.lookupModelPrice('antigravity', id)?.tiers[0]?.cacheWrite).toBe(5);
  }
  expect(first.lookupModelPrice('claude', 'claude-x')?.tiers[0]?.cacheWrite1h).toBe(2);
  expect(first.aiCost('openai', 'gpt-5', 272000, 0).costUsdMicros).toBe(272000);
  expect(first.aiCost('openai', 'gpt-5', 272001, 0).costUsdMicros).toBe(544002);
  expect(first.lookupContextWindow('kimi', 'kimi-k3')).toBe(200000);
  expect(first.lookupContextWindow('kimi', 'kimi-k3-256k')).toBe(0);
  expect(first.lookupModelPriceEntry('kimi', 'kimi-k3-256k').basis).toBe('alias');
  expect(liteLLMPricing(Object.fromEntries(Object.entries(table('2026-12-31')).reverse())).version).toBe(first.version);
});
test('manual refresh activates valid data immediately, discards invalid replacements and protects the mutation', async () => {
  let data = table('2026-12-31');
  const { req, pricing, testHub } = await makePricingHub({ pricing: { fetch: async () => Response.json(data) } });
  const refresh = () => req('/api/p/pricing/check', { method: 'POST' });
  const status = async () =>
    (await (await req('/api/p/pricing')).json()) as {
      version: string;
      models: number;
      checkedAt: string;
      nextAt: string;
      failure?: string;
    };
  const first = await refresh();
  expect(first.status).toBe(200);
  const version = pricing.active().version;
  expect(version).toHaveLength(64);
  expect(await first.json()).toEqual({ version, changed: true });
  expect(await (await refresh()).json()).toEqual({ version, changed: false });
  const ok = await status();
  expect(ok.version).toBe(version);
  expect(ok.failure).toBeUndefined();
  expect(ok.models).toBeGreaterThan(0);
  expect(Date.parse(ok.nextAt)).toBeGreaterThan(Date.parse(ok.checkedAt));
  data['gpt-5']!.input_cost_per_token = -1;
  expect((await refresh()).ok).toBe(false);
  expect(pricing.active().version).toBe(version);
  // The table in force stays, and the status says why the check failed.
  expect(await status()).toMatchObject({ version, failure: 'pricing_invalid', checkedAt: ok.checkedAt });
  data = table('2026-12-31');
  expect((await refresh()).ok).toBe(true);
  expect((await status()).failure).toBeUndefined();
  expect((await checkGuarded(testHub, { machine: 'local' })).problems).toEqual([]);
});
test('offline blocks manual requests and custom prices before any fetch', async () => {
  let calls = 0;
  const { req, pricing } = await makePricingHub({
    pricing: {
      offline: true,
      fetch: async () => {
        calls++;
        return Response.json({});
      },
    },
    settings: { 'pricing.prices': ['gpt-5 1 1 1'] },
  });
  expect(await (await req('/api/p/pricing/check', { method: 'POST' })).json()).toMatchObject({ error: 'offline' });
  expect(pricing.active().key).toBe('hidden');
  expect(calls).toBe(0);
});
test('restarts reuse the last good snapshot and the hub scope', () => {
  const file = join(tempDir('pricing-'), 'hub.db');
  const store = new PricingStore(file);
  const snapshot = liteLLMPricing(table('2027-01-01'));
  try {
    store.replace(snapshot, new Date().toISOString());
  } finally {
    store.close();
  }
  const restored = new PricingStore(file);
  try {
    expect(restored.current?.version).toBe(snapshot.version);
    expect(restored.scope).toBe(store.scope);
  } finally {
    restored.close();
  }
});

extended('startup refresh retries invalid data and stops when disabled', async () => {
  let calls = 0;
  const { pricing, settingsStore } = await makePricingHub({
    pricing: { autoCheckIntervalMs: 100, fetch: async () => Response.json(++calls === 1 ? {} : table('2027-01-01')) },
  });
  await waitFor('a complete snapshot after retry', () => pricing.active().enabled);
  expect(calls).toBeGreaterThanOrEqual(2);
  settingsStore.set('plugins.pricing.enabled', '', false);
  await waitFor('disabled pricing', () => pricing.active().key === 'disabled');
  const stopped = calls;
  await Bun.sleep(250);
  expect(calls).toBe(stopped);
  settingsStore.set('plugins.pricing.enabled', '', true);
  await waitFor('refresh after enable', () => calls > stopped);
});

test('a manual request shares an in-flight refresh and cancellation cannot install late data', async () => {
  const store = new PricingStore('');
  let release!: (r: Response) => void;
  const waiting = new Promise<Response>((resolve) => {
    release = resolve;
  });
  let fetches = 0;
  const updates = new PriceUpdates(store, {
    offline: false,
    now: Date.now,
    interval: 86400_000,
    changed: () => {},
    fetch: () => {
      fetches++;
      return waiting;
    },
  });
  const a = updates.check(),
    b = updates.check();
  expect(fetches).toBe(1);
  updates.stop();
  release(Response.json(table('2027-01-01')));
  const results = await Promise.allSettled([a, b]);
  expect(results).toMatchObject([
    { status: 'rejected', reason: { code: 'cancelled' } },
    { status: 'rejected', reason: { code: 'cancelled' } },
  ]);
  expect(store.current).toBeUndefined();
});
