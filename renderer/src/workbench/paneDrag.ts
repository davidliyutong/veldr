import { commandWindow } from '@workspace/ui/window';
// Dragging a pane by its header onto another pane swaps the two (centre) or
// places the dragged pane beside the target (edges); dropping it on a tab
// moves it into that tab, anywhere else on the tab bar (the new-tab button,
// the empty part after it) into a new tab, on another
// workspace of its machine in the sidebar into a new tab there. These are
// edits of the machine's layout document (core/layout.ts).

import { captureLayoutWrite } from './layoutTarget';
import { dockCurrentTab, isDetachedWindow } from './detachedWindow';
import { trackDrag, edgeBox, isOutsideWindow, type Box, type DragStart } from './drag';
import { host } from '../host';
import { terms } from '../state/terms';
import * as L from '../core/layout';
import { t } from '../i18n';

export type DropTarget =
  | { kind: 'pane'; pane: string; zone: Zone; rect: DOMRect }
  | { kind: 'tab'; ws: string; focused: string; rect: DOMRect }
  | { kind: 'newTab'; ws: string; rect: DOMRect }
  | { kind: 'workspace'; ws: string; rect: DOMRect };

type PaneDragTarget = DropTarget | { kind: 'dock'; screenX: number; screenY: number };

export interface DragSource {
  m: string;
  /** The pane's key (core/layout.ts paneKey). */
  pane: string;
  ws: string;
  label: string;
}

export type Zone = L.DropZone;

/** Drop zone for a point inside a pane: the middle swaps, the rest moves the
 * pane to the nearest edge. */
export function dropZone(r: Box, x: number, y: number): Zone {
  return L.dropZone((x - r.left) / r.width, (y - r.top) / r.height);
}

/** Where a pane (or a panel, which becomes one) dropped at x, y on machine
 * m's panes would go: a pane other than skip.pane, a tab not holding it,
 * the new-tab button, or a workspace other than skip.ws in the sidebar. */
export function dropTargetAt(m: string, x: number, y: number, skip: { pane?: string; ws?: string } = {}): DropTarget | undefined {
  const el = commandWindow()?.document.elementFromPoint(x, y) as HTMLElement | null;
  const pane = el?.closest<HTMLElement>('.pane[data-pane]');
  if (pane && pane.dataset.m === m && !L.isHeld(pane.dataset.pane) && pane.dataset.pane !== skip.pane) {
    const rect = pane.getBoundingClientRect();
    return { kind: 'pane', pane: pane.dataset.pane!, zone: dropZone(rect, x, y), rect };
  }
  const tab = el?.closest<HTMLElement>('.tab[data-tab]');
  if (tab) {
    const { ws, tabPane: focused } = tab.dataset;
    const target =
      tab.dataset.m === m && ws && focused
        ? terms.presented(m)?.workspaces.find((w) => w.id === ws)?.tabs[Number(tab.dataset.tab)]
        : undefined;
    if (ws && focused && target?.focused === focused && !L.hasHeld(target) && !(skip.pane && L.tabPanes(target).includes(skip.pane)))
      return { kind: 'tab', ws, focused, rect: tab.getBoundingClientRect() };
    return undefined;
  }
  // Anywhere else on the tab bar (its empty part, the gaps between tabs,
  // the new-tab button) it gets a tab of its own, which comes where the
  // new-tab button is: the marker shows the button.
  const add = el?.closest('.tabbar')?.querySelector<HTMLElement>('[data-new-tab]');
  if (add && add.dataset.m === m) return { kind: 'newTab', ws: add.dataset.newTab!, rect: add.getBoundingClientRect() };
  // Another workspace of the machine, in the sidebar.
  const row = el?.closest<HTMLElement>('.ws-item[data-ws-id]');
  if (row && row.dataset.m === m && row.dataset.wsId !== skip.ws)
    return { kind: 'workspace', ws: row.dataset.wsId!, rect: row.getBoundingClientRect() };
}

export function dropMarker(tg: DropTarget) {
  if (tg.kind !== 'pane') return { box: tg.rect, zone: tg.kind };
  return { box: tg.zone === 'center' ? tg.rect : edgeBox(tg.rect, tg.zone), zone: tg.zone };
}

