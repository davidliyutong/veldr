// @state usage-work | Window usage mutations and manual refreshes | plugin deactivation, window access change or machine retirement | repeat the action from Usage or Settings | retire active and retained work entries | Usage panel, settings and hub API
// @state-input usage-snapshots | Antigravity read checks snapshot availability and offline state
// @state-input machine-list | Machine removal or replacement retires machine-scoped usage writes
// @state-input write-context | Window access changes invalidate confirmations and pending writes
import { createWorkVisibility, machineOfWorkKey, toastUnhandledErrors, workKey, workOwner } from '@host/workOwner';

export type UsageWorkResult =
  | { readonly kind: 'agy-read' }
  | { readonly kind: 'deepseek'; readonly saved: boolean; readonly message: string }
  | { readonly kind: 'refresh'; readonly at: number };

export const USAGE_REFRESH_KEY = '\0refresh';
export const agyReadWorkKey = (machine: string) => workKey(machine, 'agy-read');
export const deepseekKeyWorkKey = (machine: string) => workKey(machine, 'deepseek-key');

export const usageWork = workOwner<string, UsageWorkResult | undefined, string>({ machineOf: machineOfWorkKey });
export const usageVisibility = createWorkVisibility<string>();

const offToast = toastUnhandledErrors(usageWork, usageVisibility);
if (import.meta.hot) {
  import.meta.hot.dispose(offToast);
}

export function bindUsageWork(signal: AbortSignal): () => void {
  usageWork.bind(signal);
  return () => usageWork.retire();
}
