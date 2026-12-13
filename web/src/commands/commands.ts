// The commands that are no plugin's (declared in
// backend/kernel/config/keybindings): whether each can run now and what runs
// it, by id. Plugins bring theirs in their definitions (plugins/api.ts);
// keymap.ts looks both up. The app imports this module at its start
// (App.tsx), which defines the table.
//
// The commands of panes, tabs and workspaces also act on the objects a menu
// gives them (CommandDef.targets: the pane, tab or workspace right-clicked,
// or several selected together), with the same checks and guards as on the
// focused pane or the tab and workspace shown, which they act on without
// targets: menus.tsx builds their items from here (commandItem.ts).

import { Bell, BellOff, Columns2, FolderPlus, Maximize2, Pencil, Pin, PinOff, Plus, Rows2, ServerPlus, Undo2, X } from 'lucide-react';
import { actions, attentionList, current, holdFor, holdForAll, placeOpen, tabsPanes, workspacesPanes } from '../actions';
import { hasClosed } from '../workbench/closedPanes';
import { closeDetachedWindow, detachedRecordForTab, isDetachedWindow, useDetachedTabs } from '../workbench/detachedWindow';
import { activeFindMatch, type ActiveFindMatch, type FindTarget } from '../findTarget';
import { fullDiskAccessAvailable, openFullDiskAccess } from '../fullDiskAccess';
import { t, type MessageKey } from '../i18n';
import { keyHintsSoon } from './keyHints';
import { defineCommands } from './keymap';
import { openPaneMenu } from './menus';
import { refsOf, type ObjectRef, type TabRef, type WorkspaceRef } from '../objects';
import { canGo } from '../workbench/paneHistory';
import type { CommandDef, CommandTargets, RunOptions } from '../plugins/api';
import { activePanels, isDetachedCommandAllowed } from '../plugins/registry';
import { dockPanel, railPool, sidebarPanel, swipePlace } from '../railPool';
import { singleLineSeedWithin } from '../selectionActions';
import { tabId, wsKey } from '../state/multiSelect';
import { paneHandle } from '../state/panes';
import { useStore } from '../state/store';
import { closeSelectedTabs, hasMultiSelectedTabs, selectedTabKeys } from '../state/tabSelection';
import { terms } from '../state/terms';
import * as L from '../workbench/layout';
import type { DisabledReason } from '../ui/disabled';
import { showToast } from '../ui/toast';
import { canUndo, undoEntries, undoLatest } from '../ui/undoHistory';
import { undoHistoryDialog } from '../dialog';
import { findStep, openFind, useFind } from '../vt/find';
import { currentZoom, paneZoomed, resetPaneZoom, zoom, zoomAvailable, ZOOM_LEVELS } from '../zoom';

const store = () => useStore.getState();

/** Shows the next (1) or previous (-1) tool of the rail's group shown last
 * (the right sidebar's or the dock's), in the rail's order, from the last
 * after the first and back; a hidden sidebar or dock opens on the tool it
 * showed last instead. */
export function cyclePanel(step: 1 | -1) {
  const s = store();
  // The group of the panel shown last, as a swipe steps (railPool.ts).
  const place = swipePlace();
  const pool = railPool(place);
  if (!pool.length) return;
  const shown = place === 'bottom' ? s.dock : s.panel;
  const at = pool.findIndex((p) => p.id === shown);
  if (!shown || at < 0) return s.setPanel(place === 'bottom' ? dockPanel(pool) : sidebarPanel(pool));
  s.setPanel(pool[(at + step + pool.length) % pool.length].id);
}
/** Whether the page may change things. */
const changes = () => !store().viewOnly;
const focused = () => actions.focusedContext();
/** Visible (non-detached) tabs of the selected workspace. */
const tabCount = () => {
  const c = current();
  if (!c?.ws) return 0;
  if (isDetachedWindow()) return 1;
  const records = useDetachedTabs.getState().records;
  return c.ws.tabs.filter((tb) => !detachedRecordForTab(c.m, tb, records)).length;
};
/** Whether the tab bar has the settings tab (after the layout's tabs), and
 * whether it is the tab shown; a detached window has neither. */
const hasSettingsTab = () => !isDetachedWindow() && !!store().settingsTab;
const settingsShown = () => !isDetachedWindow() && !!store().settingsTab?.active;
/** The tabs of the bar: the layout's visible ones, then the settings tab. */
const barTabCount = () => tabCount() + (hasSettingsTab() ? 1 : 0);

/** Shows the tab of the bar at a position (the settings tab is the last). */
function showBarTab(at: number) {
  const n = tabCount();
  if (hasSettingsTab() && at === n) store().showSettingsTab(true);
  else if (at < n) actions.switchTab({ index: at });
}

/** Shows the next (1) or previous (-1) tab of the bar, the settings tab
 * included, from the last to the first and back. */
