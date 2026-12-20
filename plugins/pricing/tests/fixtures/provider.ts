import { defineHubPlugin } from '../../../../backend/kernel/plugins/plugin.ts';
import { manifest } from '../../manifest.gen.ts';
import { active, type PricingService } from '../../hub/contract.ts';
import { declarations } from '../../hub/declarations.ts';

// A fixed price source instead of a network download. Publication and
// withdrawal still use the consumer's real binding and cancellation signal.
export function priceProvider(source: PricingService) {
  return defineHubPlugin(manifest, { ...declarations, routes: [] }, (ctx) => {
    ctx.provide(active, {
      scope: () => source.scope(),
      onChanged: (fn) => source.onChanged(fn),
      active() {
        const prices = source.active();
        return prices.enabled ? { ...prices, binding: ctx.activation.seq, signal: ctx.signal } : prices;
      },
    });
  });
}
