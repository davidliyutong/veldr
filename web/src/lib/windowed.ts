// Windowed lists: only the rows in view (and a few around them) are drawn,
// so a list of thousands of rows scrolls without drawing them all. The
// rows are absolutely placed in a box of the list's full height; the file
// explorer's tree and the pickers lay theirs out with these.

import { useCallback, useEffect, useRef, useState } from 'react';

/** Rows drawn beyond each edge of the view. */
export const OVERSCAN = 8;

/** The tops of rows of these heights; the last entry is the total height. */
export function rowOffsets(heights: readonly number[]): number[] {
  const out = new Array<number>(heights.length + 1);
  out[0] = 0;
  for (let i = 0; i < heights.length; i++) out[i + 1] = out[i] + heights[i];
  return out;
}

/** The rows [first, last) a view from top, height high, shows of rows
 * placed at offsets (rowOffsets), with overscan rows on each side. */
export function visibleRows(offsets: readonly number[], top: number, height: number, overscan = OVERSCAN): [number, number] {
  const n = offsets.length - 1;
  if (n <= 0) return [0, 0];
  // The last row starting at or above top.
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= top) lo = mid;
    else hi = mid - 1;
  }
  let last = lo;
  while (last < n && offsets[last] < top + height) last++;
  return [Math.max(0, lo - overscan), Math.min(n, last + overscan)];
}

/** visibleRows for count rows of one height. */
export function visibleRange(count: number, rowHeight: number, top: number, height: number, overscan = OVERSCAN): [number, number] {
  if (count <= 0 || rowHeight <= 0) return [0, 0];
  const first = Math.max(0, Math.floor(top / rowHeight) - overscan);
  const last = Math.min(count, Math.ceil((top + height) / rowHeight) + overscan);
  return [first, last];
}

/** The scroll position that shows the row from top to bottom in a view of
 * an element scrolled to scrollTop, clientHeight high: scrollTop itself
 * when it shows already. */
export function revealTop(scrollTop: number, clientHeight: number, top: number, bottom: number): number {
  if (top < scrollTop) return top;
  if (bottom > scrollTop + clientHeight) return bottom - clientHeight;
  return scrollTop;
}

function sameVisibleWindow(
  prev: { top: number; height: number },
  nextTop: number,
  nextHeight: number,
  rowHeight?: number,
  overscan = OVERSCAN,
): boolean {
  if (prev.top === nextTop && prev.height === nextHeight) return true;
  if (!rowHeight || rowHeight <= 0) return false;
  if ((prev.height === 0) !== (nextHeight === 0)) return false;
  const prevFirst = Math.max(0, Math.floor(prev.top / rowHeight) - overscan);
  const nextFirst = Math.max(0, Math.floor(nextTop / rowHeight) - overscan);
  if (prevFirst !== nextFirst) return false;
  const prevLast = Math.ceil((prev.top + prev.height) / rowHeight) + overscan;
  const nextLast = Math.ceil((nextTop + nextHeight) / rowHeight) + overscan;
  return prevLast === nextLast;
}

/** An element's scroll position and height, followed (scrolls, resizes);
 * height is initialHeight (0, or what a caller draws for until then) until
 * it is measured (and in tests without layout). When `rowHeight` is provided,
 * React state updates only when the visible `[first, last)` row window changes.
 * Give the element ref (a callback: the element may come later than the
 * component, or again as another one, which starts at its own scroll position)
 * and onScroll. */
export function useScrollView(initialHeight = 0, rowHeight?: number, overscan = OVERSCAN) {
  const [view, setView] = useState({ top: 0, height: initialHeight });
  const viewRef = useRef(view);
  viewRef.current = view;
  const observer = useRef<ResizeObserver | undefined>(undefined);
  const cfgRef = useRef({ rowHeight, overscan });
  cfgRef.current = { rowHeight, overscan };
  const update = useCallback((nextTop: number, nextHeight: number) => {
    const { rowHeight: rh, overscan: ov } = cfgRef.current;
    if (sameVisibleWindow(viewRef.current, nextTop, nextHeight, rh, ov)) return;
    const next = { top: nextTop, height: nextHeight };
    viewRef.current = next;
    setView(next);
  }, []);
  const ref = useCallback(
    (el: HTMLElement | null) => {
      observer.current?.disconnect();
      observer.current = undefined;
      if (!el) return;
      update(el.scrollTop, viewRef.current.height);
      if (typeof ResizeObserver === 'undefined') return;
      observer.current = new ResizeObserver(() => update(viewRef.current.top, el.clientHeight));
      observer.current.observe(el);
    },
    [update],
  );
  useEffect(() => () => observer.current?.disconnect(), []);
  const onScroll = useCallback(
    (e: React.UIEvent<HTMLElement>) => {
      update(e.currentTarget.scrollTop, e.currentTarget.clientHeight);
    },
    [update],
  );
  return { ...view, ref, onScroll };
}
