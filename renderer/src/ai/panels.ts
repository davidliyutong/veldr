// What features add to a provider's page in Settings › AI: the local
// engine's models are downloaded and removed by the AI assistant, which
// adds its panel for the local entry here (plugins/ai/ui). A panel
// may also put a status on the entry's row in the list of providers (the
// chats: an agent no connected machine has).

import type { ComponentType } from 'react';
import { residentRegistry, type ResidentPlan } from '../core/residentRegistry';
import { create } from 'zustand';
import type { providers as Contract } from '../core/builtinContracts';

export interface ProviderPanelProps {
  provider: Contract.ProviderView;
}

export interface ProviderPanel {
  id: string;
  /** Injected by the generated catalog, independent of the panel name. */
  owner?: string;
  type: Contract.ProviderType;
  component: ComponentType<ProviderPanelProps>;
  /** The panel lists the entry's models itself (no model boxes). */
  replacesModels?: boolean;
  /** A status of the entry the feature knows, on its row in the list of
   * providers (a badge of the UI kit, or nothing). */
  rowStatus?: ComponentType<ProviderPanelProps>;
}

let serial = 0;
export const useProviderPanels = create<{ list: readonly (ProviderPanel & { registration: number })[] }>(() => ({ list: [] }));

const panels = residentRegistry<ProviderPanel & { registration: number }>('provider panel', (values) =>
  useProviderPanels.setState({ list: [...values.values()] }),
);
export function registerProviderPanel(plan: ResidentPlan, panel: ProviderPanel) {
  return panels.register(plan, JSON.stringify([panel.owner, panel.id]), { ...panel, registration: ++serial });
}
