// Whether the agent of a collaborating chat has its collaboration MCP
// server (docs/features/47-agent-collab.md, "Collaborating chats"): what
// the pages show beside the chat. An agent lists its servers' tools once,
// when it starts, through its node's relay (tools/list, relayed with the
// agent session it is for): a session whose agent runs and asked for them
// has the server (injected), one whose agent runs and did not within
// ATTACH_GRACE_MS has none (failed), and one whose agent does not run gets
// it at its next start (pending). The time of the request is kept with
// the session (collab_sessions.mcp_attached_at), so a hub that starts
// again knows the agents that run.
import { nodePrincipal, type CollabSession } from '../types.ts';
import type { CollabStore } from '../store.ts';

/** How long an agent that runs has to ask for its server's tools before
 * the server is told failed: longer than the server waits for its node and
 * hub (LIST_WAIT_MS of machine/mcp.ts) and than an agent takes to start
 * its servers. */
export const ATTACH_GRACE_MS = 30_000;

/** How long a request for the tools of a session the hub does not have yet
 * is remembered: a chat's agent may start, and ask, before the hub
 * registered the chat's session. */
const EARLY_MS = 120_000;
const MAX_EARLY = 256;

export const McpStatus = {
  /** The agent has the server's tools. */
  Injected: 'injected',
  /** The agent gets the server when it starts, or is starting. */
  Pending: 'pending',
  /** The agent runs without the server. */
  Failed: 'failed',
  /** Collaboration is off in the session's workspace: calls are refused. */
  Off: 'off',
} as const;
export type McpStatus = (typeof McpStatus)[keyof typeof McpStatus];

/** Why the server is in its state, as a code the pages say in words. */
export const McpReason = {
  /** The agent runs and did not ask for the tools in time. */
  NotAttached: 'not_attached',
  /** The agent started and has not asked yet. */
  Starting: 'agent_starting',
  /** The agent does not run. */
  NotRunning: 'agent_not_running',
  /** The hub has not read the machine's chats. */
  Unknown: 'state_unknown',
  /** The workspace's Collaboration MCP is off. */
  Disabled: 'collab_mcp_disabled',
} as const;

export interface McpLink {
  status: McpStatus;
  reason?: string;
  /** When the agent asked for the tools (injected). */
  at?: number;
}

export interface McpLinksOptions {
  store: CollabStore;
  now: () => number;
  isWorkspaceMcpEnabled: (nodeId: string, workspaceId: string) => boolean;
  /** A session's link may have changed: the pages are told its view. */
  onChange: (sessionId: string) => void;
  graceMs?: number;
}

export class McpLinks {
  /** Since when the hub knows each session's agent to run. */
  private readonly since = new Map<string, number>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Requests for the tools of sessions not registered yet, by node and
   * session. */
  private readonly early = new Map<string, number>();
  private readonly grace: number;
  private readonly o: McpLinksOptions;

  constructor(o: McpLinksOptions) {
    this.o = o;
    this.grace = o.graceMs ?? ATTACH_GRACE_MS;
  }

  /** The agent of a session of node nodeId asked the hub for its tools, or
   * called one: it has its server. True when the hub has the session. */
  seen(nodeId: string, sessionId: string): boolean {
    const s = this.o.store.getSession(sessionId);
    if (!s || s.status === 'closed') {
      if (!s) this.remember(nodeId, sessionId);
      return false;
    }
    if (s.nodeId !== nodeId || this.o.store.sessionPrincipal(sessionId) !== nodePrincipal(nodeId)) return false;
    if (this.o.store.mcpAttachedAt(sessionId) === 0) this.attach(sessionId);
    return true;
  }

  private attach(sessionId: string): void {
    this.o.store.setMcpAttachedAt(sessionId, this.o.now());
    this.disarm(sessionId);
    this.o.onChange(sessionId);
  }

  private remember(nodeId: string, sessionId: string): void {
    const now = this.o.now();
    for (const [k, at] of this.early) if (now - at > EARLY_MS) this.early.delete(k);
    if (this.early.size >= MAX_EARLY) this.early.delete(this.early.keys().next().value!);
    this.early.set(`${nodeId}\0${sessionId}`, now);
  }

  /** A chat's session was registered: a request for its tools that came
   * before counts. */
  registered(s: Pick<CollabSession, 'sessionId' | 'nodeId'>): void {
    const k = `${s.nodeId}\0${s.sessionId}`;
    const at = this.early.get(k);
    if (at === undefined) return;
    this.early.delete(k);
    if (this.o.now() - at <= EARLY_MS && this.o.store.mcpAttachedAt(s.sessionId) === 0) this.o.store.setMcpAttachedAt(s.sessionId, at);
  }

  /** The chat of session s was told to run or not: an agent that stopped
   * has its server no more, and one that runs without it is told failed
   * once the grace passed. */
  state(s: Pick<CollabSession, 'sessionId'>, running: boolean): void {
    const id = s.sessionId;
    if (!running) {
      this.since.delete(id);
      this.disarm(id);
      if (this.o.store.mcpAttachedAt(id) !== 0) this.o.store.setMcpAttachedAt(id, 0);
      return;
    }
    if (!this.since.has(id)) this.since.set(id, this.o.now());
    if (this.o.store.mcpAttachedAt(id) !== 0 || this.timers.has(id)) return;
    const left = Math.max(0, this.since.get(id)! + this.grace - this.o.now());
    const timer = setTimeout(() => {
      this.timers.delete(id);
      this.o.onChange(id);
    }, left + 1);
    timer.unref?.();
    this.timers.set(id, timer);
  }

  private disarm(sessionId: string): void {
    const t = this.timers.get(sessionId);
    if (t !== undefined) clearTimeout(t);
    this.timers.delete(sessionId);
  }

  /** The link of a chat's session whose chat is in state (running: its
   * agent runs). */
  view(s: CollabSession, state: string, running: boolean): McpLink {
    if (!this.o.isWorkspaceMcpEnabled(s.nodeId, s.workspaceId)) return { status: McpStatus.Off, reason: McpReason.Disabled };
    if (state === 'unknown') return { status: McpStatus.Pending, reason: McpReason.Unknown };
    if (!running) return { status: McpStatus.Pending, reason: McpReason.NotRunning };
    const at = this.o.store.mcpAttachedAt(s.sessionId);
    if (at !== 0) return { status: McpStatus.Injected, at };
    const since = this.since.get(s.sessionId);
    if (since !== undefined && this.o.now() - since >= this.grace) return { status: McpStatus.Failed, reason: McpReason.NotAttached };
    return { status: McpStatus.Pending, reason: McpReason.Starting };
  }

  forget(sessionId: string): void {
    this.since.delete(sessionId);
    this.disarm(sessionId);
  }

  dispose(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}
