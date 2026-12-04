// The commands that are no plugin's (declared in
// backend/kernel/config/keybindings): whether each can run now and what runs
// it, by id. Plugins bring theirs in their definitions (plugins/api.ts);
// keymap.ts looks both up. The app imports this module at its start
// (App.tsx), which defines the table.

import { actions, attentionList, current, placeOpen } from './actions';
import { hasClosed } from './closedPanes';
import { closeDetachedWindow, DETACHED_ALLOWED_COMMANDS, detachedRecordForTab, isDetachedWindow, useDetachedTabs } from './detachedWindow';
import { activeFindTarget, type FindTarget } from './findTarget';
import { fullDiskAccessAvailable, openFullDiskAccess } from './fullDiskAccess';
import { defineCommands } from './keymap';
import { openPaneMenu } from './menus';
import { canGo } from './paneHistory';
import type { CommandDef } from './plugins/api';
import { activePanels } from './plugins/registry';
import { railPool, sidebarPanel } from './railPool';
import { paneHandle } from './state/panes';
import { useStore } from './state/store';
import { closeSelectedTabs, hasMultiSelectedTabs } from './state/tabSelection';
import * as L from './term/layout';
import { findStep, openFind, useFind } from './vt/find';
import { currentZoom, zoom, zoomAvailable, ZOOM_LEVELS } from './zoom';

const store = () => useStore.getState();

/** Shows the sidebar's next (1) or previous (-1) tool in the rail's order,
 * from the last after the first and back; a hidden sidebar opens on the
 * tool it showed last instead. */
