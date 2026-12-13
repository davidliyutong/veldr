// What the page says of a chat's collaboration MCP server and of what its
// agent reaches through it (docs/features/47-agent-collab.md, "Whether an
// agent has its server"): the hub's link of the chat's session, as a state
// of ui/status.ts with its reason in words, and the agents and terminals of
// the chat's workspace, which are what the server's list_agent and
// list_terminal answer with no workspace named. No React.
import { hasMessage, t } from '../../i18n';
import * as L from '../../workbench/layout';
import type { Status } from '../../ui/status';
import type { CollabMcpLink, CollabSession, CollabWorkspace } from './api';

/** A chat's link as the page shows it: the hub's states, and `none` for a
 * chat that is no agent session in a workspace whose Collaboration MCP is
 * on (it was made before the switch was). */
export type McpShown = CollabMcpLink['status'] | 'none';

export interface ShownLink {
  status: McpShown;
  reason?: string;
  at?: number;
}

/** What each state means to the user: a server the agent has is ready, one
 * it gets at its start is under way, one it runs without failed; a switch
 * that is off and a chat that never collaborated are facts. */
export const MCP_STATUS: Record<McpShown, Status> = {
  injected: 'ready',
  pending: 'busy',
  failed: 'error',
  off: 'off',
  none: 'unavailable',
};

/** The reason of a chat that is no agent session. */
export const NOT_REGISTERED = 'not_registered';

/** The link of chat on machine m, shown in workspace (its layout's id), or
 * undefined when collaboration has nothing to say of it: no session and no
 * workspace with the switch on. */
export function shownLink(
  sessions: readonly CollabSession[],
  workspaces: readonly CollabWorkspace[],
  m: string,
  chat: string,
  workspace: string | undefined,
): ShownLink | undefined {
  const s = sessions.find((x) => x.sessionId === chat && x.nodeId === m);
  if (s?.mcp) return s.mcp;
  if (s) return undefined;
  const on = !!workspace && workspaces.some((w) => w.nodeId === m && w.workspaceId === workspace && w.mcpEnabled);
  return on ? { status: 'none', reason: NOT_REGISTERED } : undefined;
}

/** A state in words. */
export const linkText = (status: McpShown): string => t(`collab.mcp.status.${status}`);

/** Why, and what to do next, in words; '' for a reason of a newer hub. */
export function reasonText(link: ShownLink): string {
  const k = `collab.mcp.reason.${link.reason ?? link.status}`;
  return hasMessage(k) ? t(k) : '';
}

/** The other agents of a session's workspace: whom its agent may message. */
export function reachableAgents(sessions: readonly CollabSession[], m: string, workspace: string, self?: string): CollabSession[] {
  return sessions
    .filter((s) => s.nodeId === m && s.workspaceId === workspace && s.sessionId !== self)
    .sort((a, b) => a.createdAt - b.createdAt);
}

/** The terminals of a workspace of a layout, in the order of its tabs: each
 * by its pane's key (its address). */
export function workspaceTerminals(layout: L.Layout | undefined, workspace: string): string[] {
  const ws = layout?.workspaces.find((w) => w.id === workspace);
  if (!ws) return [];
  return ws.tabs.flatMap((tab) => L.leavesOf(tab.root).flatMap((leaf) => (L.isTerminalLeaf(leaf) ? [leaf.terminal] : [])));
}

/** The workspace (its id) of a layout that shows pane. */
export function workspaceOfPane(layout: L.Layout | undefined, pane: string): string | undefined {
  const at = layout ? L.locate(layout, pane) : null;
  return at ? layout!.workspaces[at.workspace]?.id : undefined;
}
