// Workspace lifecycle actions: create, close, move, rename, and edit.

import * as L from '../term/layout';
import { workspaceCreated } from '../plugins/registry';
import { confirmDetachedTabs, isDetachedWindow } from '../detachedWindow';
import { terms } from '../state/terms';
import { useStore } from '../state/store';
import { saveWorkspacePresets } from '../state/workspacePresets';
import { closingGroup, rememberWorkspace } from '../closedPanes';
import { confirmUnsaved } from '../unsaved';
import { t } from '../i18n';
import { errorText } from '../lib/api';
import { editWorkspaceDialog, newWorkspaceDialog } from '../dialog';
import { current, ensureVaultReady, slotIndex, undoable, whenLoaded, workspaceTitle } from './context';

export interface WorkspaceActionDeps {
  newTab(m?: string, ws?: string, argv?: string[]): Promise<void>;
  undoClose(): void;
  closeWorkspaces(m: string, ids: string[]): Promise<void>;
}

export function createWorkspaceActions(self: WorkspaceActionDeps) {
  return {
    /** Creates a workspace and opens a terminal in it. Without a directory the
     * dialog asks for one and a name; without a name it is shown with its
     * directory's (L.workspaceTitle). */
    async newWorkspace(m?: string, cwd?: string, name = '') {
      m ??= useStore.getState().machineId;
      if (!m) return;
      useStore.getState().selectMachine(m);
      terms.subscribe(m);
      let presets: string[] | undefined;
      let passphrase: string | undefined;
      if (cwd === undefined) {
        void ensureVaultReady();
        const c = current();
        const def = (c?.m === m && terms.directory(m, c.focused)) || useStore.getState().machines[m]?.info?.home || '~';
        const input = await newWorkspaceDialog(m, def);
        if (!input) return;
        cwd = input.cwd;
        name = input.label;
        presets = input.presets;
        passphrase = input.passphrase;
      }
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

    /** Closes a workspace at once, without asking: its terminals end
     * the undo time later, and Undo Close brings it back until then. */
    async closeWorkspace(m: string, ws: string) {
      return self.closeWorkspaces(m, [ws]);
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
    async closeOtherWorkspaces(m: string, ws: string) {
      const others = (terms.layout(m)?.workspaces ?? []).filter((w) => w.id !== ws).map((w) => w.id);
      if (others.length) await self.closeWorkspaces(m, others);
    },

    /** Closes workspaces of a machine at once, without asking (but for
     * unsaved changes): their terminals end the undo time later, and one Undo
     * Close brings them all back, at their places, until then. */
    async closeWorkspaces(m: string, ids: string[]) {
      const layout = terms.layout(m);
      const list = ids.map((id) => layout?.workspaces.find((w) => w.id === id)).filter((w) => w !== undefined);
      if (!list.length) return;
      const allPanes = list.flatMap((w) => w.tabs.flatMap(L.tabPanes));
      if (!(await confirmUnsaved(m, allPanes))) return;
      if (!isDetachedWindow() && !(await confirmDetachedTabs(m, allPanes))) return;
      // What they hold now: another client may have changed them meanwhile.
      const now = terms.layout(m);
      if (!now) return;
      const group = closingGroup();
      const at = Date.now();
      const closed = list.flatMap((w) => rememberWorkspace(m, now, w.id, at, group) ?? []);
      const message =
        list.length === 1 ? t('closed.workspace', { label: workspaceTitle(m, list[0]) }) : t('closed.workspaces', { n: list.length });
      undoable(m, closed, message, () => self.undoClose(), true);
      terms.mutate(m, (l) => ids.reduce((acc, id) => L.closeWorkspace(acc, id), l));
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
