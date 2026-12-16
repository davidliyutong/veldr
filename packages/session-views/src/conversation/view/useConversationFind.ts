// In-conversation Cmd+F find across all loaded items (including unmounted virtualized items) and DOM match highlighting.
import { useCallback, useEffect, useLayoutEffect, useMemo, useState, type RefObject } from 'react';
import { highlightDomMatches } from '@workspace/client-core/domFind';
import { compileFindQuery } from '@workspace/client-core/textFind';
import { conversationHost } from '../host';
import { blocksText, isDiffV2, type Item } from '@workspace/conversation/model';

/** A client without find targets (conversationHost.useFindTarget): Cmd+F
 * does not reach the conversation. */
const noFindTarget = (): void => {};

const EMPTY_COMPILED_FIND: { re?: RegExp; error?: string } = {};
const EMPTY_FIND_IDS: readonly string[] = [];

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
  }, [finding, findQuery, compiledFind.re, activeHitItemId, rangeStart, rangeEnd, items, listRef]);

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
    toggleFindCase: () => setFindCase((v) => !v),
    findRegex,
    toggleFindRegex: () => setFindRegex((v) => !v),
    findFocusSeq,
    totalMatches: matchedItemIds.length,
    effectiveFindIndex,
    invalidRegex: !!compiledFind.error,
    stepConvFind,
    closeConvFind,
  };
}
