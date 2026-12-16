// The kinds of coding agents (backend/shared/agents/kinds.ts), as the hub's registry
// gives them to the UI (spec/generated/session.json, key "agents"):
// how each starts, continues a directory's latest conversation or resumes
// a session, the AI usage provider of its subscription (and whether its
// rate limits are read), the format of its transcripts, and the adapter
// the chat host runs it through headless with its permission modes. It is
// the UI's one list of the agents: the chats', the AI providers' and the
// usage plugin's lists derive from it.
// Layout resume requests use UUIDs. A copied command can also use a
// kind-specific native session id validated by isSessionIdFor.
import registry from '../../../spec/generated/session.json';
import { isSessionId } from './sessionId';

/** Whether s is a session id as the agents write them: a lower-case UUID
 * (agentkinds.ValidSessionID), the only kind of value of a layout leaf's
 * session. */
export { isSessionId };

/** OpenCode's native SQLite session id format (`ses_<id>`). */
export const OPENCODE_SESSION_ID = /^ses_[A-Za-z0-9_-]{4,128}$/;

/** Whether s is a valid session id for the given agent kind (UUID for all
 * agents, plus `ses_*` for OpenCode). */
export function isSessionIdFor(kind: string | undefined, s: unknown): s is string {
  if (isSessionId(s)) return true;
  return kind === 'opencode' && typeof s === 'string' && OPENCODE_SESSION_ID.test(s);
}

export interface AgentKind {
  /** The detector's id ("claude"). */
  id: string;
  /** The agent's name for people ("Claude Code"). */
  title: string;
  /** The AI usage plugin's provider of its subscription. */
  usageProvider?: string;
  /** The AI usage plugin reads its subscription's rate limits (the status
   * bar's choices); absent when it reads only its spend. */
  usageLimits?: boolean;
  /** The argv that starts it; none for an agent the UI does not start. */
  start?: string[];
  /** Appended to start to start it with a session id the caller chose
   * ("{id}"). */
  newSession?: string[];
  /** The command line, as tokens, that continues the directory's latest
   * conversation. */
  continueLatest?: string[];
  /** The command line, as tokens, that resumes a session by its id ("{id}"). */
  resumeById?: string[];
  /** The format of its transcripts, which the machines read; none when
   * they are not read. */
  transcript?: string;
  /** How the chat host runs it headless: its adapter, the permission modes
   * a chat with it can start in and, when the hub's AI assistant runs it
   * one-shot, the isolation tier of those runs; none for an agent without
   * chats. Its command stays on the machine's side. */
  chat?: { adapter: ChatAdapter; modes?: string[]; isolation?: OneShotIsolation; privateSessions?: true };
}

/** How isolated the hub's AI assistant runs an agent one-shot
 * (agentkinds.OneShotIsolation): its own flags turn off tools, MCP, hooks
 * and persistence (strict); a temporary home with a copy of its credentials
 * (ephemeral_home); or the user's own home and sign-in, run only once the
 * user opts in (opt_in, Antigravity). */
export type OneShotIsolation = 'strict' | 'ephemeral_home' | 'opt_in';

/** The chat host's adapters (agentkinds.Adapters): Claude Code's SDK
 * protocol, Codex's app-server, the Agent Client Protocol and Pi RPC. */
export const CHAT_ADAPTERS = ['claude', 'codex', 'acp', 'pi'] as const;
export type ChatAdapter = (typeof CHAT_ADAPTERS)[number];

/** Stands for a session id in a command line's tokens. */
export const PLACEHOLDER = '{id}';

/** Every kind, in the order the UI offers them. */
export const AGENT_KINDS: readonly AgentKind[] = registry.agents as AgentKind[];

const byId = new Map(AGENT_KINDS.map((k) => [k.id, k]));

/** The kind of a detector's id. */
export function agentKind(id: string | undefined): AgentKind | undefined {
  return id === undefined ? undefined : byId.get(id);
}

/** The adapter the chat host runs the agent through; undefined for an
 * agent without chats (or one of an adapter this version does not know). */
export function chatAdapter(id: string | undefined): ChatAdapter | undefined {
  const a = agentKind(id)?.chat?.adapter;
  return a && (CHAT_ADAPTERS as readonly string[]).includes(a) ? a : undefined;
}

/** Only public native sessions can move between a terminal and a chat. */
export function sharesTerminalSessions(id: string | undefined): boolean {
  return !!chatAdapter(id) && !agentKind(id)?.chat?.privateSessions;
}

/** The kinds the chat host runs, in the order the UI offers them. */
export function chatKinds(): AgentKind[] {
  return AGENT_KINDS.filter((k) => chatAdapter(k.id) !== undefined);
}

/** The isolation tier of the AI assistant's one-shot runs of the agent;
 * undefined for an agent it does not run. */
export function oneShotIsolation(id: string | undefined): OneShotIsolation | undefined {
  return agentKind(id)?.chat?.isolation;
}

/** The AI usage plugin's provider of the agent's subscription. */
export function usageProvider(id: string | undefined): string | undefined {
  return agentKind(id)?.usageProvider || undefined;
}

/** Tokens with each placeholder replaced by session; undefined when they
 * hold one and session is not a session id. */
function fill(tokens: readonly string[], session: string | undefined, kind?: string): string[] | undefined {
  const out: string[] = [];
  for (const tok of tokens) {
    if (!tok.includes(PLACEHOLDER)) out.push(tok);
    else if (isSessionIdFor(kind, session)) out.push(tok.split(PLACEHOLDER).join(session));
    else return undefined;
  }
  return out;
}

/** The argv that resumes a session of an agent kind by its id (the
 * kind's resumeById with the session in place of "{id}"); undefined when
 * the kind resumes none by its id or session is not a session id. */
export function resumeArgv(kind: string | undefined, session: string | undefined): string[] | undefined {
  const tokens = agentKind(kind)?.resumeById;
  if (!tokens?.length || !isSessionId(session)) return undefined;
  return fill(tokens, session, kind);
}

/** The command line, as typed into a shell, that brings the agent's
 * conversation back: the session's by its id when session is a session id
 * and the agent resumes by id, else the directory's latest; undefined when
 * the agent has neither. */
export function resumeCommand(id: string | undefined, session?: string): string | undefined {
  const k = agentKind(id);
  if (!k) return undefined;
  const byId = k.resumeById?.length && isSessionIdFor(id, session) ? fill(k.resumeById, session, id) : undefined;
  const tokens = byId ?? (k.continueLatest?.length ? fill(k.continueLatest, undefined, id) : undefined);
  return tokens?.join(' ');
}

/** The argv that starts the agent: with session when it is a session id
 * and the agent takes one (newSession); undefined for an agent the UI does
 * not start. */
export function startArgv(id: string | undefined, session?: string): string[] | undefined {
  const k = agentKind(id);
  if (!k?.start?.length) return undefined;
  const extra = k.newSession?.length && isSessionId(session) ? fill(k.newSession, session) : undefined;
  return [...k.start, ...(extra ?? [])];
}
