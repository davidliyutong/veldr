// The chat pane's heading in its pane's single header (PaneViewDef.header):
// status dot, agent brand icon, agent name, inline-editable title, the side
// chat's pill, working directory and state. Kept lightweight so plugin.ts
// can render chat pane headers synchronously without loading Conversation.
// The pane's actions (rewind, fork, switch agent, continue in terminal,
// export) are its body's, said in the header through the pane's store
// (ChatHeaderActions, ui/PaneHeaderSlot.tsx), so they fold into the header's
// "⋯" by priority with the pane's own.
import { createElement, useMemo } from 'react';
import { ArrowLeftRight, BotMessageSquare, CornerUpLeft, Download, GitFork, RotateCcw, SquareTerminal } from 'lucide-react';
import { InlineRename } from '../../ui/InlineRename';
import { StatusDot } from '../../components/StatusDot';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { chatAdapter } from '../../conversation/kinds';
import { t, type MessageKey } from '../../i18n';
import { shortPath, type AgentStatus } from '../../lib/machine';
import { useStore } from '../../state/store';
import type { PluginView } from '../../workbench/layout';
import type { PaneHeaderViewProps } from '../api';
import { CollabLinkService, useService } from '../platform';
import { pathMenu } from '../../pathMenu';
import { canContinueInTerminal, continueInTerminal } from './handoff';
import {
  agentName,
  brandKindIcon,
  confirmLossyFork,
  exportChatMenu,
  forkChat,
  openChat,
  renameChat,
  requestRewind,
  switchAgentMenu,
  useChatUi,
} from './ops';
import { CHAT_STATES } from './protocol';
import { chatUserTurns } from './source';
import { chatGone, chatTitle, liveKey, useChatHandedOverTo, useChats } from './state';
import { chatRef, keptTitle } from './view';
import { Badge, StatusBadge } from '../../ui/Badge';
import { Tooltip } from '../../ui/Tooltip';
import { usePaneHeader } from '../../ui/PaneHeaderSlot';
import type { ActionBarItem } from '../../ui/ActionBar';
import type { DisabledReason } from '../../ui/disabled';
import type { Status } from '../../ui/status';

/** The words of a chat's state; handed off, handed over and offline are the pane's own. */
export function stateLabel(
  state: string | undefined,
  o: { handedOff?: boolean; handedOver?: boolean; offline?: boolean } = {},
): string | undefined {
  if (o.offline) return t('chat.state.offline');
  if (o.handedOver) return t('chat.state.handedOver');
  if (o.handedOff && state !== 'working' && state !== 'waiting') return t('chat.state.handedOff');
  return state && (CHAT_STATES as readonly string[]).includes(state) ? t(`chat.state.${state}` as MessageKey) : undefined;
}

/** What a chat's state means to the user (ui/status.ts): working is busy,
 * waiting asks for the user, failed failed; asleep, closed, deleted or in a
 * terminal is as the user left it. */
export function stateStatus(
  state: string | undefined,
  o: { handedOff?: boolean; handedOver?: boolean; offline?: boolean; gone?: boolean } = {},
): Status {
  if (o.gone) return 'off';
  if (o.offline) return 'offline';
  if (o.handedOver) return 'off';
  if (o.handedOff && state !== 'working' && state !== 'waiting') return 'off';
  if (state === 'starting' || state === 'working') return 'busy';
  if (state === 'waiting') return 'attention';
  if (state === 'failed') return 'error';
  if (state === 'idle') return 'ready';
  return 'stopped';
}

/** The agent's kind of a chat pane: the leaf's, else the chat's state's,
 * when it is one the host runs. */
export function useChatKind(m: string, view: PluginView): string | undefined {
  const ref = chatRef(view);
  const stated = useChats((s) => (ref.chat ? s.states[m]?.[ref.chat]?.kind : undefined));
  return ref.agent ?? (chatAdapter(stated) ? stated : undefined);
}

