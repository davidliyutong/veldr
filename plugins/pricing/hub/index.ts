import type { FetchLike } from '../../../backend/shared/lib/http.ts';
import { hubDBBeside } from '../../../backend/shared/store/index.ts';
import { defineFeature, type FeatureContext, type FeatureDef } from '../../../backend/kernel/feature.ts';
import { estimateAiCost, parsePrices, pricingKey, type AiCostResult, type PricingSnapshot, type UserPrice } from '../shared/index.ts';
import { PricingKey, settings } from './settings.ts';
import { PricingStore } from './store.ts';
import { PriceUpdates } from './updates.ts';

/** Daily price auto-check cadence (24 hours). */
export const DEFAULT_AUTO_CHECK_MS = 24 * 60 * 60 * 1000;

export const PRICING_ERROR_CODES = [
  'offline',
  'pricing_invalid',
  'cancelled',
  'manifest_fetch_failed',
  'manifest_too_large',
  'manifest_redirect_refused',
  'manifest_url_refused',
  'bad_request',
] as const;

export type ActivePricing =
  | {
      readonly enabled: false;
      readonly key: 'disabled' | 'hidden';
      readonly version: '';
      readonly revision: '';
      readonly snapshot?: undefined;
      readonly own?: undefined;
    }
  | {
      readonly enabled: true;
      readonly snapshot: PricingSnapshot;
      readonly own?: Readonly<Record<string, UserPrice>>;
      readonly key: string;
      readonly version: string;
      readonly revision: string;
    };

export interface PricingService {
  scope(): string;
  enabled(): boolean;
  active(): ActivePricing;
  aiCost(provider: string, model: string, inputTokens?: number, outputTokens?: number): AiCostResult;
  onChanged(fn: () => void): () => void;
}

export interface PricingFeature extends FeatureDef, PricingService {}

export interface PricingOptions {
  readonly offline?: boolean;
  readonly fetch?: FetchLike;
  /** Override auto-check timer interval in ms (default 24h; tests). */
  readonly autoCheckIntervalMs?: number;
  /** Clock in ms (tests). */
  readonly now?: () => number;
}

/** Single authoritative AI request cost quote against a request-start ActivePricing snapshot. */
export function quoteAiCost(
  active: ActivePricing,
  provider: string,
  model: string,
  inputTokens?: number,
  outputTokens?: number,
): AiCostResult {
  return active.enabled
    ? estimateAiCost(active.snapshot, active.own, provider, model, inputTokens, outputTokens, active.revision)
    : estimateAiCost(undefined, undefined, provider, model, inputTokens, outputTokens);
}

export function pricingFeature(o: PricingOptions = {}): PricingFeature {
  const now = o.now ?? Date.now;
  const offline = Boolean(o.offline);
  const listeners = new Set<() => void>();

  let ctxRef: FeatureContext | undefined;
  let store: PricingStore | undefined;

  const notify = () => {
    ctxRef?.broadcast({ t: 'changed' });
    for (const fn of [...listeners]) {
      if (!listeners.has(fn)) continue;
      try {
        fn();
      } catch (e) {
        ctxRef?.logger(`pricing: change listener error: ${(e as Error).message}`);
      }
    }
  };

  function isEnabled(): boolean {
    return ctxRef ? ctxRef.enabled() : false;
  }

  function readOwn(): Readonly<Record<string, UserPrice>> | undefined {
    if (!ctxRef) return undefined;
    const lines = ctxRef.settings.get(PricingKey.Prices);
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
    if (offline || !snapshot || !isEnabled())
      return { enabled: false, key: offline || !snapshot ? 'hidden' : 'disabled', version: '', revision: '' };
    const own = readOwn();
    const { key, revision } = pricingKey(snapshot, own);
    return {
      enabled: true,
      snapshot,
      ...(own ? { own } : {}),
      key,
      version: snapshot.version,
      revision,
    };
  }

  function aiCost(provider: string, model: string, inputTokens?: number, outputTokens?: number): AiCostResult {
    return quoteAiCost(active(), provider, model, inputTokens, outputTokens);
  }

  const def = defineFeature({
    id: 'pricing',
    operation: 'pricing',
    settings,
    errorCodes: PRICING_ERROR_CODES,
    setup(ctx) {
      ctxRef = ctx;
      const pricingStore = (store = new PricingStore(hubDBBeside(ctx.settings.path, 'settings')));
      const updates = new PriceUpdates(pricingStore, {
        offline,
        now,
        fetch: o.fetch,
        interval: o.autoCheckIntervalMs ?? DEFAULT_AUTO_CHECK_MS,
        changed: notify,
      });
      ctx.api.get('/', (c) => {
        c.header('Cache-Control', 'no-store');
        return c.json({ offline, version: active().version, attemptedAt: updates.attemptedAt, checkedAt: pricingStore.checkedAt });
      });
      ctx.api.post('/check', ctx.mutating('check'), async (c) => {
        const version = await updates.check();
        c.var.audit.version = version;
        return c.json({ version });
      });
      ctx.onEnabledChange(notify);
      ctx.service(
        'updates',
        async (signal) => {
          if (signal.aborted) return;
          updates.start();
          await new Promise<void>((resolve) =>
            signal.addEventListener(
              'abort',
              () => {
                updates.stop();
                resolve();
              },
              { once: true },
            ),
          );
        },
        { whileEnabled: true },
      );

      ctx.service('lifecycle', async (signal) => {
        const unsub = ctx.settings.onChange((changes) => {
          if (changes.some((ch) => ch.key === PricingKey.Prices)) notify();
        });
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        unsub();
        pricingStore.close();
      });
    },
  });

  return Object.assign(def, {
    scope: () => store!.scope,
    enabled: isEnabled,
    active,
    aiCost,
    onChanged(fn: () => void): () => void {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  });
}
