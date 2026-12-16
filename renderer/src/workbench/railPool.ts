// The tools of the rail's two groups, in the rail's order: the right
// sidebar's (Next / Previous Sidebar Tool in commands.ts, Toggle Right
// Sidebar) and the dock's (Toggle Bottom Panel); a swipe (swipe.ts) goes
// through the group of the panel shown last.
import type { PanelDef } from '../plugin-host/api';
import { activePanels } from '../plugin-host/registry';
import { orderRailItems, panelPlace, useStore, type PanelPlace } from '../state/store';

/** The tools a group of the rail shows (those at the right, or at the
 * bottom), or every one of the group when the user hid them all. */
export function railPool(place: PanelPlace = 'right'): PanelDef[] {
  const s = useStore.getState();
  const ordered = orderRailItems(activePanels(s.machineId), s.railOrder).filter((p) => panelPlace(p.id, s.panelPlaces) === place);
  const visible = ordered.filter((p) => !s.hiddenRailPanels.includes(p.id));
  return visible.length > 0 ? visible : ordered;
}

/** The tool the sidebar shows when opened: the one shown last, else the first. */
export const sidebarPanel = (pool: PanelDef[]): string | undefined =>
  (pool.find((p) => p.id === useStore.getState().lastPanel) ?? pool[0])?.id;

/** The tool the dock shows when opened: the one it showed last, else the first. */
export const dockPanel = (pool: PanelDef[]): string | undefined => (pool.find((p) => p.id === useStore.getState().lastDock) ?? pool[0])?.id;

/** The group a swipe steps through: the one a panel was shown in last,
 * unless it has none. */
export function swipePlace(): PanelPlace {
  const last = useStore.getState().lastPlace;
  const other: PanelPlace = last === 'bottom' ? 'right' : 'bottom';
  return railPool(last).length > 0 || railPool(other).length === 0 ? last : other;
}