// The tab under the marker can move before pointer-up. Never follow its old slot.
export function resolveDropPane(l: L.Layout, target: Extract<DropTarget, { kind: 'tab' }>) {
  return l.workspaces.find((w) => w.id === target.ws)?.tabs.find((tab) => tab.focused === target.focused)?.focused;
}

/** The layout after dropping the source on a target. */
export function dropped(l: L.Layout, pane: string, tg: DropTarget): L.Layout {
  if (tg.kind === 'pane') return L.dropOnPane(l, pane, tg.pane, tg.zone);
  if (tg.kind === 'tab') {
    // Beside the tab's focused pane.
    const target = resolveDropPane(l, tg);
    return target ? L.movePane(l, pane, target, 'horizontal') : l;
  }
  // The new-tab button, or another workspace in the sidebar.
  return L.moveToNewTab(l, pane, tg.ws);
}

/** What releasing a pane on a target does, in the drop's line. */
export function paneDropText(tg: DropTarget) {
  if (tg.kind === 'pane') return tg.zone === 'center' ? 'drop.swap' : 'drop.moveHere';
  return tg.kind === 'tab' ? 'drop.intoTab' : tg.kind === 'newTab' ? 'drop.newTab' : 'drop.toWorkspace';
}

/** Starts tracking a possible drag from a pane header. */
export function startPaneDrag(ev: DragStart, src: DragSource) {
  const current = captureLayoutWrite(src.m);
  const source = (layout: L.Layout | undefined) =>
    layout?.workspaces.find((w) => w.id === src.ws)?.tabs.find((tab) => L.tabPanes(tab).includes(src.pane));
  const owner = commandWindow();
  const tab = source(terms.presented(src.m));
  if (!tab || L.hasHeld(tab) || !current()) return;
  const matches = L.captureTabInstance(tab);
  const valid = () => {
    const live = current() && source(terms.layout(src.m));
    const shown = source(terms.presented(src.m));
    return !!(live && shown && matches(live) && matches(shown));
  };
  const detached = isDetachedWindow();
  // In the desktop app, probe whether the pointer is actually over the main
  // window so the "Move Back to Main Window" ghost only shows when releasing
  // will dock back (never over unrelated desktop space).
  const winPort = host().window;
  // A probe owns only the current trip outside the detached window.
  // Returning inside discards its result, even after another trip starts.
  let outside: { overMain: boolean } | undefined;
  let lastProbe = 0;
  let probing = false;
  const probeMain = async (screenX: number, screenY: number) => {
    if (!winPort.detached || probing) return;
    const now = Date.now();
    if (now - lastProbe < 40) return;
    const visit = (outside ??= { overMain: false });
    lastProbe = now;
    probing = true;
    try {
      visit.overMain = await winPort.isOverMain(screenX, screenY);
    } catch {
      visit.overMain = false;
    } finally {
      probing = false;
    }
  };
  trackDrag<PaneDragTarget>(ev, {
    label: src.label,
    ghost: (tg) =>
      tg?.kind === 'dock' && (!winPort.detached || outside?.overMain)
        ? { label: `${src.label} · ↩ ${t('window.returnToMain')}`, detach: true }
        : { label: src.label },
    find: (x, y, screen) => {
      if (detached && isOutsideWindow(x, y)) {
        const screenX = screen?.screenX ?? x;
        const screenY = screen?.screenY ?? y;
        void probeMain(screenX, screenY);
        return { kind: 'dock', screenX, screenY };
      }
      outside = undefined;
      return dropTargetAt(src.m, x, y, src);
    },
    marker: (tg) => (tg.kind === 'dock' ? undefined : dropMarker(tg)),
    describe: (tg) => (tg.kind === 'dock' ? undefined : t(paneDropText(tg))),
    drop: async (tg) => {
      if (tg.kind === 'dock') {
        if (winPort.detached && !(await winPort.isOverMain(tg.screenX, tg.screenY))) return;
        if (valid()) dockCurrentTab(owner);
        return;
      }
      if (valid()) terms.mutate(src.m, (l) => dropped(l, src.pane, tg));
    },
    end: () => {
      outside = undefined;
    },
    failed: (error) => t('pane.moveFailed', { error }),
  });
}
