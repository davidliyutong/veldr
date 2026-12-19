import { detachedRecordForTab, useDetachedTabs } from '../workbench/detachedWindow';
// Pane and tab lifecycle actions: split, zoom, close, undo, pin, mute, move, rename.

import * as L from '../core/layout';
import { workspaceCreated } from '../plugin-host/registry';

import { isLive } from '@workspace/terminal/protocol';
import { terms } from '../state/terms';
import { useWindowUI, useStore } from '../state/store';
import { takeClosed, type ClosedRecord } from '../workbench/closedPanes';
import { captureTab } from '../workbench/layoutTarget';
import { captureWrite } from '../state/writeContext';
import { clearMulti, tabId } from '../workbench/multiSelect';
import { t } from '../i18n';
import { newWorkspaceDialog } from '@workspace/ui/dialogState';
import {
  axisOf,
  closeWithUndo,
  withReviewedClose,
  current,
  focusDom,
  focusPaneInLayout,
  paneDirectory,
  report,
  tabsAt,
  workspaceTitle,
  type CloseOptions,
} from './context';
import { undoToast } from '@workspace/ui/toast';

/** Says that tabs moved to another workspace, with Undo (the undo history
 * holds it too, ui/undoHistory.ts), which puts them back in their
 * workspace at their places, shows the tab shown there before, and takes
 * away a workspace made for them that they leave empty. Undo fails, saying
 * why, once they are no longer all in that workspace or theirs is gone. */
function offerMoveBack(m: string, keys: string[], from: { ws: L.Workspace; indexes: number[] }, target: string, created: boolean) {
  const source = from.ws.id;
  const n = from.indexes.length;
  const dst = terms.layout(m)?.workspaces.find((w) => w.id === target);
  undoToast(t(n === 1 ? 'moved.tab' : 'moved.tabs', { n, workspace: dst ? workspaceTitle(m, dst) : '' }), () => {
    let back = false;
    terms.mutate(m, (l) => {
      back = false;
      const now = tabsAt(l, keys);
      if (!now || now.ws.id !== target || now.indexes.length !== n || !l.workspaces.some((w) => w.id === source)) return l;
      let next = L.moveTabsToWorkspace(l, target, now.indexes, source);
      const base = (next.workspaces.find((w) => w.id === source)?.tabs.length ?? n) - n;
      from.indexes.forEach((at, j) => {
        next = L.moveTab(next, source, base + j, at);
      });
      next = L.selectTab(next, source, from.ws.selected);
      const made = created ? next.workspaces.find((w) => w.id === target) : undefined;
      if (made && !made.tabs.length) next = L.closeWorkspace(next, target);
      back = true;
      return next;
    });
    if (!back) throw new Error(t('moved.gone'));
    const layout = terms.layout(m);
    const focused = layout && L.focusedPane(layout);
    if (focused) focusDom(m, focused);
  });
}

/** Says that a pane moved to another workspace, with Undo (the undo history
 * holds it too, ui/undoHistory.ts), which puts it back in its split or tab
 * in its original workspace and takes away a workspace made for it that it
 * leaves empty. Undo fails, saying why, once the pane is no longer in that
 * workspace or its original workspace is gone. */
function offerMovePaneBack(m: string, pane: string, snap: L.Closed, target: string, created: boolean) {
  const source = snap.ws;
  const dst = terms.layout(m)?.workspaces.find((w) => w.id === target);
  undoToast(t('moved.pane', { workspace: dst ? workspaceTitle(m, dst) : '' }), () => {
    let back = false;
    terms.mutate(m, (l) => {
      back = false;
      const now = L.locate(l, pane);
      if (!now || l.workspaces[now.workspace]?.id !== target || !l.workspaces.some((w) => w.id === source)) return l;
      const leaf = L.findLeaf(l, pane);
      if (!leaf) return l;
      let next = L.closePane(l, pane);
      // Only rejoin siblings still in the original workspace; one moved elsewhere
      // must not pull this pane into a third workspace.
      const absent = L.panesOf(snap.tab.root).filter((k) => {
        if (k === pane) return true;
        const loc = L.locate(next, k);
        return !loc || next.workspaces[loc.workspace]?.id !== source;
      });
      next = L.reopen(next, { ...snap, closed: absent }, new Map([[pane, leaf]]));
      const restored = L.locate(next, pane);
      if (!restored || next.workspaces[restored.workspace]?.id !== source) return l;
      const made = created ? next.workspaces.find((w) => w.id === target) : undefined;
      if (made && !made.tabs.length) next = L.closeWorkspace(next, target);
      back = true;
      return next;
    });
    if (!back) throw new Error(t('moved.paneGone'));
    const s = useWindowUI.getState();
    if (s.zoomed?.m === m && s.zoomed.pane === pane) s.setZoomed(undefined);
    const layout = terms.layout(m);
    const focused = layout && L.focusedPane(layout);
    if (focused) focusDom(m, focused);
  });
}

