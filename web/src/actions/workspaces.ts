// Workspace lifecycle actions: create, close, move, rename, and edit.

import * as L from '../term/layout';
import { workspaceCreated } from '../plugins/registry';
import { confirmDetachedTabs, isDetachedWindow } from '../detachedWindow';
import { terms } from '../state/terms';
import { useStore } from '../state/store';
import { saveWorkspacePresets } from '../state/workspacePresets';
import { lastWorkspaceMachine } from '../state/recentDirs';
import { closingGroup, rememberWorkspace } from '../closedPanes';
import { confirmUnsaved } from '../unsaved';
import { t } from '../i18n';
import { errorText } from '../lib/api';
import { editWorkspaceDialog, newWorkspaceDialog } from '../dialog';
import { wsByMachine } from '../state/multiSelect';
import {
  confirmBulkClose,
  confirmBulkCloseAll,
  current,
  ensureVaultReady,
  quotedNames,
  slotIndex,
  undoable,
  whenLoaded,
  workspaceTitle,
  type CloseOptions,
} from './context';

export interface WorkspaceActionDeps {
  newTab(m?: string, ws?: string, argv?: string[]): Promise<void>;
  undoClose(group?: number): void;
  closeWorkspaces(m: string, ids: string[], opts?: CloseOptions): Promise<void>;
}

