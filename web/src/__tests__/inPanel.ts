// A panel's body under a header, as RightBar draws it: what the body draws
// with PanelActions lands in the header's slot (data-panel-actions), before
// the body, so tests find a panel's header actions as users do.
import { createElement, useState, type ComponentType, type ReactNode } from 'react';
import { PanelActionsSlot } from '../ui';

function InPanel({ children }: { children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return createElement(
    'div',
    { 'data-in-panel': '' },
    createElement('div', { 'data-panel-actions': '', ref: setSlot }),
    createElement(PanelActionsSlot.Provider, { value: slot }, children),
  );
}

/** Body in a panel, its header actions drawn too. */
export function inPanel(body: ComponentType, props?: Record<string, unknown>) {
  return createElement(InPanel, null, createElement(body, props));
}
