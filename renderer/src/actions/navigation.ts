// Navigation, focus, workspace/tab switching, history traversal, and window chrome actions.

import * as L from '../core/layout';
import { detachedRecordForPane, focusDetachedRecord, isDetachedWindow, shownTabs } from '../workbench/detachedWindow';
import { terms } from '../state/terms';
import { useStore } from '../state/store';
import { go, isSettingsSpot, isWorkspaceSpot } from '../core/paneHistory';
import { current, focusDom, focusPaneInLayout, moveTo, paneDirectory, placeOpen, showLayoutTab, tabName, whenLoaded } from './context';

export interface NavigationActionDeps {
  selectWorkspace(m: string, ws: string): void;
  selectTab(m: string, ws: string, index: number): void;
  focusPane(m: string, pane: string): void;
}

export function createNavigationActions(self: NavigationActionDeps) {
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
        const local = terms.presented(m)?.workspaces.find((w) => w.id === ws);
        const selected = local?.tabs[local.selected]?.focused;
        terms.focusLocal(m, L.isHeld(selected) ? selected : undefined);
        if (!L.isHeld(selected)) terms.mutate(m, (l) => L.selectWorkspace(l, ws));
        showLayoutTab();
      });
    },

    selectTab(m: string, ws: string, index: number) {
      moveTo(() => {
        const tab = terms.presented(m)?.workspaces.find((w) => w.id === ws)?.tabs[index];
        if (tab && L.hasHeld(tab)) terms.focusLocal(m, tab.focused);
        else {
          terms.focusLocal(m);
          terms.editTab(m, ws, index, (l, i) => L.selectTab(l, ws, i));
        }
        showLayoutTab();
      });
    },

    /** Selects a pane's machine, workspace and tab and gives it the focus.
     * When called from the main window for a pane hosted in a detached window,
     * updates that tab's focused pane in place and brings the detached window
     * forward instead of leaving the main window on a hidden tab. */
    focusPane(m: string, pane: string) {
      if (L.isHeld(pane)) {
        const detached = detachedRecordForPane(m, pane);
        if (detached) {
          terms.focusLocal(m, pane);
          void focusDetachedRecord(detached);
        } else
          moveTo(() => {
            useStore.getState().selectMachine(m);
            terms.subscribe(m);
            terms.focusLocal(m, pane);
            focusDom(m, pane);
          });
        return;
      }
      if (!isDetachedWindow()) {
        const detached = detachedRecordForPane(m, pane);
        if (detached) {
          terms.mutate(m, (l) => {
            const at = L.locate(l, pane);
            if (!at) return l;
            const ws = l.workspaces[at.workspace];
            const tab = ws.tabs[at.tab];
            if (tab.focused === pane) return l;
            const tabs = ws.tabs.map((t, i) => (i === at.tab ? { ...t, focused: pane } : t));
            const workspaces = l.workspaces.map((w, i) => (i === at.workspace ? { ...w, tabs } : w));
            return { ...l, workspaces };
          });
          void focusDetachedRecord(detached);
          return;
        }
      }
      moveTo(() => {
        useStore.getState().selectMachine(m);
        terms.subscribe(m);
        terms.focusLocal(m);
        terms.mutate(m, (l) => focusPaneInLayout(l, pane));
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
      const scoped: L.Layout = { version: c.layout.version, selected: 0, workspaces: [{ ...c.ws, selected: c.tabIndex }] };
      const next = L.neighbor(scoped, dir);
      if (next) self.focusPane(c.m, next);
    },

    /** Goes back (-1) or forward (1) through the places shown: the panes
     * focused, the empty workspaces shown and the settings tab's pages
     * (paneHistory.ts). */
    goPane(step: -1 | 1) {
      const p = go(step, placeOpen);
      if (!p) return;
      if (isSettingsSpot(p)) useStore.getState().openSettings({ page: p.settings, machine: p.machine });
      else if (isWorkspaceSpot(p)) self.selectWorkspace(p.m, p.ws);
      else self.focusPane(p.m, p.pane);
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
