// A chat with a coding agent as a native view: the chat's events from a
// source (source.ts) reduced to items (model.ts) and drawn as a list that
// keeps to its end while the user is there, the cards that answer the
// agent at the places it asked, an active background tasks bar, and a
// composer (Composer.tsx) that hands the user's messages and commands to
// the source.
// The list draws the last SHOWN_ITEMS items; earlier ones, and then the
// source's earlier pages, come on request. Stored events are drawn as they
// come; live increments (text as the agent writes it) at most once a frame.

import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react';
import { ArrowDown, MessagesSquare } from 'lucide-react';
import { t } from '../i18n';
import type { MarkdownBase } from '../markdown/links';
import { activeBackgroundTasks, BackgroundTasksBar } from './BackgroundTasksBar';
import { Composer, type ComposerHandle } from './Composer';
import { spokenText } from './format';
import { ItemView } from './items';
import { agentKind, chatAdapter } from './kinds';
import {
  blockingWaitingItems,
  blocksText,
  emptyConversation,
  hasClientMessage,
  itemById,
  itemSeq,
  NO_CAPABILITIES,
  take,
  waitingItems,
  type Conversation as State,
  type SourceEvent,
} from './model';
import { answeredOf, AnsweringContext, TimelineActionsContext, type Answering, type ItemContext, type TimelineActions } from './parts';
import { clearSavedScrolls, deleteSavedScroll, getSavedScroll, setSavedScroll, type SavedScrollState } from './scrollState';
import type { BackgroundTask, ChatSource, ConversationExtras, WindowState } from './source';
import './conversation.css';

export { clearSavedScrolls, type SavedScrollState };

/** What a parent may do with the view. */
export interface ConversationHandle {
  /** Focuses the composer, or the list when there is none. */
  focus(): void;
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
  /** The chat's machine allows full access (its setting
   * chat.allowFullAccess; allowed when absent, the host deciding): without
   * it the configuration values that give it are shown unavailable. */
  allowFull?: boolean;
  /** A path the agent named was activated. */
  onOpenFile?(path: string, line?: number): void;
  ref?: Ref<ConversationHandle>;
}

/** How long a restored scroll position stays anchored against async lazy-render
 * height shifts (Markdown, KaTeX, Shiki) after the last resize. */
const RESTORE_SETTLE_MS = 600;
/** Proximity to top/bottom edge (px) that auto-triggers on-demand history paging. */
const AUTO_LOAD_MARGIN = 300;

function findItemEl(list: HTMLElement, id: string): HTMLElement | undefined {
  const nodes = list.querySelectorAll<HTMLElement>('[data-item]');
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].getAttribute('data-item') === id) return nodes[i];
  }
  return undefined;
}

/** Finds the first visible `[data-item]` element in the scroll container via
 * binary search on `list.children` (O(log N) layout queries). Returns empty
 * object when layout geometry is unavailable (e.g. jsdom). */
