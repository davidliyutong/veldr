import { statusOf, type TerminalRecord } from './protocol';
import { sessionBinding, type SessionBinding } from '@workspace/hub-contract/terminal';
import { agentKind } from '@workspace/client-core/agents';

/** What a coding agent in a terminal is doing (docs/features/25-agent-detection.md). */
export type AgentStatus = 'idle' | 'working' | 'blocked' | 'done' | 'unknown';

// Status priority for aggregation and attention ordering, of terminals'
// agents and plugins' panes (plugins/api.ts ViewStatusDef) alike.
export const statusRank: Record<AgentStatus, number> = { blocked: 4, done: 3, working: 2, idle: 1, unknown: 0 };

const statuses = new Set<string>(Object.keys(statusRank));

/** The agent detected in a terminal, if any. */
export function agentOf(r: TerminalRecord | undefined): string | undefined {
  return typeof r?.agent === 'string' && r.agent ? r.agent : undefined;
}

export function agentBinding(r: TerminalRecord | undefined): SessionBinding {
  const kind = agentOf(r);
  return agentKind(kind)?.transcript
    ? sessionBinding(kind, r?.agent_session, r?.agent_session_source, r?.agent_session_status)
    : { state: 'unknown' };
}

export function isAmbiguousSession(r: TerminalRecord | undefined): boolean {
  const { state } = agentBinding(r);
  return state === 'ambiguous' || state === 'suggested';
}

export function isDeclinedSession(r: TerminalRecord | undefined): boolean {
  return agentBinding(r).state === 'declined';
}

export function confirmedAgentSession(r: TerminalRecord | undefined) {
  const binding = agentBinding(r);
  if (binding.state !== 'confirmed') return undefined;
  return { kind: binding.ref.kind, session: binding.ref.id, source: binding.source };
}

/** What a terminal's agent is doing: the detected state, else what the
 * program reported itself (OSC 7501). */
export function agentStatus(r: TerminalRecord | undefined): AgentStatus | undefined {
  if (!r) return undefined;
  const s = typeof r.agent_status === 'string' ? r.agent_status : statusOf(r);
  return s && statuses.has(s) ? (s as AgentStatus) : s === 'error' ? 'blocked' : undefined;
}
