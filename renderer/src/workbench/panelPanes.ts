import { commandWindow } from '@workspace/ui/window';
// Panels of the right sidebar as panes: a panel (the file explorer, Source
// Control, AI usage, the vault) can also be a pane of the layout
// (`{view: {plugin, kind: 'panel', panel}}`), where it splits, moves, takes
// a tab and closes as any pane does, while its rail button still shows it
// in the sidebar. It becomes one by a drag of its rail button or of its
// title onto the panes (a pane's edge: split there; a tab: beside its
// focused pane; the rest of the tab bar or another workspace: a tab of
// its own), or by Open in Pane in its header (split beside the focused pane);
// Move to Sidebar in the pane's header closes the pane and shows the panel
// where it is placed (the right sidebar, the dock or the left sidebar).
//
// A rail button dragged along the rail reorders its group (the right
// sidebar's or the dock's); across the divider between them, or below the
// last button while no panel is at the bottom, it places the panel there.
// Dragged onto the left sidebar it becomes a section there, and a
// section's header dragged among the sections or onto the rail moves it
// the same way.

import { trackDrag, type Box, type DragStart } from './drag';
import { captureLayoutWrite } from './layoutTarget';
import { dropTargetAt, dropMarker, dropped, resolveDropPane, type DropTarget } from './paneDrag';
import { insertSlot, near } from './reorderDrag';
import { actions, current } from '../actions';
import { capturePlacement, whenLoaded } from '../actions/context';
import { panelScopeKey, SIDEBAR } from '../state/panelInstance';
import { orderRailItems, panelPlace, panelPlacement, placeRailId, useStore, type RailPlace, type UIState } from '../state/store';
import { terms } from '../state/terms';
import * as L from '../core/layout';
import { activePanels, capturePanel, findPanel, panelPlugin, PANEL_VIEW } from '../plugin-host/registry';
import type { PanelDef } from '../plugin-host/api';
import { t } from '../i18n';

/** Whether a pane shows a panel, and which. */
export function panelOfView(view: L.PluginView): PanelDef | undefined {
  return view.kind === PANEL_VIEW ? findPanel(view.plugin, view.panel) : undefined;
}

/** The pane showing panel id in the shown machine's selected tab, if any. */
function panelPaneHere(id: string, plugin?: string): string | undefined {
  const tab = current()?.tab;
  if (!tab) return undefined;
  const leaf = L.leavesOf(tab.root).find(
    (l) => L.isPluginLeaf(l) && l.view.kind === PANEL_VIEW && l.view.panel === id && (!plugin || l.view.plugin === plugin),
  );
  return leaf && L.paneKey(leaf);
}

/** The sidebar, or the dock, no longer shows panel id (it went to a pane);
 * its section in the left sidebar folds. */
function leaveSidebar(id: string) {
  const s = useStore.getState();
  if (s.panel === id) s.setPanel(undefined);
  if (s.dock === id) s.setDock(undefined);
  if (panelPlace(id, s.panelPlaces) === 'left') s.setPanelFolded(id, true);
}

/** Shows a panel where the user has it: its pane in the tab shown, else the
 * sidebar or the dock, where it is placed. */
export function showPanel(id: string) {
  const c = current();
  const pane = panelPaneHere(id);
  if (c && pane) actions.focusPane(c.m, pane);
  else useStore.getState().setPanel(id);
}

// Placement and pins belong to a panel instance. A completed move must
// not hide a different instance that appeared while the user was dragging.
function captureSidebar(panel: PanelDef, m: string | undefined) {
  const source = useStore.getState();
  const place = panelPlace(panel.id);
  const pin = panelScopeKey(panel.id, SIDEBAR);
  const owner = capturePanel(m ?? '', panel);
  // What its place shows: the panel of the right sidebar or the dock, or
  // whether its section is folded.
  const shows = (s: UIState) => (place === 'left' ? s.foldedPanels.includes(panel.id) : s[place === 'bottom' ? 'dock' : 'panel']);
  return () => {
    const now = useStore.getState();
    return (
      owner() &&
      now.machineId === m &&
      panelPlace(panel.id) === place &&
      now.panelScopes[pin] === source.panelScopes[pin] &&
      shows(now) === shows(source)
    );
  };
}

function matchesPanel(layout: L.Layout, pane: string, expected: L.PluginView) {
  const leaf = L.findLeaf(layout, pane);
  return (
    !!leaf &&
    L.isPluginLeaf(leaf) &&
    leaf.view.kind === PANEL_VIEW &&
    leaf.view.plugin === expected.plugin &&
    leaf.view.panel === expected.panel
  );
}

/** Open in Pane: the panel in a pane split beside the focused pane of the
 * machine shown (its pane in that tab, if it has one, is focused). */
