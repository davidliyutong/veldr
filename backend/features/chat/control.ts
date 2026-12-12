// Hub-internal programmatic API over machines' chats (used by host bridges
// such as Agent Collaboration, docs/features/47-agent-collab.md), so callers
// outside features/chat never touch ChatSwitchboard, chatproto ops, Watch
// snapshots, or chat Timing constants directly.
import * as chat from '#shared/proto/chatproto/index.ts';
import { Fail } from '#kernel/fail.ts';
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
  readonly title?: string;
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
      const res = await b.request(
        opts.machine,
        { op: chat.Op.New, kind: opts.kind, cwd: opts.cwd, collab: true, ...(opts.title ? { title: opts.title } : {}) },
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