function findAnchorItem(el: HTMLElement, list: HTMLElement | null): { anchorItemId?: string; anchorOffset?: number } {
  if (!list || !list.children.length) return {};
  const viewRect = el.getBoundingClientRect();
  const kids = list.children;
  let lo = 0;
  let hi = kids.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const rect = (kids[mid] as HTMLElement).getBoundingClientRect();
    if (rect.height === 0 && rect.bottom === 0 && viewRect.top === 0) return {};
    if (rect.bottom > viewRect.top + 1) {
      found = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  if (found < 0) return {};
  for (let i = found; i < Math.min(kids.length, found + 4); i++) {
    const node = kids[i] as HTMLElement;
    const id = node.getAttribute('data-item');
    if (!id) continue;
    const rect = node.getBoundingClientRect();
    if (rect.height > 0) return { anchorItemId: id, anchorOffset: rect.top - viewRect.top };
  }
  return {};
}

/** Applies a saved non-atEnd scroll position to `el`, preferring the anchored
 * item when rendered with non-zero layout geometry and falling back to
 * `saved.scrollTop`. Returns the resulting scrollTop applied. */
function applySavedScroll(el: HTMLElement, list: HTMLElement | null, saved: SavedScrollState): number {
  if (saved.anchorItemId && list) {
    const target = findItemEl(list, saved.anchorItemId);
    if (target) {
      const itemRect = target.getBoundingClientRect();
      if (itemRect.height > 0) {
        const viewTop = el.getBoundingClientRect().top;
        const delta = itemRect.top - viewTop - (saved.anchorOffset ?? 0);
        if (Math.abs(delta) > 0.5) el.scrollTop += delta;
        return el.scrollTop;
      }
    }
  }
  el.scrollTop = saved.scrollTop;
  return el.scrollTop;
}

/** The most items the list draws at first, and how many more each "Show
 * earlier" draws. */
export const SHOWN_ITEMS = 300;

/** How close to the end (CSS pixels) the list counts as at its end. */
const END_SLACK = 24;

/** The most of the agent's last message read out. */
const SPOKEN = 2000;

/** How long live increments wait for a frame at most (a page in the
 * background draws no frames). */
const FRAME_WAIT_MS = 250;

/** Whether a list scrolled so is at its end, where it stays as items come. */
export function stickToEnd(scrollTop: number, scrollHeight: number, clientHeight: number): boolean {
  return scrollHeight - scrollTop - clientHeight <= END_SLACK;
}

/** Whether a list that held at its end still does after a scroll: a move up
 * leaves it however small (a slow swipe moves a few pixels at a time, and
 * new output would pull it back before it got past END_SLACK), but not the
 * browser's clamp when the content got shorter, which leaves it at its very
 * end; a list away from its end comes back within END_SLACK of it. */
export function holdsEnd(wasAtEnd: boolean, movedUp: boolean, scrollTop: number, scrollHeight: number, clientHeight: number): boolean {
  if (wasAtEnd && movedUp) return scrollHeight - scrollTop - clientHeight <= 1;
  return stickToEnd(scrollTop, scrollHeight, clientHeight);
}

/** Whether a list the user moved up off its end (leftByUser) is back at it
 * after a scroll: only when the user brought it back down within END_SLACK
 * of the end (down: the user's last wheel or swipe went down, or the scroll
 * went down by the user's move, the scrollbar or a key). Neither the slack
 * alone nor the scroll's direction does: the move's own scroll is within the
 * slack at first, and output followed to the end in the frame of the move
 * takes the list further down than a slow move takes it up, so that scroll
 * goes down. */
export function backAtEnd(down: boolean, scrollTop: number, scrollHeight: number, clientHeight: number): boolean {
  return down && stickToEnd(scrollTop, scrollHeight, clientHeight);
}

const sourceKeys = new WeakMap<ChatSource, number>();
let nextKey = 0;
function sourceKey(s: ChatSource): number {
  let k = sourceKeys.get(s);
  if (k === undefined) sourceKeys.set(s, (k = ++nextKey));
  return k;
}

/** What a batch of events did besides adding items: put items before the
 * others (how many the list grew by), or started over. */
type Taken = { grown: number } | { reset: true };

/** The conversation before any event, shared: the reducer never writes
 * into a state it is given. */
const EMPTY: State = Object.freeze({ ...emptyConversation(), items: Object.freeze([]) as never, byId: Object.freeze({}) });

const isLive = (ev: SourceEvent) => typeof ev === 'object' && ev !== null && (ev as { live?: unknown }).live === true;

/** The conversation of a source, taken a batch of events at a time: stored
 * events at once (a microtask), live increments at the next frame; onTaken
 * hears of a batch that put items before the others or started over,
 * before it is drawn. */
function useConversation(source: ChatSource, onTaken: (what: Taken) => void) {
  const state = useRef<State>(EMPTY);
  const [shown, setShown] = useState({ source, conv: EMPTY });
  const taken = useRef(onTaken);
  useLayoutEffect(() => {
    taken.current = onTaken;
  });
  useEffect(() => {
    let queue: SourceEvent[] = [];
    let live = true;
    let initializing = true;
    let micro = false;
    let frame: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    state.current = EMPTY;
    // The events a source gives at once (a page, a frame's increments) are
    // reduced together: the list is copied once for them and drawn once.
    const flush = () => {
      micro = false;
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearTimeout(timer);
      frame = timer = undefined;
      if (!live || !queue.length) return;
      const batch = queue;
      queue = [];
      const cur = state.current;
      const next = take(cur, batch);
      if (next === cur) return;
      const first = cur.first;
      if (batch.some((ev) => ev.t === 'reset')) taken.current({ reset: true });
      else if (
        first !== undefined &&
        batch.some((ev) => ev.t !== 'reset' && ev.t !== 'reattach' && !isLive(ev) && typeof ev.seq === 'number' && ev.seq < first)
      )
        taken.current({ grown: next.items.length - cur.items.length });
      state.current = next;
      setShown({ source, conv: next });
    };
    const off = source.subscribe((ev) => {
      // An event is an object: what else a machine sent is passed over.
      if (typeof ev !== 'object' || ev === null) return;
      queue.push(ev);
      if (initializing) return;
      if (!isLive(ev)) {
        if (!micro) {
          micro = true;
          queueMicrotask(flush);
        }
        return;
      }
      if (frame === undefined && timer === undefined) {
        if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(flush);
        timer = setTimeout(flush, FRAME_WAIT_MS);
      }
    });
    initializing = false;
    // Synchronously flush initial replay so the list renders populated on its
    // first paint instead of flashing EMPTY and chasing the bottom across frames.
    if (queue.length) flush();
    else setShown({ source, conv: EMPTY });
    return () => {
      live = false;
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearTimeout(timer);
      off();
    };
  }, [source]);
  // Until the effect has run for a new source, the old one's items are not
  // its.
  return shown.source === source ? shown.conv : EMPTY;
}

export function Conversation({
  source,
  kind,
  shown: isShown = true,
  rewindRequest,
  base,
  branch,
  viewOnly: viewOnlyProp,
  hideComposer = false,
  imagePlaceholderOnly = false,
  allowFull = true,
  onOpenFile,
  onOpenChat,
  agentIcon,
  modelPicker,
  compactOptions,
  onFork,
  ref,
}: ConversationProps) {
  const agent = agentKind(kind)?.title ?? t('conversation.agent');
  const viewOnly = !!viewOnlyProp || !!source.viewOnly;
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const composerRef = useRef<ComposerHandle>(null);

  const initialSaved = getSavedScroll(source.id);
  const atEnd = useRef(initialSaved ? initialSaved.atEnd : true);
  /** Saved scroll position being actively re-applied during mount / unhide layout shifts. */
  const restoreRef = useRef<SavedScrollState | undefined>(initialSaved && !initialSaved.atEnd ? initialSaved : undefined);
  /** Last scrollTop written programmatically by restore, so its async scroll event does not cancel anchoring. */
  const lastRestoredTop = useRef<number | undefined>(undefined);
  /** Most recently captured browsing state (survives hiding via `display: none`). */
  const lastKnownScroll = useRef<SavedScrollState | undefined>(initialSaved);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** The list's distance from its end to keep when items come before those
   * shown. */
  const anchor = useRef<number | undefined>(undefined);
  /** An item to show and focus once it is drawn. */
  const reveal = useRef<string | undefined>(undefined);
  const [away, setAway] = useState(() => (initialSaved ? !initialSaved.atEnd : false));
  /** The list's scrollTop at its last scroll event, to tell a move up. */
  const lastTop = useRef<number | undefined>(undefined);
  /** Where a touch was, to tell a swipe that moves the list up. */
  const touchY = useRef<number | undefined>(undefined);
  /** Whether the user moved the list up off its end (backAtEnd), and
   * whether the user's last move (a wheel, a swipe) went down. */
  const leftByUser = useRef(false);
  const goingDown = useRef(false);
  /** Whether the view followed the output to the end since the last scroll
   * event, whose direction then is not the user's alone. */
  const followed = useRef(false);
  const follow = (el: HTMLElement) => {
    el.scrollTop = el.scrollHeight;
    followed.current = true;
  };
  /** While the user reads away from the end, the first item shown then: the
   * items that come do not push it out of the window of items drawn. */
  const [pinned, setPinned] = useState<string | undefined>(undefined);
  const [limit, setLimit] = useState(() => Math.max(SHOWN_ITEMS, initialSaved?.limit ?? SHOWN_ITEMS));
  const [earlier, setEarlier] = useState<'idle' | 'loading' | 'none'>('idle');
  const [later, setLater] = useState<'idle' | 'loading'>('idle');
  const [win, setWin] = useState<WindowState>(() => ({
    loading: false,
    hasEarlier: Boolean(source.loadEarlier),
    hasLater: false,
  }));
  const [rewindTarget, setRewindTarget] = useState<{ seq: number; nonce: number } | undefined>(undefined);
  const handledRewindNonce = useRef(0);

  const shownRef = useRef(isShown);
  shownRef.current = isShown;
  const prevShown = useRef(isShown);
  const limitRef = useRef(limit);
  limitRef.current = limit;
  const sourceIdRef = useRef(source.id);
  sourceIdRef.current = source.id;
  const convRef = useRef<State>(EMPTY);
  const winRef = useRef<WindowState>(win);
  winRef.current = win;

  useEffect(() => {
    if (!source.subscribeWindow) {
      setWin({ loading: false, hasEarlier: Boolean(source.loadEarlier), hasLater: false });
      return;
    }
    return source.subscribeWindow((next) => setWin(next));
  }, [source]);

  const clearRestore = useCallback(() => {
    restoreRef.current = undefined;
    lastRestoredTop.current = undefined;
    if (settleTimer.current !== undefined) {
      clearTimeout(settleTimer.current);
      settleTimer.current = undefined;
    }
  }, []);

  const armSettle = useCallback(() => {
    if (!restoreRef.current) return;
    if (settleTimer.current !== undefined) clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => {
      restoreRef.current = undefined;
      lastRestoredTop.current = undefined;
      settleTimer.current = undefined;
    }, RESTORE_SETTLE_MS);
  }, []);

  const applyRestore = useCallback(() => {
    const el = scrollRef.current;
    const saved = restoreRef.current;
    if (!el || !saved) return;
    lastRestoredTop.current = applySavedScroll(el, listRef.current, saved);
  }, []);

  const recordScroll = useCallback((el: HTMLElement, endOverride?: boolean, immediate = false) => {
    if (el.clientHeight === 0 || el.scrollHeight === 0) return;
    const end = winRef.current.hasLater ? false : (endOverride ?? stickToEnd(el.scrollTop, el.scrollHeight, el.clientHeight));
    const anchorInfo = end ? undefined : findAnchorItem(el, listRef.current);
    const anchorSeq = anchorInfo?.anchorItemId ? itemSeq(convRef.current, anchorInfo.anchorItemId) : undefined;
    const next: SavedScrollState = {
      atEnd: end,
      scrollTop: el.scrollTop,
      limit: limitRef.current,
      ...anchorInfo,
      ...(anchorSeq !== undefined ? { anchorSeq } : {}),
    };
    lastKnownScroll.current = next;
    setSavedScroll(sourceIdRef.current, next, immediate);
  }, []);

  /** Keeps the user's place while items come before those shown. */
  const keep = () => {
    const el = scrollRef.current;
    if (el) anchor.current = el.scrollHeight - el.scrollTop;
  };
  // An earlier page is drawn whole: the user asked for it.
  const conv = useConversation(source, (what) => {
    if ('reset' in what) {
      deleteSavedScroll(sourceIdRef.current);
      lastKnownScroll.current = undefined;
      clearRestore();
      setLimit(SHOWN_ITEMS);
      setEarlier('idle');
      setLater('idle');
      atEnd.current = true;
      leftByUser.current = false;
      setAway(false);
      setRewindTarget(undefined);
      return;
    }
    keep();
    if (what.grown > 0) setLimit((l) => l + what.grown);
  });
  convRef.current = conv;

  // The view starts over with another source (loading any saved browsing state).
  const [shownSource, setShownSource] = useState(source);
  if (shownSource !== source) {
    const nextSaved = getSavedScroll(source.id);
    setShownSource(source);
    setLimit(Math.max(SHOWN_ITEMS, nextSaved?.limit ?? SHOWN_ITEMS));
    setEarlier('idle');
    setLater('idle');
    setAway(nextSaved ? !nextSaved.atEnd : false);
    setRewindTarget(undefined);
  }
  const latestSource = useRef(source);
  useLayoutEffect(() => {
    const prev = latestSource.current;
    if (prev !== source) {
      const nextSaved = getSavedScroll(source.id);
      atEnd.current = nextSaved ? nextSaved.atEnd : true;
      leftByUser.current = false;
      restoreRef.current = nextSaved && !nextSaved.atEnd ? nextSaved : undefined;
      lastKnownScroll.current = nextSaved;
      lastRestoredTop.current = undefined;
    }
    latestSource.current = source;
    return () => {
      clearRestore();
      const el = scrollRef.current;
      if (el && shownRef.current && el.clientHeight > 0 && el.scrollHeight > 0) {
        const end = winRef.current.hasLater ? false : stickToEnd(el.scrollTop, el.scrollHeight, el.clientHeight);
        const anchorInfo = end ? undefined : findAnchorItem(el, listRef.current);
        const anchorSeq = anchorInfo?.anchorItemId ? itemSeq(convRef.current, anchorInfo.anchorItemId) : undefined;
        const next: SavedScrollState = {
          atEnd: end,
          scrollTop: el.scrollTop,
          limit: limitRef.current,
          ...anchorInfo,
          ...(anchorSeq !== undefined ? { anchorSeq } : {}),
        };
        lastKnownScroll.current = next;
        setSavedScroll(source.id, next, true);
      } else if (lastKnownScroll.current) {
        setSavedScroll(source.id, lastKnownScroll.current, true);
      }
    };
  }, [source, clearRestore]);

  // What the items call: the same functions for the view's life, calling
  // the parent's latest ones.
  const latest = useRef({ onOpenFile, onOpenChat, onFork, source });
  useLayoutEffect(() => {
    latest.current = { onOpenFile, onOpenChat, onFork, source };
  });
  const canOpen = !!onOpenFile;
  const canOpenChat = !!onOpenChat;
  const canTrust = !viewOnly && !!source.trust;
  const canUntrust = !viewOnly && !!source.untrust;
  const baseM = base?.m;
  const baseDir = base?.dir;
  const stableBase = useMemo<MarkdownBase | undefined>(() => (baseM && baseDir ? { m: baseM, dir: baseDir } : undefined), [baseM, baseDir]);
  const ctx = useMemo<ItemContext>(
    () => ({
      agent,
      base: stableBase,
      openFile: canOpen ? (path, line) => latest.current.onOpenFile?.(path, line) : undefined,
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

  const prefillComposer = useCallback((value: string) => {
    composerRef.current?.setDraft(value);
  }, []);
  const clearRewindTarget = useCallback(() => setRewindTarget(undefined), []);

  const timelineActions = useMemo<TimelineActions>(
    () => ({
      rewind: canRewind ? (seq, opts) => latest.current.source.rewind!(seq, opts) : undefined,
      rewindUnsupported,
      rewindFiles,
      prefillComposer: canRewind ? prefillComposer : undefined,
      rewindTarget: canRewind ? rewindTarget : undefined,
      clearRewindTarget,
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
      rewindTarget,
      clearRewindTarget,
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
  const delivered = useCallback((clientId: string) => hasClientMessage(conv, clientId), [conv]);

  useImperativeHandle(
    ref,
    () => ({ focus: () => (inputRef.current && !inputRef.current.disabled ? inputRef.current : scrollRef.current)?.focus() }),
    [],
  );

  const toEnd = useCallback(() => {
    clearRestore();
    leftByUser.current = false;
    atEnd.current = true;
    setAway(false);
    if (winRef.current.hasLater && latestSource.current.jumpToLatest) {
      void latestSource.current.jumpToLatest();
      return;
    }
    const el = scrollRef.current;
    if (el) {
      follow(el);
      recordScroll(el, true, true);
    }
  }, [clearRestore, recordScroll]);

  const loadEarlier = useCallback(() => {
    const from = latestSource.current;
    if (!from.loadEarlier || earlier === 'loading') return;
    setEarlier('loading');
    from.loadEarlier().then(
      (more) => from === latestSource.current && setEarlier(more ? 'idle' : 'none'),
      () => from === latestSource.current && setEarlier('idle'),
    );
  }, [earlier]);

  const loadLater = useCallback(() => {
    const from = latestSource.current;
    if (!from.loadLater || later === 'loading' || !winRef.current.hasLater) return;
    setLater('loading');
    from.loadLater().then(
      () => from === latestSource.current && setLater('idle'),
      () => from === latestSource.current && setLater('idle'),
    );
  }, [later]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el || !shownRef.current || el.clientHeight === 0 || el.scrollHeight === 0) return;
    const movedUp = lastTop.current !== undefined && el.scrollTop < lastTop.current - 0.5;
    // Down by the user's move: not when the view followed the output since.
    const movedDown = lastTop.current !== undefined && el.scrollTop > lastTop.current + 0.5 && !followed.current;
    lastTop.current = el.scrollTop;
    followed.current = false;
    if (restoreRef.current) {
      // Ignore the browser's async scroll notification from our own restore assignment;
      // any other scrollTop change means the user scrolled manually.
      if (lastRestoredTop.current !== undefined && Math.abs(el.scrollTop - lastRestoredTop.current) <= 2) return;
      clearRestore();
    }
    const end = winRef.current.hasLater
      ? false
      : leftByUser.current
        ? backAtEnd(goingDown.current || movedDown, el.scrollTop, el.scrollHeight, el.clientHeight)
        : holdsEnd(atEnd.current, movedUp, el.scrollTop, el.scrollHeight, el.clientHeight);
    // A move up leaves the end as the user's, also when its scroll is told
    // before its wheel event (a passive listener's).
    if (end) leftByUser.current = false;
    else if (movedUp) leftByUser.current = true;
    atEnd.current = end;
    setAway(!end);
    recordScroll(el, end);

    // Auto-load on demand when scrolling near top or bottom of a windowed log.
    if (movedUp && el.scrollTop < AUTO_LOAD_MARGIN) {
      if (hiddenRef.current > 0) {
        keep();
        setLimit((l) => l + SHOWN_ITEMS);
      } else if (source.loadEarlier && winRef.current.hasEarlier && earlier === 'idle') {
        loadEarlier();
      }
    } else if (movedDown && winRef.current.hasLater && source.loadLater && later === 'idle') {
      if (el.scrollHeight - el.scrollTop - el.clientHeight < AUTO_LOAD_MARGIN) {
        loadLater();
      }
    }
  };

  /** The user moves the list up (a wheel, a swipe): it leaves its end at
   * once, before output that comes before the scroll event pulls it back.
   * Nothing when there is nothing above to go to. */
  const leaveEnd = () => {
    goingDown.current = false;
    const el = scrollRef.current;
    if (!el || el.scrollTop <= 0) return;
    leftByUser.current = true;
    if (!atEnd.current) return;
    atEnd.current = false;
    setAway(true);
  };
  const onWheel = (e: React.WheelEvent) => {
    clearRestore();
    if (e.ctrlKey || !e.deltaY) return;
    if (e.deltaY < 0) leaveEnd();
    else goingDown.current = true;
  };
  const onTouchStart = (e: React.TouchEvent) => {
    clearRestore();
    touchY.current = e.touches[0]?.clientY;
  };
  const onTouchMove = (e: React.TouchEvent) => {
    const y = e.touches[0]?.clientY;
    // A finger moving down moves the list up.
    if (y !== undefined && touchY.current !== undefined && y > touchY.current) leaveEnd();
    else if (y !== undefined && touchY.current !== undefined && y < touchY.current) goingDown.current = true;
    touchY.current = y;
  };

  // The window of items drawn: the last `limit`, but while the user reads
  // away from the end not past the item first shown then, which new items
  // would otherwise push out from under the reader.
  const pinnedAt = pinned === undefined ? -1 : conv.items.findIndex((it) => it.id === pinned);
  const trimmed = Math.max(0, conv.items.length - limit);
  const hidden = pinnedAt >= 0 ? Math.min(trimmed, pinnedAt) : trimmed;
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const visibleItems = hidden ? conv.items.slice(hidden) : conv.items;
  const firstShown = visibleItems[0]?.id;
  useLayoutEffect(() => {
    // Away from the end the first item shown stays (earlier ones shown since
    // move it up); at the end the window follows the newest again.
    const next = away ? firstShown : undefined;
    if (next !== pinned) setPinned(next);
  }, [away, firstShown, pinned]);

  const focusReveal = useCallback(() => {
    if (!shownRef.current) return;
    const id = reveal.current;
    const list = listRef.current;
    if (!id || !list) return;
    const targetItem = findItemEl(list, id);
    if (!targetItem) return;
    reveal.current = undefined;
    targetItem.scrollIntoView?.({ block: 'center' });
    const target = targetItem.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled)') ?? targetItem;
    target.focus();
  }, []);

  /** Shows and focuses an item in the timeline, expanding hidden items if needed. */
  const jumpToItem = useCallback(
    (id: string) => {
      const at = conv.items.findIndex((it) => it.id === id);
      if (at >= 0 && at < hidden) setLimit(conv.items.length - at);
      reveal.current = id;
      focusReveal();
    },
    [conv.items, hidden, focusReveal],
  );

  // External rewind request from the pane header turn picker: reveal the turn
  // and open its inline rewind confirmation panel.
  useEffect(() => {
    if (!rewindRequest || !canRewind || rewindRequest.nonce === handledRewindNonce.current) return;
    const target = conv.items.find((it) => it.kind === 'message' && it.role === 'user' && it.seq === rewindRequest.seq);
    if (!target) return;
    handledRewindNonce.current = rewindRequest.nonce;
    clearRestore();
    jumpToItem(target.id);
    setRewindTarget(rewindRequest);
  }, [rewindRequest, canRewind, conv.items, clearRestore, jumpToItem]);

  /** Shows the card that waits for the user, and gives it the keyboard. */
  const showWaiting = () => {
    const id = Array.from(blockingSet).at(-1) ?? Array.from(waitingSet).at(-1);
    if (id === undefined) return;
    jumpToItem(id);
  };

  // When a kept pane becomes visible again, synchronously restore its scroll
  // position before paint so returning to an active or paused chat never animates
  // from top to bottom. When hidden, flush its latest reading state to sessionStorage.
  useLayoutEffect(() => {
    const wasShown = prevShown.current;
    prevShown.current = isShown;
    if (!isShown && wasShown) {
      if (lastKnownScroll.current) setSavedScroll(sourceIdRef.current, lastKnownScroll.current, true);
      return;
    }
    if (!isShown || wasShown) return;
    const el = scrollRef.current;
    if (el) {
      if (atEnd.current && !winRef.current.hasLater) {
        follow(el);
      } else if (lastKnownScroll.current) {
        restoreRef.current = lastKnownScroll.current;
        applyRestore();
        armSettle();
      }
    }
    focusReveal();
  }, [isShown, applyRestore, armSettle, focusReveal]);

  // After each change: back to where the user was when items came before
  // those shown (the distance from the end kept), else restore saved scroll on
  // mount, else snap to the end while the user is there; then focus any reveal.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !shownRef.current) return;
    if (anchor.current !== undefined) {
      el.scrollTop = el.scrollHeight - anchor.current;
      anchor.current = undefined;
    } else if (restoreRef.current && conv.items.length > 0) {
      applyRestore();
      armSettle();
    } else if (atEnd.current && !winRef.current.hasLater) {
      follow(el);
    }
    focusReveal();
  }, [conv, limit, applyRestore, armSettle, focusReveal]);

  // What grows after it is drawn (Markdown, formulas and code as their
  // renderers load, a tool call opened, the pane resized) keeps the list at
  // its end while the user is there, or keeps a restored reading anchor steady.
  useEffect(() => {
    const el = scrollRef.current;
    const list = listRef.current;
    if (!el || !list || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (!shownRef.current || el.clientHeight === 0 || el.scrollHeight === 0) return;
      if (restoreRef.current) {
        applyRestore();
        armSettle();
      } else if (atEnd.current && !winRef.current.hasLater) {
        follow(el);
      }
    });
    ro.observe(list);
    ro.observe(el);
    return () => ro.disconnect();
  }, [applyRestore, armSettle]);

  // What is read out: that the agent waits for an answer, else its last
  // message once it is whole.
  let spoken = '';
  if (waiting) spoken = t('conversation.waiting', { agent });
  else
    for (let i = conv.items.length - 1; i >= 0; i--) {
      const it = conv.items[i];
      if (it.kind !== 'message') continue;
      if (it.role === 'agent' && !it.live) spoken = spokenText(blocksText(it.content)).slice(0, SPOKEN);
      break;
    }

  const activity =
    conv.activity === 'compacting'
      ? t('conversation.compacting')
      : state === 'starting'
        ? t('conversation.starting', { agent })
        : t('conversation.working');

  return (
    <div className="conv">
      <div className="conv-main">
        <div
          ref={scrollRef}
          className="conv-scroll"
          role="log"
          aria-live="off"
          aria-label={t('conversation.list', { agent })}
          tabIndex={0}
          onScroll={onScroll}
          onWheel={onWheel}
          onPointerDown={clearRestore}
          onTouchStart={onTouchStart}
          onTouchMove={onTouchMove}
          onKeyDown={clearRestore}
        >
          <div ref={listRef} className="conv-list">
            {conv.items.length > 0 && (hidden > 0 || (source.loadEarlier && win.hasEarlier && earlier !== 'none')) && (
              <div className="conv-earlier">
                {hidden > 0 ? (
                  <button
                    type="button"
                    className="ghost sm"
                    onClick={() => {
                      keep();
                      setLimit((l) => l + SHOWN_ITEMS);
                    }}
                  >
                    {t('conversation.loadEarlier')}
                  </button>
                ) : (
                  <button type="button" className="ghost sm" disabled={earlier === 'loading'} onClick={loadEarlier}>
                    {earlier === 'loading' ? t('conversation.loadingEarlier') : t('conversation.loadEarlier')}
                  </button>
                )}
              </div>
            )}
            {conv.items.length > 0 && conv.unknown > 0 && hidden === 0 && (
              <div className="conv-unknown">{t('conversation.unknown', { n: conv.unknown })}</div>
            )}
            <AnsweringContext.Provider value={answering}>
              <TimelineActionsContext.Provider value={timelineActions}>
                {visibleItems.map((it) => (
                  <ItemView key={it.id} item={it} ctx={ctx} />
                ))}
              </TimelineActionsContext.Provider>
            </AnsweringContext.Provider>
            {conv.items.length > 0 && win.hasLater && source.loadLater && (
              <div className="conv-later">
                <button type="button" className="ghost sm" disabled={later === 'loading'} onClick={loadLater}>
                  {later === 'loading' ? t('conversation.loadingLater') : t('conversation.loadLater')}
                </button>
              </div>
            )}
            {(working || state === 'starting') && !win.hasLater && (
              <div className="conv-working" role="status">
                <span className="dot dot-working" aria-hidden />
                {activity}
              </div>
            )}
            {conv.items.length === 0 && win.loading && (
              <div className="empty-note conv-empty" role="status">
                <div>{t('conversation.loading')}</div>
              </div>
            )}
            {conv.items.length === 0 && !win.loading && !working && state !== 'starting' && (
              <div className="empty-note conv-empty">
                <MessagesSquare aria-hidden />
                <div className="conv-empty-title">{agent}</div>
                <div>{t('conversation.empty', { agent })}</div>
                {conv.unknown > 0 && <div className="conv-unknown">{t('conversation.unknown', { n: conv.unknown })}</div>}
              </div>
            )}
          </div>
        </div>
        {(away || win.hasLater) && (
          <button type="button" className="conv-jump" onClick={toEnd}>
            <ArrowDown aria-hidden />
            {t('conversation.jumpToLatest')}
          </button>
        )}
      </div>
      <div className="conv-sr" aria-live="polite">
        {spoken}
      </div>
      <BackgroundTasksBar
        tasks={activeTasks}
        agent={agent}
        viewOnly={viewOnly}
        canStop={canStopTask}
        onStopTask={canStopTask ? (taskId) => latest.current.source.stopTask!(taskId) : undefined}
        onJumpToItem={jumpToItem}
        hasItem={(id) => itemById(conv, id) !== undefined}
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
          activity={conv.activity}
          modelPicker={modelPicker}
          compactOptions={compactOptions}
          chat={conv.chat}
          usage={conv.usage}
          queued={conv.queued ?? []}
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
        />
      )}
    </div>
  );
}