/** The menu of a chat's folder on machine m (menus.tsx pathMenu). */
export const folderMenu = (m: string, dir: string): MenuEntry[] => pathMenu(m, dir, true);

/** How long a chat's actions stay as its pane's header narrows, against
 * the pane's own (split 20, maximize 30, move 40; components/PaneActions.tsx):
 * the more a chat's work uses one, the later it folds into "⋯"
 * (docs/features/37-agent-chats.md). Rewind is how a wrong turn is taken
 * back while working, so it stays longest; Fork branches a conversation
 * now and then; Switch Agent and Continue in Terminal hand it off once;
 * Export is done once a chat is over. All but Rewind are in the pane's menu
 * ("⋯") already, so folded they are not listed twice. */
export const CHAT_ACTION_PRIORITY = { rewind: 45, fork: 35, switch: 25, terminal: 15, export: 5 } as const;

export function ChatHeader({ m, pane, view, home }: PaneHeaderViewProps) {
  const chat = chatRef(view).chat;
  const kind = useChatKind(m, view);
  const agent = agentName(kind);
  const live = useChats((s) => (chat ? s.live[liveKey(m, chat)] : undefined));
  const st = useChats((s) => (chat ? s.states[m]?.[chat] : undefined));
  const gone = useChats((s) => !!chat && chatGone(s, m, chat));
  const handedOver = !!useChatHandedOverTo(m, chat);
  const viewOnly = useStore((s) => s.viewOnly);
  const renaming = useChatUi((s) => s.renaming === `${m}\n${view.id}`);
  // A side chat (`/btw`) says so, and leads back to the chat it is of
  // while the machine has that chat.
  const sideOf = st?.sideOf;
  const origin = useChats((s) => (sideOf ? s.states[m]?.[sideOf] : undefined));
  const originTitle = useChats((s) => (sideOf && s.states[m]?.[sideOf] ? chatTitle(m, sideOf, s) : ''));
  // Whether the agent has its collaboration MCP server (the collab plugin's).
  const CollabIndicator = useService(CollabLinkService)?.ChatIndicator;

  const title = useChats((s) => (chat ? chatTitle(m, chat, s) : '')) || keptTitle(view);
  const cwd = live?.info?.cwd || st?.cwd || '';
  const state = live?.state ?? st?.state;
  const status = (st?.status as AgentStatus | undefined) ?? undefined;
  const offline = live?.link === 'offline' || (!!st?.stale && st.state !== 'closed');
  const label = gone ? t('chat.state.deleted') : stateLabel(state, { handedOff: live?.info?.handedOff, handedOver, offline });
  const Icon = kind ? brandKindIcon(kind) : BotMessageSquare;

  const doneRenaming = (value: string | undefined) => {
    useChatUi.setState({ renaming: undefined });
    if (chat && value !== undefined && value !== title && !viewOnly) void renameChat(m, chat, value);
  };

  if (!chat) {
    return (
      <>
        <Icon className="pane-kind" />
        <span className="pane-title">{t('chat.pane')}</span>
      </>
    );
  }

  const canEdit = !viewOnly && !gone;
  const dotStatus: AgentStatus | undefined = !gone && status ? status : label ? 'idle' : undefined;
  const sleepingHint = state === 'sleeping' && !gone && !offline ? t('chat.sleepingHint', { agent }) : undefined;

  return (
    <>
      {dotStatus && <StatusDot status={dotStatus} />}
      <Icon className="pane-kind" />
      <span className="chat-agent">{agent}</span>
      {renaming && canEdit ? (
        <InlineRename value={title} className="pane-title-edit chat-title-edit" onDone={doneRenaming} />
      ) : (
        <Tooltip
          content={
            canEdit ? t('chat.renameHint', { title: title || agent }) : [title || agent, gone && t('chat.gone')].filter(Boolean).join(' · ')
          }
        >
          <span
            className={`pane-title ${canEdit ? 'editable' : ''} ${gone ? 'is-gone' : ''}`}
            data-chat-title=""
            tabIndex={canEdit ? -1 : undefined}
            onDoubleClick={() => canEdit && useChatUi.setState({ renaming: `${m}\n${view.id}` })}
          >
            {title || t('chat.untitled')}
          </span>
        </Tooltip>
      )}
      {sideOf &&
        (origin ? (
          <Tooltip content={t('chat.sideOfHint', { title: originTitle || t('chat.untitled') })}>
            <button
              type="button"
              className="chat-side-pill"
              data-chat-side=""
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void openChat(m, sideOf, origin.kind, pane)}
            >
              <Badge tone="accent">
                <CornerUpLeft aria-hidden />
                {t('chat.side')}
              </Badge>
            </button>
          </Tooltip>
        ) : (
          <Tooltip content={t('chat.sideOfGone')}>
            <span className="chat-side-pill" data-chat-side="">
              <Badge tone="accent">{t('chat.side')}</Badge>
            </span>
          </Tooltip>
        ))}
      {cwd && (
        <Tooltip content={cwd}>
          <span
            className="pane-cwd"
            data-chat-cwd=""
            // The chat's folder has a folder's menu: Copy Path, Reveal in
            // Explorer and in the system's file manager, a terminal there.
            onContextMenu={(e) => openMenu(e, folderMenu(m, cwd))}
          >
            <bdi>{shortPath(cwd, home)}</bdi>
          </span>
        </Tooltip>
      )}
      {CollabIndicator && !gone && <CollabIndicator m={m} chat={chat} pane={pane} />}
      {label && (
        <span className="chat-state" role="status">
          <StatusBadge status={stateStatus(state, { handedOff: live?.info?.handedOff, handedOver, offline, gone })} title={sleepingHint}>
            {label}
          </StatusBadge>
        </span>
      )}
    </>
  );
}

