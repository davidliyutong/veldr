import { create } from 'zustand';
import * as L from '../core/layout';

export interface DetachedRecord {
  winId: string;
  m: string;
  panes: string[];
}

/** Tracks tabs currently open in detached windows (used by the main window to
 * hide them from its tab bar and coordinate focus / dock-back). */
export const useDetachedTabs = create<{ records: Record<string, DetachedRecord> }>(() => ({ records: {} }));

// Only a single tab can be shown in an auxiliary window. Follow its
// surviving panes through a reorder, resolving a split or merge once
// before publishing the new layout to React.
export function tabWindows(m: string, layout?: L.Layout) {
  const owners = new Map<string, string>();
  if (!layout) return owners;
  for (const { m: machine, winId, panes } of Object.values(useDetachedTabs.getState().records)) {
    if (m !== machine) continue;
    for (const key of panes) {
      const at = L.locate(layout, key);
      if (!at || owners.has(key)) continue;
      for (const p of L.tabPanes(layout.workspaces[at.workspace].tabs[at.tab])) owners.set(p, winId);
      break;
    }
  }
  return owners;
}
