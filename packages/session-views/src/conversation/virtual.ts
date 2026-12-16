// Variable-height windowed virtualization for conversation timelines.
// Uses per-kind height estimates refined by ResizeObserver measurements as
// items mount, keeping mounted DOM nodes O(viewport) for arbitrarily long chats.

import { blocksText, type Item } from '@workspace/conversation/model';

/** Fallback viewport height (px) before DOM layout or in headless tests (jsdom). */
export const DEFAULT_VIEWPORT_H = 720;

/** Extra vertical buffer rendered above and below the visible viewport (px). */
export const OVERSCAN_PX = 600;

/** Minimum item count buffered on each side of the visible viewport. */
export const MIN_OVERSCAN_ITEMS = 6;

export interface VirtualRange {
  start: number;
  end: number;
}

export interface VirtualLayout {
  /** Cumulative prefix sums of item heights: length === items.length + 1. */
  offsets: Float64Array;
  totalHeight: number;
}

/** Rough vertical footprint (px, including inter-item margin) of an unmeasured item. */
export function estimateItemHeight(item: Item): number {
  switch (item.kind) {
    case 'message': {
      const txt = blocksText(item.content);
      const len = txt.length;
      const newlines = len > 0 ? txt.split('\n').length : 1;
      if (item.role === 'user') {
        const lines = Math.max(newlines, Math.ceil(len / 68));
        return 44 + Math.min(260, Math.max(1, lines) * 20) + 22;
      }
      const lines = Math.max(newlines, Math.ceil(len / 78));
      return 36 + Math.min(520, Math.max(1, lines) * 22) + 12;
    }
    case 'thought':
    case 'tool':
      return 34;
    case 'plan':
      return 52 + item.entries.length * 24;
    case 'notice':
      return 32;
    case 'permission':
    case 'question':
      return 148;
  }
}

/** Builds cumulative pixel offsets for `items` using measured heights where known. */
export function buildVirtualLayout(items: readonly Item[], measured: ReadonlyMap<string, number>): VirtualLayout {
  const n = items.length;
  const offsets = new Float64Array(n + 1);
  let y = 0;
  for (let i = 0; i < n; i++) {
    const it = items[i];
    const h = measured.get(it.id) ?? estimateItemHeight(it);
    y += h > 0 ? h : 32;
    offsets[i + 1] = y;
  }
  return { offsets, totalHeight: y };
}

/** Binary search for the item index containing vertical coordinate `y` (clamped to `[0, n - 1]`). */
export function indexAtOffset(offsets: Float64Array, n: number, y: number): number {
  if (n <= 0) return 0;
  if (y <= 0) return 0;
  if (y >= offsets[n]) return n - 1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Computes the half-open `[start, end)` slice of items to mount for the current viewport. */
export function computeVirtualRange(
  offsets: Float64Array,
  n: number,
  scrollTop: number,
  viewportHeight: number,
  atEnd: boolean,
  ensureIndex?: number,
): VirtualRange {
  if (n <= 0) return { start: 0, end: 0 };
  const vh = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_H;
  const total = offsets[n];
  const maxTop = Math.max(0, total - vh);
  const viewTop = atEnd ? maxTop : Math.max(0, Math.min(scrollTop, maxTop));
  const viewBottom = Math.min(total, viewTop + vh);

  const visStart = indexAtOffset(offsets, n, viewTop);
  const visEnd = Math.min(n, indexAtOffset(offsets, n, Math.max(viewTop, viewBottom - 1)) + 1);

  const minY = Math.max(0, viewTop - OVERSCAN_PX);
  const maxY = Math.min(total, viewBottom + OVERSCAN_PX);

  let start = Math.max(0, Math.min(indexAtOffset(offsets, n, minY), visStart - MIN_OVERSCAN_ITEMS));
  let end = Math.min(n, Math.max(indexAtOffset(offsets, n, maxY) + 1, visEnd + MIN_OVERSCAN_ITEMS));

  if (ensureIndex !== undefined && ensureIndex >= 0 && ensureIndex < n) {
    if (ensureIndex < start) start = Math.max(0, ensureIndex - MIN_OVERSCAN_ITEMS);
    if (ensureIndex >= end) end = Math.min(n, ensureIndex + MIN_OVERSCAN_ITEMS + 1);
  }

  return { start, end };
}

/** Computes a range centered on `index`, for programmatic jumps (`jumpToItem`, saved anchor). */
export function rangeAroundIndex(offsets: Float64Array, n: number, index: number, viewportHeight: number): VirtualRange {
  if (n <= 0) return { start: 0, end: 0 };
  const clamped = Math.max(0, Math.min(n - 1, index));
  const vh = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_H;
  const targetTop = Math.max(0, offsets[clamped] - vh / 3);
  return computeVirtualRange(offsets, n, targetTop, vh, false, clamped);
}

export function sameRange(a: VirtualRange, b: VirtualRange): boolean {
  return a.start === b.start && a.end === b.end;
}
