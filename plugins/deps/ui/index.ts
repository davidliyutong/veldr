import { lazy } from 'react';
import type { ResidentInstaller } from '@host/resident';
import { registerSectionExtension } from '@host/settingsPages';
import { installMessages } from './api';
import './deps.css';

const DependenciesPanel = lazy(() => import('./DependenciesPanel').then((m) => ({ default: m.DependenciesPanel })));

export const install: ResidentInstaller = (plan) => {
  installMessages(plan);
  registerSectionExtension(plan, 'deps', {
    footer: DependenciesPanel,
    refreshOnSave: (key) => key.startsWith('deps.'),
    items: [
      { label: 'deps.channel.title', keywords: ['manifest', 'mirror'] },
      { label: 'deps.table.title', keywords: ['pin', 'rollback', 'override'] },
      { label: 'deps.doctor.title', keywords: ['doctor'] },
    ],
  });
};