export async function openPanelInPane(panel: PanelDef) {
  const m = useStore.getState().machineId;
  const plugin = panelPlugin(panel);
  if (!m || !plugin) return;
  const source = captureSidebar(panel, m);
  if (!terms.layoutSynced(m)) {
    const placed = capturePlacement(m);
    const loaded = await whenLoaded(m);
    if (!placed() || !loaded()) return;
  }
  const writable = captureLayoutWrite(m);
  if (!source() || !writable()) return;
  const pane = await actions.openView(m, { plugin: plugin.id, kind: PANEL_VIEW, panel: panel.id }, { reuse: (v) => v.panel === panel.id });
  if (pane && source() && writable() && panelPaneHere(panel.id, plugin.id) === pane) leaveSidebar(panel.id);
}

/** Move to Sidebar: closes a panel's pane and shows the panel in the
 * sidebar, or in the dock where it is placed at the bottom. */
export async function moveToSidebar(m: string, pane: string, view: L.PluginView) {
  const panel = panelOfView(view);
  const layout = terms.layout(m);
  if (!panel || !layout || pane !== L.viewKey(view.id) || !matchesPanel(layout, pane, view)) return;
  const source = captureSidebar(panel, m);
  const writable = captureLayoutWrite(m);
  if (!source() || !writable()) return;
  await actions.closePane(m, pane);
  const after = terms.layout(m);
  if (after && source() && writable() && !L.findLeaf(after, pane)) useStore.getState().setPanel(panel.id);
}

/** A panel has no pane to swap with: a pane's middle splits it, the
 * panel on the right. */
const sided = (tg: DropTarget): DropTarget => (tg.kind === 'pane' && tg.zone === 'center' ? { ...tg, zone: 'right' } : tg);

/** The layout after dropping a panel on a target: its pane in the tab
 * shown moves there, else a new pane opens there, focused. */
export function droppedPanel(l: L.Layout, leaf: L.PluginLeaf, tg: DropTarget, existing?: string): L.Layout {
  const target = sided(tg);
  if (existing) {
    if (!matchesPanel(l, existing, leaf.view)) return l;
    return dropped(l, existing, target);
  }
  if (target.kind === 'pane') {
    const axis: L.Axis = target.zone === 'left' || target.zone === 'right' ? 'horizontal' : 'vertical';
    return L.splitPane(l, target.pane, axis, leaf, target.zone === 'left' || target.zone === 'top');
  }
  if (target.kind === 'tab') {
    const focused = resolveDropPane(l, target);
    return focused ? L.splitPane(l, focused, 'horizontal', leaf) : l;
  }
  return L.openPane(l, leaf, target.ws);
}

type PanelDragHit =
  | { kind: 'rail'; place: RailPlace; index: number; box: Box; groupIds: string[] }
  | { kind: 'left'; index: number; box: Box; groupIds: string[] }
  | { kind: 'workspace'; target: DropTarget };

/** How far below the last rail button the pointer goes to place a panel at
 * the bottom while none is there (no divider to cross yet). */
export const RAIL_BOTTOM_ZONE = 16;

/** Where a rail button dragged to (x, y) would go: a slot of the group under
 * the pointer (above the divider the right sidebar's, below it the dock's),
 * or none when it would stay where it is. */
export function railDropAt(rail: Element | null, id: string, x: number, y: number): Extract<PanelDragHit, { kind: 'rail' }> | undefined {
  const all = near(rail, '.rail-button[data-panel]', 'data-panel', x, y, 'y');
  if (!rail || !all || !all.boxes.length) return undefined;
  const placeOfButton = (pid: string): RailPlace =>
    rail.querySelector(`.rail-group[data-place="bottom"] .rail-button[data-panel="${CSS.escape(pid)}"]`) ? 'bottom' : 'right';
  const divider = rail.querySelector('.rail-divider')?.getBoundingClientRect();
  const last = all.boxes[all.boxes.length - 1];
  const place: RailPlace = divider
    ? y < divider.top + divider.height / 2
      ? 'right'
      : 'bottom'
    : y > last.top + last.height + RAIL_BOTTOM_ZONE
      ? 'bottom'
      : 'right';
  const ids: string[] = [];
  const boxes: Box[] = [];
  all.ids.forEach((pid, i) => {
    if (placeOfButton(pid) !== place) return;
    ids.push(pid);
    boxes.push(all.boxes[i]);
  });
  // The first at the bottom: a bar at the rail's bottom edge, where the
  // dock's group will be.
  if (!boxes.length) {
    const edge = rail.getBoundingClientRect();
    const top = edge.height > 0 ? edge.top + edge.height - RAIL_BOTTOM_ZONE / 2 : last.top + last.height + RAIL_BOTTOM_ZONE / 2;
    return { kind: 'rail', place, index: 0, groupIds: [], box: { left: last.left, top: top - 1, width: last.width, height: 2 } };
  }
  const from = ids.indexOf(id);
  // From the other group any slot moves it (insertSlot's -2: none is its own).
  const slot = insertSlot(boxes, from < 0 ? -2 : from, x, y, 'y');
  return slot ? { kind: 'rail', place, index: slot.index, box: slot.box, groupIds: ids } : undefined;
}

/** Where a panel dragged to (x, y) over the left sidebar would go: a slot
 * among its sections (beside one, or after the last while the pointer is
 * elsewhere over the sidebar), or none when it would stay where it is. */
