import { isDomElement, useWindow } from '@workspace/ui/window';
// The chat pane: a chat of a machine's chat host (view.ts), drawn by the
// conversation view (conversation/Conversation.tsx) from the chat's source
// (source.ts). Its heading, inline title rename and state live in the pane's
// single header bar (ChatHeader.tsx), and so do its actions, which the body
// says there (ChatHeaderActions) to fold with the pane's own; below the
// header sit the notices of what keeps the chat from going on (the kit's
// NoticeBar: deleted, offline, attach failure; the failed agent's stderr)
// and the conversation itself.
import { useProviders } from '@host/providers';
import { createElement, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent } from 'react';
import { WifiOff } from 'lucide-react';
import { actions } from '@host/workspace';
import { openMenu } from '@workspace/ui/contextMenu';
import { showPanel } from '@host/panelPanes';
import { paneFindKey } from '@host/findTarget';
import { Conversation, type ConversationHandle } from '@workspace/session-views/conversation/Conversation';
import type { ModelPickerConfig } from '@workspace/session-views/conversation/viewProps';
import { t } from '@host/i18n';
import { selectionWithin } from '@host/selectionActions';
import { selectScope } from '@workspace/session-views/selectionScope';
import { NoticeBar } from '@workspace/ui/NoticeBar';
import { useSettings } from '@host/settings';
import { useStore } from '@host/windowState';
import { terms } from '@host/terminals';
import * as L from '@host/layout';
import type { PluginView } from '@host/layout';
import type { PaneViewProps } from '@host/contributions';
import { GitRepoService, useService } from '@host/services';
import { usePluginOn } from '@host/registry';
import { minimapEnabled } from '@host/conversationSettings';
import { compactOptionsEnabled, failureText, fullAccessAllowed, rememberModel } from './api';
import { ChatHeaderActions, folderMenu, stateLabel, useChatKind } from './ChatHeader';
import { agentName, brandKindIcon, chatPaneClosed, forkChat, openChat, openSideChat, useChatUi } from './ops';
import { FINAL } from '@workspace/conversation/chatSourceCore';
import { useChatSource } from './source';
import { chatGone, chatTitle, follow, liveKey, useChatHandedOverTo, useChats } from './state';
import { chatRef } from './view';

export { stateLabel, useChatKind };

const openGitPanel = () => showPanel('git');

const NOOP_UNSUB = () => {};

function useChatGitBranch(m: string, cwd: string | undefined, shown: boolean): string | undefined {
  const activeCwd = shown ? cwd : undefined;
  const git = useService(m && activeCwd ? GitRepoService : undefined);
  const root = useSyncExternalStore(
    useCallback((update) => (git && activeCwd ? git.watchReposOf(m, activeCwd, update) : NOOP_UNSUB), [git, m, activeCwd]),
    () => (git && activeCwd ? git.getReposOf(m, activeCwd).roots?.[0] : undefined),
    () => undefined,
  );

  return useSyncExternalStore(
    useCallback((update) => (git && root ? git.watchRepoBranch(m, root, update) : NOOP_UNSUB), [git, m, root]),
    () => (git && root ? git.getRepoBranch(m, root) : undefined),
    () => undefined,
  );
}

export function ChatPane({ m, pane, view, shown = true }: PaneViewProps) {
  const chat = chatRef(view).chat;
  useEffect(() => follow(), []);
  if (!chat)
    return (
      <div className="empty-state">
        <div>{t('chat.noChat')}</div>
      </div>
    );
  return <ChatBody key={`${m}\n${chat}`} m={m} pane={pane} view={view} chat={chat} shown={shown} />;
}

