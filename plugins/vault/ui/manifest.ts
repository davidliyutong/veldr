// Lightweight static manifest for the Variable Vault plugin: shared by the
// lazy shell in plugins/index.ts and the full plugin in index.ts.
import { KeyRound } from 'lucide-react';
import type { LazyPluginStub } from '@host/manifest';
import { vaultMessage } from './api';

export const vaultManifest = {
  id: 'vault',
  title: 'plugins.vault.title',
  description: 'plugins.vault.description',
  icon: KeyRound,
  activationEvents: ['onStartupFinished', 'onService:vault.workspaceEnv'],
  settings: {
    section: 'vault',
    hasExtra: true,
    items: [
      { label: 'vault.guard.title', keywords: ['Touch ID', 'Windows Hello', 'WebAuthn', 'passkey'] },
      { label: 'vault.import.title' },
      { label: 'vault.export.title' },
    ],
  },
  panels: [{ id: 'vault', title: 'plugins.vault.title', icon: KeyRound, command: 'view.panel.vault' }],
  overlays: [{ id: 'vault.approvals' }, { id: 'vault.dialogs' }],
  workspaceDialogSections: [{ id: 'vault.presets' }],
  onMessage: vaultMessage,
} as const satisfies LazyPluginStub;
