// Hub feature for Model Pricing (/api/p/pricing/*): manages bundled, signed,
// and custom model price tables, exposes PricingService for AI Assistant and
// AI Usage, and runs opt-in daily signed price checks while enabled.
import { createHash } from 'node:crypto';
import { z } from '../../../backend/shared/vendor/zod.ts';
import { PINNED_MANIFEST_PUBKEYS, type ManifestPublicKey } from '../../../backend/shared/artifacts/manifest.ts';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import type { FetchLike } from '../../../backend/shared/lib/http.ts';
import { hubDBBeside } from '../../../backend/shared/store/index.ts';
import { defineFeature, type FeatureContext, type FeatureDef } from '../../../backend/kernel/feature.ts';
import { jsonBody } from '../../../backend/kernel/http/app.ts';
import { bundledPricing, estimateAiCost, parsePrices, type AiCostResult, type PricingSnapshot, type UserPrice } from '../shared/index.ts';
import { publication, type VerifiedPricing } from '../shared/signed.ts';
import { PricingKey, settings } from './settings.ts';
import { PricingStore } from './store.ts';
import { PriceUpdates } from './updates.ts';

/** Daily opt-in signed price auto-check cadence (24 hours). */
export const DEFAULT_AUTO_CHECK_MS = 24 * 60 * 60 * 1000;

export const PRICING_ERROR_CODES = [
  'offline',
  'channel_pinned',
  'busy',
  'cancelled',
  'manifest_fetch_failed',
  'manifest_untrusted',
  'manifest_bad_signature',
  'manifest_too_large',
  'manifest_invalid_json',
  'manifest_invalid_schema',
  'manifest_downgrade',
  'manifest_expired',
  'manifest_redirect_refused',
  'manifest_url_refused',
  'bad_request',
] as const;

export type ActivePricing =
  | {
      readonly enabled: false;
      readonly key: 'disabled';
      readonly version: '';
      readonly revision: '';
      readonly snapshot?: undefined;
      readonly selected?: undefined;
      readonly own?: undefined;
    }
  | {
      readonly enabled: true;
      readonly snapshot: PricingSnapshot;
      readonly selected?: VerifiedPricing;
      readonly own?: Readonly<Record<string, UserPrice>>;
      readonly key: string;
      readonly version: string;
      readonly revision: string;
    };

export interface PricingService {
  enabled(): boolean;
  active(): ActivePricing;
  aiCost(provider: string, model: string, inputTokens?: number, outputTokens?: number): AiCostResult;
  onChanged(fn: () => void): () => void;
}

export interface PricingFeature extends FeatureDef, PricingService {}

export interface PricingOptions {
  /** Forbid all outbound signed price publication requests (--offline). */
  readonly offline?: boolean;
  /** Override compiled Ed25519 signing public keys (tests). */
  readonly pubkeys?: readonly ManifestPublicKey[];
  /** Override fetch for outbound signed price publication calls (tests). */
  readonly fetch?: FetchLike;
  /** Override auto-check timer interval in ms (default 24h; tests). */
  readonly autoCheckIntervalMs?: number;
  /** Clock in ms (tests). */
  readonly now?: () => number;
}

