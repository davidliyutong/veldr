// Attention queue queries, status aggregation, and dismissal helpers.

import * as L from '../workbench/layout';
import { describeView, viewFingerprint, viewSeen, viewStatus, viewUnopened } from '../plugins/registry';
import { dismissAllAttention, dismissAttentionItem, isAttentionDismissed, restoreAttention } from '../attention/dismissedAttention';
import { t } from '../i18n';
import { undoToast } from '../ui/toast';
import { isLive, type TerminalRecord } from '../term/protocol';
import { useTerms } from '../state/terms';
import { useStore } from '../state/store';
import { aggregate, agentOf, agentStatus, statusRank, terminalTitle, type AgentStatus } from '../lib/machine';

export interface AttentionItem {
  m: string;
  /** The pane's key: a terminal's address, view:<id> for a plugin's pane,
   * or an unopened conversation id (chat:<id>). */
  terminal: string;
  /** The terminal's record; none for a plugin's pane. */
  record?: TerminalRecord;
  /** The plugin's pane, for one. */
  view?: L.PluginView;
  /** A conversation/agent without an open pane yet. */
  unopened?: { title: string; directory?: string; seq?: number; open: () => void; dismiss?: () => void };
  /** Optional plugin-supplied status fingerprint for dismissal tombstones. */
  fingerprint?: string;
  status: AgentStatus;
}

/** Statuses that represent an unread / attention-requesting indicator badge
 * (suppressed when a tab or workspace is muted). */
const isAttentionStatus = (s: AgentStatus | undefined): boolean => s === 'blocked' || s === 'done';

/** Terminals with an agent (or a status their program reports) that are
 * panes of their machine's layout (L.unplaced), the
 * plugins' panes with a status, and active/attention-needing plugin
 * conversations without an open pane on every ready machine followed, by how
 * much they need the user; terminals before panes, panes before unopened
 * chats within the same status. Offline/removed machines, muted panes'
 * unread/attention statuses (blocked, done), and client-dismissed items
 * matching their live fingerprint are omitted. */
export function attentionList(
  tm = useTerms.getState().machines,
  order = useStore.getState().order,
  machines = useStore.getState().machines,
): AttentionItem[] {
  const out: AttentionItem[] = [];
  const activeOrder = order.filter((m) => machines[m]?.status === 'ready');
  for (const m of activeOrder) {
    const mt = tm[m];
    if (mt?.backend && mt.backend.phase !== 'ready') continue;
    const layout = mt?.layout;
    for (const r of Object.values(mt?.terminals ?? {})) {
      const status = agentStatus(r);
      if (!isLive(r) || !status || (!agentOf(r) && status === 'idle')) continue;
      if (L.unplaced(layout, r.address)) continue;
      if (isAttentionStatus(status) && layout && L.paneMuted(layout, r.address)) continue;
      const item: AttentionItem = { m, terminal: r.address, record: r, status };
      const dismissed = isAttentionDismissed(item);
      if (isAttentionStatus(status) && dismissed) continue;
      out.push(item);
    }
  }
  for (const m of activeOrder) {
    const layout = tm[m]?.layout;
    for (const { key, view } of layout ? L.layoutViews(layout) : []) {
      const status = viewStatus(m, view);
      if (!status) continue;
      if (isAttentionStatus(status) && layout && L.paneMuted(layout, key)) continue;
      const fingerprint = viewFingerprint(m, view);
      const item: AttentionItem = { m, terminal: key, view, status, ...(fingerprint ? { fingerprint } : {}) };
      const dismissed = isAttentionDismissed(item);
      if (isAttentionStatus(status) && dismissed) continue;
      out.push(item);
    }
  }
  for (const m of activeOrder) {
    for (const u of viewUnopened(m)) {
      const item: AttentionItem = { m, terminal: u.id, unopened: u, status: u.status };
      const dismissed = isAttentionDismissed(item);
      if (isAttentionStatus(u.status) && dismissed) continue;
      out.push(item);
    }
  }
  return out.sort((a, b) => statusRank[b.status] - statusRank[a.status]);
}

/** Opens or focuses an item from the attention list using the provided
 * focusPane callback, explicitly acknowledging `done` alerts so already-focused
 * panes, detached windows, and watch-stream races never leave stale items stranded. */