/** The rewind menu of a chat: its user's turns, newest first. */
function rewindMenu(m: string, chat: string, viewId: string): MenuEntry[] {
  const turns = chatUserTurns(m, chat);
  if (!turns.length) return [{ label: t('chat.rewindEmpty'), disabled: true, run: () => {} }];
  return turns
    .map((turn, idx) => ({ turn, num: idx + 1 }))
    .reverse()
    .slice(0, 30)
    .map(({ turn, num }) => {
      const preview = turn.text.length > 60 ? `${turn.text.slice(0, 59)}…` : turn.text;
      return {
        label: preview ? t('chat.rewindTurn', { n: num, text: preview }) : t('chat.rewindTurnEmpty', { n: num }),
        icon: createElement(RotateCcw),
        run: () => requestRewind(m, viewId, turn.seq),
      };
    });
}

/** The chat's actions as items of its pane's header (CHAT_ACTION_PRIORITY):
 * what the page may do to the chat now, each saying why it cannot while it
 * cannot (a turn runs, the agent has no rewind, the chat went on in a
 * terminal). */
export function chatActions(m: string, pane: string, view: PluginView, o: ChatActionState): ActionBarItem[] {
  const chat = chatRef(view).chat;
  if (!chat) return [];
  const { kind, viewOnly, gone, offline, working, handedOff, handedOver, rewind } = o;
  const agent = agentName(kind);
  const canEdit = !viewOnly && !gone;
  const canExport = !gone && !offline;
  const running: DisabledReason | undefined = working ? 'running' : undefined;
  const items: ActionBarItem[] = [];
  if (canEdit) {
    // An agent without its own rewind says so rather than offering a menu.
    const rewindReason: DisabledReason | undefined = handedOver
      ? { text: t('chat.rewindHandedOver') }
      : rewind === false
        ? { text: t('chat.rewindUnsupportedHint', { agent }) }
        : (running ?? (handedOff ? { text: t('chat.rewindHandedOff') } : undefined));
    items.push(
      {
        id: 'chat.rewind',
        label: t('chat.rewind'),
        icon: RotateCcw,
        priority: CHAT_ACTION_PRIORITY.rewind,
        disabledReason: rewindReason,
        menu: () => rewindMenu(m, chat, view.id),
      },
      {
        id: 'chat.fork',
        // Where the agent cannot fork itself, confirmLossyFork asks first.
        label: t('chat.fork'),
        icon: GitFork,
        priority: CHAT_ACTION_PRIORITY.fork,
        disabledReason: running,
        inMenu: true,
        onPress: () => {
          void confirmLossyFork(m, chat, kind).then((ok) => {
            if (ok) void forkChat(m, chat, { from: pane });
          });
        },
      },
      {
        id: 'chat.switch',
        label: t('chat.switchAgent'),
        icon: ArrowLeftRight,
        priority: CHAT_ACTION_PRIORITY.switch,
        disabledReason: running,
        inMenu: true,
        menu: () => switchAgentMenu(m, chat, kind, pane, view),
      },
    );
    if (!handedOver && canContinueInTerminal(m, view))
      items.push({
        id: 'chat.terminal',
        label: t('chat.continueInTerminal'),
        icon: SquareTerminal,
        priority: CHAT_ACTION_PRIORITY.terminal,
        disabledReason: running,
        inMenu: true,
        onPress: () => void continueInTerminal(m, view),
      });
  }
  if (canExport)
    items.push({
      id: 'chat.export',
      label: t('chat.export'),
      icon: Download,
      priority: CHAT_ACTION_PRIORITY.export,
      // A read-only page's "⋯" has no menu of the pane's: listed there.
      inMenu: !viewOnly,
      menu: () => exportChatMenu(m, chat, { kind }),
    });
  return items;
}

