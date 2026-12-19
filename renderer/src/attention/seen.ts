import { commandWindow, windowLocal, inWindow } from '@workspace/ui/window';
// Whether a terminal is on screen: in the shown machine's selected
// workspace and tab. A turn an agent ended in a terminal on screen is not
// news; the terminal core marks it seen when the terminal has the focus
// (vt/pane.ts sends focus on its stream). A plugin's pane with an agent
// status (a chat; plugins/api.ts ViewStatusDef) is marked seen here: its
// plugin is told when the user looks at it while its status is done.

import { useWindowUI, useStore } from '../state/store';
import { useTerms } from '../state/terms';
import * as L from '../core/layout';
import { onViewStatus, viewFingerprint, viewSeen, viewStatus } from '../plugin-host/registry';
import { getDetachedCurrent, isDetachedWindow, shownTabs, useDetachedTabs } from '../workbench/detachedWindow';
import { isStandalonePage } from '../platform/windowMode';

/** The tab currently shown by this window on machine `m`: the detached
 * window's own tab when detached, else the main window's selected tab. */
function shownTab(m: string): L.Tab | undefined {
  if (isDetachedWindow()) {
    const det = getDetachedCurrent();
    if (!det || det.m !== m) return undefined;
    const layout = useTerms.getState().machines[m]?.layout;
    const ws = layout?.workspaces.find((w) => w.id === det.wsId);
    return ws?.tabs[det.tabIndex];
  }
  if (useStore.getState().machineId !== m) return undefined;
  const layout = useTerms.getState().machines[m]?.layout;
  const ws = layout && L.selectedWorkspace(layout);
  if (!ws) return undefined;
  const visible = shownTabs(m, ws);
  return (visible.find((x) => x.i === ws.selected) ?? visible[0])?.tb;
}

export function terminalOnScreen(m: string, terminal: string): boolean {
  const tab = shownTab(m);
  return !!tab && L.tabTerminals(tab).includes(terminal);
}

/** Whether a pane is on screen: in the shown machine's selected workspace
 * and tab (or this detached window's tab), and not behind another pane of
 * the tab that is zoomed. */
export function paneOnScreen(m: string, pane: string): boolean {
  const tab = shownTab(m);
  const panes = tab ? L.tabPanes(tab) : [];
  if (!panes.includes(pane)) return false;
  const z = useWindowUI.getState().zoomed;
  return !z || z.m !== m || z.pane === pane || !panes.includes(z.pane);
}

/** Whether a pane is on screen and the focused pane of its tab. */
export function paneFocused(m: string, pane: string): boolean {
  const tab = shownTab(m);
  return !!tab && tab.focused === pane && paneOnScreen(m, pane);
}

/** Whether the page is visible and has the focus. */
export function pageFocused(): boolean {
  return (
    typeof commandWindow()?.document !== 'undefined' &&
    commandWindow()?.document.visibilityState === 'visible' &&
    commandWindow()?.document.hasFocus()
  );
}

/** The plugin's pane the user looks at while its status is done: the
 * focused pane of the tab shown (in either the main window or a detached
 * tab window), while the page is visible and has the focus. None on a
 * read-only page: seen changes what every client shows. */
function doneLookedAt(): { m: string; view: L.PluginView; key: string } | undefined {
  if (isStandalonePage()) return undefined;
  const s = useStore.getState();
  if (!pageFocused()) return undefined;
  const m = isDetachedWindow() ? getDetachedCurrent()?.m : s.machineId;
  if (!m) return undefined;
  const tab = shownTab(m);
  const pane = tab?.focused;
  const leaf = tab && pane ? L.leafOf(tab.root, pane) : null;
  if (!pane || !leaf || !L.isPluginLeaf(leaf) || !paneOnScreen(m, pane)) return undefined;
  if (viewStatus(m, leaf.view) !== 'done') return;
  // Two completed turns can arrive in one burst, with no idle frame between.
  return { m, view: leaf.view, key: `${m}\n${pane}\n${viewFingerprint(m, leaf.view) ?? ''}` };
}

/** The pane noteViewSeen last found looked at while done (machine and key). */
const lastLook = windowLocal(() => ({ key: undefined as string | undefined }));

/** Tells the plugin of the pane the user looks at while it is done that it
 * was seen (ViewStatusDef.seen); once each time that starts (the status
 * becomes done, the pane gets the focus, the page comes back). */
export function noteViewSeen() {
  if (isStandalonePage()) return;
  const at = doneLookedAt();
  const was = lastLook().key;
  lastLook().key = at?.key;
  if (at && at.key !== was) viewSeen(at.m, at.view);
}

/** Follows what noteViewSeen depends on (the plugins' statuses, the
 * machine shown, the layouts, the zoomed pane, the page's visibility and
 * focus) and checks again, once per burst of changes; returns the stop. */
export function followViewsSeen(target: Window = commandWindow()): () => void {
  if (isStandalonePage()) return () => {};
  let active = true;
  let queued = false;
  const check = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (active) inWindow(target, noteViewSeen);
    });
  };
  const offs = [
    onViewStatus(check),
    useWindowUI.forWindow(target).subscribe((st, prev) => {
      if (st.zoomed !== prev.zoomed) check();
    }),
    useStore.subscribe((st, prev) => {
      if (st.machineId !== prev.machineId) check();
    }),
    useTerms.subscribe((st, prev) => {
      if (st.machines !== prev.machines) check();
    }),
    useDetachedTabs.subscribe((st, prev) => {
      if (st.records !== prev.records) check();
    }),
  ];
  if (typeof target !== 'undefined') {
    target.addEventListener('focus', check);
    target.addEventListener('blur', check);
    target?.document.addEventListener('visibilitychange', check);
    offs.push(() => {
      target.removeEventListener('focus', check);
      target.removeEventListener('blur', check);
      target?.document.removeEventListener('visibilitychange', check);
    });
  }
  check();
  return () => {
    for (const off of offs) off();
    active = false;
    lastLook(target).key = undefined;
  };
}
