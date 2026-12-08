// Shared layout, focus, history, title, and undo helpers for user-level actions.

import * as L from '../term/layout';
import { describeView, ensurePluginLoaded, isPluginOn } from '../plugins/registry';
import { getDetachedCurrent, isDetachedWindow, shownTabs } from '../detachedWindow';
import type { TerminalRecord } from '../term/protocol';
import { terms, useTerms } from '../state/terms';
import { TOAST_PAUSE_MAX, useStore, type SettingsView } from '../state/store';
import { withView } from '../state/panes';
import { agentOf, agentStatus, terminalTitle } from '../lib/machine';
import { procName, SHELLS } from '../term/place';
import { confirmDialog } from '../dialog';
import { confirmOrStopAsking } from '../askAgain';
import { settingValue } from '../settings';
import { closingGroup, extendClosed, notifyUndoClose, rememberClosed, undoMs, type ClosedRecord } from '../closedPanes';
import { nameList } from '../state/multiSelect';
import { isSettingsSpot, isWorkspaceSpot, noteFocus, paneOpen, type Place, type SettingsSpot } from '../paneHistory';
import { pageOf } from '../components/settings/pages';
import { t } from '../i18n';
import { errorText } from '../lib/api';

/** Each pane's share of its tab, from the split tree. */
export const paneRects = L.paneRects;

/** Whether a place of the history is still there: a pane still open, a
 * page of the settings tab while the tab is open, a workspace still there
 * and not the one shown (going to it would change nothing: it got a pane
 * since, which the history has after it). */
export const placeOpen = (p: Place) => {
  if (isSettingsSpot(p)) return !!useStore.getState().settingsTab;
  const layout = useTerms.getState().machines[p.m]?.layout;
  if (!isWorkspaceSpot(p)) return paneOpen(layout, p.pane);
  if (!layout?.workspaces.some((w) => w.id === p.ws)) return false;
  const c = useStore.getState().settingsTab?.active ? undefined : current();
  return !(c?.m === p.m && c.ws?.id === p.ws);
};

/** The settings tab's view as a place of the history: the page it shows. */
const settingsSpot = (view: SettingsView): SettingsSpot => ({
  settings: pageOf(view),
  ...(view.machine ? { machine: view.machine } : {}),
});

/** The place shown, as the history keeps it: the settings tab's page while
 * the settings tab is shown, else the focused pane of the tab shown, else
 * the workspace shown (one without a pane). */
function shownPlace(): Place | undefined {
  const tab = useStore.getState().settingsTab;
  if (tab?.active) return settingsSpot(tab.view);
  const c = current();
  if (c?.focused) return { m: c.m, pane: c.focused };
  return c?.ws ? { m: c.m, ws: c.ws.id } : undefined;
}

let moving = 0;

/** Records the place shown for Go Back and Go Forward (paneHistory.ts), as
 * what the main window shows changes (App.tsx): a move made in steps is
 * recorded where it ends (moveTo). */
function noteShown() {
  if (moving || isDetachedWindow()) return;
  const p = shownPlace();
  if (p) noteFocus(p);
}

/** Records the places the main window shows as they change: the machine
 * shown, its layout (another tab, another pane focused) and the settings
 * tab (shown, hidden, another page or scope). */
export function followShown(): () => void {
  const offStore = useStore.subscribe((s, prev) => {
    if (s.machineId !== prev.machineId || s.settingsTab !== prev.settingsTab) noteShown();
  });
  const offTerms = useTerms.subscribe((st, prev) => {
    const m = useStore.getState().machineId;
    if (m && st.machines[m]?.layout !== prev.machines[m]?.layout) noteShown();
  });
  return () => {
    offStore();
    offTerms();
  };
}

/** Makes a move in steps (another machine, its tab, the settings tab
 * hidden) and records only where it ends: the places shown on the way
 * were never seen, and one recorded would be a step back to nowhere. */