function ChatBody({ m, pane, view, chat, shown }: { m: string; pane: string; view: PluginView; chat: string; shown: boolean }) {
  const window = useWindow();

  const source = useChatSource(m, chat);
  const kind = useChatKind(m, view);
  const agent = agentName(kind);
  const live = useChats((s) => s.live[liveKey(m, chat)]);
  const st = useChats((s) => s.states[m]?.[chat]);
  const gone = useChats((s) => chatGone(s, m, chat));
  const handedOverTo = useChatHandedOverTo(m, chat);
  const handedOverTarget = useChats((s) => (handedOverTo ? s.states[m]?.[handedOverTo] : undefined));
  const handedOverTitle = useChats((s) => (handedOverTo ? chatTitle(m, handedOverTo, s) : ''));
  const allowFull = useSettings((s) => fullAccessAllowed(s.values, m));
  const compactOptions = useSettings((s) => compactOptionsEnabled(s.values));
  const minimap = useSettings((s) => minimapEnabled(s.values));
  const visibleModels = useProviders((s) => (kind ? s.providers.find((p) => p.id === kind)?.visibleModels : undefined));
  const rewindReq = useChatUi((s) => (s.rewind?.pane === `${m}\n${view.id}` ? s.rewind : undefined));
  const rewindRequest = useMemo(() => (rewindReq ? { seq: rewindReq.seq, nonce: rewindReq.nonce } : undefined), [rewindReq]);
  const conv = useRef<ConversationHandle>(null);

  const title = useChats((s) => chatTitle(m, chat, s));
  const cwd = live?.info?.cwd || st?.cwd || '';
  const home = useStore((s) => s.machines[m]?.info?.home);
  const mdBase = useMemo(() => (cwd ? { m, dir: cwd, ...(home ? { home } : {}) } : undefined), [m, cwd, home]);
  const transcriptPointer = useRef(false);

  useEffect(() => {
    if (!shown) {
      transcriptPointer.current = false;
      return;
    }
    const clear = () => {
      if (!transcriptPointer.current) return;
      queueMicrotask(() => {
        transcriptPointer.current = false;
      });
    };
    window.addEventListener('pointerup', clear, true);
    window.addEventListener('pointercancel', clear, true);
    window.addEventListener('mouseup', clear, true);
    return () => {
      transcriptPointer.current = false;
      window.removeEventListener('pointerup', clear, true);
      window.removeEventListener('pointercancel', clear, true);
      window.removeEventListener('mouseup', clear, true);
    };
  }, [shown, window]);
  const gitEnabled = usePluginOn(GitRepoService.pluginId, m);
  const pricingEnabled = usePluginOn('pricing');
  const branch = useChatGitBranch(m, gitEnabled ? cwd : undefined, shown);
  const state = live?.state ?? st?.state;
  const offline = live?.link === 'offline' || (!!st?.stale && st.state !== 'closed');
  const failed = !gone && live?.link === 'failed' ? live.linkError : undefined;
  const stderr = state === 'failed' ? live?.error?.stderr : undefined;

  // Keep the leaf's title and agent kind up to date so tabs and headers render
  // the right label and brand icon immediately after reload.
  useEffect(() => {
    if (gone) return;
    const patch: Record<string, unknown> = {};
    if (title && view.title !== title) patch.title = title;
    if (kind && view.agent !== kind) patch.agent = kind;
    if (Object.keys(patch).length) terms.mutate(m, (l) => L.setViewFields(l, pane, patch));
  }, [m, pane, title, kind, view.title, view.agent, gone]);

  const agentIcon = useMemo(() => (kind ? createElement(brandKindIcon(kind)) : undefined), [kind]);

  const modelPicker = useMemo<ModelPickerConfig | undefined>(() => {
    if (!kind) return undefined;
    const list = visibleModels ?? [];
    return {
      visibleModels: list,
      onManageModels: () => useStore.getState().openSettings({ page: 'aiproviders', row: `provider:${kind}` }),
      onModelChosen: (value) => void rememberModel(kind, value),
    };
  }, [kind, visibleModels]);

  const onFork = useCallback(
    (upToSeq?: number) => {
      void forkChat(m, chat, { upToSeq, from: pane });
    },
    [m, chat, pane],
  );

  const onSideChat = useCallback(
    async (question: string) => {
      await openSideChat(m, chat, { question, from: pane });
    },
    [m, chat, pane],
  );
  // The pane closed (not the page): a side chat ends what it started.
  useEffect(() => () => chatPaneClosed(m, chat), [m, chat]);

  // Asked to take the keyboard into the composer (a hand-off waits there):
  // once the conversation, and so the composer, is drawn.
  const focusAsked = useChatUi((s) => s.focusComposer === `${m}\n${view.id}`);
  useEffect(() => {
    if (!focusAsked || !source || gone) return;
    const frame = requestAnimationFrame(() => {
      conv.current?.focus();
      useChatUi.setState({ focusComposer: undefined });
    });
    return () => cancelAnimationFrame(frame);
  }, [focusAsked, source, gone]);

  const onOpenChat = useCallback(
    (chatId: string, chatKind?: string) => {
      void openChat(m, chatId, chatKind ?? '', pane);
    },
    [m, pane],
  );

  const openProjectMenu = useCallback(
    (e: MouseEvent) => {
      if (cwd) openMenu(e, folderMenu(m, cwd));
    },
    [m, cwd],
  );
  const onProjectMenu = cwd ? openProjectMenu : undefined;
  const onBranchOpen = gitEnabled ? openGitPanel : undefined;

  const onOpenFile = useCallback(
    (path: string, line?: number, col?: number) => {
      const resolved = path.startsWith('~/') && home ? home + path.slice(1) : path;
      void actions.openPath(m, resolved, { line, col, from: pane });
    },
    [m, pane, home],
  );

  return (
    <div className="chat-pane" data-state={state} data-link={live?.link}>
      <ChatHeaderActions m={m} pane={pane} view={view} />
      {gone && (
        <NoticeBar
          tone="warning"
          text={t('chat.gone')}
          actions={[{ label: t('chat.closePane'), onPress: () => void actions.closePane(m, pane) }]}
          data-chat-notice="gone"
        />
      )}
      {!gone && offline && <NoticeBar status="offline" icon={WifiOff} text={t('chat.offline')} data-chat-notice="offline" />}
      {failed && (
        <NoticeBar
          tone="danger"
          text={failureText(failed, agent, 'chat.attachFailed')}
          // It is tried again by itself, later and later: Retry Now does it now.
          actions={source && !FINAL.has(failed.code) ? [{ label: t('chat.retryNow'), onPress: () => source.wake() }] : []}
          data-chat-notice="failed"
        />
      )}
      {!gone && handedOverTo && (
        <NoticeBar
          tone="neutral"
          text={t('chat.handedOver', { target: handedOverTitle || handedOverTo })}
          actions={[
            {
              label: t('chat.openTakeover'),
              primary: true,
              onPress: () => void openChat(m, handedOverTo, handedOverTarget?.kind ?? '', pane),
            },
          ]}
          data-chat-notice="handed-over"
        />
      )}
      {stderr && <Stderr text={stderr} />}
      {!gone && source && (
        <div
          className="chat-body"
          data-autofocus
          tabIndex={-1}
          onPointerDownCapture={(e) => {
            transcriptPointer.current = isDomElement(e.target) && !!e.target.closest('.conv-scroll');
          }}
          onMouseDownCapture={(e) => {
            if (isDomElement(e.target) && e.target.closest('.conv-scroll')) transcriptPointer.current = true;
          }}
          onFocus={(e) => {
            if (e.target !== e.currentTarget) return;
            if (transcriptPointer.current) return;
            if (isDomElement(e.relatedTarget) && e.currentTarget.contains(e.relatedTarget) && e.relatedTarget.closest('.conv-scroll')) {
              return;
            }
            if (selectionWithin(e.currentTarget)) return;
            conv.current?.focus();
          }}
        >
          <Conversation
            ref={conv}
            source={source}
            kind={kind ?? ''}
            shown={shown}
            findKey={paneFindKey(m, pane)}
            rewindRequest={rewindRequest}
            base={mdBase}
            branch={branch}
            onProjectMenu={onProjectMenu}
            onBranchOpen={onBranchOpen}
            viewOnly={!!handedOverTo}
            allowFull={allowFull}
            compactOptions={compactOptions}
            pricingEnabled={pricingEnabled}
            minimap={minimap}
            agentIcon={agentIcon}
            modelPicker={modelPicker}
            onFork={onFork}
            onSideChat={gone || !!handedOverTo ? undefined : onSideChat}
            onOpenChat={onOpenChat}
            onOpenFile={onOpenFile}
          />
        </div>
      )}
    </div>
  );
}

/** What a failed agent wrote to its error output, shown on request. */
function Stderr({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="chat-stderr" open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>{t('chat.stderr')}</summary>
      {open && <pre {...selectScope}>{text}</pre>}
    </details>
  );
}
