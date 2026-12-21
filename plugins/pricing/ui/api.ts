// Typed HTTP client and change bus for Model Pricing endpoints (/api/p/pricing/*).
import { answer, request } from '@host/http';

export interface PricingStatus {
  offline: boolean;
  /** '' without a table. */
  version: string;
  /** The models the table prices. */
  models: number;
  attemptedAt?: string;
  checkedAt?: string;
  /** The error code of the last check when it failed. */
  failure?: string;
  /** When the next automatic check runs. */
  nextAt?: string;
}
export async function pricingStatus(signal: AbortSignal) {
  return answer<PricingStatus>(await request('/api/p/pricing', { signal }));
}
export async function checkPricing(signal: AbortSignal) {
  return answer<{ version: string; changed: boolean }>(await request('/api/p/pricing/check', { method: 'POST', signal }));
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
