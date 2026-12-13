// Pane and tab lifecycle actions: split, zoom, close, undo, pin, mute, move, rename.

import * as L from '../workbench/layout';
import { workspaceCreated } from '../plugins/registry';
import { confirmDetachedTabs, detachedRecordForTab, isDetachedWindow, useDetachedTabs } from '../workbench/detachedWindow';
import { isLive } from '../term/protocol';
import { GPU_LABEL, terms } from '../state/terms';
import { useStore } from '../state/store';
import { adoptClosed, takeClosed, type ClosedRecord } from '../workbench/closedPanes';
import { clearMulti } from '../state/multiSelect';
import { confirmUnsaved } from '../workbench/unsaved';
import { t } from '../i18n';
import { paneName } from '../lib/machine';
import { restartArgv } from '../agentTerminal';
import { confirmDialog, newWorkspaceDialog } from '../dialog';
import {
  axisOf,
  closeCount,
  closeWithUndo,
  confirmBulkClose,
  current,
  focusDom,
  focusPaneInLayout,
  lostText,
  paneDirectory,
  report,
  slotIndex,
  tabsAt,
  undoable,
  workspaceTitle,
  type CloseOptions,
} from './context';
import { undoToast } from '../ui/toast';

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
    const s = useStore.getState();
    if (s.zoomed?.m === m && s.zoomed.pane === pane) s.setZoomed(undefined);
    const layout = terms.layout(m);
    const focused = layout && L.focusedPane(layout);
    if (focused) focusDom(m, focused);
  });
}

export interface PaneActionDeps {
  movePaneToWorkspace(m: string, pane: string, ws: string, create?: { name: string; cwd: string }): void;
  undoClose(group?: number): void;
  closeTab(m: string, ws: string, index: number, opts?: CloseOptions): Promise<void>;
  closeTabs(m: string, keys: string[], opts?: CloseOptions): Promise<void>;
  tabsBeside(m: string, ws: string, index: number, which: 'others' | 'right' | 'left'): string[];
  moveTabsToWorkspace(m: string, keys: string[], target: string, create?: { name: string; cwd: string }): void;
}

