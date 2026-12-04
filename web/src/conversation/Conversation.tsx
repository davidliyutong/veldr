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

import { startTransition, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react';
import { ArrowDown, MessagesSquare } from 'lucide-react';
import { PaneFindBar } from '../components/FindBar';
import { highlightDomMatches } from '../components/domFind';
import { useFindTarget } from '../findTarget';
import { t } from '../i18n';
import { selectScope, selectionEndpointElementsIn } from '../selectionScope';
import type { MarkdownBase } from '../markdown/links';
import { compileFindQuery } from '../vt/find';
import { transcriptContextMenu } from './transcriptMenu';
import { AgentQueue } from './AgentQueue';
import { activeBackgroundTasks, BackgroundTasksBar } from './BackgroundTasksBar';
import { Composer, type ComposerHandle } from './Composer';
import { spokenText } from './format';
import { ItemView } from './items';
import { agentKind, chatAdapter } from './kinds';
import { Minimap } from './Minimap';
import {
  blockingWaitingItems,
  blocksText,
  emptyConversation,
  hasClientMessage,
  isDiffV2,
  itemById,
  itemSeq,
  NO_CAPABILITIES,
  take,
  waitingItems,
  type Conversation as State,
  type Item,
  type QueuedMessage,
  type SourceEvent,
} from './model';
import { answeredOf, AnsweringContext, TimelineActionsContext, type Answering, type ItemContext, type TimelineActions } from './parts';
import { clearSavedScrolls, deleteSavedScroll, getSavedScroll, setSavedScroll, type SavedScrollState } from './scrollState';
import type { BackgroundTask, ChatSource, ConversationExtras, WindowState } from './source';
import {
  buildVirtualLayout,
  computeVirtualRange,
  DEFAULT_VIEWPORT_H,
  estimateItemHeight,
  rangeAroundIndex,
  sameRange,
  type VirtualLayout,
  type VirtualRange,
} from './virtual';
import './conversation.css';

export { clearSavedScrolls, type SavedScrollState };

const EMPTY_QUEUED: readonly QueuedMessage[] = [];
const EMPTY_COMPILED_FIND: { re?: RegExp; error?: string } = {};
const EMPTY_FIND_IDS: readonly string[] = [];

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

/** Extracts searchable plain text from any conversation item (even unmounted
 * virtualized items) so Cmd+F finds turns across the entire loaded history. */
function itemSearchText(it: Item): string {
  switch (it.kind) {
    case 'message':
    case 'thought':
      return blocksText(it.content);
    case 'plan':
      return it.entries.map((e) => e.content).join('\n');
    case 'tool': {
      const parts: string[] = [it.title];
      for (const loc of it.locations) parts.push(loc.path);
      for (const c of it.content) {
        if (c.type === 'content' && c.content.type === 'text') parts.push(c.content.text);
        else if (c.type === 'diff') {
          if (isDiffV2(c)) {
            for (const ch of c.changes) parts.push(ch.path);
            if (c.patch?.text) parts.push(c.patch.text);
          } else {
            parts.push(c.path);
            if (c.oldText) parts.push(c.oldText);
            if (c.newText) parts.push(c.newText);
          }
        }
      }
      if (typeof it.rawOutput === 'string') parts.push(it.rawOutput);
      if (typeof it.rawInput === 'string') parts.push(it.rawInput);
      return parts.join('\n');
    }
    case 'permission':
      return [it.call.title, ...it.options.map((o) => o.name)].join('\n');
    case 'question':
      return it.questions
        .map((q) => [q.header, q.question, ...(q.options?.map((o) => o.label) ?? [])].filter(Boolean).join(' '))
        .join('\n');
    case 'notice':
      return it.method;
  }
}

/** The text of the user's prompts among items, oldest first (what a
 * composer's ArrowUp recalls, inputHistory.ts). */
export function userPrompts(items: readonly Item[]): string[] {
  const out: string[] = [];
  for (const it of items) {
    if (it.kind !== 'message' || it.role !== 'user') continue;
    const text = blocksText(it.content);
    if (text.trim()) out.push(text);
  }
  return out;
}

/** How long a restored scroll position stays anchored against async lazy-render
 * height shifts (Markdown, KaTeX, Shiki) after the last resize. */
const RESTORE_SETTLE_MS = 600;
/** Proximity to top/bottom edge (px) that auto-triggers on-demand history paging. */
const AUTO_LOAD_MARGIN = 300;
/** Upper bound on items kept mounted to preserve an active text selection anchor. */
const MAX_SELECTION_PIN_SPAN = 500;

function itemIdAtPointer(target: EventTarget | null, list: HTMLElement | null, clientY: number): string | undefined {
  const el = target instanceof Element ? target : null;
  const direct = el?.closest<HTMLElement>('[data-item]')?.getAttribute('data-item');
  if (direct) return direct;
  if (!list) return undefined;
  let bestId: string | undefined;
  let bestDist = Infinity;
  const kids = list.children;
  for (let i = 0; i < kids.length; i++) {
    const node = kids[i] as HTMLElement;
    const id = node.getAttribute('data-item');
    if (!id) continue;
    const r = node.getBoundingClientRect();
    if (r.height <= 0) continue;
    if (clientY >= r.top && clientY <= r.bottom) return id;
    const dist = clientY < r.top ? r.top - clientY : clientY - r.bottom;
    if (dist < bestDist) {
      bestDist = dist;
      bestId = id;
    }
  }
  return bestId;
}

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

/** Legacy constant retained for saved-scroll compatibility. */
export const SHOWN_ITEMS = 300;

/** How close to the end (CSS pixels) the list counts as at its end. */
const END_SLACK = 24;

/** The room (CSS pixels) above an item the minimap shows at the list's top. */
const REVEAL_TOP_MARGIN = 12;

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
 * events at once (a microtask), live increments at the next frame; when
 * hidden (`isShown === false`), incoming events queue without re-rendering and
 * flush together in a single commit when shown again. `onTaken` hears of a
 * batch that put items before the others or started over, before it is drawn. */
function useConversation(source: ChatSource, isShown: boolean, onTaken: (what: Taken) => void) {
  const state = useRef<State>(EMPTY);
  const [shown, setShown] = useState({ source, conv: EMPTY });
  const taken = useRef(onTaken);
  const visible = useRef(isShown);
  visible.current = isShown;
  const flushNow = useRef<(() => void) | undefined>(undefined);
  const cancelPending = useRef<(() => void) | undefined>(undefined);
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
    const cancel = () => {
      micro = false;
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearTimeout(timer);
      frame = timer = undefined;
    };
    // The events a source gives at once (a page, a frame's increments, or all
    // events queued while the pane was hidden) are reduced together: the list
    // is copied once for them and drawn once.
    const flush = () => {
      cancel();
      if (!live || !queue.length || !visible.current) return;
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
    flushNow.current = flush;
    cancelPending.current = cancel;
    const off = source.subscribe((ev) => {
      // An event is an object: what else a machine sent is passed over.
      if (typeof ev !== 'object' || ev === null) return;
      queue.push(ev);
      if (initializing || !visible.current) return;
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
    // Synchronously flush initial replay when visible so the list renders
    // populated on its first paint instead of flashing EMPTY; if mounted
    // hidden, keep queued until shown.
    if (queue.length && visible.current) flush();
    else setShown({ source, conv: EMPTY });
    return () => {
      live = false;
      cancel();
      if (flushNow.current === flush) flushNow.current = undefined;
      if (cancelPending.current === cancel) cancelPending.current = undefined;
      off();
    };
  }, [source]);
  useLayoutEffect(() => {
    visible.current = isShown;
    if (!isShown) {
      cancelPending.current?.();
      return;
    }
    flushNow.current?.();
  }, [isShown]);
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
  minimap = false,
  allowFull = true,
  onOpenFile,
  onOpenChat,
  agentIcon,
  modelPicker,
  compactOptions,
  onFork,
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
  /** Whether that item goes to the list's top and the keyboard stays where
   * it is (the minimap's), rather than to its middle with the keyboard. */
  const revealAtTop = useRef(false);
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
  /** Virtual window slice when browsing away from the end (updated via startTransition on scroll). */
  const [browseRange, setBrowseRange] = useState<VirtualRange | undefined>(undefined);
  const browseRangeRef = useRef<VirtualRange | undefined>(browseRange);
  browseRangeRef.current = browseRange;
  /** Measured item heights (px, including top margin) keyed by item.id, refined by ResizeObserver. */
  const measuredRef = useRef<Map<string, number>>(new Map());
  const measureGenRef = useRef(0);
  const layoutCacheRef = useRef<{ items: State['items']; gen: number; layout: VirtualLayout } | undefined>(undefined);
  const viewportHRef = useRef(DEFAULT_VIEWPORT_H);
  const renderedRangeRef = useRef<VirtualRange>({ start: 0, end: 0 });
  const prependGrownRef = useRef(0);
  /** Active drag-selection / selection-anchor pinning so virtualization never
   * unmounts an item holding `selection.anchorNode` while scrolling. */
  const draggingSelectRef = useRef(false);
  const dragPinItemIdRef = useRef<string | undefined>(undefined);
  const selectionPinnedRef = useRef(false);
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
      limit: Math.max(SHOWN_ITEMS, convRef.current.items.length),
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
  const conv = useConversation(source, isShown, (what) => {
    if ('reset' in what) {
      deleteSavedScroll(sourceIdRef.current);
      lastKnownScroll.current = undefined;
      clearRestore();
      measuredRef.current.clear();
      measureGenRef.current++;
      prependGrownRef.current = 0;
      draggingSelectRef.current = false;
      dragPinItemIdRef.current = undefined;
      selectionPinnedRef.current = false;
      setBrowseRange(undefined);
      setEarlier('idle');
      setLater('idle');
      atEnd.current = true;
      leftByUser.current = false;
      setAway(false);
      setRewindTarget(undefined);
      return;
    }
    keep();
    if (what.grown > 0) prependGrownRef.current += what.grown;
  });
  convRef.current = conv;

  const getLayout = useCallback((): VirtualLayout => {
    const items = convRef.current.items;
    const gen = measureGenRef.current;
    const cached = layoutCacheRef.current;
    if (cached && cached.items === items && cached.gen === gen) return cached.layout;
    const layout = buildVirtualLayout(items, measuredRef.current);
    layoutCacheRef.current = { items, gen, layout };
    return layout;
  }, []);

  // The view starts over with another source (loading any saved browsing state).
  const [shownSource, setShownSource] = useState(source);
  if (shownSource !== source) {
    const nextSaved = getSavedScroll(source.id);
    setShownSource(source);
    setBrowseRange(undefined);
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
      measuredRef.current.clear();
      measureGenRef.current++;
      layoutCacheRef.current = undefined;
      prependGrownRef.current = 0;
      draggingSelectRef.current = false;
      dragPinItemIdRef.current = undefined;
      selectionPinnedRef.current = false;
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
          limit: Math.max(SHOWN_ITEMS, convRef.current.items.length),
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

  const toEnd = useCallback(() => {
    clearRestore();
    leftByUser.current = false;
    atEnd.current = true;
    setAway(false);
    setBrowseRange(undefined);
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

  useImperativeHandle(
    ref,
    () => ({
      focus: () => (inputRef.current && !inputRef.current.disabled ? inputRef.current : scrollRef.current)?.focus(),
      scrollToEnd: toEnd,
    }),
    [toEnd],
  );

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

  /** Expands a virtual range to keep any item pinned by an active pointer-drag
   * or live non-collapsed text selection inside `.conv-scroll` mounted. */
  const expandRangeForSelection = useCallback((baseRange: VirtualRange, items: readonly Item[]): VirtualRange => {
    const el = scrollRef.current;
    if (!el || items.length === 0) return baseRange;
    const ids: string[] = [];
    if (draggingSelectRef.current && dragPinItemIdRef.current) ids.push(dragPinItemIdRef.current);
    for (const node of selectionEndpointElementsIn(el)) {
      const id = node.closest<HTMLElement>('[data-item]')?.getAttribute('data-item');
      if (id && !ids.includes(id)) ids.push(id);
    }
    if (ids.length === 0) return baseRange;
    let { start, end } = baseRange;
    for (const id of ids) {
      const idx = items.findIndex((it) => it.id === id);
      if (idx < 0) continue;
      if (idx < start && end - idx <= MAX_SELECTION_PIN_SPAN) start = idx;
      if (idx >= end && idx + 1 - start <= MAX_SELECTION_PIN_SPAN) end = idx + 1;
    }
    if (start !== baseRange.start || end !== baseRange.end) {
      selectionPinnedRef.current = true;
      return { start, end };
    }
    return baseRange;
  }, []);

  /** Releases any selection-expanded range once dragging ends and the selection clears. */
  const relaxSelectionPin = useCallback(() => {
    if (!selectionPinnedRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    if (draggingSelectRef.current || selectionEndpointElementsIn(el).length > 0) return;
    selectionPinnedRef.current = false;
    const items = convRef.current.items;
    if (items.length === 0) return;
    const end = atEnd.current && !winRef.current.hasLater;
    if (end) {
      if (browseRangeRef.current !== undefined) startTransition(() => setBrowseRange(undefined));
      return;
    }
    const curLayout = getLayout();
    const next = computeVirtualRange(curLayout.offsets, items.length, el.scrollTop, el.clientHeight, false);
    if (!browseRangeRef.current || !sameRange(next, browseRangeRef.current)) {
      startTransition(() => setBrowseRange(next));
    }
  }, [getLayout]);

  useEffect(() => {
    const endDrag = () => {
      if (!draggingSelectRef.current) return;
      draggingSelectRef.current = false;
      dragPinItemIdRef.current = undefined;
      relaxSelectionPin();
    };
    const onSelectionChange = () => {
      const el = scrollRef.current;
      if (!el) return;
      if (selectionEndpointElementsIn(el).length === 0) relaxSelectionPin();
    };
    window.addEventListener('pointerup', endDrag, true);
    window.addEventListener('pointercancel', endDrag, true);
    window.addEventListener('blur', endDrag);
    document.addEventListener('selectionchange', onSelectionChange);
    return () => {
      window.removeEventListener('pointerup', endDrag, true);
      window.removeEventListener('pointercancel', endDrag, true);
      window.removeEventListener('blur', endDrag);
      document.removeEventListener('selectionchange', onSelectionChange);
    };
  }, [relaxSelectionPin]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el || !shownRef.current || el.clientHeight === 0 || el.scrollHeight === 0) return;
    viewportHRef.current = el.clientHeight;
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

    const n = convRef.current.items.length;
    const curLayout = getLayout();
    const rawRange = computeVirtualRange(curLayout.offsets, n, el.scrollTop, el.clientHeight, end);
    const nextRange = expandRangeForSelection(rawRange, convRef.current.items);
    if (end && sameRange(nextRange, rawRange)) {
      if (browseRangeRef.current !== undefined) setBrowseRange(undefined);
    } else if (!browseRangeRef.current || !sameRange(nextRange, browseRangeRef.current)) {
      startTransition(() => setBrowseRange(nextRange));
    }

    // Auto-load on demand when scrolling near top or bottom of a windowed log.
    if (movedUp && el.scrollTop < AUTO_LOAD_MARGIN) {
      if (nextRange.start === 0 && source.loadEarlier && winRef.current.hasEarlier && earlier === 'idle') {
        loadEarlier();
      }
    } else if (movedDown && winRef.current.hasLater && source.loadLater && later === 'idle') {
      if (nextRange.end === n && el.scrollHeight - el.scrollTop - el.clientHeight < AUTO_LOAD_MARGIN) {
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
    setBrowseRange(renderedRangeRef.current);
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

  // Virtualized window: O(viewport) items mounted with spacers holding the
  // vertical footprint of unmounted items above and below. While following the
  // end (`!away && !win.hasLater`), the window tracks the tail directly during
  // render with no extra state commit; while browsing away, `browseRange` holds
  // the viewport slice updated via `startTransition` on scroll.
  const layout = getLayout();
  const itemCount = conv.items.length;
  let range: VirtualRange;
  if (itemCount === 0) {
    range = { start: 0, end: 0 };
  } else if (!away && !win.hasLater && !browseRange) {
    range = computeVirtualRange(layout.offsets, itemCount, 0, viewportHRef.current, true);
  } else if (browseRange) {
    const start = Math.max(0, Math.min(browseRange.start, itemCount));
    const end = Math.max(start, Math.min(browseRange.end, itemCount));
    range = { start, end };
  } else if (restoreRef.current) {
    const saved = restoreRef.current;
    const anchorIdx = saved.anchorItemId ? conv.items.findIndex((it) => it.id === saved.anchorItemId) : -1;
    range =
      anchorIdx >= 0
        ? rangeAroundIndex(layout.offsets, itemCount, anchorIdx, viewportHRef.current)
        : computeVirtualRange(layout.offsets, itemCount, saved.scrollTop, viewportHRef.current, false);
  } else {
    range = computeVirtualRange(layout.offsets, itemCount, scrollRef.current?.scrollTop ?? 0, viewportHRef.current, false);
  }
  range = expandRangeForSelection(range, conv.items);
  renderedRangeRef.current = range;
  const visibleItems = range.start === 0 && range.end === itemCount ? conv.items : conv.items.slice(range.start, range.end);
  const topSpacer = layout.offsets[range.start] ?? 0;
  const bottomSpacer = Math.max(0, layout.totalHeight - (layout.offsets[range.end] ?? layout.totalHeight));

  const focusReveal = useCallback(() => {
    if (!shownRef.current) return;
    const id = reveal.current;
    const list = listRef.current;
    if (!id || !list) return;
    const targetItem = findItemEl(list, id);
    if (!targetItem) return;
    reveal.current = undefined;
    if (revealAtTop.current) {
      revealAtTop.current = false;
      const el = scrollRef.current;
      if (el)
        el.scrollTop = Math.max(
          0,
          el.scrollTop + targetItem.getBoundingClientRect().top - el.getBoundingClientRect().top - REVEAL_TOP_MARGIN,
        );
      return;
    }
    targetItem.scrollIntoView?.({ block: 'center' });
    const target = targetItem.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled)') ?? targetItem;
    target.focus();
  }, []);

  /** Shows and focuses an item in the timeline, mounting its virtual window
   * slice if needed; atTop: shows it at the list's top, leaving the keyboard
   * where it is. */
  const jumpToItem = useCallback(
    (id: string, atTop = false) => {
      const items = convRef.current.items;
      const at = items.findIndex((it) => it.id === id);
      if (at >= 0) {
        const cur = renderedRangeRef.current;
        if (at < cur.start || at >= cur.end) {
          const curLayout = getLayout();
          const el = scrollRef.current;
          const vh = el && el.clientHeight > 0 ? el.clientHeight : viewportHRef.current;
          const next = rangeAroundIndex(curLayout.offsets, items.length, at, vh);
          const targetTop = Math.max(0, curLayout.offsets[at] - (atTop ? REVEAL_TOP_MARGIN : vh / 3));
          const nearEnd = !winRef.current.hasLater && next.end === items.length && curLayout.totalHeight - targetTop - vh <= END_SLACK;
          atEnd.current = nearEnd;
          setAway(!nearEnd);
          setBrowseRange(nearEnd ? undefined : next);
          if (el) el.scrollTop = targetTop;
        }
      }
      reveal.current = id;
      revealAtTop.current = atTop;
      focusReveal();
    },
    [getLayout, focusReveal],
  );
  const showFromMinimap = useCallback((id: string) => jumpToItem(id, true), [jumpToItem]);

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

  const waitingSetsRef = useRef({ blockingSet, waitingSet });
  waitingSetsRef.current = { blockingSet, waitingSet };
  const jumpToItemRef = useRef(jumpToItem);
  jumpToItemRef.current = jumpToItem;

  /** Shows the card that waits for the user, and gives it the keyboard. */
  const showWaiting = useCallback(() => {
    const { blockingSet: b, waitingSet: w } = waitingSetsRef.current;
    const id = Array.from(b).at(-1) ?? Array.from(w).at(-1);
    if (id === undefined) return;
    jumpToItemRef.current(id);
  }, []);

  const stopTask = useCallback((taskId: string) => latest.current.source.stopTask!(taskId), []);
  const hasConvItem = useCallback((id: string) => itemById(convRef.current, id) !== undefined, []);

  // Measure mounted `.conv-item[data-item]` elements via a single shared
  // ResizeObserver so spacer heights match real rendered geometry as items
  // scroll out of the window, without forcing extra React renders while mounted.
  const itemObserverRef = useRef<ResizeObserver | undefined>(undefined);
  const observedElsRef = useRef<Set<Element>>(new Set());
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const el = scrollRef.current;
      const viewTop = el && el.clientHeight > 0 ? el.getBoundingClientRect().top : 0;
      let scrollAdjust = 0;
      for (const entry of entries) {
        const node = entry.target as HTMLElement;
        const id = node.getAttribute('data-item');
        if (!id) continue;
        const rect = node.getBoundingClientRect();
        if (rect.height <= 0) continue;
        const mt = parseFloat(getComputedStyle(node).marginTop) || 0;
        const h = rect.height + mt;
        const prev = measuredRef.current.get(id);
        const item = itemById(convRef.current, id);
        const oldH = prev ?? (item ? estimateItemHeight(item) : h);
        if (prev === undefined || Math.abs(h - prev) >= 1) {
          measuredRef.current.set(id, h);
          measureGenRef.current++;
          if (el && !atEnd.current && shownRef.current && el.clientHeight > 0 && rect.bottom <= viewTop + 1) {
            scrollAdjust += h - oldH;
          }
        }
      }
      if (scrollAdjust !== 0 && el && !atEnd.current && shownRef.current && !restoreRef.current) {
        el.scrollTop = Math.max(0, el.scrollTop + scrollAdjust);
      }
    });
    itemObserverRef.current = ro;
    const observed = observedElsRef.current;
    return () => {
      ro.disconnect();
      observed.clear();
      if (itemObserverRef.current === ro) itemObserverRef.current = undefined;
    };
  }, []);

  useLayoutEffect(() => {
    const list = listRef.current;
    const ro = itemObserverRef.current;
    const observed = observedElsRef.current;
    if (!list) return;
    const nextEls = new Set<Element>();
    const el = scrollRef.current;
    const canMeasure = !!el && shownRef.current && el.clientHeight > 0;
    const kids = list.children;
    for (let i = 0; i < kids.length; i++) {
      const node = kids[i] as HTMLElement;
      const id = node.getAttribute('data-item');
      if (!id) continue;
      nextEls.add(node);
      if (ro && !observed.has(node)) {
        ro.observe(node);
        observed.add(node);
      }
      if (canMeasure) {
        const rect = node.getBoundingClientRect();
        if (rect.height > 0) {
          const mt = parseFloat(getComputedStyle(node).marginTop) || 0;
          const h = rect.height + mt;
          const prev = measuredRef.current.get(id);
          if (prev === undefined || Math.abs(h - prev) >= 1) {
            measuredRef.current.set(id, h);
            measureGenRef.current++;
          }
        }
      }
    }
    if (ro) {
      for (const prevEl of observed) {
        if (!nextEls.has(prevEl)) {
          ro.unobserve(prevEl);
          observed.delete(prevEl);
        }
      }
    }
  }, [range.start, range.end, conv.items]);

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
      if (el.clientHeight > 0) viewportHRef.current = el.clientHeight;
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
    if (el.clientHeight > 0) viewportHRef.current = el.clientHeight;
    if (anchor.current !== undefined) {
      const grown = prependGrownRef.current;
      prependGrownRef.current = 0;
      if (el.scrollHeight > 0) el.scrollTop = Math.max(0, el.scrollHeight - anchor.current);
      anchor.current = undefined;
      if (grown > 0 && !atEnd.current && el.scrollHeight > 0 && el.scrollTop > 0) {
        const curLayout = getLayout();
        const next = expandRangeForSelection(
          computeVirtualRange(curLayout.offsets, conv.items.length, el.scrollTop, el.clientHeight, false),
          conv.items,
        );
        if (!browseRangeRef.current || !sameRange(next, browseRangeRef.current)) setBrowseRange(next);
      }
    } else if (restoreRef.current && conv.items.length > 0) {
      applyRestore();
      armSettle();
    } else if (atEnd.current && !winRef.current.hasLater) {
      follow(el);
    }
    focusReveal();
  }, [conv, getLayout, applyRestore, armSettle, focusReveal]);

  // Focus any pending reveal once a programmatic browseRange jump mounts the target item.
  useLayoutEffect(() => {
    if (reveal.current) focusReveal();
  }, [browseRange, focusReveal]);

  // What grows after it is drawn (Markdown, formulas and code as their
  // renderers load, a tool call opened, the pane resized) keeps the list at
  // its end while the user is there, or keeps a restored reading anchor steady.
  useEffect(() => {
    const el = scrollRef.current;
    const list = listRef.current;
    if (!el || !list || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (!shownRef.current || el.clientHeight === 0 || el.scrollHeight === 0) return;
      if (el.clientHeight !== viewportHRef.current) {
        viewportHRef.current = el.clientHeight;
        if (!atEnd.current) {
          const curLayout = getLayout();
          const next = expandRangeForSelection(
            computeVirtualRange(curLayout.offsets, convRef.current.items.length, el.scrollTop, el.clientHeight, false),
            convRef.current.items,
          );
          if (!browseRangeRef.current || !sameRange(next, browseRangeRef.current)) {
            startTransition(() => setBrowseRange(next));
          }
        }
      }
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
  }, [getLayout, applyRestore, armSettle]);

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

  // ---- In-conversation Cmd+F find (searches all loaded items, including virtualized ones) ----
  const [finding, setFinding] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findCase, setFindCase] = useState(false);
  const [findRegex, setFindRegex] = useState(false);
  const [findFocusSeq, setFindFocusSeq] = useState(0);
  const [findIndex, setFindIndex] = useState<number | undefined>(undefined);

  const compiledFind = useMemo(
    () => (finding && findQuery ? compileFindQuery(findQuery, { caseSensitive: findCase, regex: findRegex }) : EMPTY_COMPILED_FIND),
    [finding, findQuery, findCase, findRegex],
  );

  const matchedItemIds = useMemo(() => {
    const re = compiledFind.re;
    if (!re) return EMPTY_FIND_IDS;
    const ids: string[] = [];
    for (const it of conv.items) {
      re.lastIndex = 0;
      if (re.test(itemSearchText(it))) ids.push(it.id);
    }
    return ids;
  }, [compiledFind.re, conv.items]);

  const effectiveFindIndex =
    !finding || !findQuery || matchedItemIds.length === 0
      ? undefined
      : findIndex !== undefined && findIndex < matchedItemIds.length
        ? findIndex
        : 0;

  const activeHitItemId = effectiveFindIndex !== undefined ? matchedItemIds[effectiveFindIndex] : undefined;

  useEffect(() => {
    if (!finding || !activeHitItemId) return;
    jumpToItem(activeHitItemId);
  }, [finding, activeHitItemId, jumpToItem]);

  useLayoutEffect(() => {
    if (!finding || !findQuery || !compiledFind.re || !listRef.current) return;
    const { marks, clear } = highlightDomMatches(listRef.current, compiledFind.re);
    if (activeHitItemId) {
      let scrolled = false;
      for (const mark of marks) {
        const hit = mark.closest<HTMLElement>('[data-item]')?.getAttribute('data-item') === activeHitItemId;
        mark.classList.toggle('current', hit);
        if (hit && !scrolled) {
          scrolled = true;
          mark.scrollIntoView?.({ block: 'center', inline: 'nearest' });
        }
      }
    }
    return clear;
  }, [finding, findQuery, compiledFind.re, activeHitItemId, range.start, range.end, conv.items]);

  const openConvFind = useCallback((seed?: string) => {
    setFinding(true);
    setFindFocusSeq((n) => n + 1);
    if (seed !== undefined && seed !== '') setFindQuery(seed);
  }, []);

  const stepConvFind = useCallback(
    (dir: 1 | -1) => {
      if (!finding || !findQuery) {
        openConvFind();
        return;
      }
      if (matchedItemIds.length === 0) return;
      setFindIndex((prev) => {
        const start = prev ?? (dir > 0 ? -1 : 0);
        return (((start + dir) % matchedItemIds.length) + matchedItemIds.length) % matchedItemIds.length;
      });
    },
    [finding, findQuery, matchedItemIds.length, openConvFind],
  );

  const closeConvFind = useCallback(() => {
    setFinding(false);
    setFindIndex(undefined);
    scrollRef.current?.focus({ preventScroll: true });
  }, []);

  useFindTarget(
    findKey ?? `conv:${source.id}`,
    convRootRef,
    {
      open: openConvFind,
      next: () => stepConvFind(1),
      previous: () => stepConvFind(-1),
      close: closeConvFind,
    },
    isShown,
  );

  return (
    <div ref={convRootRef} className="conv">
      <div className="conv-main">
        {finding && (
          <PaneFindBar
            query={findQuery}
            onQueryChange={setFindQuery}
            total={matchedItemIds.length}
            selected={effectiveFindIndex}
            focusSeq={findFocusSeq}
            onPrevious={() => stepConvFind(-1)}
            onNext={() => stepConvFind(1)}
            onClose={closeConvFind}
            caseSensitive={findCase}
            onToggleCaseSensitive={() => setFindCase((v) => !v)}
            regex={findRegex}
            onToggleRegex={() => setFindRegex((v) => !v)}
            invalid={!!compiledFind.error}
          />
        )}
        <div
          ref={scrollRef}
          className="conv-scroll"
          {...selectScope}
          role="log"
          aria-live="off"
          aria-label={t('conversation.list', { agent })}
          onContextMenu={(e) =>
            transcriptContextMenu(e, {
              getItem: (id) => itemById(convRef.current, id),
              openFile: ctx.openFile as ((path: string, line?: number, col?: number) => void) | undefined,
              machine: stableBase?.m,
            })
          }
          tabIndex={0}
          onScroll={onScroll}
          onWheel={onWheel}
          onPointerDown={(e) => {
            clearRestore();
            if (e.button === 0 && e.pointerType !== 'touch') {
              draggingSelectRef.current = true;
              dragPinItemIdRef.current = itemIdAtPointer(e.target, listRef.current, e.clientY);
            }
          }}
          onTouchStart={onTouchStart}
          onTouchMove={onTouchMove}
          onKeyDown={clearRestore}
        >
          <div ref={listRef} className="conv-list">
            {conv.items.length > 0 && range.start === 0 && source.loadEarlier && win.hasEarlier && earlier !== 'none' && (
              <div className="conv-earlier">
                <button type="button" className="ghost sm" disabled={earlier === 'loading'} onClick={loadEarlier}>
                  {earlier === 'loading' ? t('conversation.loadingEarlier') : t('conversation.loadEarlier')}
                </button>
              </div>
            )}
            {conv.items.length > 0 && conv.unknown > 0 && range.start === 0 && (
              <div className="conv-unknown">{t('conversation.unknown', { n: conv.unknown })}</div>
            )}
            {topSpacer > 0 && <div className="conv-spacer conv-spacer-top" style={{ height: topSpacer }} aria-hidden="true" />}
            <AnsweringContext.Provider value={answering}>
              <TimelineActionsContext.Provider value={timelineActions}>
                {visibleItems.map((it) => (
                  <ItemView key={it.id} item={it} ctx={ctx} />
                ))}
              </TimelineActionsContext.Provider>
            </AnsweringContext.Provider>
            {bottomSpacer > 0 && <div className="conv-spacer conv-spacer-bottom" style={{ height: bottomSpacer }} aria-hidden="true" />}
            {conv.items.length > 0 && range.end === itemCount && win.hasLater && source.loadLater && (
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
        {minimap && (
          <Minimap
            items={conv.items}
            layout={layout}
            scrollRef={scrollRef}
            agent={agent}
            earlier={source.loadEarlier && win.hasEarlier && earlier !== 'none' ? earlier : undefined}
            onLoadEarlier={loadEarlier}
            onJump={showFromMinimap}
          />
        )}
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
      {conv.agentQueue && <AgentQueue queue={conv.agentQueue} agent={agent} />}
      <BackgroundTasksBar
        tasks={activeTasks}
        agent={agent}
        viewOnly={viewOnly}
        canStop={canStopTask}
        onStopTask={canStopTask ? stopTask : undefined}
        onJumpToItem={jumpToItem}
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
          activity={conv.activity}
          modelPicker={modelPicker}
          compactOptions={compactOptions}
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
          onSend={toEnd}
        />
      )}
    </div>
  );
}
