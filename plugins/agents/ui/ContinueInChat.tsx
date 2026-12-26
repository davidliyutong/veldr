// The button in the header of a terminal's pane whose agent ran a session
// and quit: Continue in Chat opens that session as a chat (the chat
// plugin's importSession, plugins/chat/ui/imports.ts, as the chat panel's
// sessions do): the chat that has it already (a chat handed off to this
// terminal, say), focused or in a new tab, whose next prompt resumes the
// session with what it did here; else a new chat that imports it, in a
// new tab beside the terminal. It shows while the leaf remembers the
// agent and its session (restore.ts rememberAgents keeps them for
// AGENT_FORGET_MS after the agent quit), the agent's kind has chats, the
// terminal runs and no agent runs in it (two processes never write one
// session), the chat plugin is on and the page may make changes. The chat
// panel's earlier sessions offer the same afterwards.
import { MessagesSquare } from 'lucide-react';
import { useState } from 'react';
import { agentKind, sharesTerminalSessions, isSessionId } from '@workspace/client-core/agents';
import { t } from '@host/i18n';
import { agentOf } from '@host/machine';

import { useTerms } from '@host/terminals';
import type { TerminalLeaf } from '@host/layout';
import { isLive, type TerminalRecord } from '@workspace/terminal/protocol';
import { IconButton } from '@workspace/ui/IconButton';
import { Spinner } from '@workspace/ui/Spinner';
import type { HeaderActionsComponent } from '@host/contributions';
import { usePluginOn } from '@host/registry';
import { activeChatTarget, continueInChat, switchActiveCliToChat } from './switchToChat';

/** The agent's kind and session a terminal's pane can continue in a chat:
 * the leaf's, when its kind has chats and the session is a session id,
 * while the terminal runs without an agent; undefined otherwise. */
export function chatTarget(leaf: TerminalLeaf, record: TerminalRecord | undefined): { kind: string; session: string } | undefined {
  if (!record || !isLive(record) || agentOf(record)) return undefined;
  const kind = leaf.agent;
  if (typeof kind !== 'string' || !sharesTerminalSessions(kind) || !isSessionId(leaf.session)) return undefined;
  return { kind, session: leaf.session };
}

export const ContinueInChat: HeaderActionsComponent = ({ m, terminal, leaf }) => {
  const record = useTerms((s) => s.machines[m]?.terminals[terminal]);

  const chatOn = usePluginOn('chat');
  const [busy, setBusy] = useState(false);
  const quitTarget = chatTarget(leaf, record);
  const liveTarget = quitTarget ? undefined : activeChatTarget(record);
  const target = quitTarget ?? liveTarget;
  if (!target || !chatOn) return null;
  const agentName = agentKind(target.kind)?.title ?? target.kind;
  const label = liveTarget ? t('agents.switchToChat.label') : t('agents.continueInChat');
  const title = liveTarget ? t('agents.switchToChat.title', { agent: agentName }) : t('agents.continueInChat.title', { agent: agentName });
  return (
    <IconButton
      icon={busy ? <Spinner /> : MessagesSquare}
      label={label}
      tooltip={title}
      busy={busy}
      disabledReason={busy ? 'running' : undefined}
      tabIndex={-1}
      data-agents-continue=""
      onPress={() => {
        setBusy(true);
        const run = liveTarget ? switchActiveCliToChat(m, terminal, liveTarget) : continueInChat(m, terminal, target);
        void run.finally(() => setBusy(false));
      }}
    />
  );
};
