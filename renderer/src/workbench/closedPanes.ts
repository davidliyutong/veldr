// @state closed-panes | Window and closed view | undo, deadline or session end | reopen recorded views independently of terminal lifetime | expire undo records and cap session history | Local close actions
// @state-input terminal-layout | Restore into the current layout without replaying a terminal close
// Closing with a way back: a pane, tab or workspace closed with Close
// Pane, Close Tab or Close Workspace leaves at once (after the guards of
// actions/context.ts confirmBulkClose, which ask only before working
// agents or several terminals end), and its terminals end when the undo
// time (layout.undoClose) is over (TermModel.closeLater). Until then Undo
// Close (pane.undoClose, cmd+shift+t in the desktop app) puts the newest of
// them back as it was, with its terminals' programs still running, and
// each closing's toast puts back its own; tabs or workspaces closed
// together (a selection of them) come back together. Records live in the
// page; the terminals' end does not depend on it.
//
// What ended nothing stays reopenable after that time, as a browser's
// closed tabs do: the views of a closed tab (files, previews, plugins'
// panes; its terminals have ended) and the settings tab go into a history
// of this window (sessionStorage, so a reload keeps it; the newest
// MAX_REOPEN), and Undo Close reopens the newest of them once no closing
// can be undone.
import { readPersistent, writePersistent } from '@workspace/ui/persistentState';
import { t } from '../i18n';
import { settingValue } from '../core/settings';
import { savedSettingsView, useStore, type SettingsView } from '../state/store';
import * as L from '../core/layout';
import { recordUndo, type UndoHandle } from '@workspace/ui/undoHistory';

let fixedMs: number | undefined;

/** How long a pane closed now can be brought back: the setting layout.undoClose
 * (seconds) when it is closed; records keep the deadline they were given.
 * Returns 0 when undo-close is disabled (setting <= 0). */
export function undoMs(): number {
  if (fixedMs !== undefined) return Math.max(0, fixedMs);
  const raw = settingValue('layout.undoClose');
  if (raw === undefined || raw === null || raw === '') return 5000;
  const s = Number(raw);
  if (!Number.isFinite(s)) return 5000;
  return s <= 0 ? 0 : s * 1000;
}

export interface ClosedRecord extends L.Closed {
  m: string;
  /** The terminals closed, which end at the deadline. */
  terminals: string[];
  /** When they end (Date.now()). */
  deadline: number;
  /** Records of one closing (several tabs) share it and come back together. */
  group: number;
  /** When it was closed (Date.now()), which orders the history. */
  at?: number;
}

/** A workspace closed: it comes back first, at its place, and its tabs'
 * records (of its group) after it. */
export interface ClosedWorkspace {
  m: string;
  /** The workspace as it was (its tabs come back by their records). */
  workspace: L.Workspace;
  /** Its place among the machine's workspaces, and theirs then. */
  index: number;
  known: string[];
  deadline: number;
  group: number;
}

let records: ClosedRecord[] = [];
let spaces: ClosedWorkspace[] = [];
let groups = 0;
/** The toast that offers to undo each closing: each brings back its own. */
const groupToasts = new Map<number, number>();
/** Each closing's entry in the window's undo history (ui/undoHistory.ts). */
const groupEntries = new Map<number, UndoHandle>();

/** Whether a closing's records are still kept: not taken back, not over
 * (its entry's own time, the toast's, is the records' deadline). */
const keptGroup = (group: number) => records.some((r) => r.group === group) || spaces.some((r) => r.group === group);

/** Says that a closing can be undone, with Undo, for as long as it can
 * (nothing when Undo Close is off). Each closing has its own toast, whose
 * Undo brings back that closing and no other, and its entry in the undo
 * history (Undo, ⌘Z, takes the newest); `hold` is told when the toast's
 * time stops and runs again (state/store.ts pauseToasts). */
export function notifyUndoClose(
  group: number,
  message: string,
  onUndo: () => void,
  hold?: (paused: boolean, leftMs: number) => void,
  ttl = undoMs(),
): number | undefined {
  if (ttl <= 0) return undefined;
  const entry = recordUndo({
    label: message,
    undo: onUndo,
    ttl,
    live: () => keptGroup(group),
    onExpire: () => expire(Date.now()),
  });
  groupEntries.set(group, entry);
  const id = useStore.getState().toast(message, {
    label: t('closed.undo'),
    run: () => void entry.run(),
    ttl,
    hold: (paused, left) => {
      hold?.(paused, left);
      entry.hold(paused, left);
    },
  });
  entry.setToast(id);
  groupToasts.set(group, id);
  return id;
}

