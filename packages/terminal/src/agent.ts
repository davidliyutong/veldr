import { statusOf, type TerminalRecord } from './protocol';
import { agentKind, isSessionId, isSessionIdFor } from '@workspace/client-core/agents';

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

/** Session sources from the agent's own process (agentproto's
 * EXACT_SESSION_SOURCES): used without a word. */
export const EXACT_SESSION_SOURCES: ReadonlySet<string> = new Set(['argv', 'pid', 'fd', 'hook']);

/** Session sources of a confident heuristic (the only session of the
 * directory made since the process started; the most recently active of
 * those the process holds open) and of the user's own choice: used, and
 * open to a correction (components/terminalPreview/SessionPicker.tsx). */
export const CORRECTABLE_SESSION_SOURCES: ReadonlySet<string> = new Set(['start', 'recent', 'user']);

/** Session sources that identify the terminal's session: never a guess. */
export const UNAMBIGUOUS_SESSION_SOURCES: ReadonlySet<string> = new Set([...EXACT_SESSION_SOURCES, ...CORRECTABLE_SESSION_SOURCES]);

/** The session of the agent detected in a terminal, and how the machine
 * found it (agentproto's session sources: argv, pid, fd, start, hook,
 * guess); undefined when none is known or the id is not a session id. */
export function agentSession(r: TerminalRecord | undefined): { id: string; source: string } | undefined {
  const id = r?.agent_session;
  if (!isSessionId(id)) return undefined;
  const source = r?.agent_session_source;
  return { id, source: typeof source === 'string' ? source : '' };
}

/** Like agentSession, also accepting agent-specific native IDs (e.g. OpenCode `ses_*`). */
export function agentSessionFor(r: TerminalRecord | undefined): { id: string; source: string } | undefined {
  const kind = agentOf(r);
  const id = r?.agent_session;
  if (!isSessionIdFor(kind, id)) return undefined;
  const source = r?.agent_session_source;
  return { id, source: typeof source === 'string' ? source : '' };
}

/** True when the terminal's session is explicitly ambiguous (multiple competing
 * sessions or peer terminals in the same cwd without PID/argv/FD disambiguation). */
export function isAmbiguousSession(r: TerminalRecord | undefined): boolean {
  if (!r) return false;
  if (r.agent_session_status === 'ambiguous') return true;
  if (r.agent_session_source === 'guess') return true;
  return false;
}

/** True when the user said none of the sessions offered is the terminal's
 * (the machine reports it until the agent's process ends). */
export function isDeclinedSession(r: TerminalRecord | undefined): boolean {
  return r?.agent_session_status === 'declined';
}

/** True when the terminal's session came from a heuristic or the user's
 * choice, which the user may correct. */
export function isCorrectableSession(r: TerminalRecord | undefined): boolean {
  return typeof r?.agent_session_source === 'string' && CORRECTABLE_SESSION_SOURCES.has(r.agent_session_source);
}

/** Returns `{ kind, session, source }` ONLY when the terminal runs a transcript-capable
 * agent whose session was unambiguously identified (never on guess or ambiguous). */
export function confirmedAgentSession(r: TerminalRecord | undefined): { kind: string; session: string; source: string } | undefined {
  const kind = agentOf(r);
  if (!kind || !agentKind(kind)?.transcript || isAmbiguousSession(r)) return undefined;
  const sess = agentSessionFor(r);
  if (!sess || !UNAMBIGUOUS_SESSION_SOURCES.has(sess.source)) return undefined;
  return { kind, session: sess.id, source: sess.source };
}

/** What a terminal's agent is doing: the detected state, else what the
 * program reported itself (OSC 7501). */
export function agentStatus(r: TerminalRecord | undefined): AgentStatus | undefined {
  if (!r) return undefined;
  const s = typeof r.agent_status === 'string' ? r.agent_status : statusOf(r);
  return s && statuses.has(s) ? (s as AgentStatus) : s === 'error' ? 'blocked' : undefined;
}