const applyBodySchema = z.strictObject({
  revision: z.union([z.literal('bundled'), z.string().regex(/^[a-f0-9]{64}$/)]),
});

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function pricingFeature(o: PricingOptions = {}): PricingFeature {
  const now = o.now ?? Date.now;
  const pubkeys = o.pubkeys ?? PINNED_MANIFEST_PUBKEYS;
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

  function readSelected(): VerifiedPricing | undefined {
    try {
      return store?.current();
    } catch {
      ctxRef?.logger('pricing: pricing state unavailable, using bundled prices');
      return undefined;
    }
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
    if (!isEnabled()) {
      return { enabled: false, key: 'disabled', version: '', revision: '' };
    }
    const selected = readSelected();
    const snapshot = selected?.snapshot ?? bundledPricing;
    const own = readOwn();
    const ownTag = own ? `"own-${sha256Hex(JSON.stringify(own)).slice(0, 16)}"` : '';
    const key = snapshot.version + ownTag;
    const revision = sha256Hex(key);
    return {
      enabled: true,
      snapshot,
      ...(selected ? { selected } : {}),
      ...(own ? { own } : {}),
      key,
      version: snapshot.version,
      revision,
    };
  }

  function aiCost(provider: string, model: string, inputTokens?: number, outputTokens?: number): AiCostResult {
    if (!provider || provider === 'local_llama' || provider === 'local_speech') {
      return { costStatus: 'not_applicable', costUsdMicros: 0, priceVersion: '' };
    }
    if (inputTokens == null || outputTokens == null || ![inputTokens, outputTokens].every((n) => Number.isSafeInteger(n) && n >= 0)) {
      return { costStatus: 'missing_tokens', costUsdMicros: 0, priceVersion: '' };
    }
    const cur = active();
    if (!cur.enabled) {
      return { costStatus: 'missing_price', costUsdMicros: 0, priceVersion: '' };
    }
    return estimateAiCost(cur.snapshot, cur.own, provider, model, inputTokens, outputTokens);
  }

  const def = defineFeature({
    id: 'pricing',
    operation: 'pricing',
    settings,
    errorCodes: PRICING_ERROR_CODES,
    setup(ctx) {
      ctxRef = ctx;
      // v0.8.0 and earlier stored custom model prices under usage.prices;
      // one-time migration protects persisted user data per AGENTS.md rule 7
      // and can be removed after the next release line.
      try {
        ctx.settings.moveUnknown('usage.prices', PricingKey.Prices);
      } catch {
        ctx.logger('pricing: could not migrate usage.prices setting');
      }
      const pricingStore = (store = new PricingStore(hubDBBeside(ctx.settings.path, 'settings'), pubkeys, now));
      const updates = new PriceUpdates({
        store: pricingStore,
        offline,
        fetch: o.fetch,
        activated: notify,
        policy: () => ({
          url: ctx.settings.string(PricingKey.Url as never).trim(),
          automatic: ctx.settings.bool(PricingKey.AutoUpdate as never),
        }),
      });
      const status = () => ({ ...pricingStore.status(), ...updates.state() });

      ctx.api.get('/', (c) => {
        c.header('Cache-Control', 'no-store');
        return c.json(status());
      });

      ctx.api.post('/check', ctx.mutating('check'), async (c) => {
        const info = await updates.check('manual', c.req.raw.signal);
        c.var.audit.seq = info.sequence;
        ctx.broadcast({ t: 'changed' });
        c.header('Cache-Control', 'no-store');
        return c.json(info);
      });

      ctx.api.post('/import', ctx.mutating('import'), jsonBody(publication, { limit: 2 << 20 }), (c) => {
        const info = pricingStore.stage(c.req.valid('json'));
        updates.cancel();
        c.var.audit.seq = info.sequence;
        ctx.broadcast({ t: 'changed' });
        c.header('Cache-Control', 'no-store');
        return c.json(info);
      });

      ctx.api.post('/apply', ctx.mutating('apply'), jsonBody(applyBodySchema, { limit: 1024 }), (c) => {
        const version = pricingStore.apply(c.req.valid('json').revision);
        updates.cancel();
        c.var.audit.version = version;
        notify();
        c.header('Cache-Control', 'no-store');
        return c.json({ version });
      });

      ctx.onEnabledChange(() => {
        notify();
      });

      ctx.service(
        'updates',
        async (signal) => {
          const intervalMs = Math.max(100, o.autoCheckIntervalMs ?? DEFAULT_AUTO_CHECK_MS);
          let priceTimer: ReturnType<typeof setTimeout> | undefined;
          let generation = 0;

          const schedule = (delay: number) => {
            const policy = updates.policy();
            if (signal.aborted || offline || !policy.automatic || !policy.configured) return;
            const mine = generation;
            priceTimer = setTimeout(async () => {
              if (signal.aborted || generation !== mine) return;
              try {
                await updates.check('scheduled', signal);
              } catch (e) {
                if (!signal.aborted && generation === mine) {
                  ctx.logger('pricing: scheduled price check failed (' + (e instanceof Fail ? e.code : 'failed') + ')');
                }
              }
              if (generation === mine) {
                ctx.broadcast({ t: 'changed' });
                schedule(updates.delay(intervalMs));
              }
            }, delay);
            priceTimer.unref?.();
          };

          const resetPrices = () => {
            generation++;
            clearTimeout(priceTimer);
            priceTimer = undefined;
            updates.reset();
          };

          schedule(0);

          const unsub = ctx.settings.onChange((changes) => {
            if (!changes.some((ch) => ch.key === PricingKey.AutoUpdate || ch.key === PricingKey.Url)) return;
            resetPrices();
            schedule(0);
            ctx.broadcast({ t: 'changed' });
          });

          await new Promise<void>((resolve) => {
            if (signal.aborted) return resolve();
            signal.addEventListener('abort', () => resolve(), { once: true });
          });

          unsub();
          resetPrices();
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