export function moveTo(steps: () => void) {
  moving++;
  try {
    steps();
  } finally {
    moving--;
  }
  noteShown();
}

/** Updates focus to `key` in `layout`: in a detached window, updates only
 * that tab's focused pane without mutating `layout.selected` or `ws.selected`
 * so the main window never jumps workspaces or tabs. */
export function focusPaneInLayout(layout: L.Layout, key: string): L.Layout {
  if (!isDetachedWindow()) return L.focusPane(layout, key);
  const at = L.locate(layout, key);
  if (!at) return layout;
  const ws = layout.workspaces[at.workspace];
  const tab = ws.tabs[at.tab];
  if (tab.focused === key) return layout;
  const tabs = ws.tabs.map((t, i) => (i === at.tab ? { ...t, focused: key } : t));
  const workspaces = layout.workspaces.map((w, i) => (i === at.workspace ? { ...w, tabs } : w));
  return { ...layout, workspaces };
}

/** Triggers lazy loading of the vault plugin before workspace dialogs so
 * workspace preset links and their saver are registered (including inside
 * detached windows where the right rail never mounted). */
export async function ensureVaultReady() {
  if (isPluginOn('vault')) await ensurePluginLoaded('vault').catch(() => {});
}

/** The shown machine's selected workspace and tab, and the focused pane. */
export function current() {
  if (isDetachedWindow()) {
    const det = getDetachedCurrent();
    if (!det) return undefined;
    const layout = useTerms.getState().machines[det.m]?.layout;
    const ws = layout?.workspaces.find((w) => w.id === det.wsId);
    const tab = ws?.tabs[det.tabIndex];
    if (!layout || !ws || !tab) return undefined;
    return { m: det.m, layout, ws, tabIndex: det.tabIndex, tab, focused: tab.focused || undefined };
  }
  const m = useStore.getState().machineId;
  const layout = m ? useTerms.getState().machines[m]?.layout : undefined;
  if (!m || !layout) return undefined;
  const ws = L.selectedWorkspace(layout);
  if (!ws) return { m, layout, ws: undefined, tabIndex: 0, tab: undefined, focused: undefined };
  const visible = shownTabs(m, ws);
  const entry = visible.find((x) => x.i === ws.selected) ?? visible[0];
  return { m, layout, ws, tabIndex: entry?.i ?? 0, tab: entry?.tb, focused: entry?.tb.focused || undefined };
}

/** The layout's selected tab is shown again in place of the settings tab
 * (the settings tab stays in the bar): a tab, a workspace or a pane chosen
 * shows it. */
export function showLayoutTab() {
  if (isDetachedWindow()) return;
  const s = useStore.getState();
  if (s.settingsTab?.active) s.showSettingsTab(false);
}

/** Puts the keyboard in a pane once it is on screen. */
export function focusDom(m: string, pane: string) {
  showLayoutTab();
  withView(m, pane, (h) => h.focus());
}

export function dirname(p: string) {
  const i = p.lastIndexOf('/');
  return i > 0 ? p.slice(0, i) : '/';
}

/** The directory a pane works in: a terminal's (its foreground program's),
 * a VS Code pane's folder, a preview's file's directory. */
export function paneDirectory(m: string, leaf: L.Leaf | null | undefined): string | undefined {
  if (!leaf) return undefined;
  if (L.isTerminalLeaf(leaf)) return terms.directory(m, leaf.terminal);
  if (L.isCodeLeaf(leaf)) return leaf.code.folder || undefined;
  if (L.isPluginLeaf(leaf)) return describeView(m, leaf.view).directory;
  return L.isPreviewLeaf(leaf) ? dirname(leaf.preview.path) : undefined;
}

/** Where a pane opened from another one goes: the workspace and tab of from
 * (the shown machine's focused pane when there is none), with from when it
 * is in the layout. */