function stepTab(step: 1 | -1) {
  if (!hasSettingsTab()) return actions.switchTab(step);
  const c = current();
  const n = tabCount();
  const records = useDetachedTabs.getState().records;
  const visible = c?.ws ? c.ws.tabs.map((tb, i) => ({ tb, i })).filter(({ tb }) => !detachedRecordForTab(c.m, tb, records)) : [];
  const at = visible.findIndex((x) => x.i === c?.tabIndex);
  const pos = settingsShown() ? n : Math.max(0, at);
  showBarTab((pos + step + n + 1) % (n + 1));
}
/** Panes of the selected tab. */
const paneCount = () => {
  const tab = current()?.tab;
  return tab ? L.tabPanes(tab).length : 0;
};
const workspaceCount = () => current()?.layout?.workspaces.length ?? 0;
const hasPane = () => !!focused()?.pane;
const hasTerminal = () => !!focused()?.terminal;
const hasTab = () => !!current()?.tab;
const hasWorkspace = () => !!current()?.ws;
const zoomable = () => zoomAvailable(store().viewOnly);
/** The focused pane's element, whose content may have a zoom of its own
 * (zoom.ts); none while the settings tab lies over it. */
const focusedPaneEl = (): Element | undefined => {
  const c = current();
  if (!c?.focused || settingsShown() || typeof document === 'undefined') return undefined;
  return [...document.querySelectorAll<HTMLElement>('.pane[data-pane]')].find(
    (el) => el.dataset.m === c.m && el.dataset.pane === c.focused,
  );
};

/** When pane.close last ran, and how soon after it another run counts as
 * the key held (the desktop app's menu repeats without saying so; the first
 * repeat comes after the system's delay, about 400 ms by default). */
let lastPaneClose = 0;
const HELD_CLOSE_MS = 600;
/** The panes of the tab pane.close last closed a pane of. */
let lastCloseTab: readonly string[] = [];
/** When pane.close last closed the settings tab, or was held after it. */
let closedSettingsAt = 0;

/** Whether the focused pane is the only one of a pinned tab: pane.close
 * leaves it, so cmd+w does not close a pinned tab. */
function pinnedLastPane(): boolean {
  const c = focused();
  const layout = current()?.layout;
  return !!c?.pane && !!layout && L.onlyPaneOfPinnedTab(layout, c.pane);
}

/** Whether the selected workspace has no tab left: closing a pane closes it. */
function emptyWorkspace(): boolean {
  const ws = current()?.ws;
  return !!ws && ws.tabs.length === 0;
}

/** Runs fn with the focused pane, when there is one. */
const withPane = (fn: (m: string, pane: string) => void) => () => {
  const c = focused();
  if (c?.pane) fn(c.m, c.pane);
};

/** Runs fn with the selected tab, when there is one. */
const withTab = (fn: (m: string, ws: string, index: number) => void) => () => {
  const c = actions.currentTab();
  if (c) fn(c.m, c.ws, c.index);
};

/** Why a command that changes things cannot run: the page is view only. */
const viewOnlyReason = (): DisabledReason | undefined => (changes() ? undefined : 'viewOnly');

/** A reason in words of its own (ui/disabled.ts). */
const because = (key: MessageKey): DisabledReason => ({ text: t(key) });

/** Why a command that changes things cannot run: view only, else the
 * reason of its own. Asked only while it cannot (keymap.ts). */
const unlessViewOnly = (key: MessageKey) => (): DisabledReason | undefined => viewOnlyReason() ?? because(key);

/** Whether machine m is connected (one with a code never is). */
function machineReady(m: string): boolean {
  const st = store().machines[m];
  return !!st && !st.code && st.status === 'ready';
}

/** Where a tab is now: a TabRef names it by its first pane, which stays
 * with it when tabs move. */
function tabOf(ref: TabRef): { m: string; ws: string; index: number; tab: L.Tab } | undefined {
  const w = terms.layout(ref.m)?.workspaces.find((x) => x.id === ref.ws);
  const index = w ? w.tabs.findIndex((tb) => tabId(tb) === ref.tab) : -1;
  return w && index >= 0 ? { m: ref.m, ws: ref.ws, index, tab: w.tabs[index] } : undefined;
}

/** Whether every target tab is in the layout and passes ok. */
const everyTab = (targets: CommandTargets, ok: (at: NonNullable<ReturnType<typeof tabOf>>) => boolean = () => true) =>
  refsOf(targets, 'tab').every((r) => {
    const at = tabOf(r);
    return !!at && ok(at);
  });

/** The workspace a reference names, as the layout has it now. */
const workspaceOf = (ref: WorkspaceRef) => terms.layout(ref.m)?.workspaces.find((w) => w.id === ref.ws);

