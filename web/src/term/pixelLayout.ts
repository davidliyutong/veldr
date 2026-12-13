// Exact integer-CSS-pixel split-tree layout engine for `.tab-panes`.
//
// Partitioning a split tree in normalized floating-point percentages causes
// Blink's CSS border snapping to disagree with `getBoundingClientRect()` /
// `deviceRect()` by 1 device pixel at fractional splits and DPR >= 2, exposing
// 1px transparent hairlines and misaligning with Electron's integer-DIP
// `WebContentsView.setBounds`.
//
// Given a container's CSS pixel dimensions, this module recursively partitions
// every split into exact integer CSS pixel pane rectangles plus explicit 1px
// interior divider rectangles between split siblings:
// - Sibling panes and dividers never overlap.
// - Outer edges carry zero extra border or padding.
// - Every pixel in `[0, width) x [0, height)` is accounted for deterministically
//   (`x2 = x1 + w1 + dividerPx`, `w2 = totalW - w1 - dividerPx`).

import * as L from '../workbench/layout';

/** Default interior divider thickness in integer CSS pixels. */
export const DEFAULT_DIVIDER_PX = 1;

/** An exact integer CSS pixel rectangle inside `.tab-panes`. */
export interface PixelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** An explicit interior divider between two split siblings, in exact integer CSS pixels. */
export interface PixelDivider {
  /** Tree path from the split root (`false` = first child, `true` = second child). */
  path: boolean[];
  /** Split axis (`horizontal` splits left/right with a vertical divider; `vertical` splits top/bottom with a horizontal divider). */
  axis: L.Axis;
  /** Exact integer CSS pixel bounds of the visible interior divider line. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Exact integer CSS pixel bounds of the split subtree's enclosing rectangle. */
  areaPx: PixelRect;
  /** Clamped ratio (`0.1`..`0.9`) of the first child. */
  ratio: number;
}

/** Partition of a split tree into exact integer CSS pixel panes and interior dividers. */
export interface PixelLayout {
  panes: Map<string, PixelRect>;
  dividers: PixelDivider[];
  width: number;
  height: number;
  dividerPx: number;
}

/** CSS positioning strings for a `.pane` element. */
export interface PaneCssRect {
  left: string;
  top: string;
  width: string;
  height: string;
}

const clampRatio = (ratio: number): number => (Number.isFinite(ratio) ? Math.min(0.9, Math.max(0.1, ratio)) : 0.5);
const toIntSpan = (v: number): number => Math.max(0, Math.round(Number.isFinite(v) ? v : 0));

/** Partitions an integer span into `[first, divider, second]` whose sum is
 * always `toIntSpan(totalSpan)` with non-negative integer parts. */
export function splitSpanPx(
  totalSpan: number,
  ratio: number,
  dividerPx = DEFAULT_DIVIDER_PX,
): { first: number; divider: number; second: number } {
  const span = toIntSpan(totalSpan);
  const div = Math.min(span, toIntSpan(dividerPx));
  const avail = span - div;
  const r = clampRatio(ratio);
  let first = Math.round(avail * r);
  if (avail >= 2) {
    first = Math.max(1, Math.min(avail - 1, first));
  } else {
    first = Math.max(0, Math.min(avail, first));
  }
  return { first, divider: div, second: avail - first };
}

/** Recursively partitions a split tree into exact integer CSS pixel pane rects
 * and explicit interior divider rects.
 *
 * When `width` or `height` rounds to `0` (e.g. unmeasured initial render or
 * jsdom before `ResizeObserver`), returns empty integer dimensions (`width: 0`
 * or `height: 0`) so callers can gracefully fall back to `%` positioning. */
