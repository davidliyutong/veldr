import { lazy } from 'react';
import type { ProviderPanel } from '@host/providerPanels';

export const panels: ProviderPanel[] = [
  {
    id: 'chat.agent',
    type: 'agent',
    component: lazy(() => import('./AgentPanel').then((m) => ({ default: m.ChatAgentPanel }))),
    rowStatus: lazy(() => import('./AgentReach').then((m) => ({ default: m.ChatAgentReach }))),
  },
];
