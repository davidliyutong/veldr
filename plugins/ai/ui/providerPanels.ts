import { lazy } from 'react';
import type { ProviderPanel } from '@host/providerPanels';

export const panels: ProviderPanel[] = [
  {
    id: 'ai.agent',
    type: 'agent',
    component: lazy(() => import('./AgentPanel').then((m) => ({ default: m.AiAgentPanel }))),
  },
  {
    id: 'ai.local',
    type: 'local',
    replacesModels: true,
    component: lazy(() => import('./LocalModels').then((m) => ({ default: m.LocalModelsPanel }))),
  },
];
