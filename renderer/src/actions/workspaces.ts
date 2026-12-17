// Workspace lifecycle actions: create, close, move, rename, and edit.

import * as L from '../core/layout';
import { workspaceCreated } from '../plugin-host/registry';
import { confirmDetachedTabs, isDetachedWindow } from '../workbench/detachedWindow';
import { terms } from '../state/terms';
import { useStore } from '../state/store';
import { captureLayoutWrite } from '../workbench/layoutTarget';
import { lastWorkspaceMachine } from '../state/recentDirs';
import { closingGroup, rememberWorkspace } from '../workbench/closedPanes';
import { confirmUnsaved } from '../workbench/unsaved';
import { t } from '../i18n';
import { editWorkspaceDialog, newWorkspaceDialog, type NewWorkspace } from '@workspace/ui/dialogState';
import { clearMulti, wsByMachine } from '../workbench/multiSelect';
import {
  confirmBulkClose,
  guardClose,
  confirmBulkCloseAll,
  current,
  quotedNames,
  slotIndex,
  undoable,
  whenLoaded,
  workspaceTitle,
  type CloseOptions,
} from './context';

function captureWorkspaceRename(m: string, ws: string) {
  const workspace = () => terms.layout(m)?.workspaces.find((w) => w.id === ws);
  const before = workspace();
  const writable = captureLayoutWrite(m);
  if (!before || !writable()) return;
  return (name: string) => {
    const now = workspace();
    if (writable() && now && now.name === before.name && now.cwd === before.cwd)
      terms.mutate(m, (l) => L.renameWorkspace(l, ws, name.trim()));
  };
}

function workspaceGuard(m: string, list: L.Workspace[]) {
  const checks = list.map((w) => ({ id: w.id, valid: guardClose(m, w.tabs.flatMap(L.tabPanes)) }));
  return () =>
    checks.every(({ id, valid }) => {
      const current = terms.layout(m)?.workspaces.find((w) => w.id === id);
      return current && valid(current.tabs.flatMap(L.tabPanes));
    });
}

export interface WorkspaceActionDeps {
  newTab(m?: string, ws?: string, argv?: string[]): Promise<void>;
  undoClose(group?: number): void;
  closeWorkspaces(m: string, ids: string[], opts?: CloseOptions): Promise<void>;
}

/** The machine a new workspace asked for without one starts on: the one
 * the last workspace was made on, else the one shown, while connected,
 * else the first connected; the one shown when none is. */
function defaultWorkspaceMachine(): string | undefined {
  const s = useStore.getState();
  const ready = (id: string | undefined) => !!id && s.machines[id]?.status === 'ready' && !s.machines[id]?.code;
  const last = lastWorkspaceMachine();
  if (ready(last)) return last;
  if (ready(s.machineId)) return s.machineId;
  return s.order.find(ready) ?? s.machineId ?? last;
}

export function createWorkspaceActions(self: WorkspaceActionDeps) {
  return {
    /** Creates a workspace and opens a terminal in it. Without a directory
     * the dialog asks for one and a name; without a name it is shown with
     * its directory's (L.workspaceTitle). Without a machine the dialog
     * offers the connected ones, starting on the one the last workspace was
     * made on (state/recentDirs.ts), else the one shown, else the first
     * connected. */
    async newWorkspace(m?: string, cwd?: string, name = '') {
      const pick = m === undefined && cwd === undefined;
      m ??= pick ? defaultWorkspaceMachine() : useStore.getState().machineId;
      if (!m) return;
      // Where a new workspace's folder starts on a machine: the focused
      // terminal's there, else the home.
      const startDir = (id: string) => {
        const c = current();
        return (c?.m === id && terms.directory(id, c.focused)) || useStore.getState().machines[id]?.info?.home || '~';
      };
      let commitExtensions: NewWorkspace['commitExtensions'];
      if (cwd === undefined) {
        const input = await newWorkspaceDialog(m, startDir(m), pick ? startDir : undefined);
        if (!input) return;
        if (input.m) m = input.m;
        cwd = input.cwd;
        name = input.label;
        commitExtensions = input.commitExtensions;
      }
      useStore.getState().selectMachine(m);
      terms.subscribe(m);
      const id = L.newId();
      const own = name.trim();
      const dir = cwd;
      const read = await whenLoaded(m);
      if (!read() || !terms.mutate(m, (l) => L.createWorkspace(l, id, own, dir))) return;
      workspaceCreated(m, id);
      await commitExtensions?.(m, id);
      const layout = read();
      if (layout && L.hasWorkspace(layout, id)) await self.newTab(m, id);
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
      const valid = workspaceGuard(m, list);
      if (!valid()) return;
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
      if (!now || !valid()) return;
      const group = closingGroup();
      const at = Date.now();
      const closed = list.flatMap((w) => rememberWorkspace(m, now, w.id, at, group) ?? []);
      const message =
        list.length === 1 ? t('closed.workspace', { label: workspaceTitle(m, list[0]) }) : t('closed.workspaces', { n: list.length });
      undoable(m, group, closed, message, (g) => self.undoClose(g), true);
      terms.mutate(m, (l) => list.reduce((acc, w) => L.closeWorkspace(acc, w.id), l));
      clearMulti();
    },

    /** Closes workspaces of several machines (wsKey of workbench/multiSelect.ts),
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
      const checks = lists.map(([m, list]) => workspaceGuard(m, list));
      if (!checks.every((check) => check())) return;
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
      if (!sure || !checks.every((check) => check())) return;
      const group = closingGroup();
      const at = Date.now();
      const closed = lists.flatMap(([m, list]) => {
        // What they hold now: another client may have changed them meanwhile.
        const now = terms.layout(m);
        return now ? list.flatMap((w) => rememberWorkspace(m, now, w.id, at, group) ?? []) : [];
      });
      undoable(lists[0][0], group, closed, t('closed.workspaces', { n: titles.length }), (g) => self.undoClose(g), true);
      for (const [m, list] of lists) terms.mutate(m, (l) => list.reduce((acc, w) => L.closeWorkspace(acc, w.id), l));
      clearMulti();
    },

    /** Mutes or unmutes workspaces of several machines (wsKey). */
    muteWorkspaces(keys: string[], muted: boolean) {
      for (const [m, ids] of wsByMachine(keys)) terms.mutate(m, (l) => ids.reduce((acc, id) => L.muteWorkspace(acc, id, muted), l));
    },

    captureWorkspaceRename,
    startWorkspaceRename(m: string, id: string) {
      const save = captureWorkspaceRename(m, id);
      if (!save) return;
      const s = useStore.getState();
      if (!s.sidebarOpen) s.toggleSidebar();
      s.setRenaming({ kind: 'workspace', m, id, save });
    },

    /** Edits a workspace's name and directory in a dialog. An emptied name
     * shows its folder's again; an emptied directory has its new terminals
     * start in the focused pane's. */
    async editWorkspace(m: string, ws: string) {
      const w = terms.layout(m)?.workspaces.find((x) => x.id === ws);
      if (!w) return;
      const writable = captureLayoutWrite(m);
      const input = await editWorkspaceDialog(m, w.cwd, w.name, w.id);
      const now = terms.layout(m)?.workspaces.find((x) => x.id === ws);
      if (!input || !writable() || !now || now.name !== w.name || now.cwd !== w.cwd) return;
      terms.mutate(m, (l) => L.editWorkspace(l, ws, input.label, input.cwd));
      await input.commitExtensions?.(m, ws);
    },
  };
}
