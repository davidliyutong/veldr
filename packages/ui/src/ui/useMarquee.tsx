import { useWindow } from '../window';
// Selecting rows by dragging a band over them. The band starts on a
// list's empty space (its rows keep their own presses: a click, a drag of
// the row), or with sweep on a row of a list whose rows are not dragged.
// It begins once the pointer has moved a few pixels, scrolls the list near
// its top and bottom edges, adds to the selection when Shift or ⌘/Ctrl was
// held as it began, and Escape puts the selection back as it was.
//
// What the band covers is the caller's to say (rowsIn, in the scrolling
// content's own pixels): a windowed list answers from its row offsets,
// since rows out of view have no elements; bandRows answers from the
// elements for a list that draws every row.
import { useCallback, useEffect, useRef, useState } from 'react';
import { clickSelection } from './selection';

/** A band, in the pixels of the scrolling content. */
export interface MarqueeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Pixels the pointer moves before a press becomes a band. */
const THRESHOLD = 4;
/** How near an edge (pixels) the pointer scrolls the list, and the most
 * it scrolls per frame. */
const EDGE = 32;
const EDGE_STEP = 18;

export interface MarqueeOptions {
  /** The element that scrolls; the band is drawn inside it. */
  scroller: React.RefObject<HTMLElement | null>;
  /** The rows between two heights of the content, in order. */
  rowsIn(top: number, bottom: number, rect: MarqueeRect): string[];
  /** Called as the band changes: the rows under it, and whether they add
   * to what was selected when it began. */
  onBand(ids: string[], additive: boolean): void;
  /** Called once when a band begins (remember the selection to add to). */
  onStart?(additive: boolean): void;
  /** Escape: put the selection back as it was at onStart. */
  onCancel?(): void;
  /** A press on a row starts a band too (rows that are not dragged). */
  sweep?: boolean;
  /** What counts as a row or a control, where a band does not start. */
  rowSelector?: string;
  enabled?: boolean;
}

const CONTROLS = 'button, input, textarea, select, a[href], [role="button"], [contenteditable="true"]';

export function useMarquee(o: MarqueeOptions): { onPointerDown(ev: React.PointerEvent): void; rect?: MarqueeRect; active: boolean } {
  const window = useWindow();

  const [rect, setRect] = useState<MarqueeRect>();
  const live = useRef(o);
  live.current = o;
  const end = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => end.current?.(), []);

  const onPointerDown = useCallback((ev: React.PointerEvent) => {
    const opts = live.current;
    const el = opts.scroller.current;
    if (opts.enabled === false || !el || ev.button !== 0 || ev.pointerType === 'touch') return;
    const target = ev.target as HTMLElement;
    if (
      target.closest(CONTROLS) &&
      !(opts.sweep && target.closest(opts.rowSelector ?? '[data-sel-id]') && !target.closest('input, textarea, select'))
    )
      return;
    if (!opts.sweep && target.closest(opts.rowSelector ?? '[data-sel-id]')) return;
    // A press on the scroll bar scrolls.
    const box = el.getBoundingClientRect();
    if (ev.clientX > box.left + el.clientWidth || ev.clientY > box.top + el.clientHeight) return;
    const additive = clickSelection(ev) !== 'only';
    const point = (x: number, y: number) => {
      const b = el.getBoundingClientRect();
      return { x: x - b.left + el.scrollLeft, y: y - b.top + el.scrollTop };
    };
    const from = point(ev.clientX, ev.clientY);
    const start = { x: ev.clientX, y: ev.clientY };
    let at = start;
    let began = false;
    let frame: number | undefined;

    const update = () => {
      const p = point(at.x, at.y);
      const r: MarqueeRect = {
        left: Math.max(0, Math.min(from.x, p.x)),
        top: Math.max(0, Math.min(from.y, p.y)),
        width: Math.abs(p.x - from.x),
        height: Math.abs(p.y - from.y),
      };
      setRect(r);
      live.current.onBand(live.current.rowsIn(r.top, r.top + r.height, r), additive);
    };
    const scroll = () => {
      frame = undefined;
      const b = el.getBoundingClientRect();
      const near = (d: number) => Math.ceil(Math.min(1, (EDGE - Math.max(0, d)) / EDGE) * EDGE_STEP);
      const dy = at.y < b.top + EDGE ? -near(at.y - b.top) : at.y > b.bottom - EDGE ? near(b.bottom - at.y) : 0;
      if (!dy) return;
      const before = el.scrollTop;
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      const nextTop = Math.max(0, Math.min(maxScroll, before + dy));
      if (nextTop !== before) {
        el.scrollTop = nextTop;
        update();
        frame = requestAnimationFrame(scroll);
      }
    };
    const move = (e: PointerEvent) => {
      at = { x: e.clientX, y: e.clientY };
      if (!began) {
        if (Math.hypot(at.x - start.x, at.y - start.y) < THRESHOLD) return;
        began = true;
        el.classList.add('ui-marquee-active');
        live.current.onStart?.(additive);
      }
      e.preventDefault();
      update();
      if (frame === undefined) frame = requestAnimationFrame(scroll);
    };
    const stop = () => {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', cancel, true);
      window.removeEventListener('keydown', key, true);
      if (frame !== undefined) cancelAnimationFrame(frame);
      el.classList.remove('ui-marquee-active');
      end.current = undefined;
      setRect(undefined);
    };
    // The click that ends a band is the band's, not a row's or the list's
    // (which would clear what was just selected).
    const swallow = (e: MouseEvent) => {
      e.stopPropagation();
      e.preventDefault();
    };
    const up = () => {
      if (began) {
        window.addEventListener('click', swallow, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', swallow, true), 0);
      }
      stop();
    };
    const cancel = () => {
      if (began) live.current.onCancel?.();
      stop();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !began) return;
      e.preventDefault();
      e.stopPropagation();
      cancel();
    };
    end.current?.();
    end.current = stop;
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', cancel, true);
    window.addEventListener('keydown', key, true);
  }, []);

  return { onPointerDown, rect, active: !!rect };
}

/** The band, drawn inside the scrolling element (which is positioned:
 * the class ui-marquee-host, or its own rule). */
export function Marquee({ rect }: { rect?: MarqueeRect }) {
  if (!rect) return null;
  return (
    <div className="ui-marquee" aria-hidden="true" style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }} />
  );
}

/** The rows a band covers in a list that draws every row: those whose
 * elements (carrying attr) it overlaps, in the document's order. */
export function bandRows(scroller: HTMLElement, top: number, bottom: number, attr = 'data-sel-id'): string[] {
  const box = scroller.getBoundingClientRect();
  const out: string[] = [];
  for (const row of scroller.querySelectorAll<HTMLElement>(`[${attr}]`)) {
    const r = row.getBoundingClientRect();
    const y = r.top - box.top + scroller.scrollTop;
    if (y < bottom && y + r.height > top) out.push(row.getAttribute(attr)!);
  }
  return out;
}