export function originOf(m: string, layout: L.Layout, from?: string) {
  if (from === undefined && useStore.getState().machineId === m) from = L.focusedPane(layout);
  const at = from ? L.locate(layout, from) : null;
  const ws = at ? layout.workspaces[at.workspace] : L.selectedWorkspace(layout);
  return { ws, tab: at ? at.tab : (ws?.selected ?? 0), from: at ? from : undefined };
}

/** Opens a new pane beside from (to its right), else in a new tab of ws. */
export function openBeside(m: string, leaf: L.Leaf, ws: L.Workspace | undefined, from?: string) {
  terms.mutate(m, (l) => {
    const next = from ? L.splitPane(l, from, 'horizontal', leaf) : l;
    return next !== l ? next : L.openPane(l, leaf, ws?.id);
  });
}

/** Says that an action failed, as a failure (an icon, role="alert"). */
export function report(e: unknown) {
  console.warn(e);
  useStore.getState().toast?.(errorText(e), undefined, undefined, 'error');
}

/** Records panes about to close for Undo Close (each list a tab's, all
 * brought back by one undo), has their terminals end when it can no
 * longer bring them back, and says how to bring them back: `onUndo` gets
 * the closing to bring back, so each toast undoes its own. */
export function closeWithUndo(m: string, layout: L.Layout, tabs: string[][], message: string, onUndo: (group: number) => void) {
  const group = closingGroup();
  const now = Date.now();
  const closed = tabs.flatMap((panes) => rememberClosed(m, layout, panes, now, group) ?? []);
  undoable(m, group, closed, message, onUndo);
}

/** Has the terminals of a closing's records end when Undo Close can no
 * longer bring them back, and says how to bring them back (nothing without
 * records). While the toast's time is stopped (the pointer is on it) the
 * terminals wait with it. */
export function undoable(
  m: string,
  group: number,
  closed: ClosedRecord[],
  message: string,
  onUndo: (group: number) => void,
  always = false,
) {
  // Each record's own machine: a closing may span machines.
  for (const c of closed) for (const a of c.terminals) terms.closeLater(c.m ?? m, a, c.deadline);
  if (!closed.length && !always) return;
  notifyUndoClose(
    group,
    message,
    () => onUndo(group),
    (paused, left) => {
      const deadline = Date.now() + left + (paused ? TOAST_PAUSE_MAX : 0);
      for (const c of extendClosed(group, deadline)) for (const a of c.terminals) terms.closeLater(c.m, a, deadline);
    },
  );
}

/** What closing panes ends: their terminals, and among them the agents at
 * work (working, or waiting for an answer: their turn is lost) and the
 * other programs running in front of a shell. */
export interface CloseCount {
  terminals: number;
  working: number;
  running: number;
}

export function closeCount(m: string, panes: readonly string[]): CloseCount {
  const out: CloseCount = { terminals: 0, working: 0, running: 0 };
  const layout = terms.layout(m);
  for (const key of new Set(panes)) {
    const leaf = layout ? L.findLeaf(layout, key) : null;
    if (leaf ? !L.isTerminalLeaf(leaf) : !terms.terminal(m, key)) continue;
    out.terminals++;
    const r = terms.terminal(m, key);
    const status = agentStatus(r);
    if (agentOf(r)) {
      if (status === 'working' || status === 'blocked') out.working++;
      continue;
    }
    const fg = (r?.foreground as { name?: unknown } | null | undefined)?.name;
    if (typeof fg === 'string' && fg && !SHELLS.has(procName(fg))) out.running++;
  }
  return out;
}

/** What a closing ends, as a guard names it: "3 terminals, 1 working
 * agent, 2 running programs"; '' when it ends nothing. */
