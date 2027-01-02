import { useWindow } from '@workspace/ui/window';
// Virtualized timeline windowing, scroll-anchor persistence/restore, drag-selection pinning, and paging hook.
import {
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type RefObject,
  type TouchEvent,
  type WheelEvent,
} from 'react';
import { selectionEndpointElementsIn } from '../../selectionScope';
import { itemSeq, type Conversation as State, type Item } from '@workspace/conversation/model';
import { deleteSavedScroll, getSavedScroll, setSavedScroll, type SavedScrollState } from '@workspace/conversation/scrollState';
import type { ChatSource, WindowState } from '@workspace/conversation/source';
import {
  computeVirtualRange,
  DEFAULT_VIEWPORT_H,
  indexAtOffset,
  rangeAroundIndex,
  sameRange,
  type VirtualLayout,
  type VirtualRange,
} from '../virtual';
import {
  applySavedScroll,
  AUTO_LOAD_MARGIN,
  backAtEnd,
  END_SLACK,
  findAnchorItem,
  findItemEl,
  holdsEnd,
  itemIdAtPointer,
  MAX_SELECTION_PIN_SPAN,
  RESTORE_SETTLE_MS,
  REVEAL_TOP_MARGIN,
  SHOWN_ITEMS,
  stickToEnd,
} from './scrollHelpers';
import { EMPTY, useConversation } from './useConversationStream';
import { useObserveMountedItems, useVirtualLayoutCache } from './useItemHeightObserver';

/** Debounce delay (ms) for persisting scroll position during active scrolling. */
export const SCROLL_SAVE_DEBOUNCE_MS = 120;

function virtualAnchor(offsets: Float64Array, items: readonly Item[], scrollTop: number): { anchorItemId?: string; anchorOffset?: number } {
  const n = items.length;
  if (n === 0) return {};
  const idx = indexAtOffset(offsets, n, scrollTop);
  const item = items[idx];
  if (!item) return {};
  return { anchorItemId: item.id, anchorOffset: offsets[idx] - scrollTop };
}

function pageAction(available: boolean, request: Promise<boolean> | undefined): 'idle' | 'loading' | undefined {
  if (!available) return;
  return request ? 'loading' : 'idle';
}