export function createPaneActions(self: PaneActionDeps) {
  return {
    /** Splits a pane: the new terminal starts in its directory (a VS Code
     * pane's folder, a preview's file's directory); gpu: the NVIDIA GPU its
     * programs get when they name none. */
    async split(m: string, pane: string, dir: 'right' | 'down', argv?: string[], gpu?: string) {
      terms.mutate(m, (l) => focusPaneInLayout(l, pane));
      const layout = terms.layout(m);
      const cwd = layout ? paneDirectory(m, L.findLeaf(layout, pane)) : undefined;
      const at = layout ? L.locate(layout, pane) : null;
      const workspace = at ? layout!.workspaces[at.workspace]?.id : undefined;
      try {
        const address = await terms.run(m, { workspace, split: true, argv, cwd, ...(gpu ? { gpu } : {}) }, (l, a) => {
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
      const s = useStore.getState();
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
    },

    /** Moves a pane into a new workspace: the dialog asks for its directory
     * (the pane's to begin with) and name. */
    async movePaneToNewWorkspace(m: string, pane: string) {
      const layout = terms.layout(m);
      const leaf = layout && L.findLeaf(layout, pane);
      if (!leaf) return;
      const def = paneDirectory(m, leaf) || useStore.getState().machines[m]?.info?.home || '~';
      const input = await newWorkspaceDialog(m, def);
      if (!input) return;
      const id = L.newId();
      self.movePaneToWorkspace(m, pane, id, { name: input.label, cwd: input.cwd });
      await input.commitExtensions?.(m, id);
    },

    /** Shows a pane alone in its tab, or all of the tab again. */
    zoom(m: string, pane: string) {
      const s = useStore.getState();
      s.setZoomed(s.zoomed?.m === m && s.zoomed.pane === pane ? undefined : { m, pane });
      focusDom(m, pane);
    },

    /** Closes a pane at once: its terminal ends the undo time later, and
     * Undo Close brings it back until then (closedPanes.ts). It asks first
     * only about unsaved changes and before an agent at work ends
     * (confirmBulkClose). */
    async closePane(m: string, pane: string, opts: CloseOptions = {}) {
      if (!(await confirmUnsaved(m, [pane]))) return;
      if (!isDetachedWindow() && !(await confirmDetachedTabs(m, [pane]))) return;
      if (!(await confirmBulkClose(m, [pane], { bulk: false, held: opts.held, title: t('guard.closePaneTitle') }))) return;
      const layout = terms.layout(m);
      if (layout) closeWithUndo(m, layout, [[pane]], t('closed.pane'), (g) => self.undoClose(g));
      terms.mutate(m, (l) => L.closePane(l, pane));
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
      if (settings) return useStore.getState().openSettings(settings);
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

    /** Offers to undo a tab that a detached window closed (its record handed
     * over, detachedWindow.ts): its terminals end at the record's deadline,
     * by their closing labels, unless Undo brings the tab back first. */
    adoptClosedTab(rec: Omit<ClosedRecord, 'group'>) {
      const record = adoptClosed(rec);
      if (record) undoable(record.m, record.group, [record], t('closed.tab'), (g) => self.undoClose(g));
    },

    /** Says that terminals of a closed tab are still running although they
     * were to end (a detached window could not end them), and offers to
     * show them in a tab again: none stays running unseen. Those that
     * ended, are back in a pane or end with Undo Close are not counted. */
    reportUnended(m: string, terminals: string[]) {
      const check = () => {
        const left = terminals.filter((a) => {
          const r = terms.terminal(m, a);
          return r && isLive(r) && L.unplaced(terms.layout(m), a) && !terms.closingAt(m, a);
        });
        if (!left.length) return;
        useStore
          .getState()
          .toast(
            t(left.length === 1 ? 'terms.unended' : 'terms.unendedN', { n: left.length }),
            { label: t('terms.show'), run: () => left.forEach((a) => terms.mutate(m, (l) => L.openTerminal(l, a))), sticky: true },
            undefined,
            'error',
          );
      };
      // The events of those that did end arrive first.
      setTimeout(check, 2000);
    },

    /** A new terminal in a new tab of a workspace (the selected one). */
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
      const layout = terms.layout(m);
      const tab = layout?.workspaces.find((w) => w.id === ws)?.tabs[index];
      if (!layout || !tab) return;
      const panes = L.tabPanes(tab);
      if (!(await confirmUnsaved(m, panes))) return;
      if (!isDetachedWindow() && !(await confirmDetachedTabs(m, panes))) return;
      if (!(await confirmBulkClose(m, panes, { bulk: false, held: opts.held, title: t('guard.closeTabTitle') }))) return;
      const liveLayout = terms.layout(m);
      const liveTab = liveLayout?.workspaces.find((w) => w.id === ws)?.tabs[index];
      if (!liveLayout || !liveTab) return;
      closeWithUndo(m, liveLayout, [L.tabPanes(liveTab)], t('closed.tab'), (g) => self.undoClose(g));
      terms.mutate(m, (l) => L.closeTab(l, ws, index));
    },

    /** Closes the tabs holding these panes (one each, of one workspace):
     * one Undo Close brings them all back. Closing several that end
     * terminals asks first, naming what ends (confirmBulkClose), unless the
     * user held the menu item that said so (`held`). */
    async closeTabs(m: string, keys: string[], opts: CloseOptions = {}) {
      const before = terms.layout(m);
      const found = before && tabsAt(before, keys);
      if (!found) return;
      if (found.indexes.length === 1) return self.closeTab(m, found.ws.id, found.indexes[0], opts);
      const allPanes = found.indexes.flatMap((i) => L.tabPanes(found.ws.tabs[i]));
      if (!(await confirmUnsaved(m, allPanes))) return;
      if (!isDetachedWindow() && !(await confirmDetachedTabs(m, allPanes))) return;
      const title = t('guard.closeTabsTitle', { n: found.indexes.length });
      if (!(await confirmBulkClose(m, allPanes, { held: opts.held, title, confirm: t('menu.closeTabs', { n: found.indexes.length }) })))
        return;
      // Read again: another client may have changed the tabs meanwhile.
      const layout = terms.layout(m);
      const now = layout && tabsAt(layout, keys);
      if (!layout || !now) return;
      const tabs = now.indexes.map((i) => now.ws.tabs[i]);
      closeWithUndo(m, layout, tabs.map(L.tabPanes), t('closed.tabs', { n: tabs.length }), (g) => self.undoClose(g));
      terms.mutate(m, (l) => {
        const at = tabsAt(l, keys);
        if (!at) return l;
        // From the last, so the others keep their indexes.
        return [...at.indexes].reverse().reduce((acc, i) => L.closeTab(acc, at.ws.id, i), l);
      });
      clearMulti();
    },

    /** The tabs of a workspace beside one, as closeTabsBeside closes them
     * (each by its first pane): every other one (others), those after it
     * (right) or before it (left); pinned and detached tabs stay. */
    tabsBeside(m: string, ws: string, index: number, which: 'others' | 'right' | 'left'): string[] {
      const w = terms.layout(m)?.workspaces.find((x) => x.id === ws);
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
      terms.mutate(m, (l) => L.muteTab(l, ws, index, muted));
    },

    /** Mutes or unmutes a workspace's attention badges. */
    muteWorkspace(m: string, ws: string, muted: boolean) {
      terms.mutate(m, (l) => L.muteWorkspace(l, ws, muted));
    },

    /** Pins a tab (it moves to the end of the pinned ones) or unpins it. */
    pinTab(m: string, ws: string, index: number, pinned: boolean) {
      terms.mutate(m, (l) => L.pinTab(l, ws, index, pinned));
    },

    /** Moves a tab to a slot of its workspace's tabs: 0 is before the first
     * tab, the tab count after the last. */
    moveTab(m: string, ws: string, from: number, slot: number) {
      terms.mutate(m, (l) => L.moveTab(l, ws, from, slotIndex(from, slot)));
    },

    /** Moves the tabs holding these panes, in their order, as one block to a
     * slot of their workspace's tabs. */
    moveTabs(m: string, keys: string[], slot: number) {
      terms.mutate(m, (l) => {
        const at = tabsAt(l, keys);
        return at ? L.moveTabs(l, at.ws.id, at.indexes, slot) : l;
      });
    },

    /** Moves the tabs holding these panes to the end of another workspace
     * (a new one: create), which is shown with the last of them; Undo puts
     * them back where they were. */
    moveTabsToWorkspace(m: string, keys: string[], target: string, create?: { name: string; cwd: string }) {
      const before = terms.layout(m);
      const from = before && tabsAt(before, keys);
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
    },

    /** Moves tabs into a new workspace: the dialog asks for its directory
     * (the first tab's focused pane's to begin with) and name. */
    async moveTabsToNewWorkspace(m: string, keys: string[]) {
      const layout = terms.layout(m);
      const at = layout && tabsAt(layout, keys);
      if (!at) return;
      const first = at.ws.tabs[at.indexes[0]];
      const def = paneDirectory(m, L.leafOf(first.root, first.focused)) || useStore.getState().machines[m]?.info?.home || '~';
      const input = await newWorkspaceDialog(m, def);
      if (!input) return;
      const id = L.newId();
      self.moveTabsToWorkspace(m, keys, id, { name: input.label, cwd: input.cwd });
      await input.commitExtensions?.(m, id);
    },

    /** Starts renaming in place; the tab, workspace or pane header shows an editor. */
    startRename(kind: 'pane' | 'tab' | 'workspace' | 'machine', m: string, id: string) {
      const s = useStore.getState();
      if ((kind === 'workspace' || kind === 'machine') && !s.sidebarOpen) s.toggleSidebar();
      s.setRenaming({ kind, m, id });
    },

    /** Names a tab; an empty name gives it its terminal's title again. */
    renameTab(m: string, ws: string, index: number, name: string) {
      terms.mutate(m, (l) => L.renameTab(l, ws, index, name));
    },

    /** Starts a terminal's program again in its place (Restart): a new
     * terminal with the same command, in the directory it was started in
     * and with the pane's name, takes its pane, then the old one ends.
     * Nothing brings the old one back, so this runs at once only when the
     * user held the item that said what ends (`held`); else it asks, as
     * before an agent at work ends. */
    async restartTerminal(m: string, terminal: string, opts: CloseOptions = {}) {
      const r = terms.terminal(m, terminal);
      if (!r || !isLive(r)) return;
      if (!opts.held) {
        const c = closeCount(m, [terminal]);
        const ok = await confirmDialog({
          title: t('guard.restartTitle'),
          message: t(c.working ? 'guard.restartWorking' : 'guard.restartBody', { what: lostText(c) }),
          confirm: t('menu.restartProgram'),
          danger: true,
        });
        if (!ok) return;
      }
      const layout = terms.layout(m);
      const at = layout && L.locate(layout, terminal);
      const workspace = at ? layout.workspaces[at.workspace]?.id : undefined;
      const ran = Array.isArray(r.argv) && r.argv.length && r.argv.every((x) => typeof x === 'string') ? (r.argv as string[]) : undefined;
      const argv = restartArgv(r, ran);
      const cwd = (typeof r.cwd === 'string' && r.cwd) || terms.directory(m, terminal);
      const name = paneName(r);
      const labels = r.labels as Record<string, unknown> | undefined;
      const gpu = typeof labels?.[GPU_LABEL] === 'string' && labels[GPU_LABEL] ? labels[GPU_LABEL] : undefined;
      let address: string | undefined;
      try {
        address = await terms.run(m, { workspace, argv, cwd, ...(gpu ? { gpu } : {}) }, (l, a) => {
          // The new terminal in the old one's leaf; beside the others when
          // that pane closed meanwhile.
          const next = L.mapTerminals(l, (leaf) => (leaf.terminal === terminal ? { terminal: a } : leaf));
          return next === l ? L.openTerminal(l, a, workspace) : next;
        });
      } catch (e) {
        return report(e);
      }
      if (!address) return;
      if (name) await terms.call(m, 'terminal.label', { terminal: address, labels: { name } }).catch(report);
      focusDom(m, address);
      if (!(await terms.kill(m, terminal))) useStore.getState().toast(t('terms.restartEndFailed'), undefined, undefined, 'error');
    },

    /** Names a terminal's pane (its "name" label); empty shows its title again. */
    async renamePane(m: string, terminal: string, name: string) {
      await terms.call(m, 'terminal.label', { terminal, labels: { name } }).catch(report);
    },
  };
}
