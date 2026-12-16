// A panel's header (docs/features/27-plugins.md, 52-ui-components.md#panels):
// every panel of the right sidebar has one, the kit's PanelHeader, in the
// sidebar (RightBar) and in its pane's header when it is a pane (registry.ts
// panelView), drawn from the same data. A panel declares the actions that
// need only its plugin's state as PanelDef.actions; those that act on what
// its body holds (a tree's selection, a field's query, the tab shown) its
// body draws with the kit's PanelActions, which puts them in the header's
// slot, or says with usePanelHeader (its tabs, New, its selection mode, its
// blank-area menu, its scope and filter). This module gives a pane's header
// and body that slot and that store.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from 'react';
import { Puzzle } from 'lucide-react';
import { PluginBoundary } from './PluginBoundary';
import { t } from '../i18n';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { PanelInstance } from '../state/panelInstance';
import type { ActionBarItem } from '@workspace/ui/ActionBar';
import { PanelActionsSlot } from '@workspace/ui/PanelActions';
import { EmptyState } from '@workspace/ui/States';
import {
  createPanelHeaderStore,
  PanelHeader,
  PanelHeaderRows,
  PanelHeaderSlot,
  usePanelHeaderConfig,
  type PanelHeaderStore,
} from '@workspace/ui/PanelHeader';

// The slots and header stores of panels shown as panes, by pane: the pane's
// header and its body are drawn apart, the header registering its slot
// here, the body its store.
const paneSlots = new Map<string, HTMLElement>();
const paneStores = new Map<string, PanelHeaderStore>();
const listeners = new Set<() => void>();
const changed = () => {
  for (const l of listeners) l();
};

/** The header of the pane pane puts its slot here (null when it goes). */
export function setPaneSlot(pane: string, el: HTMLElement | null) {
  if (el ? paneSlots.get(pane) === el : !paneSlots.has(pane)) return;
  if (el) paneSlots.set(pane, el);
  else paneSlots.delete(pane);
  changed();
}

function setPaneStore(pane: string, store: PanelHeaderStore, on: boolean) {
  if (on) paneStores.set(pane, store);
  else if (paneStores.get(pane) === store) paneStores.delete(pane);
  else return;
  changed();
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

/** The slot of the pane pane's header. */
export function usePaneSlot(pane: string): HTMLElement | null {
  return useSyncExternalStore(subscribe, () => paneSlots.get(pane) ?? null);
}

function usePaneStore(pane: string): PanelHeaderStore | null {
  return useSyncExternalStore(subscribe, () => paneStores.get(pane) ?? null);
}

/** The custom items of a panel's header, before its fixed group: the
 * actions it declares (PanelDef.actions, in its plugin's error boundary),
 * the slot its body draws into with PanelActions, then the actions its
 * body says with usePanelHeader. They fold into the header's "⋯" as one,
 * each by its buttons' names. */
export function panelActionItems(o: {
  title: string;
  actions?: ComponentType;
  /** The plugin, for the error boundary; its key. */
  pluginId?: string;
  resetKey: string;
  slot(el: HTMLElement | null): void;
  own?: readonly ActionBarItem[];
}): ActionBarItem[] {
  const Actions = o.actions;
  const items: ActionBarItem[] = [];
  if (Actions) {
    items.push({
      id: 'panel.declared',
      kind: 'custom',
      label: o.title,
      render: () => (
        <PluginBoundary plugin={o.title} pluginId={o.pluginId} compact resetKey={o.resetKey}>
          <Actions />
        </PluginBoundary>
      ),
    });
  }
  items.push({ id: 'panel.slot', kind: 'custom', label: o.title, slotRef: o.slot });
  if (o.own) items.push(...o.own);
  return items;
}

/** What a pane's header gives the header of a panel drawn in it: the pane's
 * own actions (its splits and Maximize, after the panel's own, folding by
 * their priorities as every pane's do), its menu (its "⋯" after the
 * panel's own), Move to Sidebar and Close: one row, the pane's. */
export interface PanelPanePlace {
  actions?: readonly ActionBarItem[];
  menu(): MenuEntry[];
  onMoveBack?(): void;
  onClose?(): void;
  closeLabel: string;
  closeCommand?: string;
}

export const PanelPanePlace = createContext<PanelPanePlace | null>(null);

/** The heading of a panel's pane (its PaneViewDef.header): its icon, then
 * the panel's header (the kit's PanelHeader, its first row, in the pane's
 * header: the title, the panel's actions, New, Select, "⋯" with the
 * pane's menu, Move to Sidebar, Close). */
export function PanelPaneHeader({
  pane,
  icon: Icon,
  title,
  actions,
}: {
  pane: string;
  icon: ComponentType<{ className?: string }>;
  title: string;
  actions?: ComponentType;
}) {
  const place = useContext(PanelPanePlace);
  const own = usePanelHeaderConfig(usePaneStore(pane));
  const slot = useCallback((el: HTMLElement | null) => setPaneSlot(pane, el), [pane]);
  const menu = place || own.menu ? () => [...(own.menu?.() ?? []), 'sep' as const, ...(place?.menu() ?? [])] : undefined;
  return (
    <>
      <Icon className="pane-kind" />
      <PanelHeader
        {...own}
        embedded
        title={title}
        actions={[...panelActionItems({ title, actions, resetKey: pane, slot, own: own.actions }), ...(place?.actions ?? [])]}
        menu={menu}
        onMoveBack={place?.onMoveBack}
        onHide={place?.onClose}
        hideLabel={place?.closeLabel}
        hideCommand={place?.closeCommand}
      />
    </>
  );
}

/** A panel's body in a pane, its own actions going to the pane's header,
 * its tabs, scope and filter above it. */
export function PanelPaneBody({ pane, id, children }: { pane: string; id: string; children?: ReactNode }) {
  const slot = usePaneSlot(pane);
  const [store] = useState(createPanelHeaderStore);
  useEffect(() => {
    setPaneStore(pane, store, true);
    return () => setPaneStore(pane, store, false);
  }, [pane, store]);
  const own = usePanelHeaderConfig(store);
  const rows = own.tabs || own.scope || own.filter;
  return (
    <div className="panel-pane" data-panel={id}>
      {rows && (
        <div className="panel-pane-head">
          <PanelHeaderRows tabs={own.tabs} selection={own.selection} scope={own.scope} filter={own.filter} />
        </div>
      )}
      <div className="panel-pane-body">
        <PanelHeaderSlot.Provider value={store}>
          <PanelActionsSlot.Provider value={slot}>
            <PanelInstance.Provider value={pane}>{children}</PanelInstance.Provider>
          </PanelActionsSlot.Provider>
        </PanelHeaderSlot.Provider>
      </div>
    </div>
  );
}

/** A pane of a panel its plugin no longer has. */
export function PanelPaneUnknown() {
  return (
    <div className="plugin-pane-off">
      <EmptyState icon={<Puzzle />}>{t('plugins.panelUnknown')}</EmptyState>
    </div>
  );
}
