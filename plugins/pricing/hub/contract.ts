import { service, type Context, type ServiceRef } from '../../../backend/plugin-api/plugin.ts';
import { manifest } from '../manifest.gen.ts';
import { estimateAiCost, type AiCostResult, type PricingSnapshot, type UserPrice } from '../shared/index.ts';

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
      /** Sequence within this hub boot. The charge ledger keeps its separate persistent scope. */
      readonly binding: number;
      readonly signal: AbortSignal;
      readonly snapshot: PricingSnapshot;
      readonly own?: Readonly<Record<string, UserPrice>>;
      readonly key: string;
      readonly version: string;
      readonly revision: string;
    };

export interface PricingService {
  scope(): string;
  active(): ActivePricing;
  onChanged(fn: () => void): () => void;
}
export const active = service<PricingService>()(manifest, 'active');
export type PriceSelection = Extract<ActivePricing, { enabled: true }>;
export const unpriced = (hidden = false): ActivePricing => ({
  enabled: false,
  key: hidden ? 'hidden' : 'disabled',
  version: '',
  revision: '',
});

export interface PricingReader {
  active(): ActivePricing;
  scope(): string | undefined;
}

/** Keep the ledger identifier across a temporary withdrawal, never a
 * callable from the previous provider. */
export function observePricing(
  ctx: Pick<Context, 'dispose' | 'signal' | 'run' | 'logger'>,
  ref: ServiceRef<PricingService>,
  offline: boolean,
  changed: () => void | Promise<void>,
): PricingReader {
  let scope: string | undefined;
  let detach: (() => void) | undefined;
  ref.subscribe(() => {
    detach?.();
    const fixed = ref.capture();
    const current = fixed?.current();
    if (current) scope = current.scope();
    detach = current?.onChanged(() => {
      if (!ctx.signal.aborted && fixed?.current()) void ctx.run(changed).catch((error) => ctx.logger(error.message));
    });
    return changed();
  });
  ctx.dispose(() => {
    detach?.();
  });
  return {
    scope: () => scope,
    active: () => (ctx.signal.aborted ? unpriced(offline) : (ref.current()?.active() ?? unpriced(offline))),
  };
}

/** Single authoritative AI request cost quote against a request-start ActivePricing snapshot. */
export function quoteAiCost(
  active: ActivePricing,
  provider: string,
  model: string,
  inputTokens?: number,
  outputTokens?: number,
): AiCostResult {
  return active.enabled && !active.signal.aborted
    ? estimateAiCost(active.snapshot, active.own, provider, model, inputTokens, outputTokens, active.revision)
    : estimateAiCost(undefined, undefined, provider, model, inputTokens, outputTokens);
}
