// A panel's body under a header, as RightBar draws it: what the body draws
// with PanelActions lands in the header's slot (data-panel-actions), before
// the body, and what it says with usePanelHeader (its actions, New, Select,
// its "⋯" menu, tabs, scope) is drawn by the kit's PanelHeader above it, so
// tests find a panel's header as users do.
import { createElement, useState, type ComponentType, type ReactNode } from 'react';
import { createPanelHeaderStore, PanelActionsSlot, PanelHeader, PanelHeaderSlot, usePanelHeaderConfig, type PanelHeaderStore } from '../ui';

function Header({ store }: { store: PanelHeaderStore }) {
  const own = usePanelHeaderConfig(store);
  return createElement(PanelHeader, { ...own, title: 'Panel' });
}

function InPanel({ children }: { children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [store] = useState(createPanelHeaderStore);
  return createElement(
    'div',
    { 'data-in-panel': '' },
    createElement(Header, { store }),
    createElement('div', { 'data-panel-actions': '', ref: setSlot }),
    createElement(PanelHeaderSlot.Provider, { value: store }, createElement(PanelActionsSlot.Provider, { value: slot }, children)),
  );
}

/** Body in a panel, its header actions drawn too. */
export function inPanel(body: ComponentType, props?: Record<string, unknown>) {
  return createElement(InPanel, null, createElement(body, props));
}