export function lostText(c: CloseCount): string {
  const parts = [
    c.terminals ? t(c.terminals === 1 ? 'guard.terminal' : 'guard.terminals', { n: c.terminals }) : '',
    c.working ? t(c.working === 1 ? 'guard.workingAgent' : 'guard.workingAgents', { n: c.working }) : '',
    c.running ? t(c.running === 1 ? 'guard.runningProgram' : 'guard.runningPrograms', { n: c.running }) : '',
  ].filter(Boolean);
  return parts.join(t('list.sep'));
}

/** What a menu item that closes these panes holds for (MenuItem.hold):
 * the text of what ends, undefined when the item needs no hold (nothing
 * ends, or agents at work are among them and a confirmation asks). */
export function holdFor(m: string, panes: readonly string[]): string | undefined {
  return holdForAll([[m, panes]]);
}

/** Panes of several machines, by machine. */
export type PanesOf = ReadonlyArray<readonly [m: string, panes: readonly string[]]>;

/** closeCount of panes of several machines, added up. */
export function closeCountAll(of: PanesOf): CloseCount {
  const out: CloseCount = { terminals: 0, working: 0, running: 0 };
  for (const [m, panes] of of) {
    const c = closeCount(m, panes);
    out.terminals += c.terminals;
    out.working += c.working;
    out.running += c.running;
  }
  return out;
}

/** holdFor of panes of several machines. */
export function holdForAll(of: PanesOf): string | undefined {
  const c = closeCountAll(of);
  return c.terminals && !c.working ? t('guard.ends', { what: lostText(c) }) : undefined;
}

/** The setting that asks before several terminals close at once. */
const CONFIRM_BULK_CLOSE = 'layout.confirmBulkClose';

/** The guard before panes close (docs/features/52-ui-components.md):
 * resolves with whether to go on. It asks, naming what ends and with the
 * keyboard on Cancel, when agents at work would end, and before a closing
 * of several things (`bulk`) that ends terminals; a closing that ends
 * nothing, or one pane or tab without an agent at work, goes on at once
 * (Undo Close brings it back). `held`: the user held the menu item that
 * said what ends, which is the answer. */
export function confirmBulkClose(m: string, panes: readonly string[], opts: BulkCloseOptions = {}): Promise<boolean> {
  return confirmBulkCloseAll([[m, panes]], opts);
}

export interface BulkCloseOptions {
  title?: string;
  confirm?: string;
  bulk?: boolean;
  held?: boolean;
  subject?: string;
}

/** confirmBulkClose of panes of several machines: one question for all. */
export async function confirmBulkCloseAll(of: PanesOf, opts: BulkCloseOptions = {}): Promise<boolean> {
  if (opts.held) return true;
  const c = closeCountAll(of);
  if (!c.working && !((opts.bulk ?? true) && c.terminals)) return true;
  const s = Math.round(undoMs() / 1000);
  const ask = {
    title: opts.title ?? t('guard.closeTitle'),
    message: [
      opts.subject,
      t(c.working ? 'guard.closeWorking' : 'guard.closeBody', { what: lostText(c) }),
      s > 0 ? t('guard.undoFor', { s }) : t('guard.noUndo'),
    ]
      .filter(Boolean)
      .join(' '),
    confirm: opts.confirm ?? t('guard.close'),
    danger: true,
  };
  // An agent at work always asks; several terminals Undo Close brings
  // back ask while the setting says so.
  if (c.working || s <= 0) return confirmDialog(ask);
  if (settingValue(CONFIRM_BULK_CLOSE) === false) return true;
  return confirmOrStopAsking({ ...ask, setting: CONFIRM_BULK_CLOSE, page: 'layout' });
}

/** How a closing was started: `held` when the user held the menu item
 * that said what ends, which answers the guard. */
export interface CloseOptions {
  held?: boolean;
}

/** Names as a confirmation lists them: quoted, the first few, then how many more. */
export const quotedNames = (names: readonly string[]) =>
  nameList(
    names.map((name) => t('list.quoted', { name })),
    t('list.sep'),
    (n) => t('list.more', { n }),
  );

