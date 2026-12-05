// What features add to a provider's page in Settings › AI: the local
// engine's models are downloaded and removed by the AI assistant, which
// adds its panel for the local entry here (plugins/ai/index.ts). A panel
// may also put a status on the entry's row in the list of providers (the
// chats: an agent no connected machine has).

import { createElement, Fragment, Suspense, type ComponentType } from 'react';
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
  /** A status of the entry the feature knows, on its row in the list of
   * providers (a badge of the UI kit, or nothing). */
  rowStatus?: ComponentType<ProviderPanelProps>;
}

export const useProviderPanels = create<{ list: readonly ProviderPanel[] }>(() => ({ list: [] }));

/** Adds a panel (one of the same id is replaced). */
export function registerProviderPanel(panel: ProviderPanel): () => void {
  useProviderPanels.setState((s) => ({ list: [...s.list.filter((p) => p.id !== panel.id), panel] }));
  return () => useProviderPanels.setState((s) => ({ list: s.list.filter((p) => p !== panel) }));
}

/** The statuses the panels of an entry's type put on its row. */
export function ProviderRowStatus(props: ProviderPanelProps) {
  const list = useProviderPanels((s) => s.list);
  const own = list.filter((x) => x.type === props.provider.type && x.rowStatus);
  if (own.length === 0) return null;
  return createElement(
    Suspense,
    { fallback: null },
    own.map((x) => createElement(Fragment, { key: x.id }, createElement(x.rowStatus!, props))),
  );
}
