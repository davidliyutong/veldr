// In-conversation Cmd+F find across all loaded items (including unmounted virtualized items) and DOM match highlighting.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { highlightDomMatches } from '@workspace/client-core/domFind';
import { compileFindQuery } from '@workspace/client-core/textFind';
import { conversationHost } from '../host';
import { blocksText, isDiffV2, itemsChangeIndex, type Item } from '@workspace/conversation/model';
import { findItemEl } from './scrollHelpers';

/** A client without find targets (conversationHost.useFindTarget): Cmd+F
 * does not reach the conversation. */
const noFindTarget = (): void => {};

const EMPTY_COMPILED_FIND: { re?: RegExp; error?: string } = {};
const EMPTY_FIND_IDS: readonly string[] = [];

/** Minimum interval between DOM re-highlights of an actively streaming tail item. */
export const FIND_STREAM_THROTTLE_MS = 200;

const MAX_DOM_MATCHES = 2000;

const searchTextCache = new WeakMap<Item, string>();

function computeItemSearchText(it: Item): string {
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

/** Extracts searchable plain text from any conversation item (even unmounted
 * virtualized items) so Cmd+F finds turns across the entire loaded history.
 * Memoized per immutable `Item` instance so streaming updates never re-concat
 * settled history items or tool diffs. */
export function itemSearchText(it: Item): string {
  const cached = searchTextCache.get(it);
  if (cached !== undefined) return cached;
  const text = computeItemSearchText(it);
  searchTextCache.set(it, text);
  return text;
}

function applyCurrentMarks(marks: readonly HTMLElement[], activeHitItemId: string | undefined, scrolled: { done: boolean }) {
  if (!activeHitItemId) return;
  for (const mark of marks) {
    const hit = mark.closest<HTMLElement>('[data-item]')?.getAttribute('data-item') === activeHitItemId;
    mark.classList.toggle('current', hit);
    if (hit && !scrolled.done) {
      scrolled.done = true;
      mark.scrollIntoView?.({ block: 'center', inline: 'nearest' });
    }
  }
}

export function useConversationFind({
  items,
  rangeStart,
  rangeEnd,
  isShown,
  findKey,
  sourceId,
  convRootRef,
  scrollRef,
  listRef,
  jumpToItem,
}: {
  items: readonly Item[];
  rangeStart: number;
  rangeEnd: number;
  isShown: boolean;
  findKey?: string;
  sourceId?: string;
  convRootRef: RefObject<HTMLDivElement | null>;
  scrollRef: RefObject<HTMLDivElement | null>;
  listRef: RefObject<HTMLDivElement | null>;
  jumpToItem: (id: string, atTop?: boolean) => void;
}) {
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
    for (const it of items) {
      re.lastIndex = 0;
      if (re.test(itemSearchText(it))) ids.push(it.id);
    }
    return ids;
  }, [compiledFind.re, items]);

  const effectiveFindIndex =
    !finding || !findQuery || matchedItemIds.length === 0
      ? undefined
      : findIndex !== undefined && findIndex < matchedItemIds.length
        ? findIndex
        : 0;

  const activeHitItemId = effectiveFindIndex !== undefined ? matchedItemIds[effectiveFindIndex] : undefined;

  const lastItem = items.length > 0 ? items[items.length - 1] : undefined;
  const liveTailId =
    lastItem &&
    (((lastItem.kind === 'message' || lastItem.kind === 'thought') && lastItem.live === true) ||
      (lastItem.kind === 'tool' && lastItem.status === 'in_progress'))
      ? lastItem.id
      : undefined;

  useEffect(() => {
    if (!finding || !activeHitItemId) return;
    jumpToItem(activeHitItemId);
  }, [finding, activeHitItemId, jumpToItem]);

  const settledClearRef = useRef<(() => void) | undefined>(undefined);
  const tailClearRef = useRef<(() => void) | undefined>(undefined);
  const tailTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastTailHighlightAtRef = useRef(0);
  const settledKeyRef = useRef('');
  const prevItemsRef = useRef<readonly Item[]>(items);
  const latestHighlightRef = useRef<{ re?: RegExp; activeHitItemId?: string; liveTailId?: string }>({});

  useLayoutEffect(() => {
    latestHighlightRef.current = { re: compiledFind.re, activeHitItemId, liveTailId };
    const cancelTailTimer = () => {
      if (tailTimerRef.current !== undefined) {
        clearTimeout(tailTimerRef.current);
        tailTimerRef.current = undefined;
      }
    };
    const clearTail = () => {
      tailClearRef.current?.();
      tailClearRef.current = undefined;
    };
    const clearSettled = () => {
      settledClearRef.current?.();
      settledClearRef.current = undefined;
    };

    const list = listRef.current;
    const re = compiledFind.re;
    if (!finding || !findQuery || !re || !list) {
      cancelTailTimer();
      clearTail();
      clearSettled();
      settledKeyRef.current = '';
      prevItemsRef.current = items;
      return;
    }

    const prevItems = prevItemsRef.current;
    prevItemsRef.current = items;

    // Settled conversation: highlight the full mounted list synchronously.
    if (!liveTailId) {
      cancelTailTimer();
      clearTail();
      clearSettled();
      settledKeyRef.current = '';
      const { marks, clear } = highlightDomMatches(list, re);
      settledClearRef.current = clear;
      applyCurrentMarks(marks, activeHitItemId, { done: false });
      return;
    }

    // Actively streaming: keep settled items' marks untouched across tail ticks
    // and throttle DOM re-highlighting of the growing tail item.
    const highlightTail = (scrolled: { done: boolean }) => {
      clearTail();
      const curList = listRef.current;
      const { re: curRe, activeHitItemId: curActive, liveTailId: curTailId } = latestHighlightRef.current;
      if (!curList || !curRe || !curTailId) return;
      const tailEl = findItemEl(curList, curTailId);
      if (!tailEl) return;
      const res = highlightDomMatches(tailEl, curRe);
      tailClearRef.current = res.clear;
      lastTailHighlightAtRef.current = Date.now();
      applyCurrentMarks(res.marks, curActive, scrolled);
    };

    const settledItemsChanged =
      prevItems !== items && (prevItems.length !== items.length || itemsChangeIndex(prevItems, items) < items.length - 1);
    const nextSettledKey = `${findQuery}\0${findCase ? 1 : 0}\0${findRegex ? 1 : 0}\0${activeHitItemId ?? ''}\0${rangeStart}\0${rangeEnd}\0${liveTailId}`;
    const needSettled = settledKeyRef.current !== nextSettledKey || settledItemsChanged || !settledClearRef.current;

    if (needSettled) {
      settledKeyRef.current = nextSettledKey;
      clearSettled();
      const clears: Array<() => void> = [];
      const scrolled = { done: false };
      let remaining = MAX_DOM_MATCHES;
      const kids = list.children;
      for (let i = 0; i < kids.length && remaining > 0; i++) {
        const child = kids[i] as HTMLElement;
        if (child.getAttribute('data-item') === liveTailId) continue;
        const res = highlightDomMatches(child, re, remaining);
        clears.push(res.clear);
        remaining -= res.marks.length;
        applyCurrentMarks(res.marks, activeHitItemId, scrolled);
      }
      settledClearRef.current = () => {
        for (const c of clears) c();
      };
      cancelTailTimer();
      highlightTail(scrolled);
      return;
    }

    // Only the streaming tail changed: strip stale tail marks before paint so
    // React's updated text nodes never duplicate matched words, then throttle re-marking.
    clearTail();
    const elapsed = Date.now() - lastTailHighlightAtRef.current;
    if (elapsed >= FIND_STREAM_THROTTLE_MS) {
      cancelTailTimer();
      highlightTail({ done: false });
    } else if (tailTimerRef.current === undefined) {
      tailTimerRef.current = setTimeout(() => {
        tailTimerRef.current = undefined;
        highlightTail({ done: false });
      }, FIND_STREAM_THROTTLE_MS - elapsed);
    }
  }, [finding, findQuery, findCase, findRegex, compiledFind.re, activeHitItemId, rangeStart, rangeEnd, items, liveTailId, listRef]);

  useEffect(() => {
    return () => {
      if (tailTimerRef.current !== undefined) {
        clearTimeout(tailTimerRef.current);
        tailTimerRef.current = undefined;
      }
      tailClearRef.current?.();
      tailClearRef.current = undefined;
      settledClearRef.current?.();
      settledClearRef.current = undefined;
    };
  }, []);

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
  }, [scrollRef]);

  const toggleFindCase = useCallback(() => setFindCase((v) => !v), []);
  const toggleFindRegex = useCallback(() => setFindRegex((v) => !v), []);

  const useFindTarget = conversationHost.useFindTarget ?? noFindTarget;
  useFindTarget(
    findKey ?? `conv:${sourceId}`,
    convRootRef,
    {
      open: openConvFind,
      next: () => stepConvFind(1),
      previous: () => stepConvFind(-1),
      close: closeConvFind,
    },
    isShown,
  );

  return {
    finding,
    findQuery,
    setFindQuery,
    findCase,
    toggleFindCase,
    findRegex,
    toggleFindRegex,
    findFocusSeq,
    totalMatches: matchedItemIds.length,
    effectiveFindIndex,
    invalidRegex: !!compiledFind.error,
    stepConvFind,
    closeConvFind,
  };
}
