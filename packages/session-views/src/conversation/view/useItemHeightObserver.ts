// Mounted item height measurement via a shared ResizeObserver and cached virtual layout builder.
import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';
import { itemById, type Conversation as State } from '@workspace/conversation/model';
import { buildVirtualLayout, estimateItemHeight, type VirtualLayout, type VirtualRange } from '../virtual';

export interface VirtualLayoutCache {
  measuredRef: RefObject<Map<string, number>>;
  measureGenRef: RefObject<number>;
  getLayout: () => VirtualLayout;
  resetMeasured: () => void;
}

export function useVirtualLayoutCache(convRef: RefObject<State>): VirtualLayoutCache {
  /** Measured item heights (px, including top margin) keyed by item.id, refined by ResizeObserver. */
  const measuredRef = useRef<Map<string, number>>(new Map());
  const measureGenRef = useRef(0);
  const layoutCacheRef = useRef<{ items: State['items']; gen: number; layout: VirtualLayout } | undefined>(undefined);

  const resetMeasured = useCallback(() => {
    measuredRef.current.clear();
    measureGenRef.current++;
    layoutCacheRef.current = undefined;
  }, []);

  const getLayout = useCallback((): VirtualLayout => {
    const curItems = convRef.current.items;
    const gen = measureGenRef.current;
    const cached = layoutCacheRef.current;
    if (cached && cached.items === curItems && cached.gen === gen) return cached.layout;
    const layout = buildVirtualLayout(curItems, measuredRef.current);
    layoutCacheRef.current = { items: curItems, gen, layout };
    return layout;
  }, [convRef]);

  return { measuredRef, measureGenRef, getLayout, resetMeasured };
}

export function useObserveMountedItems({
  cache,
  scrollRef,
  listRef,
  convRef,
  shownRef,
  atEndRef,
  restoreActiveRef,
  items,
  range,
  sourceKey,
}: {
  cache: VirtualLayoutCache;
  scrollRef: RefObject<HTMLDivElement | null>;
  listRef: RefObject<HTMLDivElement | null>;
  convRef: RefObject<State>;
  shownRef: RefObject<boolean>;
  atEndRef: RefObject<boolean>;
  restoreActiveRef: RefObject<unknown>;
  items: State['items'];
  range: VirtualRange;
  sourceKey?: unknown;
}) {
  const { measuredRef, measureGenRef } = cache;
  const itemObserverRef = useRef<ResizeObserver | undefined>(undefined);
  const observedElsRef = useRef<Set<Element>>(new Set());
  // Cache resolved CSS margin-top per (previous sibling class, element class)
  // pair and per mounted node so streaming frames never call getComputedStyle.
  const marginBySigRef = useRef<Map<string, number>>(new Map());
  const nodeMarginRef = useRef<WeakMap<Element, { sig: string; mt: number }>>(new WeakMap());

  const readMarginTop = useCallback((node: HTMLElement): number => {
    const prevClass = node.previousElementSibling?.getAttribute('class') ?? '';
    const ownClass = node.getAttribute('class') ?? '';
    const sig = `${prevClass}\0${ownClass}`;
    const cached = nodeMarginRef.current.get(node);
    if (cached && cached.sig === sig) return cached.mt;
    const hasInline = node.style.marginTop !== '';
    if (!hasInline) {
      const hit = marginBySigRef.current.get(sig);
      if (hit !== undefined) {
        nodeMarginRef.current.set(node, { sig, mt: hit });
        return hit;
      }
    }
    const mt = parseFloat(getComputedStyle(node).marginTop) || 0;
    nodeMarginRef.current.set(node, { sig, mt });
    if (!hasInline) marginBySigRef.current.set(sig, mt);
    return mt;
  }, []);

  // Measure mounted `.conv-item[data-item]` elements via a single shared
  // ResizeObserver so spacer heights match real rendered geometry as items
  // grow or scroll out of the window, without forcing extra React renders or
  // synchronous layout reads on every streaming frame.
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const el = scrollRef.current;
      const needAnchor = !!el && !atEndRef.current && shownRef.current && el.clientHeight > 0;
      const viewTop = needAnchor ? el.getBoundingClientRect().top : 0;
      let scrollAdjust = 0;
      for (const entry of entries) {
        const node = entry.target as HTMLElement;
        const id = node.getAttribute('data-item');
        if (!id) continue;
        const borderH = entry.borderBoxSize?.[0]?.blockSize;
        let height: number;
        let bottom = 0;
        if (!needAnchor && typeof borderH === 'number' && borderH > 0) {
          height = borderH;
        } else {
          const rect = node.getBoundingClientRect();
          height = rect.height;
          bottom = rect.bottom;
        }
        if (height <= 0) continue;
        const mt = readMarginTop(node);
        const h = height + mt;
        const prev = measuredRef.current.get(id);
        const item = itemById(convRef.current, id);
        const oldH = prev ?? (item ? estimateItemHeight(item) : h);
        if (prev === undefined || Math.abs(h - prev) >= 1) {
          measuredRef.current.set(id, h);
          measureGenRef.current++;
          if (needAnchor && bottom <= viewTop + 1) {
            scrollAdjust += h - oldH;
          }
        }
      }
      if (scrollAdjust !== 0 && el && !atEndRef.current && shownRef.current && !restoreActiveRef.current) {
        el.scrollTop = Math.max(0, el.scrollTop + scrollAdjust);
      }
    });
    itemObserverRef.current = ro;
    const observed = observedElsRef.current;
    const marginBySig = marginBySigRef.current;
    return () => {
      ro.disconnect();
      observed.clear();
      marginBySig.clear();
      if (itemObserverRef.current === ro) itemObserverRef.current = undefined;
    };
  }, [scrollRef, convRef, shownRef, atEndRef, restoreActiveRef, measuredRef, measureGenRef, readMarginTop]);

  // Identity of the currently mounted item IDs in the virtualized window:
  // unchanged while streaming text into an existing item, so the effect below
  // never walks mounted DOM nodes on streaming frames.
  let windowKey = '';
  const sliceEnd = Math.min(range.end, items.length);
  for (let i = range.start; i < sliceEnd; i++) {
    windowKey += (i > range.start ? '\0' : '') + items[i].id;
  }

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
      const isNew = !observed.has(node);
      if (isNew) {
        ro?.observe(node);
        observed.add(node);
      }
      if (canMeasure && (isNew || !measuredRef.current.has(id))) {
        const rect = node.getBoundingClientRect();
        if (rect.height > 0) {
          const mt = readMarginTop(node);
          const h = rect.height + mt;
          const prev = measuredRef.current.get(id);
          if (prev === undefined || Math.abs(h - prev) >= 1) {
            measuredRef.current.set(id, h);
            measureGenRef.current++;
          }
        }
      }
    }
    for (const prevEl of observed) {
      if (!nextEls.has(prevEl)) {
        ro?.unobserve(prevEl);
        observed.delete(prevEl);
      }
    }
  }, [range.start, range.end, windowKey, sourceKey, listRef, scrollRef, shownRef, measuredRef, measureGenRef, readMarginTop]);
}
