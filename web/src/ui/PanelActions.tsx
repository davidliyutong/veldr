// A panel's actions drawn by its body, in the panel's header
// (docs/features/27-plugins.md): the header (the right sidebar's, or its
// pane's) gives its slot to the body (PanelActionsSlot), and PanelActions
// puts what it holds there, after the actions the panel declares
// (PanelDef.actions).
import { createContext, useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/** Where a panel's body puts its header actions: the header's slot. */
export const PanelActionsSlot = createContext<HTMLElement | null>(null);

/** Header actions drawn by a panel's body, in its header after the ones it
 * declares. Nothing while the body is not under a header (or before the
 * header is drawn). */
export function PanelActions({ children }: { children: ReactNode }) {
  const slot = useContext(PanelActionsSlot);
  return slot ? createPortal(children, slot) : null;
}
