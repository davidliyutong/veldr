// @state git-work | User-requested Git commit and diff write work per repository | plugin deactivation, access change or machine loss | continue multi-step commits and diff saves across panel hide, unmount or machine switch | retire on deactivation and toast failures when hidden or unmounted | Git user mutations
// @state-input plugin-activation | Deactivating Git retires pending user mutations
// @state-input window-access | Identity changes invalidate pending Git mutations
// @state-input machine-list | Removing or replacing a machine retires only its pending Git work
import { createWorkVisibility, machineOfWorkKey, toastUnhandledErrors, workKey, workOwner } from '@host/workOwner';
import { errorText } from './api';

export const commitWorkKey = (m: string, root: string) => workKey(m, 'commit', root);
export const diffWorkKey = (m: string, repo: string, path: string, mode: string) => workKey(m, 'diff', repo, path, mode);

export const gitWork = workOwner<string, boolean | void, string>({
  machineOf: machineOfWorkKey,
  formatError: (error) => errorText(error),
});

export const gitWorkVisibility = createWorkVisibility<string>();

toastUnhandledErrors(gitWork, gitWorkVisibility);

export function bindGitWork(signal: AbortSignal): void {
  gitWork.bind(signal);
}

/** Retires pending and retained Git work entries (tests). */
export function resetGitWork(): void {
  gitWork.retire();
}
