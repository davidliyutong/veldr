// Attention queue queries, status aggregation, and dismissal helpers.

import * as L from '../core/layout';
import { captureWrite } from '../state/writeContext';
import { capturePluginAction, describeView, viewFingerprint, viewSeen, viewStatus, viewUnopened } from '../plugin-host/registry';
import {
  attentionFingerprint,
  attentionKey,
  dismissAllAttention,
  dismissAttentionItem,
  isAttentionDismissed,
  restoreAttention,
} from '../state/dismissedAttention';
import { t } from '../i18n';
import { undoToast } from '@workspace/ui/toast';
import { isLive, type TerminalRecord } from '@workspace/terminal/protocol';
import { useTerms } from '../state/terms';
import { useStore } from '../state/store';
import { aggregate, agentOf, agentStatus, statusRank, terminalTitle, type AgentStatus } from '../lib/machine';

type Unopened = ReturnType<typeof viewUnopened>[number];
export type AttentionItem = { m: string; terminal: string; status: AgentStatus } & (
  | { kind: 'terminal'; record: TerminalRecord; view?: never; unopened?: never; fingerprint?: never }
  | { kind: 'pane'; record?: never; view: L.PluginView; unopened?: never; fingerprint?: string }
  | { kind: 'unopened'; record?: never; view?: never; unopened: Unopened; fingerprint?: never }
);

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
export function attentionList({
  tm = useTerms.getState().machines,
  order = useStore.getState().order,
  machines = useStore.getState().machines,
  includeDismissed = false,
} = {}): AttentionItem[] {
  const out: AttentionItem[] = [];
  function add(item: AttentionItem) {
    if (!includeDismissed && isAttentionDismissed(item) && isAttentionStatus(item.status)) return;
    out.push(item);
  }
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
      add({ kind: 'terminal', m, terminal: r.address, record: r, status });
    }
  }
  for (const m of activeOrder) {
    const layout = tm[m]?.layout;
    for (const { key, view } of layout ? L.layoutViews(layout) : []) {
      const status = viewStatus(m, view);
      if (!status) continue;
      if (isAttentionStatus(status) && layout && L.paneMuted(layout, key)) continue;
      const fingerprint = viewFingerprint(m, view);
      add({ kind: 'pane', m, terminal: key, view, status, fingerprint });
    }
  }
  for (const m of activeOrder) {
    for (const u of viewUnopened(m)) {
      add({ kind: 'unopened', m, terminal: u.id, unopened: u, status: u.status });
    }
  }
  const kindRank: Record<AttentionItem['kind'], number> = { terminal: 0, pane: 1, unopened: 2 };
  const machineRank = new Map(activeOrder.map((id, i) => [id, i]));
  return out.sort((a, b) => {
    const byStatus = statusRank[b.status] - statusRank[a.status];
    if (byStatus !== 0) return byStatus;
    const byKind = kindRank[a.kind] - kindRank[b.kind];
    if (byKind !== 0) return byKind;
    const byMachine = (machineRank.get(a.m) ?? 0) - (machineRank.get(b.m) ?? 0);
    if (byMachine !== 0) return byMachine;
    if (a.kind === 'terminal' && b.kind === 'terminal') {
      const ca = typeof a.record.created_ms === 'number' ? a.record.created_ms : 0;
      const cb = typeof b.record.created_ms === 'number' ? b.record.created_ms : 0;
      if (ca !== cb) return ca - cb;
      return a.terminal < b.terminal ? -1 : a.terminal > b.terminal ? 1 : 0;
    }
    return 0;
  });
}

// A menu and a pending Undo may both outlive the alert they describe.
// Resolve callbacks from the live owner, without expiring newer dismissals.
function matching(items: readonly AttentionItem[], includeDismissed = false) {
  if (!items.length) return [];
  const expected = new Map(items.map((i) => [attentionKey(i.m, i.terminal), attentionFingerprint(i)]));
  return attentionList({ includeDismissed }).filter((i) => expected.get(attentionKey(i.m, i.terminal)) === attentionFingerprint(i));
}

function acknowledge(item: AttentionItem) {
  if (item.status !== 'done') return;
  if (item.unopened) item.unopened.dismiss?.();
  else if (item.view) viewSeen(item.m, item.view, { force: true });
}

/** Opens or focuses an item from the attention list using the provided
 * focusPane callback, explicitly acknowledging `done` alerts so already-focused
 * panes, detached windows, and watch-stream races never leave stale items stranded. */
export function focusAttentionWith(focusPane: (m: string, pane: string) => void, item: AttentionItem) {
  const [live] = matching([item]);
  if (!live) return;
  if (live.unopened) live.unopened.open();
  else focusPane(live.m, live.terminal);
  acknowledge(live);
}

export function dismissAttention(item: AttentionItem) {
  const [live] = matching([item]);
  if (!live) return;
  dismissAttentionItem(live);
  acknowledge(live);
}

/** Dismisses a batch of attention items (Inbox "Clear all", Delete on the
 * selected ones) in one step. They leave the list at once, and a toast
 * offers Undo. Only alerts still current when that offer expires can be
 * acknowledged, even if the view now shows another completed turn. */
export function dismissAllAttentionItems(items: readonly AttentionItem[]) {
  const list = matching(items);
  if (!list.length) return;
  const writable = captureWrite();
  const pending = list.flatMap((item) => {
    const plugin = item.view?.plugin ?? item.unopened?.plugin;
    if (!plugin || item.status !== 'done' || !writable()) return [];
    const current = capturePluginAction(item.m, plugin);
    return current ? [{ item, current }] : [];
  });
  dismissAllAttention(list);
  undoToast(t(list.length === 1 ? 'sidebar.inbox.cleared' : 'sidebar.inbox.clearedN', { n: list.length }), () => restoreAttention(list), {
    onExpire() {
      if (!pending.length || !writable()) return;
      const remaining = pending.filter((p) => p.current()).map((p) => p.item);
      for (const item of matching(remaining, true)) acknowledge(item);
    },
  });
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