export function leftDropAt(sidebar: Element | null, id: string, x: number, y: number): Extract<PanelDragHit, { kind: 'left' }> | undefined {
  const r = sidebar?.getBoundingClientRect();
  if (!sidebar || !r || !r.width || x < r.left || x > r.right || y < r.top || y > r.bottom) return undefined;
  const list = sidebar.querySelector('.sidebar-panels');
  const sections = [...(list?.querySelectorAll<HTMLElement>('[data-panel-section]') ?? [])];
  const ids = sections.map((el) => el.dataset.panelSection!);
  const from = ids.indexOf(id);
  const hit = near(list, '[data-panel-section]', 'data-panel-section', x, y, 'y');
  if (hit?.boxes.length) {
    // From elsewhere any slot moves it (insertSlot's -2: none is its own).
    const slot = insertSlot(hit.boxes, from < 0 ? -2 : from, x, y, 'y');
    return slot ? { kind: 'left', index: slot.index, box: slot.box, groupIds: ids } : undefined;
  }
  if (from >= 0) return undefined;
  // After the last section: a bar at the sidebar's bottom edge, where the sections are.
  return {
    kind: 'left',
    index: ids.length,
    groupIds: ids,
    box: { left: r.left, top: r.bottom - RAIL_BOTTOM_ZONE / 2 - 1, width: r.width, height: 2 },
  };
}

/** Starts tracking a possible drag of a panel (its rail button, its title or
 * its left section's header) onto the panes of the machine shown, or with
 * placing among the places: along the rail, or onto the left sidebar. */
export function startPanelDrag(ev: DragStart, panel: PanelDef, o: { placing?: boolean } = {}) {
  const s = useStore.getState();
  const m = s.machineId;
  const plugin = panelPlugin(panel);
  if (!plugin) return;
  const source = captureSidebar(panel, m);
  const writable = m ? captureLayoutWrite(m) : () => false;
  if (!source() || (!o.placing && !writable())) return;
  const existing = panelPaneHere(panel.id, plugin.id);
  const home = existing ? current()?.ws?.id : undefined;
  const canDrop = () => writable() && (!existing || current()?.ws?.id === home) && panelPaneHere(panel.id, plugin.id) === existing;
  trackDrag<PanelDragHit>(ev, {
    label: t(panel.title),
    // Across the divider, or onto the left sidebar, it says where the panel goes.
    ghost: (hit) => {
      const to = hit?.kind === 'rail' ? hit.place : hit?.kind === 'left' ? 'left' : undefined;
      const key = to === 'left' ? 'plugins.dragToLeft' : to === 'bottom' ? 'plugins.dragToBottom' : 'plugins.dragToRight';
      return { label: to && to !== panelPlace(panel.id) ? t(key, { name: t(panel.title) }) : t(panel.title) };
    },
    find: (x, y) => {
      if (!source()) return;
      if (o.placing) {
        // Among the places it may go (PanelDef.places).
        const { allowed } = panelPlacement(panel.id);
        const doc = commandWindow()?.document;
        const rail = doc?.querySelector('.panel-rail') ?? null;
        if (near(rail, '.rail-button[data-panel]', 'data-panel', x, y, 'y')) {
          const hit = railDropAt(rail, panel.id, x, y);
          return hit && allowed.includes(hit.place) ? hit : undefined;
        }
        const left = allowed.includes('left') ? leftDropAt(doc?.querySelector('.sidebar') ?? null, panel.id, x, y) : undefined;
        if (left) return left;
      }
      if (!m || !canDrop()) return undefined;
      const tg = dropTargetAt(m, x, y, { pane: existing });
      return tg ? { kind: 'workspace', target: tg } : undefined;
    },
    marker: (hit) => {
      if (hit.kind !== 'workspace') return { box: hit.box, zone: 'slot' };
      return dropMarker(sided(hit.target));
    },
    // Among the places the ghost says where it goes.
    describe: (hit) =>
      hit.kind !== 'workspace'
        ? undefined
        : t(hit.target.kind === 'pane' || hit.target.kind === 'tab' ? 'drop.openInPane' : 'drop.openNewTab'),
    drop: async (hit) => {
      if (!source() || (o.placing && useStore.getState().hiddenRailPanels.includes(panel.id))) return;
      if (hit.kind !== 'workspace') {
        const cur = useStore.getState();
        const fullIds = orderRailItems(activePanels(), cur.railOrder).map((p) => p.id);
        cur.setRailOrder(placeRailId(fullIds, hit.groupIds, panel.id, hit.index));
        cur.setPanelPlace(panel.id, hit.kind === 'left' ? 'left' : hit.place);
        return;
      }
      if (!m || !canDrop()) return;
      const leaf: L.PluginLeaf = { view: { id: L.newId(), plugin: plugin.id, kind: PANEL_VIEW, panel: panel.id } };
      const moved = terms.mutate(m, (l) => droppedPanel(l, leaf, hit.target, existing));
      if (moved && source() && writable()) leaveSidebar(panel.id);
    },
    failed: (error) => t('pane.moveFailed', { error }),
  });
}
