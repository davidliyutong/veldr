// @state provider-work | Window AI provider mutations, endpoint tests and model picker additions | resident teardown or window access change | repeat the action in AI provider settings | retire active and retained work entries | Provider catalog and settings
// @state-input models | Provider edits follow entry revisions and invalidate discovered models
// @state-input write-context | Window access changes invalidate confirmations and pending writes
import { createWorkVisibility, toastUnhandledErrors, workOwner } from '@host/workOwner';
import { shareResident } from '@host/resident';
import { providerErrorText, useProviders } from '@host/owned/providers';
import { nameOf } from '@host/aiLabels';

export type ProviderWorkResult =
  | { readonly kind: 'endpoint'; readonly revision: string; readonly text: string }
  | { readonly kind: 'created'; readonly id: string }
  | undefined;

export const AI_PAGE_WORK_KEY = 'ai-page';
export const ADD_PROVIDER_WORK_KEY = 'add-provider';
export const endpointWorkKey = (id: string) => `endpoint:${id}`;
export const removeProviderWorkKey = (id: string) => `remove:${id}`;
export const pickerWorkKey = (purposeId: string, label: string) => `picker:${purposeId}:${label}`;

const formatProviderError = (error: unknown) =>
  providerErrorText(error, {
    names: (id) => {
      const row = useProviders.getState().providers.find((x) => x.id === id);
      return row ? nameOf(row) : id;
    },
  });

export const providersWork = workOwner<string, ProviderWorkResult, string>({ formatError: formatProviderError });
export const providersVisibility = createWorkVisibility<string>();

const offToast = toastUnhandledErrors(providersWork, providersVisibility);
if (import.meta.hot) {
  import.meta.hot.dispose(offToast);
}

export const installProviderWork = shareResident((own) => {
  const ac = new AbortController();
  providersWork.bind(ac.signal);
  own(() => ac.abort());
});
