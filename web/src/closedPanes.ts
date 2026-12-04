// Closing with a way back: a pane, tab or workspace closed with Close
// Pane, Close Tab or Close Workspace leaves at once, without asking, and
// its terminals end when the undo time (layout.undoClose) is over
// (TermModel.closeLater). Until then Undo Close (pane.undoClose, cmd+z in
// the desktop app on macOS) puts the
// newest of them back as it was, with its terminals' programs still
// running; tabs or workspaces closed together (a selection of them) come
// back together. Records live in the page; the terminals' end does not
// depend on it.
import { t } from './i18n';
import { settingValue } from './settings';
import { useStore } from './state/store';
import * as L from './term/layout';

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
const undoToastIds = new Set<number>();

/** Shows a non-sticky toast with an Undo action when undo-close is enabled
 * (`ttl > 0`), replacing any earlier undo-close toast managed here. */
export function notifyUndoClose(message: string, onUndo: () => void, ttl = undoMs()): number | undefined {
  if (ttl <= 0) return undefined;
  if (undoToastIds.size > 0) {
    const stale = new Set(undoToastIds);
    undoToastIds.clear();
    useStore.setState((s) => ({ toasts: s.toasts.filter((toast) => !stale.has(toast.id)) }));
  }
  const id = useStore.getState().toast(message, { label: t('closed.undo'), run: onUndo, ttl });
  undoToastIds.add(id);
  return id;
}

/** Dismisses active undo-close toast(s) from the store when a close is undone
 * (for example via keyboard shortcut rather than clicking the toast button). */
export function dismissUndoToast(all = false): void {
  const undoLabel = t('closed.undo');
  const isUndoToast = (toast: { id: number; action?: { label: string } }) =>
    undoToastIds.has(toast.id) || toast.action?.label === undoLabel;
  useStore.setState((s) => {
    if (all) {
      let changed = false;
      const next = s.toasts.filter((toast) => {
        if (isUndoToast(toast)) {
          undoToastIds.delete(toast.id);
          changed = true;
          return false;
        }
        return true;
      });
      return changed ? { toasts: next } : s;
    }
    for (let i = s.toasts.length - 1; i >= 0; i--) {
      const toast = s.toasts[i]!;
      if (isUndoToast(toast)) {
        undoToastIds.delete(toast.id);
        return { toasts: [...s.toasts.slice(0, i), ...s.toasts.slice(i + 1)] };
      }
    }
    return s;
  });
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
  const record = { m, ws: ws.id, index: at.tab, tab, closed, terminals, deadline: now + ms, group };
  records = records.filter((r) => r.deadline > now);
  if (ms > 0) records = [...records, record];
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
  spaces = spaces.filter((r) => r.deadline > now);
  if (ms > 0) spaces = [...spaces, { m, workspace, index, known, deadline: now + ms, group }];
  return workspace.tabs.flatMap((tab) => rememberClosed(m, layout, L.tabPanes(tab), now, group) ?? []);
}

/** Takes the records of the newest closing that can still be undone, in
 * the order they were made; none when there is nothing to undo. */
export function takeClosed(now = Date.now()): { tabs: ClosedRecord[]; workspaces: ClosedWorkspace[] } {
  records = records.filter((r) => r.deadline > now);
  spaces = spaces.filter((r) => r.deadline > now);
  const last = Math.max(0, ...records.map((r) => r.group), ...spaces.map((r) => r.group));
  const tabs = records.filter((r) => r.group === last);
  const workspaces = spaces.filter((r) => r.group === last);
  records = records.filter((r) => r.group !== last);
  spaces = spaces.filter((r) => r.group !== last);
  if (tabs.length || workspaces.length) dismissUndoToast(!hasClosed(now));
  return { tabs, workspaces };
}

export function hasClosed(now = Date.now()): boolean {
  return records.some((r) => r.deadline > now) || spaces.some((r) => r.deadline > now);
}

/** Forgets every record (tests), and fixes the time to undo (none: the
 * setting's). */
export function resetClosed(ms?: number) {
  records = [];
  spaces = [];
  undoToastIds.clear();
  fixedMs = ms;
}