/** Runs fn with each target pane, else with the focused one. */
const onPanes =
  (fn: (m: string, pane: string) => void) =>
  (targets?: CommandTargets): void => {
    if (!targets) return withPane(fn)();
    for (const r of refsOf(targets, 'pane')) fn(r.m, r.pane);
  };

/** Runs fn with each target tab where it is now, else with the tab shown. */
const onTabs =
  (fn: (m: string, ws: string, index: number) => void) =>
  (targets?: CommandTargets): void => {
    if (!targets) return withTab(fn)();
    for (const r of refsOf(targets, 'tab')) {
      const at = tabOf(r);
      if (at) fn(at.m, at.ws, at.index);
    }
  };

/** The tab shown, which the tab commands' keys act on. */
function shownTabRef(): ObjectRef[] | undefined {
  const c = current();
  return c?.ws && c.tab ? [{ kind: 'tab', m: c.m, ws: c.ws.id, tab: tabId(c.tab) }] : undefined;
}

/** The workspace shown, which the workspace commands' keys act on. */
function shownWorkspaceRef(): ObjectRef[] | undefined {
  const c = current();
  return c?.ws ? [{ kind: 'workspace', m: c.m, ws: c.ws.id }] : undefined;
}

/** Keys of references by their machine, in their order. */
function byMachine<T extends { m: string }>(refs: readonly T[], key: (r: T) => string): [m: string, keys: string[]][] {
  const out = new Map<string, string[]>();
  for (const r of refs) out.set(r.m, [...(out.get(r.m) ?? []), key(r)]);
  return [...out];
}

/** What closing these tabs, several at once, holds for (none for one). */
function holdTabs(targets?: CommandTargets): string | undefined {
  const tabs = refsOf(targets ?? [], 'tab');
  return tabs.length > 1 ? holdForAll(byMachine(tabs, (r) => r.tab).map(([m, keys]) => [m, tabsPanes(m, keys)])) : undefined;
}

/** What closing these workspaces, several at once, holds for (none for one). */
function holdWorkspaces(targets?: CommandTargets): string | undefined {
  const ws = refsOf(targets ?? [], 'workspace');
  return ws.length > 1 ? holdForAll(byMachine(ws, (r) => r.ws).map(([m, ids]) => [m, workspacesPanes(m, ids)])) : undefined;
}

/** Closes target tabs: one where it is now, several of a machine at once
 * with one Undo (asking first, unless held, when terminals end). */
function closeTabs(targets: CommandTargets, opts?: RunOptions) {
  const tabs = refsOf(targets, 'tab');
  if (tabs.length === 1) {
    const at = tabOf(tabs[0]);
    if (at) void actions.closeTab(at.m, at.ws, at.index, opts);
    return;
  }
  for (const [m, keys] of byMachine(tabs, (r) => r.tab)) void actions.closeTabs(m, keys, opts);
}

/** Whether a pane is a terminal's in its machine's layout. */
function isTerminalPane(r: { m: string; pane: string }): boolean {
  const layout = terms.layout(r.m);
  const leaf = layout && L.findLeaf(layout, r.pane);
  return !!leaf && L.isTerminalLeaf(leaf);
}

/** Mutes or unmutes target workspaces: one as the shown one is, several
 * of any machines together. */
function muteWorkspaces(targets: CommandTargets, muted: boolean) {
  const list = refsOf(targets, 'workspace');
  if (list.length === 1) actions.muteWorkspace(list[0].m, list[0].ws, muted);
  else
    actions.muteWorkspaces(
      list.map((r) => wsKey(r.m, r.ws)),
      muted,
    );
}

/** Closes the tabs beside a target tab (others, right), held when that
 * ends terminals (tabsBeside leaves pinned and detached tabs). */
const besideTabs = (which: 'others' | 'right'): Pick<CommandDef, 'hold' | 'run'> => ({
  hold(targets) {
    const at = refsOf(targets ?? [], 'tab').map(tabOf)[0];
    return at ? holdFor(at.m, tabsPanes(at.m, actions.tabsBeside(at.m, at.ws, at.index, which))) : undefined;
  },
  run(targets, opts) {
    if (!targets) return withTab((m, ws, index) => void actions.closeTabsBeside(m, ws, index, which))();
    for (const r of refsOf(targets, 'tab')) {
      const at = tabOf(r);
      if (at) void actions.closeTabsBeside(at.m, at.ws, at.index, which, opts);
    }
  },
});

/** Whether what has the keyboard undoes its own changes with Undo's key
 * (the whiteboard's canvas, data-own-undo): the window's history leaves it
 * the key. Fields, editors and terminals never pass it to the page. */
const ownsUndo = () => typeof document !== 'undefined' && !!document.activeElement?.closest?.('.excalidraw, [data-own-undo]');

/** Undoes the newest entry of the window's undo history, and says what it
 * undid (it may be out of view: a file of a hidden panel). */
