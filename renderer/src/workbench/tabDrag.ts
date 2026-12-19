import { isHtmlElement, commandWindow } from '@workspace/ui/window';
// Dragging a tab: along the tab bar it reorders the tabs (reorderDrag.ts);
// over a pane of the tab shown it moves the whole tab beside that pane, as
// a split on the side of the pane the pointer is nearest (Edge's split
// screen, for any pane: terminals, VS Code, plugin views). A press shows
// the tab, as in browsers; once the drag begins the tab shown before it
// (or, when it was this one, its neighbor) comes back, so the tab can be
// dropped beside it. Resting on another tab of the bar for a moment shows
// that one instead. A drag that does not merge the tab ends with it shown.
// A tab dragged while it is one of several selected moves them all, in
// their order, as one block along the bar (no merging).

import { actions } from '../actions';
import { captureLayoutWrite } from './layoutTarget';
import { shownTabs, openDetachedTab, useDetachedTabs } from './detachedWindow';
import { trackDrag, edgeBox, isOutsideWindow, type DragStart } from './drag';
import { blockSlot, insertSlot, near, type Slot } from './reorderDrag';
import { terms } from '../state/terms';
import * as L from '../core/layout';
import { t } from '../i18n';

type Edge = Exclude<L.DropZone, 'center'>;

export type TabTarget =
  | ({ kind: 'slot' } & Slot)
  | { kind: 'pane'; pane: string; zone: Edge; rect: DOMRect }
  | { kind: 'detach'; screenX: number; screenY: number };

export interface TabSource {
  m: string;
  ws: string;
  index: number;
  label: string;
  /** The tab shown before the press. */
  shown: number;
  /** The tabs selected with it, by their first panes (workbench/multiSelect.ts). */
  block?: string[];
}

/** The tab to show while a tab is dragged: the one shown before the press
 * (when visible), else the next visible one, else the one before; none when
 * it is alone. */
export function otherTab(index: number, shown: number, visible: readonly number[]) {
  if (shown !== index && visible.includes(shown)) return shown;
  const pos = visible.indexOf(index);
  return visible[pos + 1] ?? visible[pos - 1];
}

/** Maps a visual insertion slot (0..visibleIds.length) among rendered tab DOM
 * nodes back to the corresponding layout insertion slot when some tabs are
 * hidden in detached windows. */
export function visibleSlotToLayoutSlot(visibleIds: readonly string[], slot: number): number {
  if (!visibleIds.length) return 0;
  if (slot <= 0) return Number(visibleIds[0]);
  if (slot >= visibleIds.length) return Number(visibleIds[visibleIds.length - 1]) + 1;
  return Number(visibleIds[slot]);
}

/** How long the pointer rests on another tab before it is shown. */
export const SPRING_MS = 500;

function workspace(src: TabSource) {
  const layout = terms.layout(src.m);
  const ws = layout && L.selectedWorkspace(layout);
  return ws?.id === src.ws ? ws : undefined;
}

function tabAt(el: HTMLElement | null, src: TabSource, ws: L.Workspace) {
  if (!el || el.dataset.m !== src.m || el.dataset.ws !== src.ws) return;
  const index = Number(el.dataset.tab);
  if (el.dataset.tabPane && el.dataset.tabPane === ws.tabs[index]?.focused) return index;
}

// Slot numbers are meaningful only for the original tab order and visible
// subset. Ordinary tab selection shares the tabs array and needs no rescan.
function captureTabs(src: TabSource, element: EventTarget | null | undefined) {
  const live = captureLayoutWrite(src.m);
  const ws = workspace(src);
  if (!ws || !live() || !isHtmlElement(element) || tabAt(element, src, ws) !== src.index) return;
  const strip = element.closest('.tabs');
  if (!strip) return;
  const panes = ws.tabs.map(L.tabPanes);
  const matches = ws.tabs.map(L.captureTabInstance);
  const visible = shownTabs(src.m, ws).map(({ i }) => i);
  const picked = new Set(src.block);
  const indexes = src.block ? visible.filter((i) => picked.has(panes[i][0])) : [src.index];
  if (!visible.includes(src.index) || !indexes.includes(src.index) || (src.block && indexes.length !== src.block.length)) return;

  const checked = { tabs: ws.tabs, records: useDetachedTabs.getState().records };
  let retired = false;
  const current = () => {
    if (retired) return;
    const w = workspace(src);
    const records = useDetachedTabs.getState().records;
    if (!w || !live() || !strip.isConnected) {
      retired = true;
      return;
    }
    if (checked.tabs !== w.tabs) {
      retired = w.tabs.length !== matches.length || !w.tabs.every((tab, i) => matches[i](tab));
      if (retired) return;
      checked.tabs = w.tabs;
    }
    if (checked.records !== records) {
      const shown = shownTabs(src.m, w);
      retired = shown.length !== visible.length || shown.some(({ i }, pos) => i !== visible[pos]);
      if (retired) return;
      checked.records = records;
    }
    return w;
  };
  const accepts = (w: L.Workspace, key: string) => {
    const at = visible.includes(w.selected) ? w.selected : visible[0];
    return at !== src.index && panes[at].includes(key);
  };
  return { current, accepts, visible, indexes, strip, key: ws.tabs[src.index].focused };
}

