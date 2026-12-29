// @state remote-work | Remote access settings, cloud login and device/pairing mutation flight state | hub access change or resident teardown | keep in-flight mutations completing across sub-tab switches and settings close | toast unhandled failures when their tab is hidden or unmounted | Hub remote configuration and device registry
// @state-input write-context | Window access changes retire active remote access mutations
import { createWorkVisibility, toastUnhandledErrors, useWork, useWorkVisibility, workOwner } from '@host/workOwner';

export const remoteWork = workOwner<string, void, string>({
  formatError: (error) => (error instanceof Error ? error.message : String(error)),
  maxSettled: 0,
});

export const remoteVisibility = createWorkVisibility<string>();

const offRemoteToast = toastUnhandledErrors(remoteWork, remoteVisibility);
if (import.meta.hot) import.meta.hot.dispose(offRemoteToast);

export function bindRemoteWork(signal: AbortSignal): void {
  remoteWork.bind(signal);
}

export function useRemoteWork(key: string) {
  return useWork(remoteWork, key, { visibility: remoteVisibility });
}

export function useRemoteVisibility(key: string) {
  return useWorkVisibility(remoteVisibility, key);
}