export function computePixelLayout(root: L.Node, width: number, height: number, dividerPx = DEFAULT_DIVIDER_PX): PixelLayout {
  const totalW = toIntSpan(width);
  const totalH = toIntSpan(height);
  const div = toIntSpan(dividerPx);
  const panes = new Map<string, PixelRect>();
  const dividers: PixelDivider[] = [];

  const walk = (node: L.Node, area: PixelRect, path: boolean[]) => {
    if (L.isLeaf(node)) {
      panes.set(L.paneKey(node)!, area);
      return;
    }
    if (!L.isSplit(node)) return;
    const ratio = clampRatio(node.ratio);
    const [a, b] = node.children;
    if (node.split === 'horizontal') {
      const { first, divider, second } = splitSpanPx(area.w, ratio, div);
      dividers.push({
        path,
        axis: 'horizontal',
        x: area.x + first,
        y: area.y,
        w: divider,
        h: area.h,
        areaPx: area,
        ratio,
      });
      walk(a, { x: area.x, y: area.y, w: first, h: area.h }, [...path, false]);
      walk(b, { x: area.x + first + divider, y: area.y, w: second, h: area.h }, [...path, true]);
    } else {
      const { first, divider, second } = splitSpanPx(area.h, ratio, div);
      dividers.push({
        path,
        axis: 'vertical',
        x: area.x,
        y: area.y + first,
        w: area.w,
        h: divider,
        areaPx: area,
        ratio,
      });
      walk(a, { x: area.x, y: area.y, w: area.w, h: first }, [...path, false]);
      walk(b, { x: area.x, y: area.y + first + divider, w: area.w, h: second }, [...path, true]);
    }
  };

  walk(root, { x: 0, y: 0, w: totalW, h: totalH }, []);
  return { panes, dividers, width: totalW, height: totalH, dividerPx: div };
}

/** Exact integer CSS pixel coordinate (`left` for horizontal splits, `top` for
 * vertical splits) where a divider lands for `ratio`. Matches `computePixelLayout`
 * identically so dragging a split handle never jumps on commit. */
export function dividerPositionPx(divider: Pick<PixelDivider, 'axis' | 'areaPx'>, ratio: number, dividerPx = DEFAULT_DIVIDER_PX): number {
  const isH = divider.axis === 'horizontal';
  const origin = isH ? divider.areaPx.x : divider.areaPx.y;
  const span = isH ? divider.areaPx.w : divider.areaPx.h;
  return origin + splitSpanPx(span, ratio, dividerPx).first;
}

/** Converts a pointer position (relative to `.tab-panes` origin, in CSS pixels)
 * into a clamped split ratio (`0.1`..`0.9`) aligned with the divider's center. */
export function ratioFromPointerPx(
  divider: Pick<PixelDivider, 'axis' | 'areaPx'>,
  pointerInContainerPx: number,
  dividerPx = DEFAULT_DIVIDER_PX,
): number {
  const isH = divider.axis === 'horizontal';
  const origin = isH ? divider.areaPx.x : divider.areaPx.y;
  const span = isH ? divider.areaPx.w : divider.areaPx.h;
  const div = Math.min(span, toIntSpan(dividerPx));
  const avail = span - div;
  if (avail <= 0 || !Number.isFinite(pointerInContainerPx)) return 0.5;
  const offset = pointerInContainerPx - origin - div / 2;
  return clampRatio(offset / avail);
}

/** CSS size along one axis for an integer pixel slice inside a container of
 * integer span `total`: interior slices use exact `${size}px`, while slices
 * touching the container's outer edge anchor to `100%` (`100%` or
 * `calc(100% - ${offset}px)`) so fractional zoomed containers never expose a
 * 1-device-pixel outer gap or flash during live container resize. */
export function pixelEdgeSpan(offset: number, size: number, total: number): string {
  if (total > 0 && offset + size === total) {
    return offset === 0 ? '100%' : `calc(100% - ${offset}px)`;
  }
  return `${size}px`;
}

/** Converts an integer `PixelRect` into CSS `{ left, top, width, height }`
 * strings for a `.pane` element inside `.tab-panes`. */
export function panePixelStyle(rect: PixelRect, totalWidth: number, totalHeight: number): PaneCssRect {
  return {
    left: `${rect.x}px`,
    top: `${rect.y}px`,
    width: pixelEdgeSpan(rect.x, rect.w, totalWidth),
    height: pixelEdgeSpan(rect.y, rect.h, totalHeight),
  };
}
