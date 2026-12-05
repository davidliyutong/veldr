// A panel's header actions (docs/features/27-plugins.md): every panel of the
// right sidebar has one header, its title and then its actions, in the
// sidebar (RightBar's .panel-head) and in its pane's header when it is a
// pane (registry.ts panelView). A panel declares the actions that need only
// its plugin's state as PanelDef.actions, which the header draws; those
// that act on what its body holds (a tree's selection, a field's query, the
// tab shown) its body draws with the kit's PanelActions, which puts them in
// the header's slot. This module gives a pane's header and body that slot.
import { useCallback, useRef, useSyncExternalStore, type ComponentType, type ReactNode } from 'react';
import { PanelActionsSlot } from '../ui/PanelActions';

// The slots of panels shown as panes, by pane: the pane's header and its
// body are drawn apart, the header registering its slot here.
const paneSlots = new Map<string, HTMLElement>();
const listeners = new Set<() => void>();

/** The header of the pane pane puts its slot here (null when it goes). */
export function setPaneSlot(pane: string, el: HTMLElement | null) {
  if (el ? paneSlots.get(pane) === el : !paneSlots.has(pane)) return;
  if (el) paneSlots.set(pane, el);
  else paneSlots.delete(pane);
  for (const l of listeners) l();
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

/** The slot of the pane pane's header. */
export function usePaneSlot(pane: string): HTMLElement | null {
  return useSyncExternalStore(subscribe, () => paneSlots.get(pane) ?? null);
}

/** The heading of a panel's pane (its PaneViewDef.header): its icon, title
 * and actions, then the pane's own buttons (PaneHeader). */
export function PanelPaneHeader({
  pane,
  icon: Icon,
  title,
  actions: Actions,
}: {
  pane: string;
  icon: ComponentType<{ className?: string }>;
  title: string;
  actions?: ComponentType;
}) {
  const observer = useRef<MutationObserver>(undefined);
  const slot = useCallback(
    (el: HTMLElement | null) => {
      setPaneSlot(pane, el);
      observer.current?.disconnect();
      if (!el) return;
      // The pane's header is one stop of the Tab key, its buttons reached
      // with the arrows (PaneHeader), also those the body puts here later.
      const quiet = () => el.querySelectorAll('button').forEach((b) => (b.tabIndex = -1));
      quiet();
      observer.current = new MutationObserver(quiet);
      observer.current.observe(el, { childList: true, subtree: true });
    },
    [pane],
  );
  return (
    <>
      <Icon className="pane-kind" />
      <span className="pane-title" title={title}>
        {title}
      </span>
      <span className="panel-actions">
        {Actions && <Actions />}
        <span className="panel-actions-slot" ref={slot} />
      </span>
    </>
  );
}

/** A panel's body in a pane, its own actions going to the pane's header. */
export function PanelPaneBody({ pane, id, children }: { pane: string; id: string; children?: ReactNode }) {
  const slot = usePaneSlot(pane);
  return (
    <div className="panel-pane" data-panel={id}>
      <PanelActionsSlot.Provider value={slot}>{children}</PanelActionsSlot.Provider>
    </div>
  );
}
