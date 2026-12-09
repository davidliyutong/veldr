// What the hub tells of an agent session (list_agent, the pages' Agents
// view): a chat's session (registered by its machine's node) has its chat's
// state as the machine last told it, its nickname (the chat's title) and
// the agent that started it; another client's session the state that
// client registered. Agent sessions whose chat is no more end
// (CollabService.chatStates), so none stays listed after its chat.
import { nodePrincipal, type CollabSession } from '../types.ts';
import type { McpLink } from './mcplink.ts';
import type { ServiceContext } from './types.ts';

/** Chat states whose agent process runs. */
export const RUNNING_STATES: ReadonlySet<string> = new Set(['starting', 'idle', 'working', 'waiting']);
/** States of an agent that ended: its chat closed (stop_agent, the user),
 * archived, or no longer kept by the machine. list_agent leaves them out
 * unless asked (includeEnded). */
export const ENDED_STATES: ReadonlySet<string> = new Set(['closed', 'archived', 'gone']);

export interface AgentView extends CollabSession {
  /** The chat's state ('unknown' while its machine's chats are not read). */
  state: string;
  running: boolean;
  /** The chat's title, given as the agent's nickname (start_agent) or by the user. */
  nickname?: string;
  /** The session of the agent that started it (start_agent, handoff). */
  startedBy?: string;
  /** A chat's session: its chat can be shown, stopped and deleted. */
  chat?: true;
  /** A chat's session: whether its agent has its collaboration server. */
  mcp?: McpLink;
}

/** Whether session s is a chat's (its node registered it). */
export function isChatSession(ctx: Pick<ServiceContext, 'store'>, s: Pick<CollabSession, 'sessionId' | 'nodeId'>): boolean {
  return ctx.store.sessionPrincipal(s.sessionId) === nodePrincipal(s.nodeId);
}

export function agentView(ctx: Pick<ServiceContext, 'store' | 'chats' | 'mcp'>, s: CollabSession): AgentView {
  const chat = isChatSession(ctx, s);
  const live = chat ? ctx.chats?.agentState(s.nodeId, s.sessionId) : undefined;
  const state = !chat ? s.status : live ? (live.archived ? 'archived' : live.state) : 'unknown';
  const by = ctx.store.getObject(s.sessionId)?.createdBySession;
  const running = RUNNING_STATES.has(state);
  return {
    ...s,
    state,
    running,
    ...(live?.title ? { nickname: live.title } : {}),
    ...(by && by !== s.sessionId ? { startedBy: by } : {}),
    ...(chat ? { chat: true as const } : {}),
    ...(chat && !ENDED_STATES.has(state) ? { mcp: ctx.mcp.view(s, state, running) } : {}),
  };
}