/** Starts tracking a possible drag of a tab. */
export function startTabDrag(ev: DragStart, src: TabSource) {
  const displayed = terms.presented(src.m)?.workspaces.find((w) => w.id === src.ws);
  if (displayed?.tabs.some(L.hasHeld)) return;
  const captured = captureTabs(src, ev.currentTarget);
  if (!captured) return;
  const { current, visible, indexes, strip, key, accepts } = captured;
  const many = indexes.length > 1;
  const slots = visible.map(String);
  const block = indexes.map(String);
  const label = many ? t('drag.tabs', { n: indexes.length }) : src.label;
  let spring: { index: number; timer: number; x: number; y: number } | undefined;
  const hovered = (x: number, y: number, ws: L.Workspace) => {
    const el = commandWindow()?.document.elementFromPoint(x, y)?.closest<HTMLElement>('.tab[data-tab]');
    return el && strip.contains(el) ? tabAt(el, src, ws) : undefined;
  };
  const rest = (x: number, y: number, ws: L.Workspace) => {
    const index = hovered(x, y, ws);
    if (spring && index === spring.index) {
      spring.x = x;
      spring.y = y;
      return;
    }
    if (spring) commandWindow().clearTimeout(spring.timer);
    spring = undefined;
    if (index === undefined || index === ws.selected || !visible.includes(index)) return;
    const timer = commandWindow().setTimeout(() => {
      if (spring?.timer !== timer) return;
      const point = spring;
      spring = undefined;
      const w = current();
      if (w && hovered(point.x, point.y, w) === index && w.selected !== index) actions.selectTab(src.m, src.ws, index);
    }, SPRING_MS);
    spring = { index, timer, x, y };
  };

  function find(x: number, y: number, screen?: { screenX: number; screenY: number }): TabTarget | undefined {
    const w = current();
    if (!w) return;
    if (!many) rest(x, y, w);
    if (isOutsideWindow(x, y)) return many ? undefined : { kind: 'detach', screenX: screen?.screenX ?? x, screenY: screen?.screenY ?? y };
    const list = near(strip, '.tab[data-tab]', 'data-tab-pane', x, y, 'x');
    if (list) {
      if (list.ids.length !== visible.length || !visible.every((i, n) => w.tabs[i].focused === list.ids[n])) return;
      const slot = many ? blockSlot(list.boxes, slots, block, x, y, 'x') : insertSlot(list.boxes, visible.indexOf(src.index), x, y, 'x');
      return slot && { kind: 'slot', ...slot, index: visibleSlotToLayoutSlot(slots, slot.index) };
    }
    const pane = commandWindow()?.document.elementFromPoint(x, y)?.closest<HTMLElement>('.pane[data-pane]');
    if (many || !pane || pane.dataset.m !== src.m || !pane.dataset.pane || !accepts(w, pane.dataset.pane)) return;
    const rect = pane.getBoundingClientRect();
    return { kind: 'pane', pane: pane.dataset.pane, zone: L.nearestEdge((x - rect.left) / rect.width, (y - rect.top) / rect.height), rect };
  }

  const restore = () => {
    if (!many && current()) terms.mutate(src.m, (l) => L.focusPane(l, key));
  };
  trackDrag<TabTarget>(ev, {
    label,
    ghost: (tg) => (tg?.kind === 'detach' ? { label: `${label} · ↗ ${t('window.detachHint')}`, detach: true } : { label }),
    find,
    marker: (tg) => {
      if (tg.kind === 'detach') return undefined;
      return tg.kind === 'slot' ? { box: tg.box, zone: 'slot' } : { box: edgeBox(tg.rect, tg.zone), zone: tg.zone };
    },
    describe: (tg) => (tg.kind === 'pane' ? t('drop.besidePane') : undefined),
    begin: () => {
      const w = current();
      if (!w || many) return;
      const other = otherTab(src.index, src.shown, visible);
      if (other !== undefined) actions.selectTab(src.m, src.ws, other);
    },
    drop: async (tg) => {
      const w = current();
      if (!w) return;
      if (tg.kind === 'detach') {
        const ok = await openDetachedTab(src.m, src.ws, src.index, {
          screenX: tg.screenX,
          screenY: tg.screenY,
          title: src.label,
        });
        if (!ok && current()?.selected === w.selected) restore();
      } else if (tg.kind === 'slot') {
        terms.mutate(src.m, (l) => L.moveTabs(l, src.ws, indexes, tg.index));
      } else if (accepts(w, tg.pane)) {
        terms.mutate(src.m, (l) => L.dropTabOnPane(l, src.ws, src.index, tg.pane, tg.zone));
      }
    },
    end: (target) => {
      if (spring) commandWindow().clearTimeout(spring.timer);
      if (!target || target.kind === 'slot') restore();
    },
    failed: (error) => t('pane.moveFailed', { error }),
  });
}
