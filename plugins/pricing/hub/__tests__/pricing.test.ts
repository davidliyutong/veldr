import { afterEach, describe, expect, jest, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifySignedManifest } from '../../../../backend/shared/artifacts/manifest.ts';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { openShared } from '../../../../backend/shared/store/index.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { hubModules } from '../../../../backend/kernel/config/registry.ts';
import { Settings } from '../../../../backend/kernel/config/settings/index.ts';
import { createHub } from '../../../../backend/kernel/hub.ts';
import { Guard } from '../../../../backend/kernel/http/guard.ts';
import {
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
import { bundledPricing, createPricing, PRICE_VERSION, PRICING_RULES } from '../../shared/index.ts';
import { verifyPricing } from '../../shared/signed.ts';
import { pricingFeature, type PricingOptions } from '../index.ts';
import { PricingKey } from '../settings.ts';
import { PricingStore } from '../store.ts';
import { PriceUpdates } from '../updates.ts';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const keys = [{ id: 'fixture', pem: publicKey.export({ format: 'pem', type: 'spki' }).toString() }];
const start = Date.UTC(2026, 11, 1);
const expiry = start + 3600000;

function signed(doc: unknown) {
  const raw = JSON.stringify(doc);
  return { raw, signature: sign(null, Buffer.from(raw), privateKey).toString('base64') };
}

function price(sequence: number, input = 9, extra: Record<string, unknown> = {}) {
  const providers = structuredClone(bundledPricing.providers);
  providers.codex['gpt-5.99'] = {
    aliases: ['gpt-10', 'gpt-6.99'],
    source: 'https://example.org/evidence',
    tiers: [{ inputMax: null, input, output: 9, cached: 0 }],
  };
  return signed({
    format: 'pricing.v1',
    unit: 'million-tokens',
    currency: 'USD',
    sequence,
    minRules: PRICING_RULES,
    maxRules: PRICING_RULES,
    verifiedAt: new Date(start).toISOString(),
    expiresAt: new Date(expiry).toISOString(),
    sha256: createPricing(providers).digest,
    providers,
    ...extra,
  });
}

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function makePricingHub(
  o: {
    persistSettings?: boolean;
    initialSettings?: string;
    pricing?: PricingOptions;
    settings?: Record<string, string | boolean | string[]>;
  } = {},
) {
  const root = tempDir('pricing-hub-');
  const settingsPath = o.persistSettings || o.initialSettings !== undefined ? join(root, 'settings.json') : '';
  if (o.initialSettings !== undefined) {
    writeFileSync(settingsPath, o.initialSettings, { mode: 0o600 });
  }
  const pricing = pricingFeature({ pubkeys: keys, now: () => start, ...o.pricing });
  const features = [pricing];
  const modules = hubModules(features);
  const settingsStore = new Settings(settingsPath, { modules });
  if (settingsPath) settingsStore.load();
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
    features,
  });
  const stop = running(hub);
  cleanups.push(stop);

  const req = (path: string, init: RequestInit = {}) =>
    hub.fetch(new Request(`${TEST_ORIGIN}${path}`, { ...init, headers: { Origin: TEST_ORIGIN, ...init.headers } }), testPeer());

  const testHub: TestHub = {
    hub,
    settings: {},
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

  return { pricing, settingsStore, settingsPath, audit, hub, req, testHub };
}

