// Vault-owned WorkspaceEnvService implementation and Sidebar workspace indicator.
import { KeyRound } from 'lucide-react';
import { t } from '@host/i18n';
import { useStore } from '@host/windowState';
import type { WorkspaceIndicatorDef } from '@host/contributions';
import type { EnvInjectionNotice, WorkspaceEnvApi } from '@host/services';
import { useVault } from './api';
import { workspacePresetIds, workspacePresetNames } from './presetsModel';

function toastVaultLocked() {
  useStore
    .getState()
    .toast(
      t('vault.inject.locked'),
      { label: t('vault.workspace.presetsOpen'), run: () => useStore.getState().setPanel('vault') },
      undefined,
      'warning',
    );
}

/** Provides launch warnings and backend env-injection notices to core terminals and chats. */
export function warnBeforeLaunch(m: string, workspace: string) {
  const state = useVault.getState();
  if (state.status?.locked && workspacePresetIds(m, workspace, state.workspaceLinks).length > 0) {
    toastVaultLocked();
  }
}

export const workspaceEnvApi: WorkspaceEnvApi = {
  reportInjectionResult(result: EnvInjectionNotice) {
    const s = useStore.getState();
    if (result.locked) {
      toastVaultLocked();
    } else if (result.corrupt) {
      s.toast(t('vault.inject.corrupt'), undefined, undefined, 'warning');
    } else if (result.logFailed) {
      s.toast(t('vault.inject.logFailed'), undefined, undefined, 'warning');
    } else if (result.missing?.length) {
      s.toast(t('vault.inject.missing', { names: result.missing.join(', ') }), undefined, undefined, 'warning');
    }
  },
};

/** Sidebar workspace row indicator for workspaces with linked vault presets. */
export const vaultWorkspaceIndicator: WorkspaceIndicatorDef = {
  get(m: string, ws: string) {
    const names = workspacePresetNames(m, ws);
    if (!names.length) return undefined;
    return {
      label: t('vault.workspace.presetsIndicator', { names: names.join(', ') }),
      icon: KeyRound,
      tone: 'accent',
    };
  },

  subscribe(fn: () => void) {
    return useVault.subscribe((state, prev) => {
      if (state.workspaceLinks !== prev.workspaceLinks || state.presets !== prev.presets) fn();
    });
  },
};
