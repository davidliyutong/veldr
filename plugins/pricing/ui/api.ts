// Typed HTTP client and change bus for Model Pricing endpoints (/api/p/pricing/*).
import { answer, request } from '@host/http';

export interface PricingStatus {
  offline: boolean;
  version: string;
  attemptedAt?: string;
  checkedAt?: string;
}
export async function pricingStatus(signal: AbortSignal) {
  return answer<PricingStatus>(await request('/api/p/pricing', { signal }));
}
export async function checkPricing(signal: AbortSignal) {
  return answer<{ version: string }>(await request('/api/p/pricing/check', { method: 'POST', signal }));
}
const pricingListeners = new Set<() => void>();

/** Subscribes to /ws `{ plugin: 'pricing', data: { t: 'changed' } }` updates. */
export function onPricingChanged(fn: () => void): () => void {
  const listener = () => fn();
  pricingListeners.add(listener);
  return () => {
    pricingListeners.delete(listener);
  };
}

export function notifyPricingChanged(): void {
  for (const fn of [...pricingListeners]) if (pricingListeners.has(fn)) fn();
}