export interface PaneActionDeps {
  movePaneToWorkspace(m: string, pane: string, ws: string, create?: { name: string; cwd: string }): boolean;
  undoClose(group?: number): void;
  closeTab(m: string, ws: string, index: number, opts?: CloseOptions): Promise<void>;
  closeTabs(m: string, keys: string[], opts?: CloseOptions): Promise<void>;
  tabsBeside(m: string, ws: string, index: number, which: 'others' | 'right' | 'left'): string[];
  moveTabsToWorkspace(m: string, keys: string[], target: string, create?: { name: string; cwd: string }): boolean;
}

export function createPaneActions(self: PaneActionDeps) {
  return {
    /** Splits a pane: the new terminal starts in its directory (a VS Code
     * pane's folder, a preview's file's directory); gpu: the NVIDIA GPU its
     * programs get when they name none. */
    async split(m: string, pane: string, dir: 'right' | 'down', argv?: string[], gpu?: string) {
      if (L.isHeld(pane)) return;
      const shown = terms.presented(m);
      const leaf = shown && L.findLeaf(shown, pane);
      if (!leaf || terms.presentationKey(m, pane) !== pane) return;
      const matches = (l: L.Layout) => L.samePane(leaf, L.findLeaf(l, pane));
      terms.mutate(m, (l) => (matches(l) ? focusPaneInLayout(l, pane) : l));
      const layout = terms.layout(m);
      if (!layout || !matches(layout)) return;
      const cwd = paneDirectory(m, leaf);
      const at = layout ? L.locate(layout, pane) : null;
      const workspace = at ? layout!.workspaces[at.workspace]?.id : undefined;
      try {
        const address = await terms.run(m, { workspace, split: true, argv, cwd, ...(gpu ? { gpu } : {}) }, (l, a) => {
          if (!matches(l)) return L.openTerminal(l, a);
          const next = L.splitPane(l, pane, axisOf(dir), { terminal: a });
          return next === l ? L.openTerminal(l, a) : next;
        });
        if (address) focusDom(m, address);
      } catch (e) {
        report(e);
      }
    },

    /** Moves a pane into a new tab of another workspace of its machine and
     * shows it there; Undo puts it back where it was. */
    movePaneToWorkspace(m: string, pane: string, ws: string, create?: { name: string; cwd: string }) {
      if (L.isHeld(pane)) return false;
      const s = useWindowUI.getState();
      if (s.zoomed?.m === m && s.zoomed.pane === pane) s.setZoomed(undefined);
      const before = terms.layout(m);
      const at = before ? L.locate(before, pane) : null;
      const fromWs = at ? before!.workspaces[at.workspace] : undefined;
      const fromTab = fromWs && at ? fromWs.tabs[at.tab] : undefined;
      const moved = terms.mutate(m, (l) =>
        // A new workspace only with the pane in it, which may have closed meanwhile.
        create && L.findLeaf(l, pane)
          ? L.moveToNewTab(L.createWorkspace(l, ws, create.name, create.cwd), pane, ws)
          : L.moveToNewTab(l, pane, ws),
      );
      if (moved && create) workspaceCreated(m, ws);
      if (moved) focusDom(m, pane);
      if (moved && at && fromWs && fromTab && fromWs.id !== ws) {
        offerMovePaneBack(m, pane, { ws: fromWs.id, index: at.tab, tab: fromTab, closed: [pane] }, ws, !!create);
      }
      return moved;
    },

    /** Moves a pane into a new workspace: the dialog asks for its directory
     * (the pane's to begin with) and name. */
    async movePaneToNewWorkspace(m: string, pane: string) {
      if (L.isHeld(pane)) return;
      const layout = terms.layout(m);
      const leaf = layout && L.findLeaf(layout, pane);
      const at = layout && L.locate(layout, pane);
      if (!layout || !leaf || !at) return;
      const ws = layout.workspaces[at.workspace];
      const locate = captureTab(m, ws.id, ws.tabs[at.tab]);
      const writable = captureWrite();
      const def = paneDirectory(m, leaf) || useStore.getState().machines[m]?.info?.home || '~';
      const input = await newWorkspaceDialog(m, def);
      if (!input || !writable() || locate() === undefined) return;
      const id = L.newId();
      if (self.movePaneToWorkspace(m, pane, id, { name: input.label, cwd: input.cwd })) await input.commitExtensions?.(m, id);
    },

    /** Shows a pane alone in its tab, or all of the tab again. */
    zoom(m: string, pane: string) {
      if (L.isHeld(pane)) return;
      const s = useWindowUI.getState();
      s.setZoomed(s.zoomed?.m === m && s.zoomed.pane === pane ? undefined : { m, pane });
      focusDom(m, pane);
    },

    /** Closes a pane at once: its terminal ends the undo time later, and
     * Undo Close brings it back until then (closedPanes.ts). It asks first
     * only about unsaved changes and before an agent at work ends
     * (confirmBulkClose). */
    async closePane(m: string, pane: string, opts: CloseOptions = {}) {
      return withReviewedClose([[m, [pane]]], { bulk: false, held: opts.held, title: t('guard.closePaneTitle') }, async () => {
        const layout = terms.presented(m);
        if (!layout || !L.findLeaf(layout, pane)) return;
        await closeWithUndo([{ m, panes: [pane] }], t('closed.pane'), (g) => self.undoClose(g));
      });
    },

    /** Puts back the panes of a closing (the last one without `group`: a
     * pane, a tab's, or the tabs closed together), as they were and where
     * they were, their terminals' programs still running. Without a
     * closing to undo, reopens the newest closed tab of this window's
     * history (closedPanes.ts): a tab's views, or the settings tab. */
    undoClose(group?: number) {
      const fits = (r: ClosedRecord) => {
        const l = terms.layout(r.m);
        return !!l && r.closed.some((k) => !L.locate(l, k));
      };
      const { tabs, workspaces, settings } = takeClosed(Date.now(), group, fits);
      if (settings) return useStore.getState().openSettings({ restore: settings });
      // Workspaces first, at their places (the first first), then the tabs
      // at theirs: the first ones first.
      let shown: string | undefined;
      for (const w of workspaces.sort((a, b) => a.index - b.index)) {
        useStore.getState().selectMachine(w.m);
        terms.mutate(w.m, (l) => L.restoreWorkspace(l, w.workspace, w.index, w.known));
        shown = w.m;
      }
      const records = tabs.sort((a, b) => a.index - b.index);
      for (const c of records) {
        const { m } = c;
        const restored = new Map<string, L.Leaf>();
        for (const key of c.closed) {
          const leaf = L.leafOf(c.tab.root, key);
          if (!leaf) continue;
          if (L.isTerminalLeaf(leaf)) {
            // A terminal whose program ended meanwhile stays closed.
            const r = terms.terminal(m, key);
            if (!r || !isLive(r)) continue;
            terms.cancelClose(m, key);
          } else {
            // A view opened again meanwhile stays where it is.
            const layout = terms.layout(m);
            if (layout && L.locate(layout, key)) continue;
          }
          restored.set(key, leaf);
        }
        if (!restored.size) continue;
        useStore.getState().selectMachine(m);
        terms.mutate(m, (l) => L.reopen(l, c, restored));
        shown = m;
      }
      // Each workspace shows the tab it showed, and the last one is shown.
      for (const w of workspaces) {
        terms.mutate(w.m, (l) => {
          const now = l.workspaces.find((x) => x.id === w.workspace.id);
          const back = now && Math.min(w.workspace.selected, now.tabs.length - 1);
          return back !== undefined && back >= 0 ? L.selectTab(l, w.workspace.id, back) : l;
        });
      }
      const layout = shown ? terms.layout(shown) : undefined;
      const focused = layout && L.focusedPane(layout);
      if (shown && focused) focusDom(shown, focused);
    },

    async newTab(m?: string, ws?: string, argv?: string[]) {
      m ??= current()?.m ?? useStore.getState().machineId;
      if (!m) return;
      try {
        const address = await terms.run(m, { workspace: ws, argv }, (l, a) =>
          L.openTerminal(l, a, ws && l.workspaces.some((w) => w.id === ws) ? ws : undefined),
        );
        if (address) focusDom(m, address);
      } catch (e) {
        report(e);
      }
    },

    /** Closes a tab at once: its terminals end the undo time later, and
     * Undo Close brings it back until then. It asks first only about
     * unsaved changes and before an agent at work ends. */
    async closeTab(m: string, ws: string, index: number, opts: CloseOptions = {}) {
      const layout = terms.presented(m);
      const tab = layout?.workspaces.find((w) => w.id === ws)?.tabs[index];
      if (!layout || !tab) return;
      const panes = L.tabPanes(tab);
      const valid = L.capturePanes(panes);
      return withReviewedClose([[m, panes]], { bulk: false, held: opts.held, title: t('guard.closeTabTitle') }, async () => {
        const liveLayout = terms.presented(m);
        const at = liveLayout?.workspaces.find((w) => w.id === ws)?.tabs.findIndex((t) => valid(L.tabPanes(t)));
        if (!liveLayout || at === undefined || at < 0) return;
        await closeWithUndo([{ m, panes }], t('closed.tab'), (g) => self.undoClose(g));
      });
    },

    /** Closes the tabs holding these panes (one each, of one workspace):
     * one Undo Close brings them all back. Closing several that end
     * terminals asks first, naming what ends (confirmBulkClose), unless the
     * user held the menu item that said so (`held`). */
    async closeTabs(m: string, keys: string[], opts: CloseOptions = {}) {
      const before = terms.presented(m);
      const found = before && tabsAt(before, keys);
      if (!found) return;
      if (found.indexes.length === 1) return self.closeTab(m, found.ws.id, found.indexes[0], opts);
      const allPanes = found.indexes.flatMap((i) => L.tabPanes(found.ws.tabs[i]));
      const valid = L.capturePanes(allPanes);
      const title = t('guard.closeTabsTitle', { n: found.indexes.length });
      return withReviewedClose(
        [[m, allPanes]],
        { held: opts.held, title, confirm: t('menu.closeTabs', { n: found.indexes.length }) },
        async () => {
          // Read again: another client may have changed the tabs meanwhile.
          const layout = terms.presented(m);
          const now = layout && tabsAt(layout, keys);
          if (!layout || !now) return;
          const tabs = now.indexes.map((i) => now.ws.tabs[i]);
          if (now.ws.id !== found.ws.id || !valid(tabs.flatMap(L.tabPanes))) return;
          await closeWithUndo([{ m, panes: allPanes }], t('closed.tabs', { n: tabs.length }), (g) => self.undoClose(g));
          clearMulti();
        },
      );
    },

    /** The tabs of a workspace beside one, as closeTabsBeside closes them
     * (each by its first pane): every other one (others), those after it
     * (right) or before it (left); pinned and detached tabs stay. */
    tabsBeside(m: string, ws: string, index: number, which: 'others' | 'right' | 'left'): string[] {
      const w = terms.presented(m)?.workspaces.find((x) => x.id === ws);
      if (!w?.tabs[index]) return [];
      const records = useDetachedTabs.getState().records;
      return w.tabs
        .filter(
          (tab, i) =>
            !tab.pinned &&
            !detachedRecordForTab(m, tab, records) &&
            (which === 'others' ? i !== index : which === 'right' ? i > index : i < index),
        )
        .map((tab) => L.tabPanes(tab)[0]);
    },

    /** Closes every tab of a workspace but one (others), those after it
     * (right) or before it (left), with one Undo, as closeTabs; pinned and
     * detached tabs stay open in their own windows. */
    async closeTabsBeside(m: string, ws: string, index: number, which: 'others' | 'right' | 'left', opts: CloseOptions = {}) {
      const keys = self.tabsBeside(m, ws, index, which);
      if (keys.length) await self.closeTabs(m, keys, opts);
    },

    /** Mutes or unmutes a tab's attention badges. */
    muteTab(m: string, ws: string, index: number, muted: boolean) {
      terms.editTab(m, ws, index, (l, i) => L.muteTab(l, ws, i, muted));
    },

    /** Mutes or unmutes a workspace's attention badges. */
    muteWorkspace(m: string, ws: string, muted: boolean) {
      terms.mutate(m, (l) => L.muteWorkspace(l, ws, muted));
    },

    /** Pins a tab (it moves to the end of the pinned ones) or unpins it. */
    pinTab(m: string, ws: string, index: number, pinned: boolean) {
      terms.editTab(m, ws, index, (l, i) => L.pinTab(l, ws, i, pinned));
    },

    /** Moves the tabs holding these panes to the end of another workspace
     * (a new one: create), which is shown with the last of them; Undo puts
     * them back where they were. */
    moveTabsToWorkspace(m: string, keys: string[], target: string, create?: { name: string; cwd: string }) {
      const before = terms.layout(m);
      const from = before && tabsAt(before, keys);
      const layoutBefore = terms.presented(m);
      const shown = layoutBefore && tabsAt(layoutBefore, keys);
      if (!shown || shown.indexes.some((i) => L.hasHeld(shown.ws.tabs[i]))) return false;
      const moved = terms.mutate(m, (l) => {
        const at = tabsAt(l, keys);
        if (!at) return l;
        return L.moveTabsToWorkspace(create ? L.createWorkspace(l, target, create.name, create.cwd) : l, at.ws.id, at.indexes, target);
      });
      if (moved && create) workspaceCreated(m, target);
      const layout = terms.layout(m);
      const focused = moved && layout && L.focusedPane(layout);
      if (focused) focusDom(m, focused);
      if (moved && from && from.ws.id !== target) offerMoveBack(m, keys, from, target, !!create);
      return moved;
    },

    /** Moves tabs into a new workspace: the dialog asks for its directory
     * (the first tab's focused pane's to begin with) and name. */
    async moveTabsToNewWorkspace(m: string, keys: string[]) {
      const layout = terms.layout(m);
      const at = layout && tabsAt(layout, keys);
      if (!at || at.indexes.length !== keys.length) return;
      const locate = at.indexes.map((i) => captureTab(m, at.ws.id, at.ws.tabs[i]));
      const writable = captureWrite();
      const first = at.ws.tabs[at.indexes[0]];
      const def = paneDirectory(m, L.leafOf(first.root, first.focused)) || useStore.getState().machines[m]?.info?.home || '~';
      const input = await newWorkspaceDialog(m, def);
      if (!input || !writable() || locate.some((read) => read() === undefined)) return;
      const id = L.newId();
      if (self.moveTabsToWorkspace(m, keys, id, { name: input.label, cwd: input.cwd })) await input.commitExtensions?.(m, id);
    },

    startTabRename(m: string, ws: string, index: number) {
      const tab = terms.presented(m)?.workspaces.find((w) => w.id === ws)?.tabs[index];
      if (!tab || L.hasHeld(tab)) return;
      const locate = captureTab(m, ws, tab);
      const writable = captureWrite();
      useStore.getState().setRenaming({
        kind: 'tab',
        m,
        ws,
        id: tabId(tab),
        save(name) {
          const now = locate();
          if (now === undefined || !writable()) return;
          terms.editTab(m, ws, now, (l, i) =>
            l.workspaces.find((w) => w.id === ws)?.tabs[i]?.name === tab.name ? L.renameTab(l, ws, i, name) : l,
          );
        },
      });
    },
  };
}