async function undoNewest() {
  const entry = undoEntries().find((e) => e.state === 'ready');
  if (entry && (await undoLatest())) showToast(t('undo.done', { what: entry.label }), 'success');
}

/** Synthesizes a FindTarget for the focused terminal when no registered
 * surface owns Find right now. */
function terminalFindTarget(): FindTarget | undefined {
  if (!hasTerminal()) return undefined;
  return {
    id: 'terminal',
    isActive: hasTerminal,
    open(seed?: string) {
      const c = focused();
      if (!c?.terminal) return;
      const h = paneHandle(c.m, c.terminal);
      if (h) h.openFind();
      else openFind(c.m, c.terminal, seed);
    },
    next() {
      const c = focused();
      if (useFind.getState().terminal) findStep(true);
      else if (c?.terminal) openFind(c.m, c.terminal);
    },
    previous() {
      const c = focused();
      if (useFind.getState().terminal) findStep(false);
      else if (c?.terminal) openFind(c.m, c.terminal);
    },
  };
}

const resolveFindMatch = (): ActiveFindMatch | undefined => {
  const active = activeFindMatch();
  if (active) return active;
  const term = terminalFindTarget();
  return term ? { target: term, container: null } : undefined;
};

const resolveFind = (): FindTarget | undefined => resolveFindMatch()?.target;

/** Why moving between panes cannot run: the tab has one pane, or none. */
const onePane = () => because(paneCount() ? 'menu.disabled.onePane' : 'menu.disabled.noPane');

/** tab.select1 to tab.select9; the ninth is the last tab, as in browsers
 * (the settings tab, when open). */
const selectTab: Record<string, CommandDef> = Object.fromEntries(
  [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [
    `tab.select${n}`,
    { enabled: () => barTabCount() > 1, run: () => showBarTab(n === 9 ? barTabCount() - 1 : n - 1) },
  ]),
);

