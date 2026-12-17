// A chat with a coding agent as a native view: the chat's events from a
// source (source.ts) reduced to items (model.ts) and drawn as a list that
// keeps to its end while the user is there, the cards that answer the
// agent at the places it asked, an active background tasks bar, and a
// composer (Composer.tsx) that hands the user's messages and commands to
// the source.
// The list virtualizes items to viewport + overscan (with ResizeObserver
// height caching and startTransition scroll updates); earlier/later pages from
// the source load on demand. Stored events are drawn as they come; live
// increments at most once a frame; hidden panes pause flushing and catch up in
// one commit when shown again.

import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react';
import { t } from '@workspace/session-i18n';
import type { MarkdownBase } from '../markdown/links';
import { selectScope } from '../selectionScope';
import { ContentHints } from '@workspace/ui/ContentHints';
import { AgentQueue } from './AgentQueue';
import { activeBackgroundTasks, BackgroundTasksBar } from './BackgroundTasksBar';
import { Composer, type ComposerHandle } from './Composer';
import { conversationHost } from './host';
import { ItemView } from './items';
import { agentKind, chatAdapter } from '@workspace/client-core/agents';
import { Minimap } from './Minimap';
import {
  blockingWaitingItems,
  hasClientMessage,
  itemById,
  NO_CAPABILITIES,
  waitingItems,
  type QueuedMessage,
} from '@workspace/conversation/model';
import { answeredOf, AnsweringContext, TimelineActionsContext, type Answering, type ItemContext, type TimelineActions } from './parts';
import { clearSavedScrolls, type SavedScrollState } from '@workspace/conversation/scrollState';
import type { BackgroundTask, ChatSource, SideChat } from '@workspace/conversation/source';
import type { ConversationExtras } from './viewProps';
import { backAtEnd, holdsEnd, SHOWN_ITEMS, stickToEnd } from './view/scrollHelpers';
import { JumpToLatestButton, SpokenLiveRegion, TimelineFooter, TimelineHeader } from './view/TurnBanners';
import { useConversationFind } from './view/useConversationFind';
import { sourceKey, userPrompts } from './view/useConversationStream';
import { OpenItemsContext, openItemsOf } from './view/openItems';
import { useVirtualSelection } from './view/useVirtualSelection';
import './conversation.css';

export { backAtEnd, clearSavedScrolls, holdsEnd, SHOWN_ITEMS, stickToEnd, userPrompts };
export type { SavedScrollState };

const EMPTY_QUEUED: readonly QueuedMessage[] = [];

/** What a parent may do with the view. */
export interface ConversationHandle {
  /** Focuses the composer, or the list when there is none. */
  focus(): void;
  /** Goes to the end of the conversation and holds there, as Jump to
   * Latest does (the terminal preview's after it sent a message). */
  scrollToEnd(): void;
}

export interface ConversationProps extends ConversationExtras {
  source: ChatSource;
  /** The agent's kind (kinds.ts), whose title the view names it by. */
  kind: string;
  /** Whether the pane is currently visible (false while kept mounted offscreen). */
  shown?: boolean;
  /** External request to jump to and open inline rewind on a specific user turn. */
  rewindRequest?: { seq: number; nonce: number };
  /** Machine and directory relative Markdown links and images resolve against. */
  base?: MarkdownBase;
  /** View only (also when the source says so): every control disabled. */
  viewOnly?: boolean;
  /** Hide the chat composer (used by Terminal Preview Curtain, which renders
   * its own fullscreen "Send to terminal" bar). */
  hideComposer?: boolean;
  /** Render images as clean placeholder blocks instead of inline data URLs. */
  imagePlaceholderOnly?: boolean;
  /** Draw the messages' minimap at the list's left (Minimap.tsx; the
   * setting chat.minimap). */
  minimap?: boolean;
  /** The chat's machine allows full access (its setting
   * chat.allowFullAccess; allowed when absent, the host deciding): without
   * it the configuration values that give it are shown unavailable. */
  allowFull?: boolean;
  /** A path the agent named was activated. */
  onOpenFile?(path: string, line?: number, col?: number): void;
  /** Optional FindTarget registry key (e.g. `paneFindKey(m, pane)`) for Cmd+F. */
  findKey?: string;
  /** Told the user's prompts in the conversation as loaded, oldest first,
   * whenever they change: the input history of a field outside it (the
   * terminal preview's Send to Terminal bar; the composer gets them
   * itself). */
  onUserPrompts?(prompts: readonly string[]): void;
  ref?: Ref<ConversationHandle>;
}

