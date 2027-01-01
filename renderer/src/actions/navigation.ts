// Navigation, focus, workspace/tab switching, history traversal, and window chrome actions.

import { useCallback, useSyncExternalStore } from 'react';
import * as L from '../core/layout';
import { detachedRecordForPane, focusDetachedRecord, isDetachedWindow, shownTabs } from '../workbench/detachedWindow';
import { terms, useTerms } from '../state/terms';
import { useStore } from '../state/store';
import { documentGuard, documentOf, getUnsaved, onUnsavedChange } from '../state/panes';
import {
  canGoForPane,
  go,
  goForPane,
  isSettingsSpot,
  isWorkspaceSpot,
  replaceFocus,
  subscribeHistory,
  type Spot,
} from '../core/paneHistory';
import {
  current,
  duringHistoryMove,
  existingOpenLeaf,
  focusDom,
  hasPathHistory,
  moveTo,
  paneDirectory,
  placeOpen,
  pluginSpot,
  showLayoutTab,
  tabName,
  whenLoaded,
} from './context';

/** Reactive Back/Forward availability for a path-navigable preview pane on the
 * single authoritative pane history stack. Returns a primitive bitmask snapshot
 * so unrelated layout or draft updates never re-render panes whose availability
 * did not change. */
export function usePaneNavHistory(m: string, pane: string, currentPath: string): { canBack: boolean; canForward: boolean } {
  const subscribe = useCallback(
    (notify: () => void) => {
      const offHistory = subscribeHistory(notify);
      const offUnsaved = onUnsavedChange(notify);
      const offTerms = useTerms.subscribe((st, prev) => {
        if (st.machines[m]?.layout !== prev.machines[m]?.layout) notify();
      });
      return () => {
        offHistory();
        offUnsaved();
        offTerms();
      };
    },
    [m],
  );
  const snapshot = () =>
    (canGoForPane(m, pane, currentPath, -1, placeOpen) ? 1 : 0) | (canGoForPane(m, pane, currentPath, 1, placeOpen) ? 2 : 0);
  const mask = useSyncExternalStore(subscribe, snapshot, snapshot);
  return {
    canBack: (mask & 1) !== 0,
    canForward: (mask & 2) !== 0,
  };
}

export interface NavigationActionDeps {
  selectWorkspace(m: string, ws: string): void;
  selectTab(m: string, ws: string, index: number): void;
  focusPane(m: string, pane: string): void;
}

