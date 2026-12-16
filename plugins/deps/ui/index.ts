import type { ResidentInstaller } from '@host/resident';
import { registerSectionExtension } from '@host/settingsPages';
import { DependenciesPanel } from './DependenciesPanel';
import { installMessages } from './api';
import './deps.css';

export const install: ResidentInstaller = (plan) => {
  installMessages(plan);
  registerSectionExtension(plan, 'deps', {
    footer: DependenciesPanel,
    refreshOnSave: (key) => key.startsWith('deps.'),
    items: [
      { label: 'deps.price.title', keywords: ['pricing', 'prices'] },
      { label: 'deps.channel.title', keywords: ['manifest', 'mirror'] },
      { label: 'deps.table.title', keywords: ['pin', 'rollback', 'override'] },
      { label: 'deps.doctor.title', keywords: ['doctor'] },
    ],
  });
};
