// Hub-internal programmatic API over machines' chats (used by host bridges
// such as Agent Collaboration, docs/features/47-agent-collab.md), so callers
// outside features/chat never touch ChatSwitchboard, chatproto ops, Watch
// snapshots, or chat Timing constants directly.
import * as chat from '../../../backend/plugin-api/chatproto.ts';
import { Fail } from '../../../backend/plugin-api/errors.ts';
import type { ChatSwitchboard } from './switchboard.ts';
import type { ChatAgentState, ChatControl } from './contract.ts';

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
      const targets = new Map<string, { workspaceId?: string; managedVersion: string }>();
      const snap = b.watch.snapshot().machines[opts.machine];
      if (snap) {
        for (const st of snap.states) {
          if (st.managedVersion && LIVE.has(st.state) && matches(st.workspaceId, st.managedVersion))
            targets.set(st.id, { workspaceId: st.workspaceId, managedVersion: st.managedVersion });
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
        targets.clear();
        for (const s of sessions) {
          if (s.managedVersion && LIVE.has(s.state) && matches(s.workspaceId, s.managedVersion))
            targets.set(s.chat, { workspaceId: s.workspaceId, managedVersion: s.managedVersion });
        }
      } catch {
        // Host not running or offline: nothing live to stop beyond watch targets.
      }
      const stopped: string[] = [];
      await Promise.all(
        [...targets].map(async ([chatId, expected]) => {
          try {
            await b.request(
              opts.machine,
              {
                op: chat.Op.CloseManaged,
                chat: chatId,
                workspaceId: expected.workspaceId,
                managed: { enabled: true, version: expected.managedVersion },
              },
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
