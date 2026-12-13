// The chat pane: a chat of a machine's chat host (view.ts), drawn by the
// conversation view (conversation/Conversation.tsx) from the chat's source
// (source.ts). Its heading, inline title rename and state live in the pane's
// single header bar (ChatHeader.tsx), and so do its actions, which the body
// says there (ChatHeaderActions) to fold with the pane's own; below the
// header sit the notices of what keeps the chat from going on (the kit's
// NoticeBar: deleted, offline, attach failure; the failed agent's stderr)
// and the conversation itself.
import { useProviders } from '../../ai/providers';
import { createElement, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { WifiOff } from 'lucide-react';
import { actions } from '../../actions';
import { openMenu } from '../../contextMenu';
import { showPanel } from '../../workbench/panelPanes';
import { paneFindKey } from '../../findTarget';
import { Conversation, type ConversationHandle } from '../../conversation/Conversation';
import type { ModelPickerConfig } from '../../conversation/source';
import { t } from '../../i18n';
import { selectionWithin } from '../../selectionActions';
import { selectScope } from '../../selectionScope';
import { NoticeBar } from '../../ui/NoticeBar';
import { useSettings } from '../../settings';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import * as L from '../../workbench/layout';
import type { PluginView } from '../../workbench/layout';
import type { PaneViewProps } from '../api';
import { GitRepoService, serviceRegistry } from '../platform';
import { pluginOn, usePluginList } from '../registry';
import { minimapEnabled } from '../../conversation/settings';
import { compactOptionsEnabled, failureText, fullAccessAllowed, rememberModel } from './api';
import { ChatHeaderActions, folderMenu, stateLabel, useChatKind } from './ChatHeader';
import { agentName, brandKindIcon, chatPaneClosed, forkChat, openChat, openSideChat, useChatUi } from './ops';
import { FINAL } from '../../conversation/chatSourceCore';
import { useChatSource } from './source';
import { chatGone, chatTitle, follow, liveKey, useChatHandedOverTo, useChats } from './state';
import { chatRef } from './view';

export { stateLabel, useChatKind };

/** Consumes GitRepoService reactively without importing the Git plugin,
 * degrading cleanly to undefined while Git is disabled, suspended, or loading. */
function useChatGitBranch(m: string | undefined, cwd: string | undefined, enabled: boolean): string | undefined {
  const git = useSyncExternalStore(
    useCallback(
      (onChange: () => void) => {
        const off = serviceRegistry.subscribe(GitRepoService, () => onChange());
        if (enabled && cwd && !serviceRegistry.has(GitRepoService)) serviceRegistry.request(GitRepoService);
        return off;
      },
      [enabled, cwd],
    ),
    () => (enabled ? serviceRegistry.peek(GitRepoService) : undefined),
    () => undefined,
  );

  const root = useSyncExternalStore(
    useCallback(
      (onChange: () => void) => {
        if (!enabled || !git?.watchReposOf || !m || !cwd) return () => {};
        return git.watchReposOf(m, cwd, onChange);
      },
      [enabled, git, m, cwd],
    ),
    () => (enabled && git?.getReposOf && m && cwd ? git.getReposOf(m, cwd).roots?.[0] : undefined),
    () => undefined,
  );

  return useSyncExternalStore(
    useCallback(
      (onChange: () => void) => {
        if (!enabled || !git?.watchRepoBranch || !m || !root) return () => {};
        return git.watchRepoBranch(m, root, onChange);
      },
      [enabled, git, m, root],
    ),
    () => (enabled && git?.getRepoBranch && m && root ? git.getRepoBranch(m, root) : undefined),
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
  const source = useChatSource(m, chat);
  const kind = useChatKind(m, view);
  const agent = agentName(kind);
  const live = useChats((s) => s.live[liveKey(m, chat)]);
  const st = useChats((s) => s.states[m]?.[chat]);
  const gone = useChats((s) => chatGone(s, m, chat));
  const handedOverTo = useChatHandedOverTo(m, chat);
  const handedOverTarget = useChats((s) => (handedOverTo ? s.states[m]?.[handedOverTo] : undefined));
  const handedOverTitle = useChats((s) => (handedOverTo ? chatTitle(m, handedOverTo, s) : ''));
  const viewOnly = useStore((s) => s.viewOnly);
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
      window.removeEventListener('pointerup', clear, true);
      window.removeEventListener('pointercancel', clear, true);
      window.removeEventListener('mouseup', clear, true);
    };
  }, []);
  const gitPluginDef = usePluginList((s) => s.list.find((p) => p.id === 'git'));
  const gitEnabled = useSettings((s) => !!gitPluginDef && pluginOn(gitPluginDef, s.values));
  const branch = useChatGitBranch(m, cwd || undefined, gitEnabled);
  const state = live?.state ?? st?.state;
  const offline = live?.link === 'offline' || (!!st?.stale && st.state !== 'closed');
  const failed = !gone && live?.link === 'failed' ? live.linkError : undefined;
  const stderr = state === 'failed' ? live?.error?.stderr : undefined;

  // Keep the leaf's title and agent kind up to date so tabs and headers render
  // the right label and brand icon immediately after reload.
  useEffect(() => {
    if (viewOnly || gone) return;
    const patch: Record<string, unknown> = {};
    if (title && view.title !== title) patch.title = title;
    if (kind && view.agent !== kind) patch.agent = kind;
    if (Object.keys(patch).length) terms.mutate(m, (l) => L.setViewFields(l, pane, patch));
  }, [m, pane, title, kind, view.title, view.agent, viewOnly, gone]);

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
          actions={viewOnly ? [] : [{ label: t('chat.closePane'), onPress: () => void actions.closePane(m, pane) }]}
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
            transcriptPointer.current = e.target instanceof Element && !!e.target.closest('.conv-scroll');
          }}
          onMouseDownCapture={(e) => {
            if (e.target instanceof Element && e.target.closest('.conv-scroll')) transcriptPointer.current = true;
          }}
          onFocus={(e) => {
            if (e.target !== e.currentTarget) return;
            if (transcriptPointer.current) return;
            if (
              e.relatedTarget instanceof Element &&
              e.currentTarget.contains(e.relatedTarget) &&
              e.relatedTarget.closest('.conv-scroll')
            ) {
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
            onProjectMenu={cwd ? (e) => openMenu(e, folderMenu(m, cwd)) : undefined}
            onBranchOpen={gitEnabled ? () => showPanel('git') : undefined}
            viewOnly={viewOnly || !!handedOverTo}
            allowFull={allowFull}
            compactOptions={compactOptions}
            minimap={minimap}
            agentIcon={agentIcon}
            modelPicker={modelPicker}
            onFork={viewOnly ? undefined : onFork}
            onSideChat={viewOnly || gone || !!handedOverTo ? undefined : onSideChat}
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
