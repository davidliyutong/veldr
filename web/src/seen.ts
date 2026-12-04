// Whether a terminal is on screen: in the shown machine's selected
// workspace and tab. A turn an agent ended in a terminal on screen is not
// news; the terminal core marks it seen when the terminal has the focus
// (vt/pane.ts sends focus on its stream). A plugin's pane with an agent
// status (a chat; plugins/api.ts ViewStatusDef) is marked seen here: its
// plugin is told when the user looks at it while its status is done.

import { useStore } from './state/store';
import { useTerms } from './state/terms';
import * as L from './term/layout';
import { onViewStatus, viewSeen, viewStatus } from './plugins/registry';
import { getDetachedCurrent, isDetachedWindow, shownTabs, useDetachedTabs } from './detachedWindow';
import { parseGuiPath } from './gui/state';

/** True on standalone GUI program window pages, which host no workspace or plugin panes. */
function isGuiWindowPage(): boolean {
  return typeof location !== 'undefined' && !!parseGuiPath(location.pathname);
}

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
  const z = useStore.getState().zoomed;
  return !z || z.m !== m || z.pane === pane || !panes.includes(z.pane);
}

/** Whether a pane is on screen and the focused pane of its tab. */
export function paneFocused(m: string, pane: string): boolean {
  const tab = shownTab(m);
  return !!tab && tab.focused === pane && paneOnScreen(m, pane);
}

/** Whether the page is visible and has the focus. */
export function pageFocused(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'visible' && document.hasFocus();
}

/** The plugin's pane the user looks at while its status is done: the
 * focused pane of the tab shown (in either the main window or a detached
 * tab window), while the page is visible and has the focus. None on a
 * read-only page: seen changes what every client shows. */
function doneLookedAt(): { m: string; view: L.PluginView; key: string } | undefined {
  if (isGuiWindowPage()) return undefined;
  const s = useStore.getState();
  if (s.viewOnly || !pageFocused()) return undefined;
  const m = isDetachedWindow() ? getDetachedCurrent()?.m : s.machineId;
  if (!m) return undefined;
  const tab = shownTab(m);
  const pane = tab?.focused;
  const leaf = tab && pane ? L.leafOf(tab.root, pane) : null;
  if (!pane || !leaf || !L.isPluginLeaf(leaf) || !paneOnScreen(m, pane)) return undefined;
  return viewStatus(m, leaf.view) === 'done' ? { m, view: leaf.view, key: `${m}\n${pane}` } : undefined;
}

/** The pane noteViewSeen last found looked at while done (machine and key). */
let looked: string | undefined;

/** Tells the plugin of the pane the user looks at while it is done that it
 * was seen (ViewStatusDef.seen); once each time that starts (the status
 * becomes done, the pane gets the focus, the page comes back). */
export function noteViewSeen() {
  if (isGuiWindowPage()) return;
  const at = doneLookedAt();
  const was = looked;
  looked = at?.key;
  if (at && at.key !== was) viewSeen(at.m, at.view);
}

/** Follows what noteViewSeen depends on (the plugins' statuses, the
 * machine shown, the layouts, the zoomed pane, the page's visibility and
 * focus) and checks again, once per burst of changes; returns the stop. */
export function followViewsSeen(): () => void {
  if (isGuiWindowPage()) return () => {};
  let queued = false;
  const check = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      noteViewSeen();
    });
  };
  const offs = [
    onViewStatus(check),
    useStore.subscribe((st, prev) => {
      if (st.machineId !== prev.machineId || st.zoomed !== prev.zoomed || st.viewOnly !== prev.viewOnly) check();
    }),
    useTerms.subscribe((st, prev) => {
      if (st.machines !== prev.machines) check();
    }),
    useDetachedTabs.subscribe((st, prev) => {
      if (st.records !== prev.records) check();
    }),
  ];
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', check);
    window.addEventListener('blur', check);
    document.addEventListener('visibilitychange', check);
    offs.push(() => {
      window.removeEventListener('focus', check);
      window.removeEventListener('blur', check);
      document.removeEventListener('visibilitychange', check);
    });
  }
  check();
  return () => {
    for (const off of offs) off();
    looked = undefined;
  };
}
