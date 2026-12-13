// The variable vault (docs/features/30-variable-vault.md): environment
// variables kept encrypted on the hub host, which coding agents on the
// machines read through an MCP server. Its panel in the right sidebar, and
// the approval prompts and the file dialogs (export, import) on every page:
// openVaultExport() and openVaultImport() open them from anywhere.
import type { PluginDef } from '../api';
import { manifestBase, manifestSettings } from '../lazy';
import { WorkspaceEnvService } from '../platform';
import { VaultApprovals } from './Approvals';
import { vaultManifest } from './manifest';
import { VaultSettingsExtra } from './SettingsExtra';
import { VaultDialogs } from './Transfer';
import { VaultPanel } from './VaultPanel';
import { vaultWorkspaceIndicator, workspaceEnvApi } from './workspaceEnv';
import { VaultWorkspaceSection } from './WorkspaceSection';

export { openVaultExport, openVaultImport } from './dialogs';

export const vaultPlugin: PluginDef = {
  ...manifestBase(vaultManifest),
  activate(ctx) {
    ctx.services.provide(WorkspaceEnvService, workspaceEnvApi);
  },
  panels: [{ ...vaultManifest.panels[0], component: VaultPanel }],
  overlays: [
    { ...vaultManifest.overlays[0], component: VaultApprovals },
    { ...vaultManifest.overlays[1], component: VaultDialogs },
  ],
  workspaceDialogSections: [{ ...vaultManifest.workspaceDialogSections[0], component: VaultWorkspaceSection }],
  workspaceIndicator: vaultWorkspaceIndicator,
  settings: manifestSettings(vaultManifest.settings, { extra: VaultSettingsExtra }),
};