test('separate signed publications pin each request, serialize activation and retain the floor across restarts', () => {
  const path = join(tempDir('prices-'), 'hub.db');
  let now = start;
  const open = () => new PricingStore(path, keys, () => now);
  const a = open(),
    b = open();
  const current = (store: PricingStore) => store.current()?.snapshot ?? bundledPricing;
  const estimate = (s: typeof bundledPricing) => s.aiCost('openai', 'gpt-5.99', 100, 100);
  try {
    const first = a.stage(price(1));
    expect(current(b)).toBe(bundledPricing);
    expect(b.apply(first.revision)).toBe(first.version);
    const retained = current(a);
    for (const model of ['gpt-5.99', 'gpt-6.99', 'gpt-10']) {
      expect(bundledPricing.aiCost('openai', model, 100, 100).costStatus).toBe('missing_price');
      expect(retained.aiCost('openai', model, 100, 100)).toMatchObject({ costUsdMicros: 1800, priceVersion: first.version });
    }
    const newer = b.stage(price(2, 12));
    expect(() => a.apply(first.revision)).toThrow();
    expect(estimate(current(b)).costUsdMicros).toBe(1800);
    a.apply(newer.revision);
    expect(estimate(current(b))).toMatchObject({ costUsdMicros: 2100, priceVersion: newer.version });
    expect(estimate(retained).costUsdMicros).toBe(1800);
    expect(() => a.stage(price(1))).toThrow();
    expect(() => a.stage(price(2, 14))).toThrow();
    const refresh = a.stage(price(3, 12));
    expect(refresh.version).toBe(newer.version);
    expect(refresh.revision).not.toBe(newer.revision);
    a.close();
    b.close();
    now = expiry;
    expect(a.status()).toMatchObject({ version: newer.version, stale: true });
    expect(() => a.apply(refresh.revision)).toThrow();
    a.apply('bundled');
    a.close();
    now = start;
    expect(current(b)).toBe(bundledPricing);
    expect(() => b.stage(price(2, 12))).toThrow();
    expect(b.status().available?.sequence).toBe(3);
  } finally {
    a.close();
    b.close();
  }
});

test('rejects signed but incompatible or invalid data, unknown keys, changed bytes and dependency manifests', () => {
  const valid = price(1);
  expect(verifySignedManifest(valid.raw, valid.signature, keys)).toMatchObject({ ok: false, code: 'manifest_invalid_schema' });
  expect(() => verifyPricing(valid, [], start)).toThrow();
  expect(() => verifyPricing({ ...valid, raw: valid.raw + ' ' }, keys, start)).toThrow();
  for (const change of [
    { format: 'pricing.v2' },
    { currency: 'EUR' },
    { unit: 'token' },
    { sha256: '0'.repeat(64) },
    { weekHours: 1 },
    { minRules: PRICING_RULES + 1 },
    { maxRules: PRICING_RULES - 1 },
    { verifiedAt: new Date(start + 1).toISOString() },
  ]) {
    expect(() => verifyPricing(price(2, 10, change), keys, start)).toThrow();
  }
  for (const patch of [{ input: -1 }, { input: Infinity }, { inputMax: 100 }, { cached: '1' }, { extra: 1 }]) {
    const data = structuredClone(bundledPricing.providers);
    const tier = data.codex['gpt-5'].tiers[0];
    data.codex['gpt-5'].tiers = [{ ...tier, ...patch } as typeof tier];
    expect(() => createPricing(data)).toThrow();
  }
  const conflict = structuredClone(bundledPricing.providers);
  for (const alias of ['gpt-5', 'twice']) {
    conflict.codex['gpt-5'].aliases = ['twice', alias];
    expect(() => createPricing(conflict)).toThrow('Ambiguous price alias');
  }
  const snapshot = verifyPricing(valid, keys, start).snapshot;
  expect(Object.isFrozen(snapshot.providers.codex['gpt-5.99'].aliases)).toBe(true);
  expect(Object.isFrozen(snapshot.providers.codex['gpt-5'].tiers[0])).toBe(true);
  expect(snapshot.lookupModelPrice('grok', 'grok-4.7-fast')?.tiers[0]?.input).toBe(4);
  expect(snapshot.lookupContextWindow('grok', 'grok-4.7-latest')).toBe(0);
});

