// The chat pane's single-row header content (PaneViewDef.header), rendered
// directly inside PaneHeader before PaneActions: status dot, agent brand icon,
// agent name, inline-editable title, working directory, state label, and quick
// actions (Fork, Switch Agent, Export Markdown). Kept lightweight so plugin.ts
// can render chat pane headers synchronously without loading Conversation.
import { createElement, useCallback, type MouseEvent } from 'react';
import { ArrowLeftRight, BotMessageSquare, CornerUpLeft, Download, GitFork, RotateCcw, SquareTerminal } from 'lucide-react';
import { InlineRename } from '../../ui/InlineRename';
import { StatusDot } from '../../components/StatusDot';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { chatAdapter } from '../../conversation/kinds';
import { t, type MessageKey } from '../../i18n';
import { shortPath, type AgentStatus } from '../../lib/machine';
import { useStore } from '../../state/store';
import type { PluginView } from '../../term/layout';
import type { PaneHeaderViewProps } from '../api';
import { CollabLinkService, FileExplorerService, serviceRegistry, useService } from '../platform';
import { copyWithFeedback } from '../../ui/toast';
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
import { chatGone, chatTitle, liveKey, useChats } from './state';
import { chatRef, keptTitle } from './view';
import { Badge, StatusBadge } from '../../ui/Badge';
import type { Status } from '../../ui/status';

/** The words of a chat's state; handed off and offline are the pane's own. */
export function stateLabel(state: string | undefined, o: { handedOff?: boolean; offline?: boolean } = {}): string | undefined {
  if (o.offline) return t('chat.state.offline');
  if (o.handedOff && state !== 'working' && state !== 'waiting') return t('chat.state.handedOff');
  return state && (CHAT_STATES as readonly string[]).includes(state) ? t(`chat.state.${state}` as MessageKey) : undefined;
}

/** What a chat's state means to the user (ui/status.ts): working is busy,
 * waiting asks for the user, failed failed; asleep, closed, deleted or in a
 * terminal is as the user left it. */
