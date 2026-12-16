import * as L from '../core/layout';
import { terms } from '../state/terms';
import { captureNavigation, captureWrite } from '../state/writeContext';
import { detachedRecordForPane, getDetachedCurrent, isDetachedWindow, thisWindowId } from './detachedWindow';

// A cached layout may still be visible after a disconnect. Reusing a machine
// id or terminal address cannot transfer a pending action to the new session.
export function captureLayout(m: string) {
  const model = terms;
  const session = model.layoutSession(m);
  const current = captureNavigation(m);
  return () => session !== undefined && terms === model && model.layoutSession(m) === session && current();
}

export function captureLayoutWrite(m: string) {
  const current = captureLayout(m);
  const writable = captureWrite();
  return () => current() && writable();
}

// Reordering keeps the immutable view. Reusing a preview id replaces it,
// and moving it to another window changes who can review its edits.
export function captureView(m: string, pane: string) {
  const current = captureLayout(m);
  const read = () => {
    const layout = terms.layout(m);
    const at = layout && L.locate(layout, pane);
    if (!layout || !at) return;
    const ws = layout.workspaces[at.workspace];
    const leaf = L.leafOf(ws.tabs[at.tab].root, pane);
    if (!leaf || !L.isPluginLeaf(leaf)) return;
    if (isDetachedWindow()) {
      const tab = getDetachedCurrent();
      if (tab?.m !== m || tab.wsId !== ws.id || tab.tabIndex !== at.tab) return;
    }
    return { view: leaf.view, owner: detachedRecordForPane(m, pane)?.winId ?? thisWindowId };
  };
  const original = read();
  return {
    pane,
    local: original?.owner === thisWindowId,
    current() {
      if (!original || !current()) return false;
      const now = read();
      return now?.view === original.view && now.owner === original.owner;
    },
  };
}

export function captureTab(m: string, ws: string, tab: L.Tab) {
  const current = captureLayout(m);
  const matches = L.capturePanes(L.tabPanes(tab));
  return (): number | undefined => {
    if (!current()) return;
    const tabs = terms.layout(m)?.workspaces.find((w) => w.id === ws)?.tabs;
    const index = tabs?.findIndex((t) => matches(L.tabPanes(t)));
    return index !== undefined && index >= 0 ? index : undefined;
  };
}
