import { commandWindow, useWindow } from '@workspace/ui/window';
// A float kept beside an anchor: a fixed element (a result card, a
// dictation HUD) placed by a rectangle of the page (a selection's end, a
// chat message, a composer, the bottom of a pane), as the kit's popovers
// are: below or above the anchor, on the side with more room when
// the preferred one is too short, or inside the anchor's bottom edge; its
// left edge at the anchor's start, centre or end, moved within the window
// less a gutter. It is placed again when the window changes size or
// anything scrolls (once per frame), when its own size changes, and when
// the anchor says it moved (an editor's own scrolling, which is no DOM
// scroll).

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
/** A rectangle of the window (CSS pixels): what a float is placed by. */
export interface AnchorRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Where a float goes by its anchor: below it, above it (each flipping to
 * the other side when that has more room and the float does not fit), or
 * inside its bottom edge (a pane's or the workspace's). */
export type FloatSide = 'below' | 'above' | 'inside-bottom';
/** Which of the anchor's edges the float lines up with. */
export type FloatAlign = 'start' | 'center' | 'end';

export interface FloatSpot {
  rect: AnchorRect;
  side: FloatSide;
  align: FloatAlign;
}

export interface FloatPlacement {
  left: number;
  top: number;
  /** The room it has: it scrolls inside beyond that. */
  maxHeight: number;
  side: 'below' | 'above' | 'inside';
}

/** The gutter kept from the window's edges, as the kit's popovers'. */
export const FLOAT_MARGIN = 8;
/** The distance from the anchor. */
const GAP = 6;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, Math.max(lo, hi)));

/** Where a float of size goes by spot in a view (the window). */
export function placeFloat(
  spot: FloatSpot,
  size: { width: number; height: number },
  view: { width: number; height: number },
  gap = GAP,
): FloatPlacement {
  const m = FLOAT_MARGIN;
  const a = spot.rect;
  const width = Math.min(size.width, view.width - 2 * m);
  const x = spot.align === 'start' ? a.left : spot.align === 'end' ? a.right - width : (a.left + a.right) / 2 - width / 2;
  const left = clamp(x, m, view.width - width - m);
  const full = Math.max(0, view.height - 2 * m);
  if (spot.side === 'inside-bottom') {
    const height = Math.min(size.height, full);
    const top = clamp(a.bottom - gap - height, m, view.height - m - height);
    return { left, top, maxHeight: full, side: 'inside' };
  }
  const below = Math.max(0, view.height - a.bottom - gap - m);
  const above = Math.max(0, a.top - gap - m);
  const goBelow = spot.side === 'below' ? size.height <= below || below >= above : !(size.height <= above || above >= below);
  if (goBelow) {
    const height = Math.min(size.height, below);
    return { left, top: clamp(a.bottom + gap, m, view.height - m - height), maxHeight: below, side: 'below' };
  }
  const height = Math.min(size.height, above);
  return { left, top: clamp(a.top - gap - height, m, view.height - m - height), maxHeight: above, side: 'above' };
}

/** A rectangle that shows: an element that is laid out (not hidden, not
 * of no size). */
export function shownRect(el: Element | null | undefined): AnchorRect | undefined {
  if (!el || !el.isConnected) return undefined;
  const r = el.getBoundingClientRect();
  if (r.width <= 0 && r.height <= 0) return undefined;
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
}

/** The workspace shown (the first `.workspace-body` laid out), else the
 * window: where floats go that have no anchor of their own. */
export function workspaceRect(): AnchorRect {
  if (typeof commandWindow()?.document !== 'undefined') {
    for (const el of commandWindow()?.document.querySelectorAll('.workspace-body')) {
      const r = shownRect(el);
      if (r) return r;
    }
  }
  const w = typeof commandWindow() === 'undefined' ? 0 : commandWindow().innerWidth;
  const h = typeof commandWindow() === 'undefined' ? 0 : commandWindow().innerHeight;
  return { left: 0, top: 0, right: w, bottom: h };
}

export interface AnchoredFloatOptions {
  /** Off: not placed, nothing watched (the float is not shown). */
  enabled?: boolean;
  /** Tells of moves of the anchor the window's events miss; returns how
   * to stop. Kept while it is the same function. */
  watch?: (changed: () => void) => () => void;
  gap?: number;
}

/** Places the element given to ref by anchor (called whenever it is
 * placed; undefined: the bottom of the window); style holds the place,
 * hidden until it is measured. */
export function useAnchoredFloat<T extends HTMLElement = HTMLDivElement>(
  anchor: () => FloatSpot | undefined,
  opts: AnchoredFloatOptions = {},
): { ref: (el: T | null) => void; style: CSSProperties; placement?: FloatPlacement } {
  const window = useWindow();

  const enabled = opts.enabled ?? true;
  const [el, setEl] = useState<T | null>(null);
  const [place, setPlace] = useState<FloatPlacement>();
  const anchorRef = useRef(anchor);
  anchorRef.current = anchor;
  const gap = opts.gap ?? GAP;

  const update = useCallback(() => {
    if (!el || !el.isConnected) return;
    const view = { width: window.innerWidth, height: window.innerHeight };
    const spot = anchorRef.current() ?? {
      rect: { left: 0, top: 0, right: view.width, bottom: view.height },
      side: 'inside-bottom' as const,
      align: 'center' as const,
    };
    const r = el.getBoundingClientRect();
    const next = placeFloat(spot, { width: r.width || el.offsetWidth, height: r.height || el.offsetHeight }, view, gap);
    setPlace((cur) =>
      cur && cur.left === next.left && cur.top === next.top && cur.maxHeight === next.maxHeight && cur.side === next.side ? cur : next,
    );
  }, [el, gap]);

  // Each render may change what the float shows or where its anchor is.
  useLayoutEffect(() => {
    if (enabled) update();
  });

  useEffect(() => {
    if (!enabled || !el) return;
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        update();
      });
    };
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    const ro = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule);
    ro?.observe(el);
    const unwatch = opts.watch?.(schedule);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
      ro?.disconnect();
      unwatch?.();
    };
  }, [enabled, el, update, opts.watch]);

  useEffect(() => {
    if (!enabled) setPlace(undefined);
  }, [enabled]);

  const style: CSSProperties = place
    ? { position: 'fixed', left: place.left, top: place.top, maxHeight: place.maxHeight }
    : { position: 'fixed', left: 0, top: 0, visibility: 'hidden' };
  return { ref: setEl, style, placement: place };
}