/** Takes away the toast of a closing that was undone or can no longer be,
 * and says so in its entry of the undo history. */
function dismissUndoToast(group: number, state: 'undone' | 'expired') {
  groupEntries.get(group)?.settle(state);
  groupEntries.delete(group);
  const id = groupToasts.get(group);
  if (id === undefined) return;
  groupToasts.delete(group);
  useStore.setState((s) => (s.toasts.some((x) => x.id === id) ? { toasts: s.toasts.filter((x) => x.id !== id) } : s));
}

/** Gives the records of a closing another deadline (its toast's time
 * stopped or runs again); returns its tabs' records, whose terminals end
 * then. */
export function extendClosed(group: number, deadline: number): ClosedRecord[] {
  records = records.map((r) => (r.group === group ? { ...r, deadline } : r));
  spaces = spaces.map((r) => (r.group === group ? { ...r, deadline } : r));
  return records.filter((r) => r.group === group);
}

/** A group for records of one closing. */
export const closingGroup = () => ++groups;

/** Records that panes of a tab are closed, before they go; returns the
 * record, undefined when the panes are not in the layout. */
export function rememberClosed(
  m: string,
  layout: L.Layout,
  keys: string[],
  now = Date.now(),
  group = closingGroup(),
): ClosedRecord | undefined {
  const at = keys.map((k) => L.locate(layout, k)).find((x) => x !== null);
  if (!at) return undefined;
  const ws = layout.workspaces[at.workspace];
  const tab = ws.tabs[at.tab];
  const closed = L.tabPanes(tab).filter((k) => keys.includes(k));
  if (!closed.length) return undefined;
  const terminals = L.tabTerminals(tab).filter((k) => keys.includes(k));
  const ms = undoMs();
  const record = { m, ws: ws.id, index: at.tab, tab, closed, terminals, deadline: now + ms, group, at: now };
  expire(now);
  if (ms > 0) records = [...records, record];
  else keepReopenable(record);
  return record;
}

/** Records that a workspace is closed, before it goes, with a record per
 * tab (its panes all closed); returns the tabs' records, whose terminals
 * end at the deadline, or undefined when it is not in the layout. */
export function rememberWorkspace(
  m: string,
  layout: L.Layout,
  id: string,
  now = Date.now(),
  group = closingGroup(),
): ClosedRecord[] | undefined {
  const index = layout.workspaces.findIndex((w) => w.id === id);
  if (index < 0) return undefined;
  const workspace = layout.workspaces[index];
  const known = layout.workspaces.map((w) => w.id);
  const ms = undoMs();
  expire(now);
  if (ms > 0) spaces = [...spaces, { m, workspace, index, known, deadline: now + ms, group }];
  return workspace.tabs.flatMap((tab) => rememberClosed(m, layout, L.tabPanes(tab), now, group) ?? []);
}

/** Takes over a tab's record from another window (a detached tab's window
 * that closed its tab): this window can undo the closing from then on.
 * Returns it with its group here, undefined when its time is over. */
export function adoptClosed(rec: Omit<ClosedRecord, 'group'>, now = Date.now()): ClosedRecord | undefined {
  if (!(rec.deadline > now)) return undefined;
  const record = { ...rec, group: closingGroup() };
  expire(now);
  records = [...records, record];
  return record;
}

/** Takes the records of a closing that can still be undone (the newest
 * without a group), in the order they were made. Without a group and with
 * none to undo, the newest of the history that can come back now
 * (`fits`: its machine's layout is there, a view of it is not open again;
 * the settings tab while it is closed), the others before it staying; none
 * when there is nothing. */
export function takeClosed(
  now = Date.now(),
  group?: number,
  fits: (r: ClosedRecord) => boolean = () => true,
): { tabs: ClosedRecord[]; workspaces: ClosedWorkspace[]; settings?: SettingsView } {
  expire(now);
  const last = group ?? Math.max(0, ...records.map((r) => r.group), ...spaces.map((r) => r.group));
  const tabs = records.filter((r) => r.group === last);
  const workspaces = spaces.filter((r) => r.group === last);
  if (group === undefined && !tabs.length && !workspaces.length) return takeReopenable(fits);
  records = records.filter((r) => r.group !== last);
  spaces = spaces.filter((r) => r.group !== last);
  dismissUndoToast(last, 'undone');
  return { tabs, workspaces };
}