test('the subscription and manual checks share verification, with offline, cancellation, backoff and stale-result protection', async () => {
  const store = new PricingStore('', keys, () => now);
  let now = start;
  const policy = { url: 'https://prices.example.org/prices.json', automatic: false };
  let input = price(1),
    activated = 0;
  const calls: string[] = [];
  const options = {
    store,
    offline: false,
    policy: () => policy,
    activated: () => {
      activated++;
    },
    fetch: async (url: string) => {
      calls.push(url);
      return new Response(url.endsWith('.sig') ? input.signature : input.raw);
    },
  };
  const updates = new PriceUpdates(options);
  const signal = new AbortController().signal;
  const offline = new PriceUpdates({ ...options, offline: true });
  await expect(offline.check('manual', signal)).rejects.toMatchObject({ code: 'offline' });
  await expect(updates.check('scheduled', signal)).rejects.toMatchObject({ code: 'cancelled' });
  expect(calls).toEqual([]);
  const first = await updates.check('manual', signal);
  expect(calls).toEqual([policy.url, policy.url + '.sig']);
  expect(store.current()).toBeUndefined();
  expect(updates.state().checkedAt).toBe(new Date(now).toISOString());
  policy.automatic = true;
  await updates.check('scheduled', signal);
  expect(store.current()?.info.version).toBe(first.version);
  expect(activated).toBe(1);
  input = { ...price(2), signature: 'invalid' };
  now += 1000;
  await expect(updates.check('scheduled', signal)).rejects.toMatchObject({ code: 'manifest_bad_signature' });
  expect(updates.state()).toMatchObject({
    checkedAt: new Date(start).toISOString(),
    attemptedAt: new Date(now).toISOString(),
    failure: 'manifest_bad_signature',
  });
  expect(updates.delay(86400000)).toBe(60000);
  expect(store.current()?.info.revision).toBe(first.revision);
  input = price(2, 12);
  const late = updates.check('scheduled', signal);
  policy.automatic = false;
  await expect(late).rejects.toMatchObject({ code: 'cancelled' });
  expect(store.status().available?.sequence).toBe(1);
  policy.automatic = true;
  const cancelled = updates.check('scheduled', signal);
  updates.reset();
  await expect(cancelled).rejects.toMatchObject({ code: 'cancelled' });
  expect(store.status().available?.sequence).toBe(1);
  const second = await updates.check('scheduled', signal);
  expect(store.current()?.info.version).toBe(second.version);
  expect(activated).toBe(2);
  expect(updates.delay(86400000)).toBe(86400000);
});

test('only the latest check can commit, with separate source and retrieval dates retained after a restart', () => {
  let now = start;
  const path = join(tempDir('pricing-check-'), 'hub.db');
  const a = new PricingStore(path, keys, () => now);
  const b = new PricingStore(path, keys, () => now);
  const url = 'https://example.org/price.json';
  try {
    const old = a.begin(url);
    now += 1000;
    const fresh = b.begin(url);
    expect(() => a.stage(price(1), true, old)).toThrow();
    now += 2000;
    b.stage(price(2), true, fresh);
    a.failed(old, 'failed');
    const checkedAt = new Date(now).toISOString();
    expect(a.history(url)).toMatchObject({ checkedAt, attemptedAt: new Date(start + 1000).toISOString() });
    expect(a.status().active?.verifiedAt).toBe(new Date(start).toISOString());
    b.close();
    a.close();
    now += 3000;
    a.failed(a.begin(url), 'manifest_untrusted');
    expect(a.history(url)).toMatchObject({ checkedAt, attemptedAt: new Date(now).toISOString(), failure: 'manifest_untrusted' });
    expect(a.history(url + '.other')).toEqual({});
    const attempt = b.begin(url);
    a.apply('bundled');
    expect(() => b.stage(price(3), true, attempt)).toThrow();
    expect(b.current()).toBeUndefined();
  } finally {
    a.close();
    b.close();
  }
});

test('a damaged candidate cannot disable an older valid selection or erase rollback protection', () => {
  const path = join(tempDir('prices-candidate-'), 'hub.db');
  const store = new PricingStore(path, keys, () => start);
  const db = openShared(path);
  try {
    const first = store.stage(price(3), true);
    const next = store.stage(price(5, 11));
    db.run("UPDATE deps_pricing SET signature='broken' WHERE slot='available'");
    store.close();
    expect(store.status()).toMatchObject({ version: first.version, unavailable: { available: true, active: false } });
    expect(store.status().available).toBeUndefined();
    expect(() => store.apply(next.revision)).toThrow();
    store.apply('bundled');
    store.close();
    db.run('DELETE FROM deps_pricing');
    expect(() => store.stage(price(4))).toThrow('manifest_downgrade');
    expect(() => store.stage(price(5, 13))).toThrow('manifest_downgrade');
    expect(store.stage(price(5, 11)).revision).toBe(next.revision);
    store.apply(next.revision);
    expect(store.status().version).toBe(next.version);
  } finally {
    store.close();
    db.close();
  }
});