export function Conversation({
  source,
  kind,
  shown: isShown = true,
  rewindRequest,
  base,
  branch,
  onProjectMenu,
  onBranchOpen,
  viewOnly: viewOnlyProp,
  hideComposer = false,
  imagePlaceholderOnly = false,
  minimap = false,
  allowFull = true,
  onOpenFile,
  onOpenChat,
  agentIcon,
  modelPicker,
  compactOptions,
  pricingEnabled,
  onFork,
  onSideChat,
  findKey,
  onUserPrompts,
  ref,
}: ConversationProps) {
  const agent = agentKind(kind)?.title ?? t('conversation.agent');
  const viewOnly = !!viewOnlyProp || !!source.viewOnly;
  const convRootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const composerRef = useRef<ComposerHandle>(null);

  const [rewindTarget, setRewindTarget] = useState<{ source: ChatSource; seq: number; nonce: number } | undefined>(undefined);
  const handledRewindNonce = useRef(0);
  const clearRewindTarget = useCallback(() => setRewindTarget(undefined), []);

  const vs = useVirtualSelection({
    source,
    isShown,
    scrollRef,
    listRef,
    onReset: clearRewindTarget,
  });
  const { conv, convRef, win, away, earlier, later, layout, range, itemCount, visibleItems, topSpacer, bottomSpacer } = vs;

  // What the items call: the same functions for the view's life, calling
  // the parent's latest ones.
  const latest = useRef({ onOpenFile, onOpenChat, onFork, onSideChat, source });
  useLayoutEffect(() => {
    latest.current = { onOpenFile, onOpenChat, onFork, onSideChat, source };
  });
  const canOpen = !!onOpenFile;
  const canOpenChat = !!onOpenChat;
  const canTrust = !viewOnly && !!source.trust;
  const canUntrust = !viewOnly && !!source.untrust;
  const baseM = base?.m;
  const baseDir = base?.dir;
  const baseHome = base?.home;
  const stableBase = useMemo<MarkdownBase | undefined>(
    () => (baseM && baseDir ? { m: baseM, dir: baseDir, ...(baseHome ? { home: baseHome } : {}) } : undefined),
    [baseM, baseDir, baseHome],
  );
  const ctx = useMemo<ItemContext>(
    () => ({
      agent,
      base: stableBase,
      openFile: canOpen
        ? (((path: string, line?: number, col?: number) =>
            col !== undefined
              ? latest.current.onOpenFile?.(path, line, col)
              : latest.current.onOpenFile?.(path, line)) as ItemContext['openFile'])
        : undefined,
      openChat: canOpenChat ? (chatId, chatKind) => latest.current.onOpenChat?.(chatId, chatKind) : undefined,
      trust: canTrust ? () => latest.current.source.trust?.() ?? Promise.resolve() : undefined,
      untrust: canUntrust ? () => latest.current.source.untrust?.() ?? Promise.resolve() : undefined,
      imagePlaceholderOnly,
    }),
    [agent, stableBase, canOpen, canOpenChat, canTrust, canUntrust, imagePlaceholderOnly],
  );

  const state = conv.state;
  const caps = conv.chat?.capabilities ?? NO_CAPABILITIES;
  const working = state === 'working' || state === 'waiting' || (state === undefined && conv.turn === 'working');
  /** A blocking card that waits may be answered while the chat's turn runs. */
  const open = !viewOnly && (state === undefined || state === 'working' || state === 'waiting');
  /** An async question stays answerable across turn end unless closed/failed. */
  const openAsync = !viewOnly && state !== 'closed' && state !== 'failed';
  // The cards that wait: the same set while they are the same.
  const waitingKey = useMemo(() => waitingItems(conv).join('\n'), [conv]);
  const waitingSet = useMemo(() => new Set(waitingKey ? waitingKey.split('\n') : []), [waitingKey]);
  const blockingKey = useMemo(() => blockingWaitingItems(conv).join('\n'), [conv]);
  const blockingSet = useMemo(() => new Set(blockingKey ? blockingKey.split('\n') : []), [blockingKey]);
  const answering = useMemo<Answering>(
    () => ({
      open,
      openAsync,
      waiting: waitingSet,
      viewOnly,
      answered: answeredOf(source),
      respond: (permission, reply) => latest.current.source.respond(permission, reply),
      answer: (question, reply) => latest.current.source.answer(question, reply),
    }),
    [open, openAsync, waitingSet, viewOnly, source],
  );
  // Only blocking permissions/questions trigger the composer waiting banner.
  const waiting = open && blockingSet.size > 0;

  // Rewind is only enabled when the agent supports native rollback (preserving
  // prompt cache); agents without native rewind surface an explicit unsupported notice.
  const rewindReady = !viewOnly && !working && !conv.chat?.handedOff && !!source.rewind;
  const canRewind = rewindReady && !!caps.rewind;
  const rewindUnsupported = rewindReady && !caps.rewind && !!conv.chat;
  const rewindFiles = !!caps.rewindFiles;
  const canFork = !viewOnly && !working && !!onFork;
  const nativeFork = !!caps.fork;
  // ACP session/fork clones the full session only; mid-history partial forks
  // fall back to a lossy Markdown summary on ACP agents.
  const nativePartialFork = !!caps.fork && chatAdapter(kind) !== 'acp';
  const canStopTask = !viewOnly && !!caps.stopTask && !!source.stopTask;

  // The user's prompts, the same array while they are the same (an agent's
  // streamed text changes the items, not them).
  const promptsRef = useRef<string[]>([]);
  const prompts = useMemo(() => {
    const next = userPrompts(conv.items);
    const prev = promptsRef.current;
    if (next.length === prev.length && next.every((p, i) => p === prev[i])) return prev;
    promptsRef.current = next;
    return next;
  }, [conv.items]);
  useEffect(() => {
    onUserPrompts?.(prompts);
  }, [prompts, onUserPrompts]);

  const lastUserSeq = useMemo(() => {
    for (let i = conv.items.length - 1; i >= 0; i--) {
      const it = conv.items[i];
      if (it.kind === 'message' && it.role === 'user' && it.seq !== undefined) return it.seq;
    }
    return undefined;
  }, [conv.items]);

  const tasksByToolCall = useMemo<ReadonlyMap<string, BackgroundTask>>(() => {
    const map = new Map<string, BackgroundTask>();
    for (const task of conv.chat?.tasks ?? []) {
      if (task.toolCallId) map.set(task.toolCallId, task);
    }
    return map;
  }, [conv.chat?.tasks]);

  const questionSourceKey = useMemo(() => {
    const ids: string[] = [];
    for (const it of conv.items) {
      if (it.kind === 'question' && it.sourceItem) ids.push(`message:agent:item:${it.sourceItem}`);
    }
    return ids.join('\n');
  }, [conv.items]);
  const questionSourceItems = useMemo<ReadonlySet<string>>(
    () => new Set(questionSourceKey ? questionSourceKey.split('\n') : []),
    [questionSourceKey],
  );

  const prefillComposer = useCallback(
    (value: string) => {
      if (latest.current.source === source) composerRef.current?.append(value);
    },
    [source],
  );

  const activeRewindTarget = rewindTarget?.source === source ? rewindTarget : undefined;
  const timelineActions = useMemo<TimelineActions>(
    () => ({
      rewind: canRewind ? (seq, opts) => latest.current.source.rewind!(seq, opts) : undefined,
      rewindUnsupported,
      rewindFiles,
      prefillComposer: canRewind ? prefillComposer : undefined,
      rewindTarget: canRewind ? activeRewindTarget : undefined,
      clearRewindTarget: activeRewindTarget
        ? () => setRewindTarget((current) => (current === activeRewindTarget ? undefined : current))
        : undefined,
      fork: canFork ? (upToSeq) => latest.current.onFork?.(upToSeq) : undefined,
      nativeFork,
      nativePartialFork,
      lastUserSeq,
      stopTask: canStopTask ? (taskId) => latest.current.source.stopTask!(taskId) : undefined,
      tasksByToolCall,
      questionSourceItems,
    }),
    [
      canRewind,
      rewindUnsupported,
      rewindFiles,
      prefillComposer,
      activeRewindTarget,
      canFork,
      nativeFork,
      nativePartialFork,
      lastUserSeq,
      canStopTask,
      tasksByToolCall,
      questionSourceItems,
    ],
  );

  const activeTasks = useMemo(() => activeBackgroundTasks(conv, kind), [conv, kind]);
  const deliveredIdsKey = useMemo(() => {
    const ids: string[] = [];
    for (const it of conv.items) if (it.id.startsWith('message:user:c:')) ids.push(it.id);
    for (const q of conv.queued ?? EMPTY_QUEUED) if (q.clientId) ids.push(`q:${q.clientId}`);
    return ids.join('\n');
  }, [conv.items, conv.queued]);
  const delivered = useCallback(
    (clientId: string) => hasClientMessage(convRef.current, clientId),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [deliveredIdsKey],
  );

  useImperativeHandle(
    ref,
    () => ({
      focus: () => (inputRef.current && !inputRef.current.disabled ? inputRef.current : scrollRef.current)?.focus(),
      scrollToEnd: vs.toEnd,
    }),
    [vs.toEnd],
  );

  // External rewind request from the pane header turn picker: reveal the turn
  // and open its inline rewind confirmation panel.
  useEffect(() => {
    if (!rewindRequest || !canRewind || rewindRequest.nonce === handledRewindNonce.current) return;
    const target = conv.items.find((it) => it.kind === 'message' && it.role === 'user' && it.seq === rewindRequest.seq);
    if (!target) return;
    handledRewindNonce.current = rewindRequest.nonce;
    vs.clearRestore();
    vs.jumpToItem(target.id);
    setRewindTarget({ source, ...rewindRequest });
  }, [rewindRequest, canRewind, conv.items, source, vs.clearRestore, vs.jumpToItem]);

  const waitingSetsRef = useRef({ blockingSet, waitingSet });
  waitingSetsRef.current = { blockingSet, waitingSet };
  const jumpToItemRef = useRef(vs.jumpToItem);
  jumpToItemRef.current = vs.jumpToItem;

  /** Shows the card that waits for the user, and gives it the keyboard. */
  const showWaiting = useCallback(() => {
    const { blockingSet: b, waitingSet: w } = waitingSetsRef.current;
    const id = Array.from(b).at(-1) ?? Array.from(w).at(-1);
    if (id === undefined) return;
    jumpToItemRef.current(id);
  }, []);

  const stopTask = useCallback((taskId: string) => latest.current.source.stopTask!(taskId), []);
  const hasConvItem = useCallback((id: string) => itemById(convRef.current, id) !== undefined, [convRef]);

  const activity =
    conv.activity === 'compacting'
      ? t('conversation.compacting')
      : state === 'starting'
        ? t('conversation.starting', { agent })
        : t('conversation.working');

  const find = useConversationFind({
    items: conv.items,
    rangeStart: range.start,
    rangeEnd: range.end,
    isShown,
    findKey,
    sourceId: source.id,
    convRootRef,
    scrollRef,
    listRef,
    jumpToItem: vs.jumpToItem,
  });

  // What the user opened in this chat stays open as items are drawn again.
  const openItems = useMemo(() => openItemsOf(source), [source]);

  // Side chats (`/btw`): a fork through the newest finished reply, also
  // while a later one runs; the agent's own fork of its session or none.
  const hasReply = useMemo(() => conv.items.some((it) => it.kind === 'message' && it.role === 'agent'), [conv.items]);
  const canSide = !!onSideChat && !viewOnly;
  const side = useMemo<SideChat | undefined>(
    () =>
      canSide
        ? {
            unsupported: !caps.fork,
            notReady: !caps.fork ? t('conversation.side.unsupported', { agent }) : hasReply ? undefined : t('conversation.side.noReply'),
            open: (question) => latest.current.onSideChat!(question),
          }
        : undefined,
    [canSide, caps.fork, hasReply, agent],
  );

  const { FindBar: PaneFindBar, transcriptMenu } = conversationHost;
  return (
    <div ref={convRootRef} className="conv">
      <div className="conv-main">
        {find.finding && PaneFindBar && (
          <PaneFindBar
            query={find.findQuery}
            onQueryChange={find.setFindQuery}
            total={find.totalMatches}
            selected={find.effectiveFindIndex}
            focusSeq={find.findFocusSeq}
            onPrevious={() => find.stepConvFind(-1)}
            onNext={() => find.stepConvFind(1)}
            onClose={find.closeConvFind}
            caseSensitive={find.findCase}
            onToggleCaseSensitive={find.toggleFindCase}
            regex={find.findRegex}
            onToggleRegex={find.toggleFindRegex}
            invalid={find.invalidRegex}
          />
        )}
        <ContentHints container={scrollRef}>
          <div
            ref={scrollRef}
            className="conv-scroll"
            {...selectScope}
            role="log"
            aria-live="off"
            aria-label={t('conversation.list', { agent })}
            onContextMenu={
              transcriptMenu &&
              ((e) =>
                transcriptMenu(e, {
                  getItem: (id) => itemById(convRef.current, id),
                  openFile: ctx.openFile as ((path: string, line?: number, col?: number) => void) | undefined,
                  machine: stableBase?.m,
                  dir: stableBase?.dir,
                  quote: !viewOnly && composerRef.current ? (text) => composerRef.current?.append(text) : undefined,
                }))
            }
            tabIndex={0}
            onScroll={vs.onScroll}
            onWheel={vs.onWheel}
            onPointerDown={vs.onPointerDown}
            onTouchStart={vs.onTouchStart}
            onTouchMove={vs.onTouchMove}
            onKeyDown={vs.clearRestore}
          >
            <div ref={listRef} className="conv-list">
              <TimelineHeader
                hasItems={itemCount > 0}
                atStart={range.start === 0}
                earlier={earlier}
                unknown={conv.unknown}
                onLoadEarlier={vs.loadEarlier}
              />
              {topSpacer > 0 && <div className="conv-spacer conv-spacer-top" style={{ height: topSpacer }} aria-hidden="true" />}
              <AnsweringContext.Provider value={answering}>
                <TimelineActionsContext.Provider key={sourceKey(source)} value={timelineActions}>
                  <OpenItemsContext.Provider value={openItems}>
                    {visibleItems.map((it) => (
                      <ItemView key={it.id} item={it} ctx={ctx} />
                    ))}
                  </OpenItemsContext.Provider>
                </TimelineActionsContext.Provider>
              </AnsweringContext.Provider>
              {bottomSpacer > 0 && <div className="conv-spacer conv-spacer-bottom" style={{ height: bottomSpacer }} aria-hidden="true" />}
              <TimelineFooter
                agent={agent}
                itemCount={itemCount}
                atEndOfList={range.end === itemCount}
                hasLater={win.hasLater}
                later={later}
                loading={win.loading}
                working={working}
                state={state}
                activity={activity}
                unknown={conv.unknown}
                onLoadLater={vs.loadLater}
              />
            </div>
          </div>
        </ContentHints>
        {minimap && (
          <Minimap
            items={conv.items}
            layout={layout}
            scrollRef={scrollRef}
            agent={agent}
            earlier={earlier}
            onLoadEarlier={vs.loadEarlier}
            onJump={vs.showFromMinimap}
          />
        )}
        <JumpToLatestButton show={away || win.hasLater} onClick={vs.toEnd} />
      </div>
      <SpokenLiveRegion items={conv.items} waiting={waiting} agent={agent} />
      {conv.agentQueue && <AgentQueue queue={conv.agentQueue} agent={agent} />}
      <BackgroundTasksBar
        tasks={activeTasks}
        agent={agent}
        viewOnly={viewOnly}
        canStop={canStopTask}
        onStopTask={canStopTask ? stopTask : undefined}
        onJumpToItem={vs.jumpToItem}
        hasItem={hasConvItem}
      />
      {!hideComposer && (
        <Composer
          key={sourceKey(source)}
          source={source}
          kind={kind}
          agent={agent}
          agentIcon={agentIcon}
          base={stableBase}
          branch={branch}
          onProjectMenu={onProjectMenu}
          onBranchOpen={onBranchOpen}
          activity={conv.activity}
          modelPicker={modelPicker}
          compactOptions={compactOptions}
          pricingEnabled={pricingEnabled}
          chat={conv.chat}
          usage={conv.usage}
          queued={conv.queued ?? EMPTY_QUEUED}
          working={working}
          waiting={waiting}
          state={state}
          stateError={conv.stateError}
          viewOnly={viewOnly}
          allowFull={allowFull}
          onShowWaiting={showWaiting}
          delivered={delivered}
          inputRef={inputRef}
          composerRef={composerRef}
          history={prompts}
          onSend={vs.toEnd}
          side={side}
        />
      )}
    </div>
  );
}