export function hasClosed(now = Date.now()): boolean {
  return records.some((r) => r.deadline > now) || spaces.some((r) => r.deadline > now) || reopenable().length > 0;
}

/** Drops the records whose time is over (and their toasts): the views of
 * their tabs go into the history. */
function expire(now: number) {
  for (const r of [...records, ...spaces]) if (r.deadline <= now) dismissUndoToast(r.group, 'expired');
  for (const r of records) if (r.deadline <= now) keepReopenable(r);
  records = records.filter((r) => r.deadline > now);
  spaces = spaces.filter((r) => r.deadline > now);
}

// ---- the history of what ended nothing ----

/** At most this many closed tabs are kept for Reopen Closed Tab. */
export const MAX_REOPEN = 20;
const REOPEN_KEY = 'closedTabs';

/** A closed tab's views (`closed` names them; its terminals ended), or the
 * settings tab, with when it was closed. */
type Reopenable = { tab: ClosedRecord; at: number } | { settings: SettingsView; at: number };

let history: Reopenable[] | undefined;

/** This window's history, oldest first. */
function reopenable(): Reopenable[] {
  if (history) return history;
  const raw = readPersistent(REOPEN_KEY, [], { backing: 'session' });
  history = [];
  for (const item of Array.isArray(raw) ? raw.slice(-MAX_REOPEN) : []) {
    if (!item || typeof item !== 'object' || typeof item.at !== 'number') continue;
    if ('settings' in item) {
      const settings = savedSettingsView(item.settings);
      if (settings && !('tab' in item)) history.push({ settings, at: item.at });
    } else if (item.tab && typeof item.tab.m === 'string' && item.tab.m) {
      const views = L.savedClosedViews(item.tab);
      if (views) history.push({ tab: { ...views, m: item.tab.m, terminals: [], at: item.at, deadline: 0, group: 0 }, at: item.at });
    }
  }
  return history;
}

function saveHistory(list: Reopenable[]) {
  history = list.slice(-MAX_REOPEN);
  writePersistent(REOPEN_KEY, history.length ? history : undefined, { backing: 'session' });
}

/** Keeps the views of a closed tab whose time to undo is over. */
function keepReopenable(r: ClosedRecord) {
  const views = r.closed.filter((k) => {
    const leaf = L.leafOf(r.tab.root, k);
    return !!leaf && !L.isTerminalLeaf(leaf);
  });
  if (!views.length) return;
  const at = r.at ?? r.deadline;
  const { group: _group, deadline: _deadline, terminals: _terminals, ...rest } = r;
  const entry: Reopenable = { tab: { ...rest, closed: views, terminals: [], deadline: 0, group: 0, at }, at };
  saveHistory([...reopenable(), entry].sort((a, b) => a.at - b.at));
}

/** Takes the newest entry of the history that can come back now. */
function takeReopenable(fits: (r: ClosedRecord) => boolean): {
  tabs: ClosedRecord[];
  workspaces: ClosedWorkspace[];
  settings?: SettingsView;
} {
  const list = reopenable();
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i];
    const ok = 'tab' in e ? fits(e.tab) : !useStore.getState().settingsTab;
    if (!ok) continue;
    saveHistory(list.filter((_, k) => k !== i));
    return 'tab' in e ? { tabs: [e.tab], workspaces: [] } : { tabs: [], workspaces: [], settings: e.settings };
  }
  return { tabs: [], workspaces: [] };
}

// The settings tab closed: Reopen Closed Tab opens it again where it was.
useStore.subscribe((s, prev) => {
  if (prev.settingsTab && !s.settingsTab) {
    const view = prev.settingsTab.view;
    saveHistory([
      ...reopenable(),
      { settings: { ...(view.page ? { page: view.page } : {}), ...(view.machine ? { machine: view.machine } : {}) }, at: Date.now() },
    ]);
  }
});

/** Forgets every record and the history (tests), and fixes the time to
 * undo (none: the setting's). */
export function resetClosed(ms?: number) {
  records = [];
  spaces = [];
  groupToasts.clear();
  groupEntries.clear();
  saveHistory([]);
  fixedMs = ms;
}
