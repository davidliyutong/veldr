// Pane and tab lifecycle actions: split, zoom, close, undo, pin, mute, move, rename.

import * as L from '../term/layout';
import { workspaceCreated } from '../plugins/registry';
import { confirmDetachedTabs, detachedRecordForTab, isDetachedWindow, useDetachedTabs } from '../detachedWindow';
import { isLive } from '../term/protocol';
import { terms } from '../state/terms';
import { useStore } from '../state/store';
import { saveWorkspacePresets } from '../state/workspacePresets';
import { takeClosed } from '../closedPanes';
import { clearMulti } from '../state/multiSelect';
import { confirmUnsaved } from '../unsaved';
import { t } from '../i18n';
import { errorText } from '../lib/api';
import { newWorkspaceDialog } from '../dialog';
import {
  axisOf,
  closeWithUndo,
  current,
  ensureVaultReady,
  focusDom,
  focusPaneInLayout,
  paneDirectory,
  report,
  slotIndex,
  tabsAt,
} from './context';

export interface PaneActionDeps {
  movePaneToWorkspace(m: string, pane: string, ws: string, create?: { name: string; cwd: string }): void;
  undoClose(): void;
  closeTab(m: string, ws: string, index: number): Promise<void>;
  closeTabs(m: string, keys: string[]): Promise<void>;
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
     * shows it there. */
    movePaneToWorkspace(m: string, pane: string, ws: string, create?: { name: string; cwd: string }) {
      const s = useStore.getState();
      if (s.zoomed?.m === m && s.zoomed.pane === pane) s.setZoomed(undefined);
      const moved = terms.mutate(m, (l) =>
        // A new workspace only with the pane in it, which may have closed meanwhile.
        create && L.findLeaf(l, pane)
          ? L.moveToNewTab(L.createWorkspace(l, ws, create.name, create.cwd), pane, ws)
          : L.moveToNewTab(l, pane, ws),
      );
      if (moved && create) workspaceCreated(m, ws);
      if (moved) focusDom(m, pane);
    },

    /** Moves a pane into a new workspace: the dialog asks for its directory
     * (the pane's to begin with) and name. */
    async movePaneToNewWorkspace(m: string, pane: string) {
      const layout = terms.layout(m);
      const leaf = layout && L.findLeaf(layout, pane);
      if (!leaf) return;
      void ensureVaultReady();
      const def = paneDirectory(m, leaf) || useStore.getState().machines[m]?.info?.home || '~';
      const input = await newWorkspaceDialog(m, def);
      if (!input) return;
      const id = L.newId();
      self.movePaneToWorkspace(m, pane, id, { name: input.label, cwd: input.cwd });
      if (input.presets?.length) {
        await ensureVaultReady();
        await saveWorkspacePresets(m, id, input.presets, input.passphrase).catch((e) =>
          useStore.getState().toast(t('vault.workspace.presetsSaveFailed', { error: errorText(e) }), undefined, undefined, 'warning'),
        );
      }
    },

    /** Shows a pane alone in its tab, or all of the tab again. */
    zoom(m: string, pane: string) {
      const s = useStore.getState();
      s.setZoomed(s.zoomed?.m === m && s.zoomed.pane === pane ? undefined : { m, pane });
      focusDom(m, pane);
    },

    /** Closes a pane at once, without asking: its terminal ends the undo time
     * later, and Undo Close brings it back until then (closedPanes.ts). */
    async closePane(m: string, pane: string) {
      if (!(await confirmUnsaved(m, [pane]))) return;
      if (!isDetachedWindow() && !(await confirmDetachedTabs(m, [pane]))) return;
      const layout = terms.layout(m);
      if (layout) closeWithUndo(m, layout, [[pane]], t('closed.pane'), () => self.undoClose());
      terms.mutate(m, (l) => L.closePane(l, pane));
    },