export function stateStatus(state: string | undefined, o: { handedOff?: boolean; offline?: boolean; gone?: boolean } = {}): Status {
  if (o.gone) return 'off';
  if (o.offline) return 'offline';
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

/** The menu of a chat's folder on machine m: the File Explorer's menu of a
 * folder (Open in VS Code and Terminal, Copy Path, Reveal in Explorer and in
 * the system's file manager), else Copy Path. */
function folderMenu(m: string, dir: string): MenuEntry[] {
  const explorer = serviceRegistry.peek(FileExplorerService);
  if (explorer) return explorer.fileMenuEntries(m, [dir], { isDir: () => true });
  return [{ label: t('chat.manage.copyFolder'), run: () => void copyWithFeedback(dir) }];
}

export function ChatHeader({ m, pane, view, home }: PaneHeaderViewProps) {
  const chat = chatRef(view).chat;
  const kind = useChatKind(m, view);
  const agent = agentName(kind);
  const live = useChats((s) => (chat ? s.live[liveKey(m, chat)] : undefined));
  const st = useChats((s) => (chat ? s.states[m]?.[chat] : undefined));
  const gone = useChats((s) => !!chat && chatGone(s, m, chat));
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
  const label = gone ? t('chat.state.deleted') : stateLabel(state, { handedOff: live?.info?.handedOff, offline });
  const Icon = kind ? brandKindIcon(kind) : BotMessageSquare;

  const doneRenaming = (value: string | undefined) => {
    useChatUi.setState({ renaming: undefined });
    if (chat && value !== undefined && value !== title && !viewOnly) void renameChat(m, chat, value);
  };

  const onSwitchClick = useCallback(
    (e: MouseEvent<HTMLButtonElement>) => {
      if (!chat) return;
      const entries = switchAgentMenu(m, chat, kind, pane, view);
      if (!entries.length) {
        useStore.getState().toast(t('chat.switchAgentNone'), undefined, undefined, 'info');
        return;
      }
      const r = e.currentTarget.getBoundingClientRect();
      openMenu(
        {
          clientX: r.left,
          clientY: r.bottom + 2,
          preventDefault: () => e.preventDefault(),
          stopPropagation: () => e.stopPropagation(),
        },
        entries,
      );
    },
    [m, chat, kind, pane, view],
  );

  const rewindUnsupported = !!live?.info && !live.info.capabilities?.rewind;
  const lossyFork = !!live?.info && !live.info.capabilities?.fork;

  const onRewindClick = useCallback(
    (e: MouseEvent<HTMLButtonElement>) => {
      if (!chat) return;
      const entries: MenuEntry[] = rewindUnsupported
        ? [{ label: t('chat.rewindUnsupported', { agent }), disabled: true, run: () => {} }]
        : (() => {
            const turns = chatUserTurns(m, chat);
            return turns.length
              ? turns
                  .map((turn, idx) => ({ turn, num: idx + 1 }))
                  .reverse()
                  .slice(0, 30)
                  .map(({ turn, num }) => {
                    const preview = turn.text.length > 60 ? `${turn.text.slice(0, 59)}…` : turn.text;
                    return {
                      label: preview ? t('chat.rewindTurn', { n: num, text: preview }) : t('chat.rewindTurnEmpty', { n: num }),
                      icon: createElement(RotateCcw),
                      run: () => requestRewind(m, view.id, turn.seq),
                    };
                  })
              : [{ label: t('chat.rewindEmpty'), disabled: true, run: () => {} }];
          })();
      const r = e.currentTarget.getBoundingClientRect();
      openMenu(
        {
          clientX: r.left,
          clientY: r.bottom + 2,
          preventDefault: () => e.preventDefault(),
          stopPropagation: () => e.stopPropagation(),
        },
        entries,
      );
    },
    [m, chat, view.id, rewindUnsupported, agent],
  );

  const onForkClick = useCallback(async () => {
    if (!chat) return;
    if (!(await confirmLossyFork(m, chat, kind))) return;
    void forkChat(m, chat, { from: pane });
  }, [m, chat, kind, pane]);

  const onExportClick = useCallback(
    (e: MouseEvent<HTMLButtonElement>) => {
      if (!chat) return;
      const r = e.currentTarget.getBoundingClientRect();
      openMenu(
        {
          clientX: r.left,
          clientY: r.bottom + 2,
          preventDefault: () => e.preventDefault(),
          stopPropagation: () => e.stopPropagation(),
        },
        exportChatMenu(m, chat, { kind }),
      );
    },
    [m, chat, kind],
  );

  if (!chat) {
    return (
      <>
        <Icon className="pane-kind" />
        <span className="pane-title">{t('chat.pane')}</span>
      </>
    );
  }

  const canEdit = !viewOnly && !gone;
  const canExport = !gone && !offline;
  const canOpenCli = canEdit && canContinueInTerminal(m, view);
  const working = state === 'working' || state === 'waiting' || state === 'starting';
  const rewindDisabled = working || !!live?.info?.handedOff;
  const dotStatus: AgentStatus | undefined = !gone && status ? status : label ? 'idle' : undefined;

  return (
    <>
      {dotStatus && <StatusDot status={dotStatus} />}
      <Icon className="pane-kind" />
      <span className="chat-agent">{agent}</span>
      {renaming && canEdit ? (
        <InlineRename value={title} className="pane-title-edit chat-title-edit" onDone={doneRenaming} />
      ) : (
        <span
          className={`pane-title ${canEdit ? 'editable' : ''} ${gone ? 'is-gone' : ''}`}
          data-chat-title=""
          tabIndex={canEdit ? -1 : undefined}
          title={
            canEdit ? t('chat.renameHint', { title: title || agent }) : [title || agent, gone && t('chat.gone')].filter(Boolean).join(' · ')
          }
          onDoubleClick={() => canEdit && useChatUi.setState({ renaming: `${m}\n${view.id}` })}
        >
          {title || t('chat.untitled')}
        </span>
      )}
      {sideOf &&
        (origin ? (
          <button
            type="button"
            className="chat-side-pill"
            data-chat-side=""
            title={t('chat.sideOfHint', { title: originTitle || t('chat.untitled') })}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void openChat(m, sideOf, origin.kind, pane)}
          >
            <Badge tone="accent">
              <CornerUpLeft aria-hidden />
              {t('chat.side')}
            </Badge>
          </button>
        ) : (
          <span className="chat-side-pill" data-chat-side="" title={t('chat.sideOfGone')}>
            <Badge tone="accent">{t('chat.side')}</Badge>
          </span>
        ))}
      {cwd && (
        <span
          className="pane-cwd"
          data-chat-cwd=""
          title={cwd}
          // The chat's folder has a folder's menu: Copy Path, Reveal in
          // Explorer and in the system's file manager, a terminal there.
          onContextMenu={(e) => openMenu(e, folderMenu(m, cwd))}
        >
          <bdi>{shortPath(cwd, home)}</bdi>
        </span>
      )}
      {CollabIndicator && !gone && <CollabIndicator m={m} chat={chat} pane={pane} />}
      {label && (
        <span
          className="chat-state"
          role="status"
          title={state === 'sleeping' && !gone && !offline ? t('chat.sleepingHint', { agent }) : undefined}
        >
          <StatusBadge status={stateStatus(state, { handedOff: live?.info?.handedOff, offline, gone })}>{label}</StatusBadge>
        </span>
      )}
      {(canEdit || canExport) && (
        <span
          className="pane-plugin-actions chat-head-actions"
          onMouseDown={(e) => (e.target as HTMLElement).closest('button') && e.preventDefault()}
        >
          {canEdit && (
            <>
              <button
                type="button"
                className={rewindUnsupported ? 'chat-action-rewind is-unsupported' : 'chat-action-rewind'}
                title={rewindUnsupported ? t('chat.rewindUnsupportedHint', { agent }) : t('chat.rewindHint')}
                aria-label={rewindUnsupported ? t('chat.rewindUnsupported', { agent }) : t('chat.rewind')}
                aria-haspopup="menu"
                aria-disabled={rewindUnsupported || undefined}
                disabled={rewindDisabled}
                onClick={onRewindClick}
              >
                <RotateCcw aria-hidden />
              </button>
              <button
                type="button"
                data-chat-action="fork"
                data-lossy={lossyFork || undefined}
                title={lossyFork ? t('chat.forkLossyHint', { agent }) : t('chat.forkHint')}
                aria-label={t('chat.fork')}
                disabled={working}
                onClick={() => void onForkClick()}
              >
                <GitFork aria-hidden />
              </button>
              <button
                type="button"
                data-chat-action="switch"
                title={t('chat.switchAgentHint')}
                aria-label={t('chat.switchAgent')}
                disabled={working}
                onClick={onSwitchClick}
              >
                <ArrowLeftRight aria-hidden />
              </button>
              {canOpenCli && (
                <button
                  type="button"
                  data-chat-action="terminal"
                  title={t('chat.continueInTerminal')}
                  aria-label={t('chat.continueInTerminal')}
                  disabled={working}
                  onClick={() => void continueInTerminal(m, view)}
                >
                  <SquareTerminal aria-hidden />
                </button>
              )}
            </>
          )}
          {canExport && (
            <button
              type="button"
              data-chat-action="export"
              title={t('chat.exportHint')}
              aria-label={t('chat.export')}
              aria-haspopup="menu"
              onClick={onExportClick}
            >
              <Download aria-hidden />
            </button>
          )}
          <span className="sep" />
        </span>
      )}
    </>
  );
}