/** A command without `enabled` can always run. */
export const commands: Record<string, CommandDef> = {
  'app.commandPalette': { run: () => store().setPalette?.('commands') },
  'app.keyboardShortcuts': { run: () => store().openSettings({ page: 'keys' }) },
  // The settings tab as it was, else opened on its first page.
  'app.settings': { run: () => store().openSettings({}) },
  'app.agentAttention': { enabled: () => attentionList().length > 0, run: () => actions.openAttention() },
  'app.addMachine': { icon: ServerPlus, enabled: changes, disabledReason: viewOnlyReason, run: () => store().openAddMachine(true) },
  'app.fullDiskAccess': { enabled: fullDiskAccessAvailable, run: () => openFullDiskAccess() },
  // The window's undo history (ui/undoHistory.ts): its key reaches the page
  // only outside fields, editors and terminals (when 'editor').
  'app.undo': {
    icon: Undo2,
    enabled: () => canUndo() && !ownsUndo(),
    disabledReason: () => because(canUndo() ? 'undo.disabled.own' : 'undo.disabled.nothing'),
    run: () => void undoNewest(),
  },
  'app.undoHistory': { run: () => void undoHistoryDialog() },
  'app.keyHints': { run: () => keyHintsSoon() },

  'view.togglePanel': {
    enabled: () => railPool('right').length > 0,
    disabledReason: () => because('menu.disabled.noRightPanel'),
    run() {
      const s = store();
      if (s.panel && activePanels().some((p) => p.id === s.panel)) s.setPanel(undefined);
      else s.setPanel(sidebarPanel(railPool('right')));
    },
  },
  // The dock under the panes, with the panel it showed last; there only
  // while a panel is placed at the bottom.
  'view.toggleDock': {
    enabled: () => railPool('bottom').length > 0,
    disabledReason: () => because('menu.disabled.noBottomPanel'),
    run() {
      const s = store();
      if (s.dock && activePanels().some((p) => p.id === s.dock)) s.setDock(undefined);
      else s.setDock(dockPanel(railPool('bottom')));
    },
  },
  'view.panel.next': { enabled: () => activePanels().length > 0, run: () => cyclePanel(1) },
  'view.panel.previous': { enabled: () => activePanels().length > 0, run: () => cyclePanel(-1) },
  'view.toggleSidebar': { run: () => actions.toggleSidebar() },
  'view.zoomIn': { enabled: () => zoomable() && currentZoom() < ZOOM_LEVELS[ZOOM_LEVELS.length - 1], run: () => zoom(1) },
  'view.zoomOut': { enabled: () => zoomable() && currentZoom() > ZOOM_LEVELS[0], run: () => zoom(-1) },
  // The focused pane's own zoom (a pinch's) first, else the window's.
  'view.zoomReset': {
    enabled: () => paneZoomed(focusedPaneEl()) || (zoomable() && currentZoom() !== 100),
    run: () => void (resetPaneZoom(focusedPaneEl()) || zoom(0)),
  },

  'workspace.switch': {
    enabled: () => Object.values(store().machines).length > 0,
    run: () => store().setPalette?.('workspaces'),
  },
  'workspace.next': {
    enabled: () => workspaceCount() > 1,
    disabledReason: () => because('menu.disabled.noOtherWorkspaces'),
    run: () => actions.cycleWorkspace(1),
  },
  'workspace.previous': {
    enabled: () => workspaceCount() > 1,
    disabledReason: () => because('menu.disabled.noOtherWorkspaces'),
    run: () => actions.cycleWorkspace(-1),
  },
  // On a machine of its targets; without, its dialog asks which (starting
  // on a connected one), so its key acts on no machine of its own and runs
  // while any machine is connected.
  'workspace.new': {
    targets: ['machine'],
    icon: FolderPlus,
    enabled(targets) {
      if (targets) return changes() && refsOf(targets, 'machine').every((r) => machineReady(r.m));
      return changes() && store().order.some(machineReady);
    },
    disabledReason: (targets) => viewOnlyReason() ?? (targets || store().order.length ? 'offline' : undefined),
    keyTargets: () => [],
    run(targets) {
      if (!targets) return void actions.newWorkspace();
      for (const r of refsOf(targets, 'machine')) void actions.newWorkspace(r.m);
    },
  },
  'workspace.edit': {
    targets: ['workspace'],
    icon: Pencil,
    enabled: (targets) => changes() && (targets ? refsOf(targets, 'workspace').every((r) => !!workspaceOf(r)) : hasWorkspace()),
    disabledReason: viewOnlyReason,
    keyTargets: shownWorkspaceRef,
    run(targets) {
      if (targets) {
        for (const r of refsOf(targets, 'workspace')) void actions.editWorkspace(r.m, r.ws);
        return;
      }
      const s = store();
      if (s.machineId && s.workspaceId) void actions.editWorkspace(s.machineId, s.workspaceId);
    },
  },
  'workspace.mute': {
    targets: ['workspace'],
    multiple: true,
    labelMany: 'menu.muteWorkspaces',
    icon: BellOff,
    // Several: while one of them is not muted yet.
    enabled: (targets) =>
      changes() &&
      (targets
        ? refsOf(targets, 'workspace').some((r) => {
            const w = workspaceOf(r);
            return !!w && !w.muted;
          })
        : hasWorkspace() && !current()?.ws?.muted),
    disabledReason: viewOnlyReason,
    keyTargets: shownWorkspaceRef,
    run(targets) {
      if (targets) return muteWorkspaces(targets, true);
      const s = store();
      if (s.machineId && s.workspaceId) actions.muteWorkspace(s.machineId, s.workspaceId, true);
    },
  },
  'workspace.unmute': {
    targets: ['workspace'],
    multiple: true,
    labelMany: 'menu.unmuteWorkspaces',
    icon: Bell,
    enabled: (targets) =>
      changes() && (targets ? refsOf(targets, 'workspace').some((r) => !!workspaceOf(r)?.muted) : !!current()?.ws?.muted),
    disabledReason: viewOnlyReason,
    keyTargets: shownWorkspaceRef,
    run(targets) {
      if (targets) return muteWorkspaces(targets, false);
      const s = store();
      if (s.machineId && s.workspaceId) actions.muteWorkspace(s.machineId, s.workspaceId, false);
    },
  },
  'workspace.close': {
    targets: ['workspace'],
    multiple: true,
    labelMany: 'menu.closeWorkspaces',
    icon: X,
    danger: true,
    enabled: (targets) => changes() && (targets ? true : hasWorkspace()),
    disabledReason: unlessViewOnly('menu.disabled.nothingToClose'),
    keyTargets: shownWorkspaceRef,
    // One closes at once (Undo brings it back); several are held while
    // terminals end.
    hold: holdWorkspaces,
    run(targets, opts) {
      if (targets) {
        const list = refsOf(targets, 'workspace');
        if (list.length === 1) void actions.closeWorkspace(list[0].m, list[0].ws, opts);
        else
          void actions.closeWorkspacesOf(
            list.map((r) => wsKey(r.m, r.ws)),
            opts,
          );
        return;
      }
      const s = store();
      if (s.machineId && s.workspaceId) void actions.closeWorkspace(s.machineId, s.workspaceId);
    },
  },
  'workspace.closeOthers': {
    targets: ['workspace'],
    icon: X,
    danger: true,
    enabled: (targets) =>
      changes() &&
      (targets ? refsOf(targets, 'workspace').every((r) => (terms.layout(r.m)?.workspaces.length ?? 0) > 1) : workspaceCount() > 1),
    disabledReason: unlessViewOnly('menu.disabled.noOtherWorkspaces'),
    keyTargets: shownWorkspaceRef,
    hold(targets) {
      const r = refsOf(targets ?? [], 'workspace')[0];
      const others = r ? (terms.layout(r.m)?.workspaces ?? []).filter((w) => w.id !== r.ws).map((w) => w.id) : [];
      return r ? holdFor(r.m, workspacesPanes(r.m, others)) : undefined;
    },
    run(targets, opts) {
      if (targets) {
        for (const r of refsOf(targets, 'workspace')) void actions.closeOtherWorkspaces(r.m, r.ws, opts);
        return;
      }
      const cur = current();
      if (cur?.ws) void actions.closeOtherWorkspaces(cur.m, cur.ws.id);
    },
  },

  ...selectTab,
  // In a workspace of its targets; without, in the one shown.
  'tab.new': {
    targets: ['workspace'],
    icon: Plus,
    enabled: (targets) => changes() && (targets ? refsOf(targets, 'workspace').every((r) => !!workspaceOf(r)) : !!current()?.layout),
    disabledReason: viewOnlyReason,
    keyTargets: shownWorkspaceRef,
    run(targets) {
      if (!targets) return void actions.newTab();
      for (const r of refsOf(targets, 'workspace')) void actions.newTab(r.m, r.ws);
    },
  },
  'tab.rename': {
    targets: ['tab'],
    icon: Pencil,
    enabled: (targets) => changes() && (targets ? everyTab(targets) : hasTab()),
    disabledReason: viewOnlyReason,
    keyTargets: shownTabRef,
    run: onTabs((m, ws, index) => actions.startRename('tab', m, `${ws}:${index}`)),
  },
  'tab.next': { enabled: () => barTabCount() > 1, disabledReason: () => because('menu.disabled.oneTab'), run: () => stepTab(1) },
  'tab.previous': { enabled: () => barTabCount() > 1, disabledReason: () => because('menu.disabled.oneTab'), run: () => stepTab(-1) },
  'tab.close': {
    // The settings tab shown closes, for viewers too: it is this page's own.
    // When multiple tabs are selected together in the current workspace, close
    // the entire selection at once (with one Undo entry), as the selection's
    // menu does: several are held there while terminals end.
    targets: ['tab'],
    multiple: true,
    labelMany: 'menu.closeTabs',
    icon: X,
    danger: true,
    enabled: (targets) => (targets ? changes() && everyTab(targets) : settingsShown() || (changes() && hasTab())),
    disabledReason: unlessViewOnly('menu.disabled.nothingToClose'),
    keyTargets() {
      const c = current();
      const ws = c?.ws?.id;
      if (c && ws && hasMultiSelectedTabs(c.m, ws))
        return selectedTabKeys(c.m, ws).map((tab): ObjectRef => ({ kind: 'tab', m: c.m, ws, tab }));
      return shownTabRef();
    },
    hold: holdTabs,
    run(targets, opts) {
      if (targets) return closeTabs(targets, opts);
      if (isDetachedWindow()) {
        closeDetachedWindow();
        return;
      }
      if (settingsShown()) return store().openSettings(false);
      const c = actions.currentTab();
      if (!c) return;
      if (hasMultiSelectedTabs(c.m, c.ws)) {
        void closeSelectedTabs(c.m, c.ws);
        return;
      }
      void actions.closeTab(c.m, c.ws, c.index);
    },
  },
  'tab.closeSelected': {
    enabled() {
      if (isDetachedWindow() || settingsShown() || !changes()) return false;
      const c = actions.currentTab();
      return !!c && hasMultiSelectedTabs(c.m, c.ws);
    },
    run() {
      if (isDetachedWindow() || settingsShown()) return;
      const c = actions.currentTab();
      if (c && hasMultiSelectedTabs(c.m, c.ws)) void closeSelectedTabs(c.m, c.ws);
    },
  },
  // Pinned and detached tabs stay (actions.tabsBeside).
  'tab.closeOthers': {
    targets: ['tab'],
    icon: X,
    danger: true,
    enabled(targets) {
      if (targets) return changes() && everyTab(targets, (at) => actions.tabsBeside(at.m, at.ws, at.index, 'others').length > 0);
      const cur = current();
      const records = useDetachedTabs.getState().records;
      return (
        changes() && !!cur?.ws && cur.ws.tabs.some((tb, i) => i !== cur.tabIndex && !tb.pinned && !detachedRecordForTab(cur.m, tb, records))
      );
    },
    disabledReason: unlessViewOnly('menu.disabled.noOtherTabs'),
    keyTargets: shownTabRef,
    ...besideTabs('others'),
  },
  'tab.closeRight': {
    targets: ['tab'],
    icon: X,
    danger: true,
    enabled(targets) {
      if (targets) return changes() && everyTab(targets, (at) => actions.tabsBeside(at.m, at.ws, at.index, 'right').length > 0);
      const cur = current();
      const records = useDetachedTabs.getState().records;
      return (
        changes() && !!cur?.ws && cur.ws.tabs.some((tb, i) => i > cur.tabIndex && !tb.pinned && !detachedRecordForTab(cur.m, tb, records))
      );
    },
    disabledReason: unlessViewOnly('menu.disabled.noTabsRight'),
    keyTargets: shownTabRef,
    ...besideTabs('right'),
  },
  'tab.pin': {
    targets: ['tab'],
    icon: Pin,
    enabled(targets) {
      if (targets) return changes() && everyTab(targets, (at) => !at.tab.pinned);
      const tab = current()?.tab;
      return changes() && !!tab && !tab.pinned;
    },
    disabledReason: viewOnlyReason,
    keyTargets: shownTabRef,
    run: onTabs((m, ws, index) => actions.pinTab(m, ws, index, true)),
  },
  'tab.unpin': {
    targets: ['tab'],
    icon: PinOff,
    enabled: (targets) => changes() && (targets ? everyTab(targets, (at) => !!at.tab.pinned) : !!current()?.tab?.pinned),
    disabledReason: viewOnlyReason,
    keyTargets: shownTabRef,
    run: onTabs((m, ws, index) => actions.pinTab(m, ws, index, false)),
  },
  'tab.mute': {
    targets: ['tab'],
    icon: BellOff,
    enabled(targets) {
      if (targets) return changes() && everyTab(targets, (at) => !at.tab.muted);
      const tab = current()?.tab;
      return changes() && !!tab && !tab.muted;
    },
    disabledReason: viewOnlyReason,
    keyTargets: shownTabRef,
    run: onTabs((m, ws, index) => actions.muteTab(m, ws, index, true)),
  },
  'tab.unmute': {
    targets: ['tab'],
    icon: Bell,
    enabled: (targets) => changes() && (targets ? everyTab(targets, (at) => !!at.tab.muted) : !!current()?.tab?.muted),
    disabledReason: viewOnlyReason,
    keyTargets: shownTabRef,
    run: onTabs((m, ws, index) => actions.muteTab(m, ws, index, false)),
  },

  // A terminal's pane; its key acts on the focused pane.
  'pane.rename': {
    targets: ['pane'],
    icon: Pencil,
    enabled: (targets) => changes() && (targets ? refsOf(targets, 'pane').every(isTerminalPane) : hasTerminal()),
    disabledReason: viewOnlyReason,
    keyTargets() {
      const c = current();
      return c?.focused ? [{ kind: 'pane', m: c.m, pane: c.focused }] : undefined;
    },
    run(targets) {
      if (targets) {
        for (const r of refsOf(targets, 'pane')) actions.startRename('pane', r.m, r.pane);
        return;
      }
      const c = focused();
      if (c?.terminal) actions.startRename('pane', c.m, c.terminal);
    },
  },
  'pane.leave': {
    enabled: () => hasPane() || (typeof document !== 'undefined' && !!document.activeElement?.closest?.('.pane, .pane-header')),
    run() {
      const active = document.activeElement as HTMLElement | null;
      const header = active?.closest<HTMLElement>('.pane-header');
      if (header) {
        const m = header.dataset.m;
        const pane = header.dataset.pane;
        if (m && pane) {
          actions.focusPane(m, pane);
          return;
        }
      }
      const paneEl = active?.closest<HTMLElement>('.pane:not(.kept)');
      const paneHeader = paneEl?.querySelector<HTMLElement>('.pane-header');
      if (paneHeader && active !== paneHeader) {
        paneHeader.focus({ preventScroll: true });
        return;
      }
      const c = focused();
      if (!c?.pane) return;
      const el = document.querySelector<HTMLElement>(`.pane-header[data-m="${CSS.escape(c.m)}"][data-pane="${CSS.escape(c.pane)}"]`);
      if (el && active !== el) el.focus({ preventScroll: true });
      else actions.focusPane(c.m, c.pane);
    },
  },
  'pane.actions': { enabled: () => changes() && hasPane(), run: withPane((m, pane) => openPaneMenu(m, pane)) },
  // The pane commands' keys act on the focused pane, and a pane's menu is
  // opened from the pane (a press on its header focuses it): they give no
  // keyTargets, their items show their keys.
  'pane.splitRight': {
    targets: ['pane'],
    icon: Columns2,
    enabled: (targets) => changes() && (targets ? true : hasPane()),
    disabledReason: viewOnlyReason,
    run: onPanes((m, pane) => void actions.split(m, pane, 'right')),
  },
  'pane.splitDown': {
    targets: ['pane'],
    icon: Rows2,
    enabled: (targets) => changes() && (targets ? true : hasPane()),
    disabledReason: viewOnlyReason,
    run: onPanes((m, pane) => void actions.split(m, pane, 'down')),
  },
  'pane.close': {
    // With no pane left, it closes the empty workspace. A pinned tab keeps
    // its last pane: Close Tab closes it. The settings tab shown, a tab
    // without panes, closes (cmd+w, as a Mac closes its settings window).
    // A pane's menu closes that pane, at once (Undo brings it back).
    targets: ['pane'],
    icon: X,
    danger: true,
    enabled: (targets) => (targets ? changes() : settingsShown() || (changes() && ((hasPane() && !pinnedLastPane()) || emptyWorkspace()))),
    disabledReason: () => viewOnlyReason() ?? because(pinnedLastPane() ? 'menu.disabled.pinnedLastPane' : 'menu.disabled.nothingToClose'),
    run(targets) {
      if (targets) {
        for (const r of refsOf(targets, 'pane')) void actions.closePane(r.m, r.pane);
        return;
      }
      const c = focused();
      const now = Date.now();
      const held = now - lastPaneClose < HELD_CLOSE_MS;
      lastPaneClose = now;
      // A held key that closed the settings tab goes no further.
      if (settingsShown()) {
        lastCloseTab = [];
        closedSettingsAt = now;
        return store().openSettings(false);
      }
      if (now - closedSettingsAt < HELD_CLOSE_MS) {
        closedSettingsAt = now;
        return;
      }
      if (c?.pane) {
        const tab = current()?.tab;
        const panes = tab ? L.tabPanes(tab) : [];
        // In a pinned tab only a pane with others beside it closes, and a
        // held key that closed another tab's panes stops at a pinned one.
        if (pinnedLastPane() || (tab?.pinned && held && !panes.some((p) => lastCloseTab.includes(p)))) return;
        lastCloseTab = panes;
        void actions.closePane(c.m, c.pane);
      }
      // A press of its own closes the empty workspace, not a held key that
      // closed its last pane.
      else if (!held && emptyWorkspace()) {
        const cur = current();
        if (cur?.ws) void actions.closeWorkspace(cur.m, cur.ws.id);
      }
    },
  },
  // A pane's menu offers it for any pane, as its header's button does.
  'pane.zoom': {
    targets: ['pane'],
    icon: Maximize2,
    enabled: (targets) => (targets ? true : hasPane() && paneCount() > 1),
    disabledReason: () => because(hasPane() ? 'menu.disabled.onePane' : 'menu.disabled.noPane'),
    run: onPanes((m, pane) => actions.zoom(m, pane)),
  },
  'pane.focusLeft': { enabled: () => paneCount() > 1, disabledReason: onePane, run: () => actions.focusDirection('left') },
  'pane.focusRight': { enabled: () => paneCount() > 1, disabledReason: onePane, run: () => actions.focusDirection('right') },
  'pane.focusUp': { enabled: () => paneCount() > 1, disabledReason: onePane, run: () => actions.focusDirection('up') },
  'pane.focusDown': { enabled: () => paneCount() > 1, disabledReason: onePane, run: () => actions.focusDirection('down') },
  'pane.focusNext': { enabled: () => paneCount() > 1, disabledReason: onePane, run: () => actions.cyclePane(1) },
  'pane.focusPrevious': { enabled: () => paneCount() > 1, disabledReason: onePane, run: () => actions.cyclePane(-1) },
  'pane.back': { enabled: () => canGo(-1, placeOpen), run: () => actions.goPane(-1) },
  'pane.forward': { enabled: () => canGo(1, placeOpen), run: () => actions.goPane(1) },
  'pane.undoClose': {
    enabled: () => changes() && hasClosed(),
    disabledReason: unlessViewOnly('menu.disabled.nothingClosed'),
    run: () => actions.undoClose(),
  },

  'find.open': {
    enabled: () => !!resolveFind(),
    run() {
      const match = resolveFindMatch();
      match?.target.open(singleLineSeedWithin(match.container));
    },
  },
  'find.next': {
    enabled: () => !!resolveFind()?.next,
    run() {
      resolveFind()?.next?.();
    },
  },
  'find.previous': {
    enabled: () => !!resolveFind()?.previous,
    run() {
      resolveFind()?.previous?.();
    },
  },
};

// Gate main-window-only commands so shortcuts, menu commands or palette calls
// inside a detached window can never mutate the main window.
for (const [id, def] of Object.entries(commands)) {
  if (isDetachedCommandAllowed(id)) continue;
  const prevEnabled = def.enabled;
  const prevReason = def.disabledReason;
  const prevRun = def.run;
  commands[id] = {
    ...def,
    enabled: (targets) => !isDetachedWindow() && (prevEnabled ? prevEnabled(targets) : true),
    disabledReason: (targets) => (isDetachedWindow() ? because('menu.disabled.mainWindow') : prevReason?.(targets)),
    run(targets, opts) {
      if (isDetachedWindow()) return;
      prevRun(targets, opts);
    },
  };
}

defineCommands(commands);
