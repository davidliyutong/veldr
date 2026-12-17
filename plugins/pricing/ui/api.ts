// Typed HTTP client and change bus for Model Pricing endpoints (/api/p/pricing/*).
import { ApiError, answer, jsonInit, request } from '@host/http';

export interface PriceRevision {
  sequence: number;
  verifiedAt: string;
  expiresAt: string;
  sha256: string;
  version: string;
  revision: string;
  signer: string;
}

export interface PricingStatus {
  unavailable?: { active: boolean; available: boolean };
  attemptedAt?: string;
  checkedAt?: string;
  failure?: string;
  automatic?: boolean;
  configured?: boolean;
  offline?: boolean;
  version: string;
  bundled: string;
  active?: PriceRevision;
  available?: PriceRevision;
  stale: boolean;
}

export async function pricingStatus(signal: AbortSignal): Promise<PricingStatus> {
  const status = await answer<PricingStatus>(await request('/api/p/pricing', { signal }));
  const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  if (
    !status ||
    (status.unavailable !== undefined &&
      (typeof status.unavailable?.active !== 'boolean' || typeof status.unavailable?.available !== 'boolean')) ||
    !digest(status.version) ||
    !digest(status.bundled) ||
    [status.active, status.available].some(
      (row) => row && (!digest(row.version) || !digest(row.revision) || !Number.isSafeInteger(row.sequence)),
    )
  )
    throw new ApiError('invalid_result');
  return status;
}

export async function stagePricing(raw: string, signature: string, signal: AbortSignal): Promise<PriceRevision> {
  return answer<PriceRevision>(await request('/api/p/pricing/import', { ...jsonInit('POST', { raw, signature }), signal }));
}

export async function applyPricing(revision: string, signal: AbortSignal): Promise<{ version: string }> {
  return answer<{ version: string }>(await request('/api/p/pricing/apply', { ...jsonInit('POST', { revision }), signal }));
}

export async function checkPricing(signal: AbortSignal): Promise<PriceRevision> {
  return answer<PriceRevision>(await request('/api/p/pricing/check', { method: 'POST', signal }));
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
