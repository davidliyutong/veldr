// The variable vault (docs/features/30-variable-vault.md): environment
// variables kept encrypted on the hub host, which coding agents on the
// machines read through an MCP server. Its panel in the right sidebar, and
// the file dialogs (export, import) on every page: openVaultExport() and
// openVaultImport() open them from anywhere.
import type { PluginDef } from '@host/contributions';
import { manifestBase } from '@host/manifest';
import { onBeforeTerminalLaunch } from '@host/terminals';
import { WorkspaceEnvService } from '@host/services';
import { resetVaultState } from './api';
import { bindVaultWork } from './work';
import { vaultManifest } from './manifest';
import { VaultSettingsExtra } from './SettingsExtra';
import { VaultDialogs } from './Transfer';
import { VaultPanel } from './VaultPanel';
import { vaultWorkspaceIndicator, workspaceEnvApi, warnBeforeLaunch } from './workspaceEnv';
import { VaultWorkspaceSection } from './WorkspaceSection';

export { openVaultExport, openVaultImport } from './dialogs';

export const vaultPlugin: PluginDef = {
  ...manifestBase(vaultManifest, { extra: VaultSettingsExtra }),
  activate(ctx) {
    bindVaultWork(ctx.signal);
    ctx.services.provide(WorkspaceEnvService, workspaceEnvApi);
    onBeforeTerminalLaunch(ctx, warnBeforeLaunch);
    ctx.onDeactivate(resetVaultState);
  },
  panels: [{ ...vaultManifest.panels[0], component: VaultPanel }],
  overlays: [{ ...vaultManifest.overlays[0], component: VaultDialogs }],
  workspaceDialogSections: [{ ...vaultManifest.workspaceDialogSections[0], component: VaultWorkspaceSection }],
  workspaceIndicator: vaultWorkspaceIndicator,
};