export function createNavigationActions(self: NavigationActionDeps) {
  /** Restores a history spot for a pane, reusing an already-open leaf for the
   * same document in the same workspace and protecting drafts on both current
   * and target documents. */
  function restoreSpot(p: Spot) {
    const layout = terms.presented(p.m) ?? useTerms.getState().machines[p.m]?.layout;
    const leaf = layout ? L.findLeaf(layout, p.pane) : null;
    if (!leaf || p.path === undefined) {
      duringHistoryMove(() => self.focusPane(p.m, p.pane));
      return;
    }
    if (L.isPreviewLeaf(leaf)) {
      duringHistoryMove(() => {
        if (leaf.preview.path === p.path) {
          self.focusPane(p.m, p.pane);
          return;
        }
        const detached = !isDetachedWindow() && detachedRecordForPane(p.m, p.pane);
        if (detached) {
          terms.mutate(p.m, (l) =>
            L.samePane(leaf, L.findLeaf(l, p.pane)) ? L.focusPane(L.setPreviewPath(l, p.pane, p.path!), p.pane, false) : l,
          );
          void focusDetachedRecord(detached);
          return;
        }
        useStore.getState().selectMachine(p.m);
        terms.subscribe(p.m);
        terms.mutate(p.m, (l) => (L.samePane(leaf, L.findLeaf(l, p.pane)) ? L.focusPane(L.setPreviewPath(l, p.pane, p.path!), p.pane) : l));
        focusDom(p.m, p.pane);
      });
      return;
    }
    if (!L.isPluginLeaf(leaf) || !hasPathHistory(p.m, leaf.view) || leaf.view.path === p.path) {
      duringHistoryMove(() => self.focusPane(p.m, p.pane));
      return;
    }
    // Never overwrite a pinned pane or a pane holding an unsaved draft (pane- or doc-level).
    if (leaf.view.preview !== true || getUnsaved(p.m, p.pane)) {
      duringHistoryMove(() => self.focusPane(p.m, p.pane));
      return;
    }
    // Reuse an existing open leaf for the same document in the same workspace
    // rather than duplicating it into the preview pane.
    const existing = existingOpenLeaf(layout!, p.m, p.pane, leaf, p.path);
    if (existing) {
      duringHistoryMove(() => self.focusPane(p.m, existing.key));
      replaceFocus(pluginSpot(p.m, existing.key, existing.view));
      return;
    }
    const cleared = {
      path: p.path,
      line: undefined,
      col: undefined,
      endLine: undefined,
      endCol: undefined,
      reveal: undefined,
    };
    const nextView: L.PluginView = { ...leaf.view, ...cleared };
    const wanted = documentOf(p.m, nextView);
    // Never create an unpinned preview pointing at a dirty document.
    const fields: Record<string, unknown> = wanted && documentGuard(wanted) ? { ...cleared, preview: false } : cleared;
    duringHistoryMove(() => {
      const detached = !isDetachedWindow() && detachedRecordForPane(p.m, p.pane);
      if (detached) {
        terms.mutate(p.m, (l) =>
          L.samePane(leaf, L.findLeaf(l, p.pane)) ? L.focusPane(L.setViewFields(l, p.pane, fields), p.pane, false) : l,
        );
        void focusDetachedRecord(detached);
        return;
      }
      useStore.getState().selectMachine(p.m);
      terms.subscribe(p.m);
      terms.mutate(p.m, (l) => (L.samePane(leaf, L.findLeaf(l, p.pane)) ? L.focusPane(L.setViewFields(l, p.pane, fields), p.pane) : l));
      focusDom(p.m, p.pane);
    });
  }

  return {
    /** Shows a machine: its terminals are followed from now on. */
    showMachine(m: string) {
      useStore.getState().selectMachine(m);
      terms.subscribe(m);
    },

    selectWorkspace(m: string, ws: string) {
      moveTo(() => {
        useStore.getState().selectMachine(m);
        terms.subscribe(m);
        terms.navigate(m, { workspace: ws });
        showLayoutTab();
      });
    },

    selectTab(m: string, ws: string, index: number) {
      moveTo(() => {
        terms.navigate(m, { workspace: ws, tab: index });
        showLayoutTab();
      });
    },

    /** Selects a pane's machine, workspace and tab and gives it the focus.
     * When called from the main window for a pane hosted in a detached window,
     * updates that tab's focused pane in place and brings the detached window
     * forward instead of leaving the main window on a hidden tab. */
    focusPane(m: string, pane: string) {
      const detached = !isDetachedWindow() && detachedRecordForPane(m, pane);
      if (detached) {
        terms.navigate(m, { pane });
        void focusDetachedRecord(detached);
        return;
      }
      moveTo(() => {
        useStore.getState().selectMachine(m);
        terms.subscribe(m);
        terms.navigate(m, { pane });
        focusDom(m, pane);
      });
    },

    /** Shows a terminal of a machine (the one a program window came from):
     * its pane, focused; one in no pane opens in a tab of its own once the
     * machine's layout is there. */
    async showTerminal(m: string, terminal: string) {
      useStore.getState().selectMachine(m);
      terms.subscribe(m);
      const read = await whenLoaded(m);
      const layout = read();
      if (!layout) return;
      if (!L.locate(layout, terminal)) terms.mutate(m, (l) => L.openTerminal(l, terminal));
      self.focusPane(m, terminal);
    },

    focusDirection(dir: L.Direction) {
      const c = current();
      if (!c?.ws || !c.tab) return;
      const scoped: L.Layout = { selected: 0, workspaces: [{ ...c.ws, selected: c.tabIndex }] };
      const next = L.neighbor(scoped, dir);
      if (next) self.focusPane(c.m, next);
    },

    /** Goes back (-1) or forward (1) through the places shown: the panes
     * focused (including path transitions in reusable previews), the empty
     * workspaces shown and the settings tab's pages (paneHistory.ts). */
    goPane(step: -1 | 1) {
      const p = go(step, placeOpen);
      if (!p) return;
      if (isSettingsSpot(p)) duringHistoryMove(() => useStore.getState().openSettings({ page: p.settings, machine: p.machine }));
      else if (isWorkspaceSpot(p)) duringHistoryMove(() => self.selectWorkspace(p.m, p.ws));
      else restoreSpot(p);
    },

    /** Steps back (-1) or forward (1) to the nearest path entry for `(m, pane)`
     * on the single history stack and restores it safely. */
    goPaneInPane(m: string, pane: string, step: -1 | 1) {
      const layout = terms.presented(m) ?? useTerms.getState().machines[m]?.layout;
      const leaf = layout ? L.findLeaf(layout, pane) : null;
      const currentPath =
        leaf && L.isPreviewLeaf(leaf)
          ? leaf.preview.path
          : leaf && L.isPluginLeaf(leaf) && hasPathHistory(m, leaf.view) && typeof leaf.view.path === 'string'
            ? leaf.view.path
            : '';
      const p = goForPane(m, pane, currentPath, step, placeOpen);
      if (!p) return;
      restoreSpot(p);
    },

    cyclePane(step: number) {
      const c = current();
      if (!c?.tab) return;
      const ids = L.tabPanes(c.tab);
      if (!ids.length) return;
      const i = c.focused ? ids.indexOf(c.focused) : -1;
      self.focusPane(c.m, ids[(i + step + ids.length) % ids.length]);
    },

    /** Selects the next (1) or previous (-1) workspace of the shown machine. */
    cycleWorkspace(step: number) {
      const c = current();
      const n = c?.layout.workspaces.length ?? 0;
      if (!c || n < 2) return;
      self.selectWorkspace(c.m, c.layout.workspaces[(c.layout.selected + step + n) % n].id);
    },

    /** Selects the next (1) or previous (-1) visible tab, the visible tab at an
     * index, or the last visible one (skipping tabs open in detached windows). */
    switchTab(step: number | { index: number } | { last: true }) {
      const c = current();
      if (!c?.ws) return;
      const visible = shownTabs(c.m, c.ws);
      const n = visible.length;
      if (!n) return;
      let target: number | undefined;
      if (typeof step === 'number') {
        const pos = visible.findIndex((x) => x.i === c.tabIndex);
        target = visible[((pos >= 0 ? pos : 0) + step + n) % n]?.i;
      } else if ('last' in step) {
        target = visible[n - 1]?.i;
      } else {
        target = visible[step.index]?.i;
      }
      if (target !== undefined) self.selectTab(c.m, c.ws.id, target);
    },

    /** The focused pane (the terminal, when it is one), its machine and the
     * directory it works in, else its workspace's. */
    focusedContext(): { m: string; pane?: string; terminal?: string; cwd?: string } | undefined {
      const c = current();
      if (!c) return undefined;
      const leaf = c.tab && c.focused ? L.leafOf(c.tab.root, c.focused) : null;
      const terminal = leaf && L.isTerminalLeaf(leaf) ? leaf.terminal : undefined;
      const cwd = (leaf ? paneDirectory(c.m, leaf) : undefined) ?? (c.ws?.cwd || undefined);
      return { m: c.m, pane: leaf ? c.focused : undefined, terminal, cwd };
    },

    toggleSidebar() {
      useStore.getState().toggleSidebar();
    },

    /** The selected tab: its machine, workspace, index and name. */
    currentTab() {
      const c = current();
      if (!c?.ws || !c.tab) return undefined;
      return { m: c.m, ws: c.ws.id, index: c.tabIndex, name: tabName(c.m, c.tab) };
    },
  };
}
