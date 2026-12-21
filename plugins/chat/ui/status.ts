// The chat panes' agent statuses (plugins/api.ts ViewStatusDef), from the
// chats' states (state.ts): a pane is working, blocked (a permission or a
// question waits), done (a turn ended that nobody saw) or idle as its chat
// is. An agent notification of a chat (the hub's, with member chat)
// points to the pane that shows that chat; seeing a pane whose chat is
// done tells the host (POST seen with the chat's last seq), which ends
// done for every page. The pane shows the chat idle from then on; a POST
// that fails is tried again later (SEEN_RETRY_MS, doubling, SEEN_TRIES
// times), never at once: after the last try, the next state of the chat
// done asks again.
import type { AgentStatus } from '@host/machine';
import type { UnopenedAgent, ViewSeenOptions, ViewStatusDef } from '@host/contributions';
import { chatApi } from './api';
import { agentName, openChat, renameChat } from './ops';
import { CHAT_STATUSES, isChatId } from '@workspace/conversation/wire';
import { beginSeen, chatState, currentChatHead, follow, liveKey, useChats, type SeenReport } from './state';
import { chatPane, chatRef } from './view';

export { chatPane };
export { resetSeen } from './state';

/** The wait before a failed seen is sent again, doubled each time up to
 * SEEN_RETRY_MAX_MS, and how many times it is sent in all. */
export const SEEN_RETRY_MS = 2_000;
export const SEEN_RETRY_MAX_MS = 60_000;
export const SEEN_TRIES = 8;

/** A late refusal belongs to one report, even if the same seq was reused. */
function tell(m: string, chat: string, report: SeenReport, tries: number) {
  if (!report.current()) return report.forget();
  chatApi.seen(m, chat, report.seq).catch(() => {
    if (!report.current() || tries + 1 >= SEEN_TRIES) return report.forget();
    report.timer = setTimeout(() => tell(m, chat, report, tries + 1), Math.min(SEEN_RETRY_MS * 2 ** tries, SEEN_RETRY_MAX_MS));
  });
}

function markChatSeen(m: string, chat: string, opts?: ViewSeenOptions) {
  const report = beginSeen(m, chat, opts?.force);
  if (report) tell(m, chat, report, 0);
}

export const chatViewStatus: ViewStatusDef = {
  status(m, view) {
    const chat = chatRef(view).chat;
    const st = chat ? useChats.getState().states[m]?.[chat] : undefined;
    return st && (CHAT_STATUSES as readonly string[]).includes(st.status) ? (st.status as AgentStatus) : undefined;
  },
  fingerprint(m, view) {
    const chat = chatRef(view).chat;
    const st = chat ? currentChatHead(m, chat) : undefined;
    return st ? `${st.status}:${st.seq}` : undefined;
  },
  isActive(m, view) {
    const chat = chatRef(view).chat;
    if (!chat) return false;
    const s = useChats.getState();
    const state = s.live[liveKey(m, chat)]?.state ?? s.states[m]?.[chat]?.state;
    if (state === 'working' || state === 'waiting' || state === 'starting') return true;
    const status = s.states[m]?.[chat]?.status;
    return status === 'working' || status === 'blocked';
  },
  subscribe(fn) {
    follow();
    return useChats.subscribe((s, prev) => {
      if (s.states !== prev.states) fn();
    });
  },
  paneOf(m, data) {
    return isChatId(data.chat) ? chatPane(m, data.chat) : undefined;
  },
  seen(m, view, opts) {
    const chat = chatRef(view).chat;
    if (chat) markChatSeen(m, chat, opts);
  },
  unopened(m) {
    const states = useChats.getState().states[m];
    if (!states) return [];
    const out: UnopenedAgent[] = [];
    for (const st of Object.values(states)) {
      if (st.archived || (st.status !== 'blocked' && st.status !== 'done' && st.status !== 'working')) continue;
      if (chatPane(m, st.id)) continue;
      out.push({
        id: `chat:${st.id}`,
        title: st.title || agentName(st.kind),
        directory: st.cwd || undefined,
        status: st.status as AgentStatus,
        seq: st.seq,
        open: () => void openChat(m, st.id, st.kind),
        dismiss: () => markChatSeen(m, st.id, { force: true }),
      });
    }
    return out;
  },
  openTarget(target, o) {
    if (target.kind !== 'chat') return;
    const kind = target.agent || chatState(target.machine, target.chat)?.kind || '';
    return openChat(target.machine, target.chat, kind, undefined, o);
  },
  renameTarget(target, title) {
    if (target.kind !== 'chat') return;
    return renameChat(target.machine, target.chat, title);
  },
};
