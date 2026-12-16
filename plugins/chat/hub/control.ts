// Hub-internal programmatic API over machines' chats (used by host bridges
// such as Agent Collaboration, docs/features/47-agent-collab.md), so callers
// outside features/chat never touch ChatSwitchboard, chatproto ops, Watch
// snapshots, or chat Timing constants directly.
import * as chat from '../../../backend/shared/proto/chatproto/index.ts';
import { Fail } from '../../../backend/kernel/fail.ts';
import type { ChatSwitchboard } from './switchboard.ts';

/** Summary of a chat's live state as tracked by the chat feature. */
export interface ChatAgentState {
  readonly id: string;
  /** chatproto State ('starting' | 'idle' | 'working' | 'waiting' | 'sleeping'
   * | 'failed' | 'closed'), or 'gone' when deleted or absent from a known machine. */
  readonly state: string;
  readonly title?: string;
  readonly archived?: boolean;
}

export interface CreateCollabChatOptions {
  readonly machine: string;
  readonly kind: string;
  readonly cwd: string;
  readonly workspaceId?: string;
  readonly title?: string;
  readonly signal?: AbortSignal;
}

export interface StopManagedChatsOptions {
  readonly machine: string;
  /** When set, stop only live managed chats belonging to this workspace. */
  readonly workspaceId?: string;
  /** When set (and workspaceId is omitted), skip live managed chats whose
   * workspaceId is in this list (e.g. explicitly-enabled workspaces when the
   * global default flips OFF). */
  readonly excludeWorkspaces?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface PromptChatOptions {
  readonly machine: string;
  readonly chatId: string;
  readonly clientId: string;
  readonly text: string;
  readonly delivery?: 'queue' | 'steer' | 'interrupt';
  readonly until?: 'acked' | 'taken' | 'turnEnded';
  readonly onTaken?: () => void;
  readonly signal?: AbortSignal;
}

/** Programmatic chat operations owned by features/chat. */
export interface ChatControl {
  /** Creates a collaborating chat on machine, provisioning Claude's Agent SDK first when needed. */
  createCollabChat(opts: CreateCollabChatOptions): Promise<{ chatId: string }>;
  /** Sends a hub-originated prompt to chatId, waiting until acked, taken, or turnEnded. */
  prompt(opts: PromptChatOptions): Promise<void>;
  /** Ends the chat's running agent process while keeping the chat and its log. */
  close(machine: string, chatId: string, signal?: AbortSignal): Promise<void>;
  /** Deletes the chat and its log, stopping its agent first. */
  delete(machine: string, chatId: string, signal?: AbortSignal): Promise<void>;
  /** Stops running chat processes on machine that were started with Managed Config
   * (scoped to workspaceId when given, or all non-excluded workspaces otherwise),
   * so the next prompt re-compiles without stale managed MCP/rules/skills. */
  stopManagedChats(opts: StopManagedChatsOptions): Promise<string[]>;
  /** Last known state of chatId on machine; undefined when machine has no snapshot yet. */
  stateOf(machine: string, chatId: string): Omit<ChatAgentState, 'id'> | undefined;
  /** Subscribes to live chat state broadcasts projected to ChatAgentState. */
  onStates(fn: (machine: string, states: readonly ChatAgentState[], o: { full: boolean; stale: boolean }) => void): () => void;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const within = (ms: number, signal?: AbortSignal) =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

const projectState = (s: chat.ChatState): ChatAgentState => ({
  id: s.id,
  state: s.state,
  ...(s.title ? { title: s.title } : {}),
  ...(s.archived ? { archived: true } : {}),
});

export function createChatControl(
  getBoard: () => ChatSwitchboard | undefined,
  onRawStates: (fn: (m: string, states: readonly chat.ChatState[], o: { full: boolean; stale: boolean }) => void) => () => void,
): ChatControl {
  const requireBoard = (): ChatSwitchboard => {
    const b = getBoard();
    if (!b) throw new Fail('chat_unavailable', 503, 'chat switchboard unavailable');
    return b;
  };

  return {
    async createCollabChat(opts) {
      const b = requireBoard();
      // A Claude Code chat runs on Anthropic's Agent SDK, which the machine
      // gets first, as for a chat the user starts.
      await b.ensureSdk(opts.machine, opts.kind, within(b.o.timing.sdkMs, opts.signal), { retry: true });
      const managed = b.managedFor(opts.machine, opts.workspaceId);
      const res = await b.request(
        opts.machine,
        {
          op: chat.Op.New,
          kind: opts.kind,
          cwd: opts.cwd,
          collab: true,
          ...(opts.workspaceId ? { workspaceId: opts.workspaceId } : {}),
          managed,
          ...(opts.title ? { title: opts.title } : {}),
        },
        { start: true, agent: true, signal: within(b.o.timing.shortMs, opts.signal) },
      );
      const created = isObject(res.chat) && typeof res.chat.id === 'string' ? res.chat.id : '';
      if (!created) throw new Fail('start_agent_failed', 502, 'chat host returned no chat id');
      return { chatId: created };
    },

    async prompt(opts) {
      const b = requireBoard();
      // A wait for the agent to take it, or for the turn's end, lasts as long
      // as that (ended by the caller's signal); an ack has a time limit.
      const until = opts.until ?? 'acked';
      const signal = until !== 'acked' ? (opts.signal ?? new AbortController().signal) : within(b.o.timing.promptAckMs, opts.signal);
      await b.prompt(opts.machine, opts.chatId, {
        text: opts.text,
        clientId: opts.clientId,
        ...(opts.delivery ? { delivery: opts.delivery } : {}),
        until,
        ...(opts.onTaken ? { onTaken: opts.onTaken } : {}),
        signal,
      });
    },

    async close(machine, chatId, signal) {
      const b = requireBoard();
      await b.request(
        machine,
        { op: chat.Op.Close, chat: chatId },
        { start: true, agent: false, signal: within(b.o.timing.shortMs, signal) },
      );
    },

    async delete(machine, chatId, signal) {
      const b = requireBoard();
      await b.request(
        machine,
        { op: chat.Op.Delete, chat: chatId },
        { start: true, agent: false, signal: within(b.o.timing.shortMs, signal) },
      );
    },

    async stopManagedChats(opts) {
      const b = getBoard();
      if (!b || !b.isReady(opts.machine)) return [];
      const exclude = new Set(opts.excludeWorkspaces ?? []);
      const matches = (ws: string | undefined, managedVersion: string | undefined): boolean => {
        if (!managedVersion) return false;
        if (opts.workspaceId !== undefined) return ws === opts.workspaceId;
        if (ws && exclude.has(ws)) return false;
        return true;
      };
      const LIVE = new Set<string>([chat.State.Starting, chat.State.Idle, chat.State.Working, chat.State.Waiting]);
      const targets = new Set<string>();
      const snap = b.watch.snapshot().machines[opts.machine];
      if (snap) {
        for (const st of snap.states) {
          if (LIVE.has(st.state) && matches(st.workspaceId, st.managedVersion)) targets.add(st.id);
        }
      }
      // Also query live sessions directly from the host when running, so newly
      // created chats or environments without an active watch are still stopped.
      try {
        const res = await b.request(
          opts.machine,
          { op: chat.Op.HostStatus },
          { start: false, agent: false, signal: within(b.o.timing.shortMs, opts.signal) },
        );
        const sessions = (res.hostStatus as { sessions?: readonly chat.HostSessionInfo[] } | undefined)?.sessions ?? [];
        for (const s of sessions) {
          if (LIVE.has(s.state) && matches(s.workspaceId, s.managedVersion)) targets.add(s.chat);
        }
      } catch {
        // Host not running or offline: nothing live to stop beyond watch targets.
      }
      const stopped: string[] = [];
      await Promise.all(
        [...targets].map(async (chatId) => {
          try {
            await b.request(
              opts.machine,
              { op: chat.Op.Close, chat: chatId },
              { start: false, agent: false, signal: within(b.o.timing.shortMs, opts.signal) },
            );
            stopped.push(chatId);
          } catch {
            // Best-effort: chat may already have closed or host exited.
          }
        }),
      );
      return stopped;
    },

    onStates(fn) {
      return onRawStates((m, states, o) => fn(m, states.map(projectState), o));
    },

    stateOf(machine, chatId) {
      const known = getBoard()?.watch.snapshot().machines[machine];
      if (!known) return undefined;
      const st = known.states.find((s) => s.id === chatId);
      if (!st || st.state === chat.State.Deleted) return { state: 'gone' };
      return { state: st.state, ...(st.title ? { title: st.title } : {}), ...(st.archived ? { archived: true } : {}) };
    },
  };
}
