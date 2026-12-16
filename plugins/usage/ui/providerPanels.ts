import { lazy } from 'react';
import type { ProviderPanel } from '@host/providerPanels';

export const panels: ProviderPanel[] = [
  {
    id: 'usage.agent',
    type: 'agent',
    component: lazy(() => import('./AgentPanel').then((m) => ({ default: m.UsageAgentPanel }))),
  },
];