export function useVirtualSelection({
  source,
  isShown,
  scrollRef,
  listRef,
  onReset,
}: {
  source: ChatSource;
  isShown: boolean;
  scrollRef: RefObject<HTMLDivElement | null>;
  listRef: RefObject<HTMLDivElement | null>;
  onReset: () => void;
}) {
  'use no memo';
  const window = useWindow();
  const document = window?.document;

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
  const viewportHRef = useRef(DEFAULT_VIEWPORT_H);
  const renderedRangeRef = useRef<VirtualRange>({ start: 0, end: 0 });
  const prependGrownRef = useRef(0);
  /** Active drag-selection / selection-anchor pinning so virtualization never
   * unmounts an item holding `selection.anchorNode` while scrolling. */
  const draggingSelectRef = useRef(false);
  const dragPinItemIdRef = useRef<string | undefined>(undefined);
  const selectionPinnedRef = useRef(false);
  const [earlierRequest, setEarlier] = useState<Promise<boolean>>();
  const [laterRequest, setLater] = useState<Promise<boolean>>();
  const [win, setWin] = useState<WindowState>(() => ({
    loading: false,
    hasEarlier: Boolean(source.loadEarlier),
    hasLater: false,
  }));

  const shownRef = useRef(isShown);
  shownRef.current = isShown;
  const prevShown = useRef(isShown);
  const sourceIdRef = useRef(source.id);
  sourceIdRef.current = source.id;
  const convRef = useRef<State>(EMPTY);
  const winRef = useRef<WindowState>(win);
  winRef.current = win;
  const layoutCache = useVirtualLayoutCache(convRef);
  const { getLayout, resetMeasured } = layoutCache;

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
  }, [scrollRef, listRef]);

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingSaveRef = useRef<{ id: string; state: SavedScrollState } | undefined>(undefined);

  const cancelPendingScrollSave = useCallback(() => {
    if (saveTimerRef.current !== undefined) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = undefined;
    }
    pendingSaveRef.current = undefined;
  }, []);

  const recordScroll = useCallback(
    (el: HTMLElement, endOverride?: boolean, immediate = false, layoutOverride?: VirtualLayout) => {
      if (el.clientHeight === 0 || el.scrollHeight === 0) return;
      const items = convRef.current.items;
      const end = winRef.current.hasLater ? false : (endOverride ?? stickToEnd(el.scrollTop, el.scrollHeight, el.clientHeight));
      const domAnchor = !end && immediate ? findAnchorItem(el, listRef.current) : undefined;
      const anchorInfo = end
        ? undefined
        : domAnchor?.anchorItemId
          ? domAnchor
          : virtualAnchor((layoutOverride ?? getLayout()).offsets, items, el.scrollTop);
      const anchorSeq = anchorInfo?.anchorItemId ? itemSeq(convRef.current, anchorInfo.anchorItemId) : undefined;
      const next: SavedScrollState = {
        atEnd: end,
        scrollTop: el.scrollTop,
        limit: Math.max(SHOWN_ITEMS, items.length),
        ...anchorInfo,
        ...(anchorSeq !== undefined ? { anchorSeq } : {}),
      };
      lastKnownScroll.current = next;
      const id = sourceIdRef.current;
      if (immediate) {
        cancelPendingScrollSave();
        setSavedScroll(id, next, true);
        return;
      }
      if (!id) return;
      pendingSaveRef.current = { id, state: next };
      if (saveTimerRef.current !== undefined) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = undefined;
        const pending = pendingSaveRef.current;
        pendingSaveRef.current = undefined;
        if (!pending) return;
        let state = pending.state;
        const curEl = scrollRef.current;
        if (!state.atEnd && curEl && shownRef.current && curEl.clientHeight > 0 && sourceIdRef.current === pending.id) {
          const settledAnchor = findAnchorItem(curEl, listRef.current);
          if (settledAnchor.anchorItemId) {
            const settledSeq = itemSeq(convRef.current, settledAnchor.anchorItemId);
            const { anchorSeq: _oldSeq, ...base } = state;
            state = {
              ...base,
              anchorItemId: settledAnchor.anchorItemId,
              anchorOffset: settledAnchor.anchorOffset,
              ...(settledSeq !== undefined ? { anchorSeq: settledSeq } : {}),
            };
            lastKnownScroll.current = state;
          }
        }
        setSavedScroll(pending.id, state, false);
      }, SCROLL_SAVE_DEBOUNCE_MS);
    },
    [getLayout, cancelPendingScrollSave, scrollRef],
  );

  /** Keeps the user's place while items come before those shown. */
  const keep = () => {
    const el = scrollRef.current;
    if (el) anchor.current = el.scrollHeight - el.scrollTop;
  };
  const conv = useConversation(source, isShown, (what) => {
    if ('reset' in what) {
      cancelPendingScrollSave();
      deleteSavedScroll(sourceIdRef.current);
      lastKnownScroll.current = undefined;
      clearRestore();
      resetMeasured();
      prependGrownRef.current = 0;
      draggingSelectRef.current = false;
      dragPinItemIdRef.current = undefined;
      selectionPinnedRef.current = false;
      setBrowseRange(undefined);
      setEarlier(undefined);
      setLater(undefined);
      atEnd.current = true;
      leftByUser.current = false;
      setAway(false);
      onReset();
      return;
    }
    keep();
    if (what.grown > 0) prependGrownRef.current += what.grown;
  });
  convRef.current = conv;

  // The view starts over with another source (loading any saved browsing state).
  const [shownSource, setShownSource] = useState(source);
  if (shownSource !== source) {
    const nextSaved = getSavedScroll(source.id);
    setShownSource(source);
    setBrowseRange(undefined);
    setEarlier(undefined);
    setLater(undefined);
    setAway(nextSaved ? !nextSaved.atEnd : false);
  }
  const latestSource = useRef(source);
  useLayoutEffect(() => {
    const prev = latestSource.current;
    if (prev !== source) {
      const nextSaved = getSavedScroll(source.id);
      resetMeasured();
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
      cancelPendingScrollSave();
      clearRestore();
      const el = scrollRef.current;
      if (sourceIdRef.current === source.id && el && shownRef.current && el.clientHeight > 0 && el.scrollHeight > 0) {
        const items = convRef.current.items;
        const end = winRef.current.hasLater ? false : stickToEnd(el.scrollTop, el.scrollHeight, el.clientHeight);
        const domAnchor = end ? undefined : findAnchorItem(el, listRef.current);
        const anchorInfo = end ? undefined : domAnchor?.anchorItemId ? domAnchor : virtualAnchor(getLayout().offsets, items, el.scrollTop);
        const anchorSeq = anchorInfo?.anchorItemId ? itemSeq(convRef.current, anchorInfo.anchorItemId) : undefined;
        const next: SavedScrollState = {
          atEnd: end,
          scrollTop: el.scrollTop,
          limit: Math.max(SHOWN_ITEMS, items.length),
          ...anchorInfo,
          ...(anchorSeq !== undefined ? { anchorSeq } : {}),
        };
        lastKnownScroll.current = next;
        setSavedScroll(source.id, next, true);
      } else if (lastKnownScroll.current) {
        setSavedScroll(source.id, lastKnownScroll.current, true);
      }
    };
  }, [source, cancelPendingScrollSave, clearRestore, resetMeasured, getLayout, scrollRef]);

  const toEnd = useCallback(() => {
    cancelPendingScrollSave();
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
  }, [cancelPendingScrollSave, clearRestore, recordScroll, scrollRef]);

  const earlier = pageAction(!!source.loadEarlier && win.hasEarlier && !win.loading, earlierRequest);
  const later = pageAction(!!source.loadLater && win.hasLater && !win.loading, laterRequest);

  const loadEarlier = useCallback(() => {
    const from = latestSource.current;
    if (earlier !== 'idle' || !from.loadEarlier) return;
    const windowAtStart = winRef.current;
    const request = from.loadEarlier();
    setEarlier(request);
    const finish = () => setEarlier((current) => (current === request ? undefined : current));
    void request.then((more) => {
      // A newer window can have earlier messages even if the previous one ran out.
      if (!more && from === latestSource.current)
        setWin((current) => (current === windowAtStart ? { ...current, hasEarlier: false } : current));
      finish();
    }, finish);
  }, [earlier]);

  const loadLater = useCallback(() => {
    const from = latestSource.current;
    if (later !== 'idle' || !from.loadLater) return;
    const request = from.loadLater();
    setLater(request);
    const finish = () => setLater((current) => (current === request ? undefined : current));
    void request.then(finish, finish);
  }, [later]);

  /** Expands a virtual range to keep any item pinned by an active pointer-drag
   * or live non-collapsed text selection inside `.conv-scroll` mounted. */
  const expandRangeForSelection = useCallback(
    (baseRange: VirtualRange, items: readonly Item[]): VirtualRange => {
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
    },
    [scrollRef],
  );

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
  }, [getLayout, scrollRef]);

  useEffect(() => {
    if (!isShown) {
      draggingSelectRef.current = false;
      dragPinItemIdRef.current = undefined;
      return;
    }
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
      draggingSelectRef.current = false;
      dragPinItemIdRef.current = undefined;
      window.removeEventListener('pointerup', endDrag, true);
      window.removeEventListener('pointercancel', endDrag, true);
      window.removeEventListener('blur', endDrag);
      document.removeEventListener('selectionchange', onSelectionChange);
    };
  }, [isShown, relaxSelectionPin, scrollRef, window, document]);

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

    const n = convRef.current.items.length;
    const curLayout = getLayout();
    recordScroll(el, end, false, curLayout);
    const rawRange = computeVirtualRange(curLayout.offsets, n, el.scrollTop, el.clientHeight, end);
    const nextRange = expandRangeForSelection(rawRange, convRef.current.items);
    if (end && sameRange(nextRange, rawRange)) {
      if (browseRangeRef.current !== undefined) setBrowseRange(undefined);
    } else if (!browseRangeRef.current || !sameRange(nextRange, browseRangeRef.current)) {
      startTransition(() => setBrowseRange(nextRange));
    }

    // Auto-load on demand when scrolling near top or bottom of a windowed log.
    if (movedUp && el.scrollTop < AUTO_LOAD_MARGIN) {
      if (nextRange.start === 0) {
        loadEarlier();
      }
    } else if (movedDown) {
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
  const onWheel = (e: WheelEvent) => {
    clearRestore();
    if (e.ctrlKey || !e.deltaY) return;
    if (e.deltaY < 0) leaveEnd();
    else goingDown.current = true;
  };
  const onTouchStart = (e: TouchEvent) => {
    clearRestore();
    touchY.current = e.touches[0]?.clientY;
  };
  const onTouchMove = (e: TouchEvent) => {
    const y = e.touches[0]?.clientY;
    // A finger moving down moves the list up.
    if (y !== undefined && touchY.current !== undefined && y > touchY.current) leaveEnd();
    else if (y !== undefined && touchY.current !== undefined && y < touchY.current) goingDown.current = true;
    touchY.current = y;
  };
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    clearRestore();
    if (e.button === 0 && e.pointerType !== 'touch') {
      draggingSelectRef.current = true;
      dragPinItemIdRef.current = itemIdAtPointer(e.target, listRef.current, e.clientY);
    }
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
    // A card that takes the keyboard itself (a permission, whose first
    // answer refuses: cards.tsx), else the item's first control.
    const target = targetItem.querySelector<HTMLElement>('[data-reveal-focus], button:not(:disabled), input:not(:disabled)') ?? targetItem;
    target.focus();
  }, [listRef, scrollRef]);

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
    [getLayout, focusReveal, scrollRef],
  );
  const showFromMinimap = useCallback((id: string) => jumpToItem(id, true), [jumpToItem]);

  useObserveMountedItems({
    cache: layoutCache,
    scrollRef,
    listRef,
    convRef,
    shownRef,
    isShown,
    atEndRef: atEnd,
    restoreActiveRef: restoreRef,
    items: conv.items,
    range,
    sourceKey: source,
  });

  // When a kept pane becomes visible again, synchronously restore its scroll
  // position before paint so returning to an active or paused chat never animates
  // from top to bottom. When hidden, flush its latest reading state to the browser's storage.
  useLayoutEffect(() => {
    const wasShown = prevShown.current;
    prevShown.current = isShown;
    if (!isShown && wasShown) {
      const el = scrollRef.current;
      if (el && el.clientHeight > 0 && el.scrollHeight > 0) {
        recordScroll(el, undefined, true);
      } else {
        cancelPendingScrollSave();
        if (lastKnownScroll.current) setSavedScroll(sourceIdRef.current, lastKnownScroll.current, true);
      }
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
  }, [isShown, cancelPendingScrollSave, recordScroll, applyRestore, armSettle, focusReveal, scrollRef]);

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
  }, [conv, getLayout, applyRestore, armSettle, focusReveal, expandRangeForSelection, scrollRef]);

  // Focus any pending reveal once a programmatic browseRange jump mounts the target item.
  useLayoutEffect(() => {
    if (reveal.current) focusReveal();
  }, [browseRange, focusReveal]);

  // What grows after it is drawn (Markdown, formulas and code as their
  // renderers load, a tool call opened, the pane resized) keeps the list at
  // its end while the user is there, or keeps a restored reading anchor steady.
  useEffect(() => {
    if (!isShown) return;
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
  }, [isShown, getLayout, applyRestore, armSettle, expandRangeForSelection, scrollRef, listRef]);

  return {
    conv,
    convRef,
    win,
    away,
    earlier,
    later,
    layout,
    range,
    itemCount,
    visibleItems,
    topSpacer,
    bottomSpacer,
    clearRestore,
    toEnd,
    loadEarlier,
    loadLater,
    jumpToItem,
    showFromMinimap,
    onScroll,
    onWheel,
    onTouchStart,
    onTouchMove,
    onPointerDown,
  };
}