/** The tabs of a layout holding these panes (one each), as the workspace
 * of the first and their indexes in it. */
export function tabsAt(layout: L.Layout, keys: readonly string[]): { ws: L.Workspace; indexes: number[] } | undefined {
  const at = keys.map((k) => L.locate(layout, k)).filter((x) => x !== null);
  if (!at.length) return undefined;
  const ws = layout.workspaces[at[0].workspace];
  const indexes = [...new Set(at.filter((a) => a.workspace === at[0].workspace).map((a) => a.tab))].sort((a, b) => a - b);
  return { ws, indexes };
}

/** The slot of an insertion (0 before the first item, n after the last) as
 * the index the moved item ends at. */
export const slotIndex = (from: number, slot: number) => (slot > from ? slot - 1 : slot);

export const axisOf = (dir: 'right' | 'down'): L.Axis => (dir === 'right' ? 'horizontal' : 'vertical');

/** A workspace's name as shown: the user's explicit name, else the basename of
 * its configured fixed directory (ws.cwd) even when its panes navigate
 * elsewhere, else the folder of its only or focused pane when it has no fixed
 * directory; the home directory of its machine as "~". */
export function workspaceTitle(m: string, ws: L.Workspace): string {
  const home = useStore.getState().machines[m]?.info?.home;
  if (ws.cwd.trim()) return L.workspaceTitle(ws, home);
  const leaf = L.soleLeaf(ws) ?? L.focusedLeaf(ws);
  const dir = !leaf
    ? undefined
    : L.isCodeLeaf(leaf)
      ? leaf.code.folder
      : L.isTerminalLeaf(leaf)
        ? terms.directory(m, leaf.terminal)
        : L.isPluginLeaf(leaf)
          ? describeView(m, leaf.view).directory
          : undefined;
  return L.workspaceTitle(ws, home, dir);
}

/** A pane's title: a terminal's (terminalTitle), a VS Code pane's folder
 * name, a preview's file name. */
export function paneTitle(m: string, leaf: L.Leaf | null, key: string, records?: Record<string, TerminalRecord>): string {
  if (leaf && L.isCodeLeaf(leaf)) return L.folderName(leaf.code.folder, useStore.getState().machines[m]?.info?.home);
  if (leaf && L.isPreviewLeaf(leaf)) return leaf.preview.path.split('/').pop() || leaf.preview.path;
  if (leaf && L.isPluginLeaf(leaf)) return describeView(m, leaf.view).title;
  return terminalTitle(records ? records[key] : terms.terminal(m, key), key);
}

/** A tab's name: its own, else its focused pane's title. */
export function tabName(m: string, tab: L.Tab, records?: Record<string, TerminalRecord>): string {
  return tab.name || paneTitle(m, L.leafOf(tab.root, tab.focused), tab.focused, records);
}

/** What a tab is called in its tab bar: its own name, else its position
 * (1 for the first); its terminals' titles are in its tooltip and their
 * pane headers. */
export function tabLabel(tab: L.Tab, index: number): string {
  return tab.name || String(index + 1);
}

/** Where a terminal is, as places outside the tab bar name it: its
 * workspace and its tab ("website · 2", or the tab's own name); '' when it
 * is in no tab. */
export function terminalPlace(m: string, terminal: string): string {
  const layout = terms.layout(m);
  const at = layout && L.locate(layout, terminal);
  if (!layout || !at) return '';
  const ws = layout.workspaces[at.workspace];
  return `${workspaceTitle(m, ws)} · ${tabLabel(ws.tabs[at.tab], at.tab)}`;
}

/** Resolves once a machine's layout was read. */
export function whenLoaded(m: string): Promise<void> {
  if (terms.layout(m)) return Promise.resolve();
  return new Promise((resolve) => {
    const off = useTerms.subscribe((s) => {
      if (s.machines[m]?.layout) {
        off();
        resolve();
      }
    });
  });
}