test('a different valid signed row cannot silently replace the approved revision after restart', () => {
  const path = join(tempDir('prices-selection-'), 'hub.db');
  const store = new PricingStore(path, keys, () => start);
  const db = openShared(path);
  try {
    store.stage(price(2), true);
    const newer = store.stage(price(5, 11));
    const other = price(1, 15);
    db.run("UPDATE deps_pricing SET raw=?,signature=? WHERE slot='active'", other.raw, other.signature);
    store.close();
    expect(store.current()).toBeUndefined();
    expect(store.status()).toMatchObject({ version: bundledPricing.version, unavailable: { available: false, active: true } });
    store.apply(newer.revision);
    expect(store.current()?.info).toEqual(newer);
  } finally {
    store.close();
    db.close();
  }
});

test('a missing staged row cannot reset the sequence after returning to bundled prices', () => {
  const path = join(tempDir('prices-floor-'), 'hub.db');
  const store = new PricingStore(path, keys, () => start);
  const db = openShared(path);
  try {
    store.stage(price(8), true);
    store.apply('bundled');
    db.run('DELETE FROM deps_pricing');
    store.close();
    expect(() => store.stage(price(7), true)).toThrow('manifest_downgrade');
    expect(store.current()).toBeUndefined();
    store.stage(price(9), true);
    expect(store.status().active?.sequence).toBe(9);
  } finally {
    store.close();
    db.close();
  }
});

test('migration verifies the previous format before recording the high-water mark and never reinitializes a lost checkpoint', () => {
  const path = join(tempDir('prices-migrate-'), 'hub.db');
  const store = new PricingStore(path, keys, () => start);
  const db = openShared(path);
  try {
    db.migrate('deps_pricing', [
      'CREATE TABLE deps_pricing (slot TEXT PRIMARY KEY, raw TEXT NOT NULL, signature TEXT NOT NULL)',
      'CREATE TABLE deps_pricing_check (id INTEGER PRIMARY KEY,source TEXT NOT NULL,token TEXT NOT NULL,attemptedAt TEXT NOT NULL,checkedAt TEXT,failure TEXT)',
    ]);
    const pin = price(1);
    const latest = price(4, 14);
    db.run("INSERT INTO deps_pricing VALUES ('active',?,?)", pin.raw, pin.signature);
    db.run("INSERT INTO deps_pricing VALUES ('available',?,'broken')", latest.raw);
    expect(() => store.status()).toThrow('manifest_bad_signature');
    expect(() => store.stage(price(2))).toThrow();
    db.run("UPDATE deps_pricing SET signature=? WHERE slot='available'", latest.signature);
    expect(store.status()).toMatchObject({ active: { sequence: 1 }, available: { sequence: 4 } });
    store.close();
    expect(() => store.stage(price(2))).toThrow('manifest_downgrade');
    db.run('DELETE FROM deps_pricing_pins');
    store.close();
    expect(() => store.stage(price(6), true)).toThrow('manifest_downgrade');
    expect(db.get("SELECT raw FROM deps_pricing WHERE slot='active'")).toEqual({ raw: pin.raw });
  } finally {
    store.close();
    db.close();
  }
});