export function focusAttentionWith(focusPane: (m: string, pane: string) => void, item: AttentionItem) {
  const canWrite = !useStore.getState().viewOnly;
  if (item.unopened) {
    item.unopened.open();
    if (canWrite && item.status === 'done') item.unopened.dismiss?.();
    return;
  }
  focusPane(item.m, item.terminal);
  if (canWrite && item.view && item.status === 'done') {
    viewSeen(item.m, item.view, { force: true });
  }
}

/** Dismisses a single attention item immediately: triggers backend seen
 * acknowledgement when possible (without opening unopened chats or stealing
 * focus) and always records a client-side tombstone so blocked, offline, or
 * view-only items vanish at once. */
export function dismissAttention(item: AttentionItem) {
  const canWrite = !useStore.getState().viewOnly;
  if (canWrite && item.status === 'done') {
    if (item.unopened) item.unopened.dismiss?.();
    else if (item.view) viewSeen(item.m, item.view, { force: true });
  }
  dismissAttentionItem(item);
}

/** How long a Clear all can be undone; the hub is told only afterwards. */
export const CLEAR_UNDO_MS = 8000;

/** Dismisses a batch of attention items (Inbox "Clear all", Delete on the
 * selected ones) in one step. They leave the list at once, and a toast
 * offers Undo: the hub is told they were seen only once the toast is gone
 * without it, so Undo brings back exactly what was there. */
export function dismissAllAttentionItems(items: readonly AttentionItem[]) {
  if (!items.length) return;
  const list = [...items];
  dismissAllAttention(list);
  const acknowledge = () => {
    if (useStore.getState().viewOnly) return;
    for (const item of list) {
      if (item.status !== 'done') continue;
      if (item.unopened) item.unopened.dismiss?.();
      else if (item.view) viewSeen(item.m, item.view, { force: true });
    }
  };
  let undone = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const id = undoToast(
    t(list.length === 1 ? 'sidebar.inbox.cleared' : 'sidebar.inbox.clearedN', { n: list.length }),
    () => {
      undone = true;
      clearTimeout(timer);
      restoreAttention(list);
    },
    { ttl: CLEAR_UNDO_MS },
  );
  // No toast (a page that shows none): nothing to wait for.
  if (id === undefined) return acknowledge();
  // The toast's time stops under the pointer: acknowledge when it is gone.
  const wait = () => {
    timer = setTimeout(() => {
      if (undone) return;
      if (useStore.getState().toasts.some((x) => x.id === id)) wait();
      else acknowledge();
    }, CLEAR_UNDO_MS);
  };
  wait();
}

/** What an attention item is called first: its agent, else its pane's
 * title (a terminal's; a plugin's pane's, a chat's). */
export function attentionName(i: AttentionItem): string {
  return (i.record && agentOf(i.record)) ?? i.unopened?.title ?? attentionTitle(i);
}

/** An attention item's pane's title. */
export function attentionTitle(i: AttentionItem): string {
  if (i.unopened) return i.unopened.title;
  return i.view ? describeView(i.m, i.view).title : terminalTitle(i.record, i.terminal);
}

/** The status of a pane: a terminal's agent's, a plugin's pane's. */
export function paneStatus(m: string, leaf: L.Leaf, records?: Record<string, TerminalRecord>): AgentStatus | undefined {
  if (L.isTerminalLeaf(leaf)) {
    const r = records ? records[leaf.terminal] : useTerms.getState().machines[m]?.terminals[leaf.terminal];
    return agentStatus(r);
  }
  return L.isPluginLeaf(leaf) ? viewStatus(m, leaf.view) : undefined;
}

/** The status a tab shows: the highest of its panes' (aggregate), suppressing
 * unread/attention statuses (blocked, done) when the tab or its workspace is
 * muted. */
export function tabStatus(m: string, tab: L.Tab, muted = false, records?: Record<string, TerminalRecord>): AgentStatus | undefined {
  const hideUnread = muted || !!tab.muted;
  return aggregate(
    L.leavesOf(tab.root).map((leaf) => {
      const s = paneStatus(m, leaf, records);
      return hideUnread && isAttentionStatus(s) ? undefined : s;
    }),
  );
}

/** The status a workspace shows: the highest of its tabs', suppressing
 * unread/attention statuses from muted tabs or when the workspace is muted. */
export function workspaceStatus(m: string, ws: L.Workspace, records?: Record<string, TerminalRecord>): AgentStatus | undefined {
  return aggregate(ws.tabs.map((tab) => tabStatus(m, tab, !!ws.muted, records)));
}
