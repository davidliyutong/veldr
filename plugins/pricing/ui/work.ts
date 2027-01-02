// @state pricing-work | Pricing plugin activation and check key | plugin deactivation or access change | retain manual refresh outcome and busy state across settings navigation | retire active check on plugin deactivation or access change | Hub model pricing refresh
// @state-input window-access | Identity changes retire active price table checks
// @state-input plugin-activation | Deactivating the pricing plugin retires active price checks
import { ApiError } from '@host/http';
import { t } from '@host/i18n';
import { createWorkVisibility, toastUnhandledErrors, workOwner } from '@host/workOwner';
import { checkPricing, notifyPricingChanged } from './api';

/** Why a check failed, in words: the codes of POST /check and of the
 * status's failure. */
export function pricingFailureText(code: string): string {
  if (code === 'offline') return t('pricing.error.offline');
  if (code === 'manifest_url_refused') return t('pricing.error.address');
  if (code === 'pricing_invalid') return t('error.pricing_invalid');
  return t('pricing.error.refresh');
}

export const pricingWork = workOwner<'check', { readonly changed: boolean }, string>({
  formatError: (err) => pricingFailureText(err instanceof ApiError && err.code ? err.code : 'failed'),
});
export const pricingVisibility = createWorkVisibility<'check'>();

toastUnhandledErrors(pricingWork, pricingVisibility);

function bindLivePricingWork() {
  const ac = new AbortController();
  pricingWork.bind(ac.signal);
  return ac;
}

bindLivePricingWork();

export function bindPricingWork(signal: AbortSignal): void {
  pricingWork.bind(signal);
}

export function resetPricingWork(): void {
  pricingWork.retire();
  bindLivePricingWork();
}

if (import.meta.env?.MODE === 'test') globalThis.registerRendererReset?.('state', resetPricingWork);

export function runCheckPricing() {
  return pricingWork.run('check', async ({ signal }) => {
    try {
      const { changed } = await checkPricing(signal);
      return { changed };
    } finally {
      if (!signal.aborted) notifyPricingChanged();
    }
  });
}