test('retired signatures cannot provide prices but a trusted later publication can still replace them', () => {
  const path = join(tempDir('prices-rotate-'), 'hub.db');
  const first = new PricingStore(path, keys, () => start);
  try {
    first.stage(price(4), true);
  } finally {
    first.close();
  }
  const later = new PricingStore(
    path,
    keys.map((k) => ({ ...k, retired: true })),
    () => start,
  );
  try {
    expect(later.status()).toMatchObject({ version: bundledPricing.version, unavailable: { active: true, available: true } });
    expect(() => later.stage(price(5))).toThrow();
    later.apply('bundled');
    expect(later.status()).toMatchObject({ unavailable: { active: false, available: true } });
  } finally {
    later.close();
  }
  const restored = new PricingStore(path, keys, () => start);
  try {
    expect(restored.current()).toBeUndefined();
    expect(() => restored.stage(price(3))).toThrow('manifest_downgrade');
    restored.stage(price(5), true);
    expect(restored.status()).toMatchObject({ active: { sequence: 5 }, available: { sequence: 5 } });
  } finally {
    restored.close();
  }
});

test('a failed activation rolls back both pins, the fetched revision and the retrieval time', () => {
  const path = join(tempDir('prices-atomic-'), 'hub.db');
  const store = new PricingStore(path, keys, () => start);
  const db = openShared(path);
  const url = 'https://example.org/prices';
  try {
    const first = store.stage(price(1), true);
    const attempt = store.begin(url);
    db.exec(
      "CREATE TRIGGER block_price BEFORE INSERT ON deps_pricing WHEN NEW.slot='active' BEGIN SELECT RAISE(ABORT, 'interrupted'); END",
    );
    expect(() => store.stage(price(5, 15), true, attempt)).toThrow('interrupted');
    store.close();
    expect(store.status()).toMatchObject({ active: first, available: first });
    expect(store.history(url).checkedAt).toBeUndefined();
    db.exec('DROP TRIGGER block_price');
    expect(store.stage(price(2, 11), true).sequence).toBe(2);
    expect(store.current()?.info.sequence).toBe(2);
  } finally {
    store.close();
    db.close();
  }
});