export function cyclePanel(step: 1 | -1) {
  const s = store();
  const pool = railPool();
  if (!pool.length) return;
  const at = pool.findIndex((p) => p.id === s.panel);
  if (!s.panel || at < 0) return s.setPanel(sidebarPanel(pool));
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

/** Single-line non-input page selection suitable for seeding Find, if any. */
function selectionSeed(): string | undefined {
  if (typeof window === 'undefined' || typeof document === 'undefined') return undefined;
  const active = document.activeElement;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return undefined;
  const raw = window.getSelection?.()?.toString().trim();
  if (!raw || raw.includes('\n') || raw.includes('\r') || raw.length > 200) return undefined;
  return raw;
}

const resolveFind = (): FindTarget | undefined => activeFindTarget() ?? terminalFindTarget();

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
  'app.addMachine': { enabled: changes, run: () => store().openAddMachine(true) },
  'app.fullDiskAccess': { enabled: fullDiskAccessAvailable, run: () => openFullDiskAccess() },

  'view.togglePanel': {
    enabled: () => activePanels().length > 0,
    run() {
      const s = store();
      if (s.panel && activePanels().some((p) => p.id === s.panel)) s.setPanel(undefined);
      else s.setPanel(sidebarPanel(railPool()));
    },
  },
  'view.panel.next': { enabled: () => activePanels().length > 0, run: () => cyclePanel(1) },
  'view.panel.previous': { enabled: () => activePanels().length > 0, run: () => cyclePanel(-1) },
  'view.toggleSidebar': { run: () => actions.toggleSidebar() },
  'view.zoomIn': { enabled: () => zoomable() && currentZoom() < ZOOM_LEVELS[ZOOM_LEVELS.length - 1], run: () => zoom(1) },
  'view.zoomOut': { enabled: () => zoomable() && currentZoom() > ZOOM_LEVELS[0], run: () => zoom(-1) },
  'view.zoomReset': { enabled: () => zoomable() && currentZoom() !== 100, run: () => zoom(0) },

  'workspace.switch': {
    enabled: () => Object.values(store().machines).length > 0,
    run: () => store().setPalette?.('workspaces'),
  },
  'workspace.next': { enabled: () => workspaceCount() > 1, run: () => actions.cycleWorkspace(1) },
  'workspace.previous': { enabled: () => workspaceCount() > 1, run: () => actions.cycleWorkspace(-1) },
  'workspace.new': {
    enabled() {
      const s = store();
      return changes() && !!s.machineId && s.machines[s.machineId]?.status === 'ready';
    },
    run: () => actions.newWorkspace(),
  },
  'workspace.edit': {
    enabled: () => changes() && hasWorkspace(),
    run() {
      const s = store();
      if (s.machineId && s.workspaceId) void actions.editWorkspace(s.machineId, s.workspaceId);
    },
  },
  'workspace.mute': {
    enabled: () => changes() && hasWorkspace() && !current()?.ws?.muted,
    run() {
      const s = store();
      if (s.machineId && s.workspaceId) actions.muteWorkspace(s.machineId, s.workspaceId, true);
    },
  },
  'workspace.unmute': {
    enabled: () => changes() && !!current()?.ws?.muted,
    run() {
      const s = store();
      if (s.machineId && s.workspaceId) actions.muteWorkspace(s.machineId, s.workspaceId, false);
    },
  },
  'workspace.close': {
    enabled: () => changes() && hasWorkspace(),
    run() {
      const s = store();
      if (s.machineId && s.workspaceId) void actions.closeWorkspace(s.machineId, s.workspaceId);
    },
  },
  'workspace.closeOthers': {
    enabled: () => changes() && workspaceCount() > 1,
    run() {
      const cur = current();
      if (cur?.ws) void actions.closeOtherWorkspaces(cur.m, cur.ws.id);
    },
  },

  ...selectTab,
  'tab.new': { enabled: () => changes() && !!current()?.layout, run: () => void actions.newTab() },
  'tab.rename': {
    enabled: () => changes() && hasTab(),
    run: withTab((m, ws, index) => actions.startRename('tab', m, `${ws}:${index}`)),
  },
  'tab.next': { enabled: () => barTabCount() > 1, run: () => stepTab(1) },
  'tab.previous': { enabled: () => barTabCount() > 1, run: () => stepTab(-1) },
  'tab.close': {
    // The settings tab shown closes, for viewers too: it is this page's own.
    // When multiple tabs are selected together in the current workspace, close
    // the entire selection at once (with one Undo entry).
    enabled: () => settingsShown() || (changes() && hasTab()),
    run() {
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
  'tab.closeOthers': {
    enabled() {
      const cur = current();
      const records = useDetachedTabs.getState().records;
      return (
        changes() && !!cur?.ws && cur.ws.tabs.some((tb, i) => i !== cur.tabIndex && !tb.pinned && !detachedRecordForTab(cur.m, tb, records))
      );
    },
    run: withTab((m, ws, index) => void actions.closeTabsBeside(m, ws, index, 'others')),
  },
  'tab.closeRight': {
    enabled() {
      const cur = current();
      const records = useDetachedTabs.getState().records;
      return (
        changes() && !!cur?.ws && cur.ws.tabs.some((tb, i) => i > cur.tabIndex && !tb.pinned && !detachedRecordForTab(cur.m, tb, records))
      );
    },
    run: withTab((m, ws, index) => void actions.closeTabsBeside(m, ws, index, 'right')),
  },
  'tab.pin': {
    enabled() {
      const tab = current()?.tab;
      return changes() && !!tab && !tab.pinned;
    },
    run: withTab((m, ws, index) => actions.pinTab(m, ws, index, true)),
  },
  'tab.unpin': {
    enabled: () => changes() && !!current()?.tab?.pinned,
    run: withTab((m, ws, index) => actions.pinTab(m, ws, index, false)),
  },
  'tab.mute': {
    enabled() {
      const tab = current()?.tab;
      return changes() && !!tab && !tab.muted;
    },
    run: withTab((m, ws, index) => actions.muteTab(m, ws, index, true)),
  },
  'tab.unmute': {
    enabled: () => changes() && !!current()?.tab?.muted,
    run: withTab((m, ws, index) => actions.muteTab(m, ws, index, false)),
  },

  'pane.rename': {
    enabled: () => changes() && hasTerminal(),
    run() {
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
      const paneEl = active?.closest<HTMLElement>('.pane');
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
  'pane.splitRight': {
    enabled: () => changes() && hasPane(),
    run: withPane((m, pane) => void actions.split(m, pane, 'right')),
  },
  'pane.splitDown': {
    enabled: () => changes() && hasPane(),
    run: withPane((m, pane) => void actions.split(m, pane, 'down')),
  },
  'pane.close': {
    // With no pane left, it closes the empty workspace. A pinned tab keeps
    // its last pane: Close Tab closes it. The settings tab shown, a tab
    // without panes, closes (cmd+w, as a Mac closes its settings window).
    enabled: () => settingsShown() || (changes() && ((hasPane() && !pinnedLastPane()) || emptyWorkspace())),
    run() {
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
  'pane.zoom': { enabled: () => hasPane() && paneCount() > 1, run: withPane((m, pane) => actions.zoom(m, pane)) },
  'pane.focusLeft': { enabled: () => paneCount() > 1, run: () => actions.focusDirection('left') },
  'pane.focusRight': { enabled: () => paneCount() > 1, run: () => actions.focusDirection('right') },
  'pane.focusUp': { enabled: () => paneCount() > 1, run: () => actions.focusDirection('up') },
  'pane.focusDown': { enabled: () => paneCount() > 1, run: () => actions.focusDirection('down') },
  'pane.focusNext': { enabled: () => paneCount() > 1, run: () => actions.cyclePane(1) },
  'pane.focusPrevious': { enabled: () => paneCount() > 1, run: () => actions.cyclePane(-1) },
  'pane.back': { enabled: () => canGo(-1, placeOpen), run: () => actions.goPane(-1) },
  'pane.forward': { enabled: () => canGo(1, placeOpen), run: () => actions.goPane(1) },
  'pane.undoClose': { enabled: () => changes() && hasClosed(), run: () => actions.undoClose() },

  'find.open': {
    enabled: () => !!resolveFind(),
    run() {
      resolveFind()?.open(selectionSeed());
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
  if (DETACHED_ALLOWED_COMMANDS.has(id)) continue;
  const prevEnabled = def.enabled;
  const prevRun = def.run;
  commands[id] = {
    enabled: () => !isDetachedWindow() && (prevEnabled ? prevEnabled() : true),
    run() {
      if (isDetachedWindow()) return;
      prevRun();
    },
  };
}

defineCommands(commands);
