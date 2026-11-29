// What features add to a provider's page in Settings › AI: the local
// engine's models are downloaded and removed by the AI assistant, which
// adds its panel for the local entry here (plugins/ai/index.ts).

import type { ComponentType } from 'react';
import { create } from 'zustand';
import type { ProviderType, ProviderView } from './types';

export interface ProviderPanelProps {
  provider: ProviderView;
  viewOnly: boolean;
}

export interface ProviderPanel {
  id: string;
  type: ProviderType;
  component: ComponentType<ProviderPanelProps>;
  /** The panel lists the entry's models itself (no model boxes). */
  replacesModels?: boolean;
}

export const useProviderPanels = create<{ list: readonly ProviderPanel[] }>(() => ({ list: [] }));

/** Adds a panel (one of the same id is replaced). */
export function registerProviderPanel(panel: ProviderPanel): () => void {
  useProviderPanels.setState((s) => ({ list: [...s.list.filter((p) => p.id !== panel.id), panel] }));
  return () => useProviderPanels.setState((s) => ({ list: s.list.filter((p) => p !== panel) }));
}