export function createWorkspaceActions(self: WorkspaceActionDeps) {
  return {
    /** Creates a workspace and opens a terminal in it. Without a directory the
     * dialog asks for one and a name; without a name it is shown with its
     * directory's (L.workspaceTitle). Without a machine the dialog offers
     * the connected ones, the one the last workspace was made on first
     * (state/recentDirs.ts), else the one shown. */
    async newWorkspace(m?: string, cwd?: string, name = '') {
      const pick = m === undefined && cwd === undefined;
      m ??= (pick && lastWorkspaceMachine()) || useStore.getState().machineId;
      if (!m) return;
      // Where a new workspace's folder starts on a machine: the focused
      // terminal's there, else the home.
      const startDir = (id: string) => {
        const c = current();
        return (c?.m === id && terms.directory(id, c.focused)) || useStore.getState().machines[id]?.info?.home || '~';
      };
      let presets: string[] | undefined;
      let passphrase: string | undefined;
      if (cwd === undefined) {
        void ensureVaultReady();
        const input = await newWorkspaceDialog(m, startDir(m), pick ? startDir : undefined);
        if (!input) return;
        if (input.m) m = input.m;
        cwd = input.cwd;
        name = input.label;
        presets = input.presets;
        passphrase = input.passphrase;
      }
      useStore.getState().selectMachine(m);
      terms.subscribe(m);
      const id = L.newId();
      const own = name.trim();
      const dir = cwd;
      await whenLoaded(m);
      terms.mutate(m, (l) => L.createWorkspace(l, id, own, dir));
      workspaceCreated(m, id);
      if (presets?.length) {
        await ensureVaultReady();
        await saveWorkspacePresets(m, id, presets, passphrase).catch((e) =>
          useStore.getState().toast(t('vault.workspace.presetsSaveFailed', { error: errorText(e) }), undefined, undefined, 'warning'),
        );
      }
      await self.newTab(m, id);
    },

    /** Closes a workspace at once: its terminals end the undo time later,
     * and Undo Close brings it back until then. It asks first only about
     * unsaved changes and before agents at work end. */
    async closeWorkspace(m: string, ws: string, opts: CloseOptions = {}) {
      return self.closeWorkspaces(m, [ws], opts);
    },

    /** Moves a workspace to a slot of its machine's workspaces. */
    moveWorkspace(m: string, ws: string, slot: number) {
      terms.mutate(m, (l) => {
        const from = l.workspaces.findIndex((w) => w.id === ws);
        return from < 0 ? l : L.moveWorkspace(l, ws, slotIndex(from, slot));
      });
    },

    /** Moves workspaces, in their order, as one block to a slot of their machine's. */
    moveWorkspaces(m: string, ids: string[], slot: number) {
      terms.mutate(m, (l) => L.moveWorkspaces(l, ids, slot));
    },

    /** Closes every other workspace of a machine, as closeWorkspaces does. */
    async closeOtherWorkspaces(m: string, ws: string, opts: CloseOptions = {}) {
      const others = (terms.layout(m)?.workspaces ?? []).filter((w) => w.id !== ws).map((w) => w.id);
      if (others.length) await self.closeWorkspaces(m, others, opts);
    },

    /** Closes workspaces of a machine: their terminals end the undo time
     * later, and one Undo Close brings them all back, at their places, until
     * then. Several that end terminals, or one whose agents are at work,
     * ask first, naming them and what ends (confirmBulkClose), unless the
     * user held the menu item that said so (`held`). */
    async closeWorkspaces(m: string, ids: string[], opts: CloseOptions = {}) {
      const layout = terms.layout(m);
      const list = ids.map((id) => layout?.workspaces.find((w) => w.id === id)).filter((w) => w !== undefined);
      if (!list.length) return;
      const allPanes = list.flatMap((w) => w.tabs.flatMap(L.tabPanes));
      if (!(await confirmUnsaved(m, allPanes))) return;
      if (!isDetachedWindow() && !(await confirmDetachedTabs(m, allPanes))) return;
      const sure = await confirmBulkClose(m, allPanes, {
        held: opts.held,
        bulk: list.length > 1,
        title:
          list.length === 1
            ? t('guard.closeWorkspaceTitle', { label: workspaceTitle(m, list[0]) })
            : t('guard.closeWorkspacesTitle', { n: list.length }),
        subject: list.length > 1 ? t('guard.workspacesNamed', { names: quotedNames(list.map((w) => workspaceTitle(m, w))) }) : undefined,
        confirm: list.length === 1 ? t('command.workspace.close') : t('menu.closeWorkspaces', { n: list.length }),
      });
      if (!sure) return;
      // What they hold now: another client may have changed them meanwhile.
      const now = terms.layout(m);
      if (!now) return;
      const group = closingGroup();
      const at = Date.now();
      const closed = list.flatMap((w) => rememberWorkspace(m, now, w.id, at, group) ?? []);
      const message =
        list.length === 1 ? t('closed.workspace', { label: workspaceTitle(m, list[0]) }) : t('closed.workspaces', { n: list.length });
      undoable(m, group, closed, message, (g) => self.undoClose(g), true);
      terms.mutate(m, (l) => ids.reduce((acc, id) => L.closeWorkspace(acc, id), l));
    },

    /** Closes workspaces of several machines (wsKey of state/multiSelect.ts),
     * as closeWorkspaces does: each machine's unsaved files and detached
     * tabs asked about, one question for all of them, one Undo Close. */
    async closeWorkspacesOf(keys: string[], opts: CloseOptions = {}) {
      const by = wsByMachine(keys);
      if (by.size <= 1) {
        const [m, ids] = [...by][0] ?? [];
        if (m) await self.closeWorkspaces(m, ids!, opts);
        return;
      }
      const lists = [...by].map(([m, ids]) => {
        const layout = terms.layout(m);
        return [m, ids.map((id) => layout?.workspaces.find((w) => w.id === id)).filter((w) => w !== undefined)] as const;
      });
      const panesOf = lists.map(([m, list]) => [m, list.flatMap((w) => w.tabs.flatMap(L.tabPanes))] as const);
      for (const [m, panes] of panesOf) {
        if (!(await confirmUnsaved(m, panes))) return;
        if (!isDetachedWindow() && !(await confirmDetachedTabs(m, panes))) return;
      }
      const titles = lists.flatMap(([m, list]) => list.map((w) => workspaceTitle(m, w)));
      const sure = await confirmBulkCloseAll(panesOf, {
        held: opts.held,
        title: t('guard.closeWorkspacesTitle', { n: titles.length }),
        subject: t('guard.workspacesNamed', { names: quotedNames(titles) }),
        confirm: t('menu.closeWorkspaces', { n: titles.length }),
      });
      if (!sure) return;
      const group = closingGroup();
      const at = Date.now();
      const closed = lists.flatMap(([m, list]) => {
        // What they hold now: another client may have changed them meanwhile.
        const now = terms.layout(m);
        return now ? list.flatMap((w) => rememberWorkspace(m, now, w.id, at, group) ?? []) : [];
      });
      undoable(lists[0][0], group, closed, t('closed.workspaces', { n: titles.length }), (g) => self.undoClose(g), true);
      for (const [m, list] of lists) terms.mutate(m, (l) => list.reduce((acc, w) => L.closeWorkspace(acc, w.id), l));
    },

    /** Mutes or unmutes workspaces of several machines (wsKey). */
    muteWorkspaces(keys: string[], muted: boolean) {
      for (const [m, ids] of wsByMachine(keys)) terms.mutate(m, (l) => ids.reduce((acc, id) => L.muteWorkspace(acc, id, muted), l));
    },

    /** Names a workspace; an empty name shows its folder's again. */
    renameWorkspace(m: string, ws: string, name: string) {
      terms.mutate(m, (l) => L.renameWorkspace(l, ws, name.trim()));
    },

    /** Edits a workspace's name and directory in a dialog. An emptied name
     * shows its folder's again; an emptied directory has its new terminals
     * start in the focused pane's. */
    async editWorkspace(m: string, ws: string) {
      const w = terms.layout(m)?.workspaces.find((x) => x.id === ws);
      if (!w) return;
      void ensureVaultReady();
      const input = await editWorkspaceDialog(m, w.cwd, w.name, w.id);
      if (!input) return;
      terms.mutate(m, (l) => L.editWorkspace(l, ws, input.label, input.cwd));
      if (input.presets !== undefined) {
        await ensureVaultReady();
        await saveWorkspacePresets(m, ws, input.presets, input.passphrase).catch((e) =>
          useStore.getState().toast(t('vault.workspace.presetsSaveFailed', { error: errorText(e) }), undefined, undefined, 'warning'),
        );
      }
    },
  };
}
