// @state vault-work | Vault mutation and secret-release flight state | plugin deactivation or access change | retire active work without caching secrets | never retain values in settled state (retain: 'none') | Hub variable vault
// @state-input write-context | Window access changes retire active vault mutations
import {
  confirmWork,
  createWorkVisibility,
  toastUnhandledErrors,
  useWork,
  useWorkVisibility,
  workOwner,
  type WorkRunContext,
  type WorkRunOptions,
  type WorkSettledState,
} from '@host/workOwner';
import { t } from '@host/i18n';
import { settingValue } from '@host/settings';
import { errorText, VaultError } from './api';

/** The days within which biometrics unlock after the passphrase (the
 * setting vault.passphraseDays), for the message that it is due. */
export function passphraseDays(): number {
  const v = settingValue('vault.passphraseDays');
  return typeof v === 'number' && v > 0 ? v : 14;
}

/** Formats any Vault work failure into localized copy (never includes secret text). */
export function vaultErrorText(e: unknown): string {
  if (e instanceof VaultError) {
    if (e.code === 'passphrase_due') return t('vault.gate.due', { days: passphraseDays() });
    if (e.code === 'unlock_stale') return t('vault.gate.stale');
    const text = errorText(e);
    return e.variable ? `${e.variable}: ${text}` : text;
  }
  return errorText(e);
}

/** Maps dynamic work keys (e.g. `vars:release:reveal:API_KEY`) to their view's
 * visibility surface (`vars:release`) so errors show inline when visible and
 * toast when the view has unmounted or hidden. */
function visibilityKey(key: string): string {
  const parts = key.split(':');
  return parts.length > 2 ? `${parts[0]}:${parts[1]}` : key;
}

// CRITICAL SECURITY INVARIANT: plain-text secrets MUST NEVER enter workOwner
// state. maxSettled: 0, retain: 'none', and void result type enforce this at
// both the type and runtime boundaries.
export const vaultWork = workOwner<string, void, string>({
  formatError: vaultErrorText,
  maxSettled: 0,
});

export const vaultVisibility = createWorkVisibility<string>();

const offVaultToast = toastUnhandledErrors(vaultWork, vaultVisibility, {
  filter: (_error, key) => !vaultVisibility.isVisible(visibilityKey(key)),
});

if (import.meta.hot) {
  import.meta.hot.dispose(offVaultToast);
}

export function bindVaultWork(signal: AbortSignal): void {
  vaultWork.bind(signal);
}

export function runVaultWork(
  key: string,
  exec: (ctx: WorkRunContext) => Promise<void>,
  opts?: Omit<WorkRunOptions, 'retain'>,
): Promise<WorkSettledState<void, string> | undefined> {
  return vaultWork.run(key, exec, { ...opts, retain: 'none' });
}

export function confirmVaultWork(
  key: string,
  ask: (signal: AbortSignal) => Promise<boolean>,
  exec: (ctx: WorkRunContext) => Promise<void>,
  opts?: Omit<WorkRunOptions, 'retain'>,
): Promise<WorkSettledState<void, string> | undefined> {
  return confirmWork(vaultWork, key, ask, exec, { ...opts, retain: 'none' });
}

export function useVaultWork(key: string | undefined, shown?: boolean) {
  return useWork(vaultWork, key, { visibility: vaultVisibility, shown });
}

export function useVaultVisibility(key: string | undefined, shown?: boolean) {
  return useWorkVisibility(vaultVisibility, key, shown);
}