describe('pricingFeature routes, guards, settings, and PricingService', () => {
  test('serves /api/p/pricing status, import, apply, and check routes with mutation guards', async () => {
    let remote = price(2, 11);
    const { pricing, req, testHub, settingsStore } = makePricingHub({
      pricing: {
        fetch: async (url: string) => new Response(url.endsWith('.sig') ? remote.signature : remote.raw),
      },
    });

    const guarded = await checkGuarded(testHub, { machine: 'local' });
    expect(guarded.problems).toEqual([]);
    expect(guarded.checked).toEqual(
      expect.arrayContaining(['POST /api/p/pricing/check', 'POST /api/p/pricing/import', 'POST /api/p/pricing/apply']),
    );

    // Initial GET / returns bundled status
    const res0 = await req('/api/p/pricing');
    expect(res0.status).toBe(200);
    expect(res0.headers.get('Cache-Control')).toBe('no-store');
    const st0 = await res0.json();
    expect(st0).toMatchObject({
      bundled: PRICE_VERSION,
      version: PRICE_VERSION,
      configured: false,
      automatic: false,
      offline: false,
      stale: false,
    });

    // POST /check without configured URL fails with channel_pinned
    const checkUnconfigured = await req('/api/p/pricing/check', { method: 'POST' });
    expect(checkUnconfigured.status).toBe(400);
    expect(await checkUnconfigured.json()).toMatchObject({ error: 'channel_pinned' });

    // POST /import stages publication #1 without activating it
    let changes = 0;
    const unsub = pricing.onChanged(() => {
      changes++;
    });
    const pub1 = price(1, 9);
    const imp = await req('/api/p/pricing/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(pub1),
    });
    expect(imp.status).toBe(200);
    const info1 = (await imp.json()) as { sequence: number; revision: string; version: string };
    expect(info1.sequence).toBe(1);
    expect(changes).toBe(0);
    expect(pricing.active()).toMatchObject({ enabled: true, version: PRICE_VERSION });

    // POST /apply activates #1 and notifies listeners
    const app1 = await req('/api/p/pricing/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: info1.revision }),
    });
    expect(app1.status).toBe(200);
    expect(await app1.json()).toEqual({ version: info1.version });
    expect(changes).toBe(1);
    expect(pricing.active()).toMatchObject({ enabled: true, version: info1.version });
    expect(pricing.aiCost('openai', 'gpt-5.99', 100, 100)).toMatchObject({
      costStatus: 'estimated',
      costUsdMicros: 1800,
      priceVersion: info1.version,
    });

    // Configure pricing.url and run manual POST /check to stage #2
    settingsStore.set(PricingKey.Url, '', 'https://prices.example.org/pricing.json');
    const chk = await req('/api/p/pricing/check', { method: 'POST' });
    expect(chk.status).toBe(200);
    const info2 = (await chk.json()) as { sequence: number; revision: string; version: string };
    expect(info2.sequence).toBe(2);

    // Apply 'bundled' reverts to bundledPricing and notifies
    const reset = await req('/api/p/pricing/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: 'bundled' }),
    });
    expect(reset.status).toBe(200);
    expect(await reset.json()).toEqual({ version: PRICE_VERSION });
    expect(changes).toBe(2);
    expect(pricing.aiCost('openai', 'gpt-5.99', 100, 100).costStatus).toBe('missing_price');
    unsub();
  });

  test('validates pricing.url and pricing.prices settings and applies custom overrides to active() and aiCost()', () => {
    const { pricing, settingsStore } = makePricingHub();
    expect(() => settingsStore.set(PricingKey.Url, '', 'http://insecure.example.org/prices.json')).toThrow();
    expect(() => settingsStore.set(PricingKey.Url, '', 'https://127.0.0.1/prices.json')).toThrow();
    expect(() => settingsStore.set(PricingKey.Url, '', 'https://prices.example.org/prices.json?x=1')).toThrow();
    expect(() => settingsStore.set(PricingKey.Prices, '', ['bad line'])).toThrow();

    let changes = 0;
    const unsub = pricing.onChanged(() => {
      changes++;
    });

    const before = pricing.active();
    expect(before.enabled).toBe(true);
    expect(before.own).toBeUndefined();

    settingsStore.set(PricingKey.Prices, '', ['my-custom 4 0.5 8', 'free-custom 0 0 0']);
    expect(changes).toBe(1);

    const after = pricing.active();
    expect(after.enabled).toBe(true);
    if (after.enabled) {
      expect(after.own).toEqual({
        'free-custom': { inputMax: null, input: 0, cached: 0, output: 0 },
        'my-custom': { inputMax: null, input: 4, cached: 0.5, output: 8 },
      });
      expect(after.key).not.toBe(before.key);
      expect(after.revision).not.toBe(before.revision);
      expect(after.revision).toMatch(/^[a-f0-9]{64}$/);
    }

    const firstCustom = pricing.aiCost('openai', 'my-custom-v2', 1000, 500);
    expect(firstCustom).toEqual({
      costStatus: 'estimated',
      costUsdMicros: 8000,
      priceVersion: after.revision,
    });
    expect(firstCustom.priceVersion).not.toBe(PRICE_VERSION);
    expect(pricing.aiCost('custom_provider', 'free-custom', 1000, 500)).toEqual({
      costStatus: 'free',
      costUsdMicros: 0,
      priceVersion: after.revision,
    });
    // Updating custom rates changes priceVersion so daily rows do not merge across rate edits
    settingsStore.set(PricingKey.Prices, '', ['my-custom 6 0.5 12', 'free-custom 0 0 0']);
    const afterUpdate = pricing.active();
    const secondCustom = pricing.aiCost('openai', 'my-custom-v2', 1000, 500);
    expect(secondCustom).toEqual({
      costStatus: 'estimated',
      costUsdMicros: 12000,
      priceVersion: afterUpdate.revision,
    });
    expect(secondCustom.priceVersion).not.toBe(firstCustom.priceVersion);
    expect(pricing.aiCost('local_llama', 'my-custom', 1000, 500)).toEqual({
      costStatus: 'not_applicable',
      costUsdMicros: 0,
      priceVersion: '',
    });
    expect(pricing.aiCost('openai', 'gpt-5', 100)).toEqual({
      costStatus: 'missing_tokens',
      costUsdMicros: 0,
      priceVersion: '',
    });
    unsub();
  });

  test('disabling plugins.pricing.enabled disables routes, returns disabled ActivePricing, and notifies listeners', async () => {
    const { pricing, settingsStore, req } = makePricingHub();
    let changes = 0;
    const unsub = pricing.onChanged(() => {
      changes++;
    });

    expect(pricing.enabled()).toBe(true);
    expect(pricing.active().enabled).toBe(true);
    expect(pricing.aiCost('openai', 'gpt-4.1-mini', 1000, 500).costStatus).toBe('estimated');

    settingsStore.set('plugins.pricing.enabled', '', false);
    expect(pricing.enabled()).toBe(false);
    expect(changes).toBe(1);
    expect(pricing.active()).toEqual({ enabled: false, key: 'disabled', version: '', revision: '' });
    expect(pricing.aiCost('openai', 'gpt-4.1-mini', 1000, 500)).toEqual({
      costStatus: 'missing_price',
      costUsdMicros: 0,
      priceVersion: '',
    });
    expect(pricing.aiCost('local_llama', 'local', 1000, 500)).toEqual({
      costStatus: 'not_applicable',
      costUsdMicros: 0,
      priceVersion: '',
    });
    expect(pricing.aiCost('openai', 'gpt-4.1-mini', 100)).toEqual({
      costStatus: 'missing_tokens',
      costUsdMicros: 0,
      priceVersion: '',
    });

    const disabledRes = await req('/api/p/pricing');
    expect(disabledRes.status).toBe(404);
    expect(await disabledRes.json()).toMatchObject({ error: 'plugin_disabled' });

    // Re-enabling restores routes and notifies listeners
    settingsStore.set('plugins.pricing.enabled', '', true);
    expect(pricing.enabled()).toBe(true);
    expect(changes).toBe(2);
    expect(pricing.active().enabled).toBe(true);
    const reenabledRes = await req('/api/p/pricing');
    expect(reenabledRes.status).toBe(200);
    unsub();
  });

  test('migrates legacy usage.prices setting to pricing.prices on startup', () => {
    const { pricing, settingsStore, settingsPath } = makePricingHub({
      persistSettings: true,
      initialSettings: JSON.stringify({ 'usage.prices': ['gpt-x 2 2 2'] }),
    });

    const active = pricing.active();
    expect(active.enabled).toBe(true);
    expect(active.own).toEqual({
      'gpt-x': { inputMax: null, input: 2, cached: 2, output: 2 },
    });
    expect(pricing.aiCost('openai', 'gpt-x', 1000, 0)).toMatchObject({
      costStatus: 'estimated',
      costUsdMicros: 2000,
    });
    expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual({
      'pricing.prices': ['gpt-x 2 2 2'],
    });
    expect(settingsStore.state().problems).toEqual([]);
  });

  test('updates service lifecycle: settings trigger subscription, offline never fetches, autoUpdate and plugin switch stop/resume checks', async () => {
    // Drains the entire microtask queue in one macrotask turn without advancing
    // fake timers or depending on a fixed microtask count.
    const realSetImmediate = globalThis.setImmediate;
    const drainMicrotasks = () => new Promise<void>((resolve) => realSetImmediate(resolve));
    jest.useFakeTimers();
    try {
      // 1. Offline hub never fetches even when pricing.url and pricing.autoUpdate are enabled.
      const offlineCalls: string[] = [];
      const offlineHub = makePricingHub({
        pricing: {
          offline: true,
          autoCheckIntervalMs: 1000,
          fetch: async (url: string) => {
            offlineCalls.push(url);
            return new Response('unreachable', { status: 500 });
          },
        },
      });
      offlineHub.settingsStore.set(PricingKey.Url, '', 'https://prices.example.org/pricing.json');
      offlineHub.settingsStore.set(PricingKey.AutoUpdate, '', true);
      jest.advanceTimersByTime(5000);
      await drainMicrotasks();
      expect(offlineCalls).toEqual([]);

      // 2. Online hub: starts with no fetches; enabling URL + autoUpdate via settings triggers immediate check,
      //    then repeats on autoCheckIntervalMs.
      let seq = 1;
      let remote = price(seq, 9);
      const calls: string[] = [];
      const { pricing, settingsStore, hub } = makePricingHub({
        pricing: {
          autoCheckIntervalMs: 1000,
          fetch: async (url: string) => {
            calls.push(url);
            return new Response(url.endsWith('.sig') ? remote.signature : remote.raw);
          },
        },
      });

      // Observe post-check `changed` broadcasts emitted right before `schedule(updates.delay(intervalMs))`.
      let pendingCheck: { activated: boolean; done: PromiseWithResolvers<void> } | undefined;
      const unsubActivated = pricing.onChanged(() => {
        if (pendingCheck) pendingCheck.activated = true;
      });
      const pageHandlers = hub.pages.connect(
        {
          send(data: string) {
            if (!pendingCheck?.activated) return;
            const msg = JSON.parse(data) as { t?: string; plugin?: string; data?: { t?: string } };
            if (msg.t === 'plugin' && msg.plugin === 'pricing' && msg.data?.t === 'changed') {
              const finished = pendingCheck;
              pendingCheck = undefined;
              // Resolve on the next microtask so the synchronous `schedule(...)`
              // call immediately following `ctx.broadcast({ t: 'changed' })` has run.
              queueMicrotask(() => finished.done.resolve());
            }
          },
          buffered: 0,
          close() {},
        },
        { client: 'desktop', who: { user: 'test' } },
      );
      cleanups.push(() => {
        unsubActivated();
        pageHandlers.close?.(1000, 'test');
      });

      const expectScheduledCheck = (): Promise<void> => {
        const done = Promise.withResolvers<void>();
        pendingCheck = { activated: false, done };
        return done.promise;
      };

      jest.advanceTimersByTime(5000);
      await drainMicrotasks();
      expect(calls).toEqual([]);

      // Changing settings alone starts the subscription check.
      const check1 = expectScheduledCheck();
      settingsStore.set(PricingKey.Url, '', 'https://prices.example.org/pricing.json');
      settingsStore.set(PricingKey.AutoUpdate, '', true);
      jest.advanceTimersByTime(0);
      await check1;
      expect(calls).toEqual(['https://prices.example.org/pricing.json', 'https://prices.example.org/pricing.json.sig']);
      expect(pricing.active().selected?.info.sequence).toBe(1);

      // Next scheduled cadence fires after autoCheckIntervalMs.
      remote = price(++seq, 11);
      const check2 = expectScheduledCheck();
      jest.advanceTimersByTime(1000);
      await check2;
      expect(calls).toHaveLength(4);
      expect(pricing.active().selected?.info.sequence).toBe(2);

      // 3. Disabling pricing.autoUpdate stops further scheduled checks.
      settingsStore.set(PricingKey.AutoUpdate, '', false);
      jest.advanceTimersByTime(5000);
      await drainMicrotasks();
      expect(calls).toHaveLength(4);

      // Re-enabling pricing.autoUpdate resumes checks immediately.
      remote = price(++seq, 12);
      const check3 = expectScheduledCheck();
      settingsStore.set(PricingKey.AutoUpdate, '', true);
      jest.advanceTimersByTime(0);
      await check3;
      expect(calls).toHaveLength(6);
      expect(pricing.active().selected?.info.sequence).toBe(3);

      // 4. Disabling the pricing plugin stops scheduled checks; re-enabling resumes them.
      settingsStore.set('plugins.pricing.enabled', '', false);
      await drainMicrotasks();
      jest.advanceTimersByTime(5000);
      await drainMicrotasks();
      expect(calls).toHaveLength(6);

      remote = price(++seq, 13);
      settingsStore.set('plugins.pricing.enabled', '', true);
      await drainMicrotasks();
      const check4 = expectScheduledCheck();
      jest.advanceTimersByTime(0);
      await check4;
      expect(calls).toHaveLength(8);
      expect(pricing.active().selected?.info.sequence).toBe(4);
    } finally {
      // Stop hubs before restoring real timers so service shutdown runs cleanly.
      for (const c of cleanups.splice(0).reverse()) await c();
      jest.useRealTimers();
    }
  });
});
