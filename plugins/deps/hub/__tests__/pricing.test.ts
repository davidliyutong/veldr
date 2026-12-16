import { expect, test } from 'bun:test';
import { keys, start, expiry, price } from '../../../../backend/shared/testdata/pricing.ts';
import { join } from 'node:path';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { verifySignedManifest } from '../../../../backend/shared/artifacts/manifest.ts';
import { bundledPricing, createPricing, PRICING_RULES } from '../../../../backend/shared/pricing/index.ts';
import { verifyPricing } from '../../../../backend/shared/pricing/signed.ts';
import { openShared } from '../../../../backend/shared/store/index.ts';
import { PricingStore } from '../pricing.ts';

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
  const { PriceUpdates } = await import('../price-updates.ts');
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