    /** Puts back the panes closed last (a pane, a tab's, or the tabs closed
     * together), as they were and where they were, their terminals' programs
     * still running. */
    undoClose() {
      const { tabs, workspaces } = takeClosed();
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

    /** Closes a tab at once, without asking: its terminals end the undo time
     * later, and Undo Close brings it back until then. */
    async closeTab(m: string, ws: string, index: number) {
      const layout = terms.layout(m);
      const tab = layout?.workspaces.find((w) => w.id === ws)?.tabs[index];
      if (!layout || !tab) return;
      const panes = L.tabPanes(tab);
      if (!(await confirmUnsaved(m, panes))) return;
      if (!isDetachedWindow() && !(await confirmDetachedTabs(m, panes))) return;
      const liveLayout = terms.layout(m);
      const liveTab = liveLayout?.workspaces.find((w) => w.id === ws)?.tabs[index];
      if (!liveLayout || !liveTab) return;
      closeWithUndo(m, liveLayout, [L.tabPanes(liveTab)], t('closed.tab'), () => self.undoClose());
      terms.mutate(m, (l) => L.closeTab(l, ws, index));
    },

    /** Closes the tabs holding these panes (one each, of one workspace) at
     * once, without asking but for unsaved changes: one Undo Close brings
     * them all back. */
    async closeTabs(m: string, keys: string[]) {
      const before = terms.layout(m);
      const found = before && tabsAt(before, keys);
      if (!found) return;
      if (found.indexes.length === 1) return self.closeTab(m, found.ws.id, found.indexes[0]);
      const allPanes = found.indexes.flatMap((i) => L.tabPanes(found.ws.tabs[i]));
      if (!(await confirmUnsaved(m, allPanes))) return;
      if (!isDetachedWindow() && !(await confirmDetachedTabs(m, allPanes))) return;
      // Read again: another client may have changed the tabs meanwhile.
      const layout = terms.layout(m);
      const now = layout && tabsAt(layout, keys);
      if (!layout || !now) return;
      const tabs = now.indexes.map((i) => now.ws.tabs[i]);
      closeWithUndo(m, layout, tabs.map(L.tabPanes), t('closed.tabs', { n: tabs.length }), () => self.undoClose());
      terms.mutate(m, (l) => {
        const at = tabsAt(l, keys);
        if (!at) return l;
        // From the last, so the others keep their indexes.
        return [...at.indexes].reverse().reduce((acc, i) => L.closeTab(acc, at.ws.id, i), l);
      });
      clearMulti();
    },

    /** Closes every tab of a workspace but one (others) or those after it
     * (right), at once, with one Undo, as closeTabs; pinned and detached tabs
     * stay open in their own windows. */
    async closeTabsBeside(m: string, ws: string, index: number, which: 'others' | 'right') {
      const w = terms.layout(m)?.workspaces.find((x) => x.id === ws);
      if (!w?.tabs[index]) return;
      const records = useDetachedTabs.getState().records;
      const keys = w.tabs
        .filter((tab, i) => !tab.pinned && !detachedRecordForTab(m, tab, records) && (which === 'others' ? i !== index : i > index))
        .map((tab) => L.tabPanes(tab)[0]);
      if (keys.length) await self.closeTabs(m, keys);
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
     * (a new one: create), which is shown with the last of them. */
    moveTabsToWorkspace(m: string, keys: string[], target: string, create?: { name: string; cwd: string }) {
      const moved = terms.mutate(m, (l) => {
        const at = tabsAt(l, keys);
        if (!at) return l;
        return L.moveTabsToWorkspace(create ? L.createWorkspace(l, target, create.name, create.cwd) : l, at.ws.id, at.indexes, target);
      });
      if (moved && create) workspaceCreated(m, target);
      const layout = terms.layout(m);
      const focused = moved && layout && L.focusedPane(layout);
      if (focused) focusDom(m, focused);
    },

    /** Moves tabs into a new workspace: the dialog asks for its directory
     * (the first tab's focused pane's to begin with) and name. */
    async moveTabsToNewWorkspace(m: string, keys: string[]) {
      const layout = terms.layout(m);
      const at = layout && tabsAt(layout, keys);
      if (!at) return;
      void ensureVaultReady();
      const first = at.ws.tabs[at.indexes[0]];
      const def = paneDirectory(m, L.leafOf(first.root, first.focused)) || useStore.getState().machines[m]?.info?.home || '~';
      const input = await newWorkspaceDialog(m, def);
      if (!input) return;
      const id = L.newId();
      self.moveTabsToWorkspace(m, keys, id, { name: input.label, cwd: input.cwd });
      if (input.presets?.length) {
        await ensureVaultReady();
        await saveWorkspacePresets(m, id, input.presets, input.passphrase).catch((e) =>
          useStore.getState().toast(t('vault.workspace.presetsSaveFailed', { error: errorText(e) }), undefined, undefined, 'warning'),
        );
      }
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

    /** Names a terminal's pane (its "name" label); empty shows its title again. */
    async renamePane(m: string, terminal: string, name: string) {
      await terms.call(m, 'terminal.label', { terminal, labels: { name } }).catch(report);
    },
  };
}