/** What a chat's actions depend on (chatActions). */
export interface ChatActionState {
  kind: string | undefined;
  viewOnly: boolean;
  gone: boolean;
  offline: boolean;
  /** A turn runs, or the agent starts or waits for an answer. */
  working: boolean;
  /** The chat went on in a terminal. */
  handedOff: boolean;
  /** The chat was handed over to a takeover chat (read-only). */
  handedOver?: boolean;
  /** The agent's own rewind, as its chat says (undefined until the chat
   * is attached). */
  rewind?: boolean;
}

/** Says a chat pane's actions in its pane's header (drawn by its body). */
export function ChatHeaderActions({ m, pane, view }: { m: string; pane: string; view: PluginView }) {
  const chat = chatRef(view).chat;
  const kind = useChatKind(m, view);
  const live = useChats((s) => (chat ? s.live[liveKey(m, chat)] : undefined));
  const st = useChats((s) => (chat ? s.states[m]?.[chat] : undefined));
  const gone = useChats((s) => !!chat && chatGone(s, m, chat));
  const handedOver = !!useChatHandedOverTo(m, chat);
  const viewOnly = useStore((s) => s.viewOnly);
  // Continue in Terminal follows the chat's state and session.
  const canTerminal = useChats(() => canContinueInTerminal(m, view));
  const state = live?.state ?? st?.state;
  const offline = live?.link === 'offline' || (!!st?.stale && st.state !== 'closed');
  const working = state === 'working' || state === 'waiting' || state === 'starting';
  const handedOff = !!live?.info?.handedOff;
  const rewind = live?.info ? !!live.info.capabilities?.rewind : undefined;
  const actions = useMemo(
    () => chatActions(m, pane, view, { kind, viewOnly, gone, offline, working, handedOff, handedOver, rewind }),
    // canTerminal: chatActions reads it again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [m, pane, view, kind, viewOnly, gone, offline, working, handedOff, handedOver, rewind, canTerminal],
  );
  usePaneHeader({ actions });
  return null;
}
