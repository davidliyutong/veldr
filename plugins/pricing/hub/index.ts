import { manifest } from '../manifest.gen.ts';
import { active as prices, unpriced, type ActivePricing } from './contract.ts';
import { declarations } from './declarations.ts';
import type { FetchLike } from '../../../backend/plugin-api/network.ts';
import { hubDBBeside } from '../../../backend/plugin-api/store.ts';
import { defineHubPlugin } from '../../../backend/plugin-api/plugin.ts';
import { parsePrices, pricingKey, type UserPrice } from '../shared/index.ts';
import { PricingKey } from './settings.ts';
import { PricingStore } from './store.ts';
import { PriceUpdates } from './updates.ts';

/** Daily price auto-check cadence (24 hours). */
export const DEFAULT_AUTO_CHECK_MS = 24 * 60 * 60 * 1000;

export interface PricingOptions {
  readonly offline?: boolean;
  readonly fetch?: FetchLike;
  /** Override auto-check timer interval in ms (default 24h; tests). */
  readonly autoCheckIntervalMs?: number;
  /** Clock in ms (tests). */
  readonly now?: () => number;
}

export function pricingPlugin(o: PricingOptions = {}) {
  return defineHubPlugin(manifest, declarations, (ctx) => {
    const now = o.now ?? Date.now;
    const offline = o.offline ?? ctx.host.offline;
    const listeners = new Set<() => void>();
    const store = new PricingStore(hubDBBeside(ctx.settings.path, 'settings'));
    ctx.dispose(() => {
      listeners.clear();
      store.close();
    });

    const notify = () => {
      if (ctx.signal.aborted) return;
      ctx.broadcast({ t: 'changed' });
      for (const fn of [...listeners]) {
        if (!listeners.has(fn)) continue;
        try {
          fn();
        } catch (e) {
          ctx.logger('price listener failed: ' + (e as Error).message);
        }
      }
    };
    function readOwn(): Readonly<Record<string, UserPrice>> | undefined {
      const lines = ctx.settings.get(PricingKey.Prices);
      try {
        const parsed = parsePrices(Array.isArray(lines) ? lines : []);
        const keys = Object.keys(parsed).sort();
        if (!keys.length) return undefined;
        return Object.fromEntries(keys.map((k) => [k, parsed[k]!]));
      } catch {
        return undefined;
      }
    }

    function active(): ActivePricing {
      const snapshot = store?.current;
      if (ctx.signal.aborted) return unpriced(offline);
      if (offline || !snapshot) return unpriced(true);
      const own = readOwn();
      const { key, revision } = pricingKey(snapshot, own);
      return {
        enabled: true,
        binding: ctx.activation.seq,
        signal: ctx.signal,
        snapshot,
        ...(own ? { own } : {}),
        key,
        version: snapshot.version,
        revision,
      };
    }

    ctx.provide(prices, {
      scope: () => store.scope,
      active,
      onChanged(fn) {
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      },
    });
    const updates = new PriceUpdates(store, {
      offline,
      now,
      fetch: o.fetch,
      interval: o.autoCheckIntervalMs ?? DEFAULT_AUTO_CHECK_MS,
      changed: notify,
    });
    ctx.http.api.get('/', (c) => {
      c.header('Cache-Control', 'no-store');
      const providers = store.current?.providers;
      return c.json({
        offline,
        version: active().version,
        models: providers ? Object.values(providers).reduce((n, rows) => n + Object.keys(rows).length, 0) : 0,
        attemptedAt: updates.attemptedAt,
        checkedAt: store.checkedAt,
        failure: updates.failure,
        nextAt: updates.nextAt,
      });
    });
    ctx.http.api.post('/check', async (c) => {
      const result = await updates.check();
      c.var.audit.version = result.version;
      return c.json(result);
    });
    ctx.settings.onChange((changes) => {
      if (changes.some((ch) => ch.key === PricingKey.Prices)) notify();
    });
    ctx.start(async (signal) => {
      updates.start();
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      await updates.stop();
    });
  });
}
